// The app's routes and Lua scripts against a REAL Redis server, through the real @upstash/redis SDK
// and a local stand-in for Upstash's REST endpoint (tests/realRedis/upstashAdapter.ts). Opt-in:
// skipped unless REAL_REDIS_PORT points at a throwaway local Redis, e.g.
//   docker run -d --rm --name swt-redis-verify -p 127.0.0.1:6390:6379 redis:7.4-alpine
//   REAL_REDIS_PORT=6390 npx vitest run tests/redis-real.test.ts
// Every test starts with FLUSHDB - never point this at a database that holds anything.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { RespConn, plain, startAdapter, type Adapter } from "./realRedis/upstashAdapter";

const PORT = Number(process.env.REAL_REDIS_PORT ?? 0);
const ID = "76561198000000077";
const A = "a".repeat(64);

type Routes = {
  sync: typeof import("../app/api/sync/route");
  poll: typeof import("../app/api/poll/route");
  vote: typeof import("../app/api/poll/[pollId]/route");
  util: typeof import("../app/serverUtil");
  keys: (typeof import("../app/redisKeys"))["redisKeys"];
  auth: typeof import("../app/syncAuth");
};
let adapter: Adapter;
let db: RespConn;
let r: Routes;

// Direct Redis access for setup and checks, bypassing the app.
const redis = async (...args: (string | number)[]) => plain(await db.send(...args));
const hget = (map: string, appid: number) => redis("HGET", r.keys.syncMap(ID, map as never), appid);

const post = (ops: object[], token = A) =>
  r.sync.POST(
    new NextRequest("http://localhost/api/sync", {
      method: "POST",
      headers: { "content-type": "application/json", "x-sync-token": token },
      body: JSON.stringify({ steamId: ID, ops }),
    }),
  );
const send = async (...ops: object[]) => {
  const res = await post(ops);
  return { status: res.status, ...(await res.json()) };
};
const get = async () =>
  (await r.sync.GET(new NextRequest(`http://localhost/api/sync?steamid=${ID}`))).json();
const st = (o: object) => ({ map: "statusMap", appid: 1, ...o });
// How many EVALs of the sync CAS script went out since `from` (an index into adapter.log).
const casCalls = (from: number) =>
  adapter.log
    .slice(from)
    .flatMap((l) => l.commands)
    .filter((c) => c[0].toLowerCase() === "eval" && c[1].includes("HGET")).length;

