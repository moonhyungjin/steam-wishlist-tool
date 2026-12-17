// In-memory stand-in for Upstash, shared by the route tests. Use it with:
//   vi.mock("@upstash/redis", () => import("./redisMock"));
// so the routes' real logic runs against it.
// Hashes live in the same map as Map<field, string>; hgetall JSON-parses values the way Upstash's
// automatic deserialization does.
export const store = new Map<string, unknown>();
// Seconds each key was last given by EXPIRE (no clock: only whether and what was set).
export const ttls = new Map<string, number>();
// How often the sync route's checked write ran, and a hook a test can use to change the store
// right before it (another request winning the race).
export const evalCalls = { cas: 0, beforeCas: null as null | (() => void) };
const hash = (k: string) => {
  if (!store.has(k)) store.set(k, new Map<string, string>());
  return store.get(k) as Map<string, string>;
};
const parse = (v: string) => {
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
};
const commands = {
  async get(k: string) {
    return store.has(k) ? store.get(k) : null;
  },
  async set(k: string, v: unknown, opts?: { nx?: boolean }) {
    if (opts?.nx && store.has(k)) return null;
    store.set(k, v);
    return "OK";
  },
  async mget(...keys: string[]) {
    return keys.map((k) => (store.has(k) ? store.get(k) : null));
  },
  async exists(k: string) {
    return store.has(k) ? 1 : 0;
  },
  async expire(k: string, seconds: number) {
    if (!store.has(k)) return 0;
    ttls.set(k, seconds);
    return 1;
  },
  async ttl(k: string) {
    return !store.has(k) ? -2 : (ttls.get(k) ?? -1);
  },
  async del(...keys: string[]) {
    let n = 0;
    for (const k of keys) if (store.delete(k)) n++;
    for (const k of keys) ttls.delete(k);
    return n;
  },
  async getdel(k: string) {
    const v = store.has(k) ? store.get(k) : null;
    store.delete(k);
    return v;
  },
  async incr(k: string) {
    const v = Number(store.get(k) ?? 0) + 1;
    store.set(k, v);
    return v;
  },
  // Sorted sets as Map<member, score>, sets as Set<member>.
  async zadd(k: string, ...args: ({ score: number; member: string } | { nx?: true; xx?: true })[]) {
    const opts = "score" in args[0] ? {} : (args.shift() as { nx?: true; xx?: true });
    if (!store.has(k)) store.set(k, new Map<string, number>());
    const z = store.get(k) as Map<string, number>;
    let added = 0;
    for (const { score, member } of args as { score: number; member: string }[]) {
      if (opts.nx && z.has(member)) continue;
      if (opts.xx && !z.has(member)) continue;
      if (!z.has(member)) added++;
      z.set(member, score);
    }
    return added;
  },
  async zcard(k: string) {
    return (store.get(k) as Map<string, number> | undefined)?.size ?? 0;
  },
  async zscore(k: string, m: string) {
    return (store.get(k) as Map<string, number> | undefined)?.get(m) ?? null;
  },
  async zrange(
    k: string,
    start: number,
    stop: number,
    opts?: { withScores?: boolean; rev?: boolean },
  ) {
    const sorted = [...((store.get(k) as Map<string, number> | undefined) ?? new Map())].sort(
      (a, b) => (opts?.rev ? b[1] - a[1] : a[1] - b[1]),
    );
    const n = sorted.length;
    const from = start < 0 ? Math.max(0, n + start) : start;
    const to = stop < 0 ? n + stop : Math.min(stop, n - 1);
    const picked = to < from ? [] : sorted.slice(from, to + 1);
    return opts?.withScores ? picked.flat() : picked.map(([m]) => m);
  },
  async zrem(k: string, ...members: string[]) {
    const z = store.get(k) as Map<string, number> | undefined;
    for (const m of members) z?.delete(m);
    return members.length;
  },
  async zremrangebyrank(k: string, start: number, stop: number) {
    const doomed = (await commands.zrange(k, start, stop)) as string[];
    return commands.zrem(k, ...doomed);
  },
  async sadd(k: string, ...members: string[]) {
    if (!store.has(k)) store.set(k, new Set<string>());
    for (const m of members) (store.get(k) as Set<string>).add(m);
    return members.length;
  },
  async smembers(k: string) {
    return [...((store.get(k) as Set<string> | undefined) ?? [])];
  },
  async scard(k: string) {
    return (store.get(k) as Set<string> | undefined)?.size ?? 0;
  },
  async hset(k: string, kv: Record<string, string>) {
    for (const [f, v] of Object.entries(kv)) hash(k).set(f, v);
    return Object.keys(kv).length;
  },
  async hdel(k: string, ...fields: string[]) {
    for (const f of fields) hash(k).delete(f);
    return 1;
  },
  // The stored text, as the raw client reads it.
  async hget(k: string, f: string) {
    return (store.get(k) as Map<string, string> | undefined)?.get(f) ?? null;
  },
  async hkeys(k: string) {
    return [...((store.get(k) as Map<string, string> | undefined)?.keys() ?? [])];
  },
  async hexists(k: string, f: string) {
    return (store.get(k) as Map<string, string> | undefined)?.has(f) ? 1 : 0;
  },
  async hgetall(k: string) {
    const h = store.get(k) as Map<string, string> | undefined;
    return h?.size ? Object.fromEntries([...h].map(([f, v]) => [f, parse(v)])) : null;
  },
  // Stands in for the app's Lua scripts, picked by their text. incrInWindow: INCR, then a window
  // for a key without one. SEED_SCRIPT (sync route): skip if the marker exists, else write the
  // (index into KEYS, field, value) triples and set the marker - all at once, as Redis would.
  async eval(script: string, keys: string[], args: string[]) {
    // The achievements route's private mark: delete + mark (n pairs), then lift marks older than
    // a public answer's send time.
    if (script.includes("local n = tonumber(ARGV[1])")) {
      const [map, mark] = keys;
      const n = Number(args[0]);
      let i = 1;
      for (let k = 0; k < n; k++, i += 2) {
        hash(map).delete(args[i]);
        if (Number(args[i + 1]) > Number(hash(mark).get(args[i]) ?? 0))
          hash(mark).set(args[i], args[i + 1]);
      }
      for (; i < args.length; i += 2) {
        const cur = (store.get(mark) as Map<string, string> | undefined)?.get(args[i]);
        if (cur != null && Number(cur) < Number(args[i + 1])) hash(mark).delete(args[i]);
      }
      return 1;
    }
    // The sync route's base-less write: (index, field, set/aset/del, text) fours; aset skipped
    // while the game is marked private (the last key).
    if (script.includes("'HEXISTS'")) {
      const mark = store.get(keys[keys.length - 1]) as Map<string, string> | undefined;
      for (let i = 0; i < args.length; i += 4) {
        const key = keys[Number(args[i]) - 1];
        if (args[i + 2] === "del") hash(key).delete(args[i + 1]);
        else if (args[i + 2] === "set" || !mark?.has(args[i + 1]))
          hash(key).set(args[i + 1], args[i + 3]);
      }
      return 1;
    }
    // The sync route's checked write: (index into KEYS, field, had, text, action, new text) sixes.
    if (script.includes("'HGET'")) {
      evalCalls.cas++;
      const hook = evalCalls.beforeCas;
      evalCalls.beforeCas = null;
      hook?.();
      const key = (i: number) => keys[Number(args[i]) - 1];
      for (let i = 0; i < args.length; i += 6) {
        const cur = (store.get(key(i)) as Map<string, string> | undefined)?.get(args[i + 1]);
        if (args[i + 2] === "1" ? cur !== args[i + 3] : cur !== undefined) return 0;
      }
      for (let i = 0; i < args.length; i += 6) {
        if (args[i + 4] === "set") hash(key(i)).set(args[i + 1], args[i + 5]);
        else if (args[i + 4] === "del") hash(key(i)).delete(args[i + 1]);
      }
      return 1;
    }
    // The poll vote's compare-and-set (raw client: ARGV[1] is the text that was read).
    if (script.includes("~= ARGV[1]")) {
      if (raw(store.get(keys[0])) !== args[0]) return 0;
      store.set(keys[0], parse(args[1]));
      ttls.set(keys[0], Number(args[2]));
      return 1;
    }
    // app/syncAuth.ts: the same steps as its scripts, in one go (nothing else runs in between).
    if (script.startsWith("-- auth:"))
      return authScript(script.slice(8, script.indexOf("\n")), keys, args);
    if (script.includes("'INCR'")) {
      const n = await commands.incr(keys[0]);
      if ((await commands.ttl(keys[0])) < 0) await commands.expire(keys[0], Number(args[0]));
      return n;
    }
    if (store.has(keys[0])) return 0;
    for (let i = 1; i < args.length; i += 3)
      hash(keys[Number(args[i]) - 1]).set(args[i + 1], args[i + 2]);
    store.set(keys[0], parse(args[0]));
    return 1;
  },
};
type ZSet = Map<string, number>;
async function authScript(
  name: string,
  [tokensKey, verifiedKey, legacyKey]: string[],
  args: string[],
) {
  const zset = () => (store.get(tokensKey) as ZSet | undefined) ?? new Map<string, number>();
  const verified = () => (store.get(verifiedKey) as Set<string> | undefined) ?? new Set<string>();
  if (!zset().size) {
    const v = store.get(legacyKey);
    const legacy = (typeof v === "string" ? parse(v) : v) as {
      hash?: unknown;
      updatedAt?: unknown;
    };
    if (legacy && typeof legacy.hash === "string" && /^[0-9a-f]{64}$/.test(legacy.hash))
      await commands.zadd(
        tokensKey,
        { nx: true },
        { score: Number(legacy.updatedAt), member: `h:${legacy.hash}` },
      );
  }
  const m = args[0];
  if (name === "state") {
    if (!zset().size) return -1;
    if (!m || !zset().has(m)) return 0;
    return verified().has(m) ? 2 : 1;
  }
  const now = Number(args[1]);
  if (name === "write") {
    if (zset().has(m)) return (zset().set(m, now), 1);
    if (!zset().size) return (await commands.zadd(tokensKey, { score: now, member: m }), 1);
    if (now - Math.max(...zset().values()) < Number(args[2])) return 0;
    if (verified().size) return 0;
    store.set(tokensKey, new Map([[m, now]]));
    return 1;
  }
  await commands.sadd(verifiedKey, m);
  await commands.zadd(tokensKey, { score: now, member: m });
  for (const x of [...zset().keys()]) if (!verified().has(x)) zset().delete(x);
  const extra = zset().size - Number(args[2]);
  if (extra > 0) await commands.zremrangebyrank(tokensKey, 0, extra - 1);
  return 1;
}
// What a client with automaticDeserialization: false reads back: the stored text.
const raw = (v: unknown) => (v == null ? null : typeof v === "string" ? v : JSON.stringify(v));
export class Redis {
  constructor(opts?: { automaticDeserialization?: boolean }) {
    Object.assign(this, commands);
    if (opts?.automaticDeserialization === false)
      Object.assign(this, { get: async (k: string) => raw(await commands.get(k)) });
  }
  multi() {
    const queued: (() => Promise<unknown>)[] = [];
    const tx = new Proxy(
      {},
      {
        get: (_, name: string) =>
          name === "exec"
            ? async () => {
                const out = [];
                for (const run of queued) out.push(await run());
                return out;
              }
            : (...args: unknown[]) => {
                queued.push(() =>
                  (commands as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[
                    name
                  ](...args),
                );
                return tx;
              },
      },
    );
    return tx;
  }
}