describe.skipIf(!PORT)("real Redis (local container)", () => {
  beforeAll(async () => {
    adapter = await startAdapter(PORT);
    db = await RespConn.open(PORT);
    process.env.UPSTASH_REDIS_REST_URL = adapter.url;
    process.env.UPSTASH_REDIS_REST_TOKEN = "local-test";
    delete process.env.VERCEL_ENV;
    r = {
      sync: await import("../app/api/sync/route"),
      poll: await import("../app/api/poll/route"),
      vote: await import("../app/api/poll/[pollId]/route"),
      util: await import("../app/serverUtil"),
      keys: (await import("../app/redisKeys")).redisKeys,
      auth: await import("../app/syncAuth"),
    };
  });
  afterAll(async () => {
    db?.close();
    await adapter?.close();
  });
  beforeEach(async () => {
    await redis("FLUSHDB");
    adapter.before.length = 0;
  });

  describe("sync compare-and-set (CAS_SCRIPT)", () => {
    beforeEach(async () => {
      expect((await send(st({ op: "set", value: "playing", had: false }))).conflicts).toEqual([]);
    });

    it("adds, modifies and deletes, storing the exact JSON text", async () => {
      expect(await hget("statusMap", 1)).toBe('"playing"');
      expect(
        (await send(st({ op: "set", value: "completed", had: true, prev: "playing" }))).conflicts,
      ).toEqual([]);
      expect(await hget("statusMap", 1)).toBe('"completed"');
      expect((await send(st({ op: "del", had: true, prev: "completed" }))).conflicts).toEqual([]);
      expect(await hget("statusMap", 1)).toBeNull();
    });

    it("refuses a stale base and leaves the value alone", async () => {
      const res = await send(st({ op: "set", value: "dropped", had: true, prev: "completed" }));
      expect(res.conflicts).toEqual(["statusMap:1"]);
      expect(await hget("statusMap", 1)).toBe('"playing"');
      const add = await send(st({ op: "set", value: "dropped", had: false }));
      expect(add.conflicts).toEqual(["statusMap:1"]);
    });

    it("deleting what isn't there, and resending what was applied, write nothing", async () => {
      const from = adapter.log.length;
      expect((await send(st({ appid: 9, op: "del", had: false }))).conflicts).toEqual([]);
      expect((await send(st({ op: "set", value: "playing", had: false }))).conflicts).toEqual([]);
      expect(casCalls(from)).toBe(0);
    });

    it("a batch resent after its answer was lost counts as applied", async () => {
      const batch = [
        st({ op: "set", value: "completed", had: true, prev: "playing" }),
        st({ appid: 2, op: "set", value: "dropped", had: false }),
        { map: "starMap", appid: 1, op: "set", value: 4.5, had: false },
      ];
      expect((await send(...batch)).conflicts).toEqual([]);
      const from = adapter.log.length;
      expect((await send(...batch)).conflicts).toEqual([]);
      expect(casCalls(from)).toBe(0);
      expect((await get()).statusMap).toEqual({ 1: "completed", 2: "dropped" });
    });

    it("applies the good ops of a mixed batch and refuses only the stale one", async () => {
      const res = await send(
        st({ op: "set", value: "dropped", had: true, prev: "completed" }),
        st({ appid: 2, op: "set", value: "playing", had: false }),
        { map: "ratingMap", appid: 3, op: "set", value: "like", had: false },
      );
      expect(res.conflicts).toEqual(["statusMap:1"]);
      const d = await get();
      expect(d.statusMap).toEqual({ 1: "playing", 2: "playing" });
      expect(d.ratingMap).toEqual({ 3: "like" });
    });

    it("a manual game's maps go in together or not at all", async () => {
      const game = { appid: -4, name: "Manual", headerImage: null, genres: ["액션", "RPG"] };
      const group = (grp: number, platformBase: object) => [
        { map: "manualGames", appid: -4, op: "set", value: game, had: false, grp },
        { map: "manualPlatform", appid: -4, op: "set", value: "epic", grp, ...platformBase },
      ];
      await send({ map: "manualPlatform", appid: -4, op: "set", value: "gog", had: false });
      const refused = await send(...group(1, { had: false }));
      expect(refused.conflicts.sort()).toEqual(["manualGames:-4", "manualPlatform:-4"]);
      expect(await hget("manualGames", -4)).toBeNull();
      const ok = await send(...group(2, { had: true, prev: "gog" }));
      expect(ok.conflicts).toEqual([]);
      expect((await get()).manualGames).toEqual({ [-4]: game });
    });

    it("tells null from absent, and the text 'null' from a missing field", async () => {
      const ach = { map: "achievementMap", appid: 7 };
      const info = { achieved: 1, total: 2, percent: 50 };
      await send({ ...ach, op: "set", value: null, had: false });
      expect(await hget("achievementMap", 7)).toBe("null");
      const raw = r.util.getRawRedis()!;
      expect(await raw.hget(r.keys.syncMap(ID, "achievementMap"), "7")).toBe("null");
      expect(await raw.hget(r.keys.syncMap(ID, "achievementMap"), "8")).toBeNull();
      expect((await send({ ...ach, op: "set", value: info, had: false })).conflicts).toEqual([
        "achievementMap:7",
      ]);
      expect(
        (await send({ ...ach, op: "set", value: info, had: true, prev: null })).conflicts,
      ).toEqual([]);
      await send({ ...ach, op: "del", had: true, prev: info });
      expect(
        (await send({ ...ach, op: "set", value: info, had: true, prev: null })).conflicts,
      ).toEqual(["achievementMap:7"]);
      expect((await get()).achievementMap).toEqual({});
    });

    it("compares numbers, strings, objects and arrays by value; key order doesn't matter, array order does", async () => {
      await send({ map: "starMap", appid: 5, op: "set", value: 3.5, had: false });
      expect(
        (await send({ map: "starMap", appid: 5, op: "set", value: 4, had: true, prev: 3.5 }))
          .conflicts,
      ).toEqual([]);
      expect(
        (await send({ map: "starMap", appid: 5, op: "set", value: 5, had: true, prev: "4" }))
          .conflicts,
      ).toEqual(["starMap:5"]);
      const game = {
        appid: -6,
        name: "X",
        headerImage: null,
        tags: ["a", "b"],
        meta: { y: 1, x: [2] },
      };
      await send({ map: "manualGames", appid: -6, op: "set", value: game, had: false });
      const reordered = {
        meta: { x: [2], y: 1 },
        tags: ["a", "b"],
        headerImage: null,
        name: "X",
        appid: -6,
      };
      const renamed = { ...game, name: "Y" };
      expect(
        (
          await send({
            map: "manualGames",
            appid: -6,
            op: "set",
            value: renamed,
            had: true,
            prev: reordered,
          })
        ).conflicts,
      ).toEqual([]);
      const swapped = { ...renamed, tags: ["b", "a"] };
      expect(
        (
          await send({
            map: "manualGames",
            appid: -6,
            op: "set",
            value: game,
            had: true,
            prev: swapped,
          })
        ).conflicts,
      ).toEqual(["manualGames:-6"]);
    });

    it("keeps Korean, emoji and special characters intact through the script", async () => {
      const name = '한글 이름 🎮 "따옴표" \\ 역슬래시\n줄바꿈 \u0000 끝';
      const game = { appid: -7, name, headerImage: null };
      await send({ map: "manualGames", appid: -7, op: "set", value: game, had: false });
      expect(await hget("manualGames", -7)).toBe(JSON.stringify(game));
      expect((await get()).manualGames[-7].name).toBe(name);
      const next = { ...game, name: name + "!" };
      expect(
        (
          await send({
            map: "manualGames",
            appid: -7,
            op: "set",
            value: next,
            had: true,
            prev: game,
          })
        ).conflicts,
      ).toEqual([]);
      expect((await get()).manualGames[-7].name).toBe(name + "!");
    });

    it("re-reads and decides again when the value changes between the read and the script", async () => {
      adapter.before.push({
        match: "HGET', KEYS[tonumber",
        run: async () =>
          void (await redis("HSET", r.keys.syncMap(ID, "statusMap"), "1", '"dropped"')),
      });
      const from = adapter.log.length;
      const res = await send(st({ op: "set", value: "completed", had: true, prev: "playing" }));
      expect(casCalls(from)).toBe(1); // refused by the script; the re-read then sees a conflict
      expect(res.conflicts).toEqual(["statusMap:1"]);
      expect(await hget("statusMap", 1)).toBe('"dropped"');
    });

    it("gives up after 5 lost races with 503, writing nothing", async () => {
      const key = r.keys.syncMap(ID, "manualGames");
      await send({
        map: "manualGames",
        appid: -8,
        op: "set",
        value: { appid: -8, name: "N" },
        had: false,
      });
      // Same value, different text each time: every read still matches the base, every script fails.
      const texts = ['{"name":"N","appid":-8}', '{"appid":-8,"name":"N"}'];
      for (let i = 0; i < 5; i++)
        adapter.before.push({
          match: "HGET', KEYS[tonumber",
          run: async () => void (await redis("HSET", key, "-8", texts[i % 2])),
        });
      const from = adapter.log.length;
      const res = await send({
        map: "manualGames",
        appid: -8,
        op: "set",
        value: { appid: -8, name: "M" },
        had: true,
        prev: { appid: -8, name: "N" },
      });
      expect(res.status).toBe(503);
      expect(casCalls(from)).toBe(5);
      expect(JSON.parse(String(await redis("HGET", key, "-8"))).name).toBe("N");
    });

    it("200 ops in one request (the maximum) go through one read and one script", async () => {
      const ops = Array.from({ length: 200 }, (_, i) => ({
        map: "starMap",
        appid: 1000 + i,
        op: "set",
        value: (i % 10) / 2 + 0.5,
        had: false,
      }));
      const from = adapter.log.length;
      const res = await send(...ops);
      expect(res.conflicts).toEqual([]);
      expect(Object.keys((await get()).starMap)).toHaveLength(200);
      const sent = adapter.log.slice(from);
      const reads = sent.filter(
        (l) => l.path === "/multi-exec" && l.commands[0][0].toLowerCase() === "hget",
      );
      expect(reads).toHaveLength(1);
      expect(reads[0].commands).toHaveLength(200);
      expect(casCalls(from)).toBe(1);
      // the same 200 again: all duplicates, no script
      const again = adapter.log.length;
      expect((await send(...ops)).conflicts).toEqual([]);
      expect(casCalls(again)).toBe(0);
    });

    it("ops without a base (older clients) are still written as before", async () => {
      const from = adapter.log.length;
      expect((await send(st({ op: "set", value: "dropped" }))).conflicts).toEqual([]);
      expect(casCalls(from)).toBe(0);
      expect(await hget("statusMap", 1)).toBe('"dropped"');
    });
  });

  describe("sync CAS under concurrency", () => {
    it("of many clients editing one entry from the same base, exactly one wins (x10 rounds)", async () => {
      const game = (name: string) => ({ appid: -9, name, headerImage: null });
      const mg = (o: object) => ({ map: "manualGames", appid: -9, ...o });
      await send(mg({ op: "set", value: game("v-start"), had: false }));
      for (let round = 0; round < 10; round++) {
        const base = game(round === 0 ? "v-start" : `v${round - 1}`);
        const results = await Promise.all(
          Array.from({ length: 12 }, (_, i) =>
            send(mg({ op: "set", value: game(`r${round}-c${i}`), had: true, prev: base })),
          ),
        );
        const winners = results.filter((x) => x.status === 200 && x.conflicts.length === 0);
        const losers = results.filter((x) => x.status === 200 && x.conflicts.length === 1);
        const busy = results.filter((x) => x.status === 503);
        expect(winners.length).toBe(1);
        expect(winners.length + losers.length + busy.length).toBe(12);
        // the stored value is the winner's, then the next round starts from a known value
        const winner = results.indexOf(winners[0]);
        expect(JSON.parse(String(await hget("manualGames", -9))).name).toBe(`r${round}-c${winner}`);
        await redis(
          "HSET",
          r.keys.syncMap(ID, "manualGames"),
          "-9",
          JSON.stringify(game(`v${round}`)),
        );
      }
    }, 30_000); // many parallel requests, each a new connection through the stand-in

    it("concurrent edits of different entries all land", async () => {
      await send(st({ appid: 999, op: "set", value: "playing", had: false })); // claim the record
      const results = await Promise.all(
        Array.from({ length: 40 }, (_, i) =>
          send({ map: "starMap", appid: i + 1, op: "set", value: 3, had: false }),
        ),
      );
      const busy = results.filter((x) => x.status === 503).length;
      expect(results.every((x) => x.status === 200 || x.status === 503)).toBe(true);
      expect(Object.keys((await get()).starMap)).toHaveLength(40 - busy);
    }, 30_000); // many parallel requests, each a new connection through the stand-in
  });

  // Each auth decision and the change it leads to run as one script (app/syncAuth.ts). These are
  // the races the earlier step-by-step version lost; run against it, each of them fails.
  // Rounds of parallel requests through the stand-in: slow on a busy machine.
  describe("sync auth under concurrency", { timeout: 30_000 }, () => {
    const DAY = 24 * 60 * 60 * 1000;
    const tok = (n: number) => n.toString(16).padStart(64, "0");
    const write = (token: string) =>
      post([st({ op: "set", value: "playing" })], token).then((res) => res.status);
    const status = async (token: string) => r.auth.linkStatus(r.util.getRedis()!, ID, token);
    const verify = (token: string) =>
      r.auth.linkVerified(r.util.getRedis()!, ID, r.auth.hashToken(token), Date.now());
    const members = async () => (await redis("ZRANGE", r.keys.authTokens(ID), 0, -1)) as string[];
    const m = (token: string) => `h:${r.auth.hashToken(token)}`;
    // A claim last used `days` ago, as the token set holds it.
    const claimedAgo = (token: string, days: number) =>
      redis("ZADD", r.keys.authTokens(ID), Date.now() - days * DAY, m(token));

    it("two browsers creating the record at once: exactly one claims it (x10 rounds)", async () => {
      for (let round = 0; round < 10; round++) {
        await redis("FLUSHDB");
        const [a, b] = [tok(2 * round + 1), tok(2 * round + 2)];
        const codes = await Promise.all([write(a), write(b)]);
        expect([...codes].sort()).toEqual([200, 403]);
        const winner = codes[0] === 200 ? a : b;
        expect(await members()).toEqual([m(winner)]);
        expect((await status(winner)).linked).toBe(true);
        expect((await status(winner === a ? b : a)).linked).toBe(false);
      }
    });

    it("two browsers taking over an abandoned record at once: one wins, the other and the old token are out (x10)", async () => {
      for (let round = 0; round < 10; round++) {
        await redis("FLUSHDB");
        const old = tok(100 + round);
        await claimedAgo(old, 91);
        const [b, c] = [tok(200 + round), tok(300 + round)];
        const codes = await Promise.all([write(b), write(c)]);
        expect(codes.sort()).toEqual([200, 403]);
        expect(await members()).toHaveLength(1);
        expect((await status(old)).linked).toBe(false);
        expect([(await status(b)).linked, (await status(c)).linked].sort()).toEqual([false, true]);
      }
    });

    it("the owner saving while someone takes over: never both, and whoever won is the only token (x10)", async () => {
      for (let round = 0; round < 10; round++) {
        await redis("FLUSHDB");
        const [owner, other] = [tok(400 + round), tok(500 + round)];
        await claimedAgo(owner, 91);
        const [o, x] = await Promise.all([write(owner), write(other)]);
        expect([o, x].sort()).toEqual([200, 403]);
        expect(await members()).toEqual([m(o === 200 ? owner : other)]);
        // a write that was let through is still authorized right after it
        expect((await status(o === 200 ? owner : other)).linked).toBe(true);
      }
    });

    it("a Steam sign-in during a takeover: the signed-in browser always stays, the taker never does (x10)", async () => {
      for (let round = 0; round < 10; round++) {
        await redis("FLUSHDB");
        const [old, signedIn, taker] = [tok(600 + round), tok(700 + round), tok(800 + round)];
        await claimedAgo(old, 91);
        await Promise.all([verify(signedIn), write(taker)]);
        expect(await status(signedIn)).toEqual({ linked: true, verified: true });
        expect((await status(taker)).linked).toBe(false);
        expect((await status(old)).linked).toBe(false);
        expect(await members()).toEqual([m(signedIn)]);
      }
    });

    it("a legacy claim being migrated while a takeover replaces it: the old claim isn't brought back (x10)", async () => {
      for (let round = 0; round < 10; round++) {
        await redis("FLUSHDB");
        const [legacy, taker] = [tok(900 + round), tok(1000 + round)];
        // the old single-key claim, as the old code stored it, unused for 91 days
        await r.util.getRedis()!.set(r.keys.authLegacy(ID), {
          hash: r.auth.hashToken(legacy),
          updatedAt: Date.now() - 91 * DAY,
        });
        const [code] = await Promise.all([
          write(taker),
          ...Array.from({ length: 4 }, () => get()),
          ...Array.from({ length: 4 }, () => status(tok(1))),
        ]);
        expect(code).toBe(200);
        expect(await members()).toEqual([m(taker)]);
        expect((await status(legacy)).linked).toBe(false);
        // the legacy key itself is only ever read
        expect(JSON.parse(String(await redis("GET", r.keys.authLegacy(ID)))).hash).toBe(
          r.auth.hashToken(legacy),
        );
      }
    });

    it("a fresh legacy claim migrates once and keeps its owner, even with a new browser writing at once", async () => {
      const [legacy, other] = [tok(1100), tok(1101)];
      await r.util.getRedis()!.set(r.keys.authLegacy(ID), {
        hash: r.auth.hashToken(legacy),
        updatedAt: Date.now() - DAY,
      });
      const codes = await Promise.all([write(other), write(legacy), write(other)]);
      expect(codes).toEqual([403, 200, 403]);
      expect(await members()).toEqual([m(legacy)]);
    });

    it("keeps at most 10 tokens, newest first, with their verified state - also when 12 sign in at once", async () => {
      const tokens = Array.from({ length: 12 }, (_, i) => tok(1200 + i));
      for (const [i, t] of tokens.entries())
        await r.auth.linkVerified(r.util.getRedis()!, ID, r.auth.hashToken(t), 1_000 + i);
      expect(await members()).toEqual(tokens.slice(2).map(m));
      for (const t of tokens.slice(2))
        expect(await status(t)).toEqual({ linked: true, verified: true });
      // dropped tokens stay in the verified set but are no longer authorized, so not shown as verified
      for (const t of tokens.slice(0, 2))
        expect(await status(t)).toEqual({ linked: false, verified: false });
      expect(Number(await redis("SCARD", r.keys.authVerified(ID)))).toBe(12);

      await redis("FLUSHDB");
      await Promise.all(tokens.map((t) => verify(t)));
      expect(await members()).toHaveLength(10);
      for (const x of await members()) expect(tokens.map(m)).toContain(x);
      // a code-linked or claiming write never counts as verified
      await redis("FLUSHDB");
      expect(await write(tokens[0])).toBe(200);
      expect(await status(tokens[0])).toEqual({ linked: true, verified: false });
      expect(await status("")).toEqual({ linked: false, verified: false });
    });
  });

  describe("other scripts", () => {
    it("rate limit (INCR_IN_WINDOW): counts in one window, and repairs a key left without a TTL", async () => {
      const client = r.util.getRedis()!;
      const key = r.keys.steamLoginRate("203.0.113.9");
      expect(await r.util.incrInWindow(client, key, 600)).toBe(1);
      expect(await r.util.incrInWindow(client, key, 600)).toBe(2);
      const ttl = Number(await redis("TTL", key));
      expect(ttl).toBeGreaterThan(590);
      await redis("SET", key, "7"); // what the old two-call version could leave: no expiry
      expect(Number(await redis("TTL", key))).toBe(-1);
      expect(await r.util.incrInWindow(client, key, 600)).toBe(8);
      expect(Number(await redis("TTL", key))).toBeGreaterThan(590);
      const counts = await Promise.all(
        Array.from({ length: 20 }, () => r.util.incrInWindow(client, key, 600)),
      );
      expect(new Set(counts).size).toBe(20);
      expect(Math.max(...counts)).toBe(28);
    });

    it("legacy record migration (SEED_SCRIPT): seeds once, keeps null and arrays, drops tombstoned games", async () => {
      const legacy = {
        statusMap: { 1: "playing" },
        achievementMap: { 7: null },
        manualGames: {
          [-1]: { appid: -1, name: "남김", headerImage: null },
          [-2]: { appid: -2, name: "삭제됨" },
        },
        manualPlatform: { [-1]: "epic", [-2]: "gog" },
        manualRemovedIds: [-2],
      };
      await r.util.getRedis()!.set(r.keys.syncLegacy(ID), legacy);
      const from = adapter.log.length;
      const reads = await Promise.all(Array.from({ length: 8 }, () => get()));
      // every hash the seed writes is declared in KEYS: marker first, then one per map, once each
      const seeds = adapter.log
        .slice(from)
        .flatMap((e) => e.commands)
        .filter((c) => c[0].toLowerCase() === "eval" && c[1].includes("EXISTS"));
      expect(seeds.length).toBeGreaterThan(0);
      for (const c of seeds)
        expect(c.slice(3, 3 + Number(c[2]))).toEqual([
          r.keys.syncMeta(ID),
          r.keys.syncMap(ID, "statusMap"),
          r.keys.syncMap(ID, "achievementMap"),
          r.keys.syncMap(ID, "manualPlatform"),
          r.keys.syncMap(ID, "manualGames"),
        ]);
      for (const d of reads) {
        expect(d.statusMap).toEqual({ 1: "playing" });
        expect(d.achievementMap).toEqual({ 7: null });
        expect(Object.keys(d.manualGames)).toEqual(["-1"]);
        expect(d.manualPlatform).toEqual({ [-1]: "epic" });
      }
      expect(await hget("achievementMap", 7)).toBe("null");
      expect(Number(await redis("TTL", r.keys.syncLegacy(ID)))).toBeGreaterThan(0);
      // a write after seeding isn't undone by a late seeder
      await send(st({ op: "set", value: "completed", had: true, prev: "playing" }));
      await get();
      expect((await get()).statusMap).toEqual({ 1: "completed" });
    });

    it("poll votes (vote CAS): 30 concurrent votes are all counted, nulls survive", async () => {
      const created = await r.poll.POST(
        new NextRequest("http://localhost/api/poll", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            candidates: [
              { appid: 1, name: "한글 게임", headerImage: null, price: "" },
              { appid: 2, name: 'Quote "2"', headerImage: "https://x/2.jpg", price: "??1,000" },
            ],
          }),
        }),
      );
      const { pollId } = await created.json();
      const vote = (appid: number) =>
        r.vote.POST(
          new NextRequest(`http://localhost/api/poll/${pollId}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ appid }),
          }),
          { params: Promise.resolve({ pollId }) },
        );
      const results = await Promise.all(Array.from({ length: 30 }, (_, i) => vote((i % 2) + 1)));
      expect(results.every((x) => x.status === 200)).toBe(true);
      const stored = JSON.parse(String(await redis("GET", r.keys.poll(pollId))));
      expect(stored.votes).toEqual({ 1: 15, 2: 15 });
      expect(stored.candidates[0]).toMatchObject({
        name: "한글 게임",
        headerImage: null,
        price: "",
      });
      expect(Number(await redis("TTL", r.keys.poll(pollId)))).toBeGreaterThan(29 * 24 * 3600);
    });
  });
  describe("private achievement mark (PRIVATE_SCRIPT, guarded writes)", () => {
    const today = Math.floor(Date.now() / 86_400_000);
    const v = (achieved: number) => ({
      achieved,
      total: 2,
      percent: achieved * 50,
      checkedOn: today,
    });
    const ach = (appid: number, value: unknown = v(1), base = {}) => ({
      map: "achievementMap",
      appid,
      op: "set",
      value,
      ...base,
    });
    let steam: Record<number, number> = {};
    const ask = async (...appids: number[]) => {
      const realFetch = globalThis.fetch;
      process.env.STEAM_API_KEY = "test-key";
      globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
        const u = new URL(String(url));
        if (u.hostname !== "api.steampowered.com") return realFetch(url, init);
        const status = steam[Number(u.searchParams.get("appid"))] ?? 500;
        const body =
          status === 403
            ? { playerstats: { error: "Profile is not public", success: false } }
            : { playerstats: { success: true, achievements: [{ achieved: 1 }, { achieved: 0 }] } };
        return new Response(JSON.stringify(body), { status });
      }) as typeof fetch;
      try {
        const route = await import("../app/api/achievements/route");
        return await (
          await route.GET(
            new NextRequest(
              `http://localhost/api/achievements?steamid=${ID}&appids=${appids.join(",")}`,
            ),
          )
        ).json();
      } finally {
        globalThis.fetch = realFetch;
      }
    };
    const mark = () => r.keys.achievementPrivate(ID);

    it("deletes and marks in one script; GET and both write paths keep the game out", async () => {
      expect((await send(ach(1), ach(2), st({ op: "set", value: "playing" }))).status).toBe(200);
      steam = { 1: 403, 2: 200 };
      const from = adapter.log.length;
      await ask(1, 2);
      const sent = adapter.log.slice(from).flatMap((l) => l.commands);
      expect(sent.map((c) => c[0].toUpperCase())).toEqual(["EVAL"]);
      expect(await hget("achievementMap", 1)).toBeNull();
      expect(await redis("HKEYS", mark())).toEqual(["1"]);
      // Base-less (today's achievement ops, older clients) and checked (mixed) paths.
      await send(ach(1), ach(3, null));
      await send(
        ach(1, v(2), { had: false }),
        st({ appid: 5, op: "set", value: "dropped", had: false }),
      );
      expect(await hget("achievementMap", 1)).toBeNull();
      expect(await hget("achievementMap", 3)).toBe("null");
      const d = await get();
      expect(Object.keys(d.achievementMap).sort()).toEqual(["2", "3"]);
      expect(d.statusMap).toEqual({ 1: "playing", 5: "dropped" });
    });

    it("only a later public answer lifts it; Steam trouble doesn't", async () => {
      steam = { 1: 403 };
      await ask(1);
      for (const status of [429, 500, 401]) {
        steam = { 1: status };
        await ask(1);
        expect(await redis("HKEYS", mark())).toEqual(["1"]);
      }
      await redis("HSET", mark(), "1", String(Date.now() + 60_000)); // a newer private answer
      steam = { 1: 200 };
      await ask(1);
      expect(await redis("HKEYS", mark())).toEqual(["1"]);
      await redis("HSET", mark(), "1", String(Date.now() - 1000));
      await ask(1);
      expect(await redis("HKEYS", mark())).toEqual([]);
      expect((await send(ach(1))).status).toBe(200);
      expect(Object.keys((await get()).achievementMap)).toEqual(["1"]);
    });

    it("a mark landing between a checked write's read and its write stops just that entry", async () => {
      adapter.before.push({
        match: "keep",
        run: async () => {
          await redis("HSET", mark(), "1", String(Date.now()));
        },
      });
      const res = await send(
        ach(1, v(1), { had: false }),
        st({ appid: 7, op: "set", value: "playing", had: false }),
      );
      expect(res.status).toBe(200);
      expect(await hget("achievementMap", 1)).toBeNull();
      expect(await hget("statusMap", 7)).toBe('"playing"');
    });

    it("many writes racing a private answer never leave the value behind", async () => {
      await send(ach(1));
      steam = { 1: 403 };
      await Promise.all([
        ask(1),
        ...Array.from({ length: 10 }, (_, i) =>
          send(ach(1, v(i % 3), i % 2 ? { had: false } : {})),
        ),
      ]);
      // Whatever order they landed in: once the mark is set, no later write got through, and the
      // mark's own step deleted whatever was there before it.
      expect(await redis("HKEYS", mark())).toEqual(["1"]);
      await send(ach(1));
      expect(await hget("achievementMap", 1)).toBeNull();
    });
  });
});
