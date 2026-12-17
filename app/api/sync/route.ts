import { NextRequest, NextResponse } from "next/server";
import type { Redis } from "@upstash/redis";
import { envBlocked, getRawRedis, getRedis } from "../../serverUtil";
import { isSteamId64 } from "../../constants";
import {
  SYNC_MAPS,
  decideOps,
  emptyMaps,
  entryKey,
  parseOp,
  parseOps,
  type EntryState,
  type SyncMapName,
  type SyncMaps,
  type SyncOp,
} from "../../syncOps";
import { TOKEN_RE, authorizeWrite, hashToken, linkStatus } from "../../syncAuth";
import { redisKeys } from "../../redisKeys";
import { dayNumber, servableAchievements } from "../../achievements";

// Cross-device sync for the data that can't be re-fetched from Steam - play status, like/dislike,
// stars, achievement % and manually-added games. Wishlist/library game lists stay localStorage-only
// since they're just a re-fetchable mirror of Steam's own data. Not configuring the env vars is a
// valid state (personal single-device use) - both handlers report that back instead of erroring,
// so the app keeps working on localStorage alone.

// Storage: one Redis hash per map (field = appid, value = the entry as JSON text), written with
// per-entry HSET/HDEL - see app/syncOps.ts for why writes are ops instead of whole maps. Values are
// opaque JSON strings on purpose, so nothing on the server re-encodes them (an empty array stays
// an array). `sync2:{id}` marks that the record exists.
const metaKey = redisKeys.syncMeta;
const mapKey = redisKeys.syncMap;
// The whole-record JSON this route stored before per-entry ops. Read once, on the record's first
// access, to seed the hashes, then left to expire.
const legacyKey = redisKeys.syncLegacy;
type LegacyData = Partial<Record<SyncMapName, Record<string, unknown>>> & {
  manualRemovedIds?: number[];
};
const LEGACY_TTL_SECONDS = 90 * 24 * 60 * 60;

// Write protection without accounts: the first browser to save a record claims it with a random
// secret token; later writes must come from an authorized token. Reads stay open - the synced data
// is play status and ratings, nothing sensitive - but GET tells a caller whether it may write.
// Another browser gets authorized by entering the first one's code, or by signing in through Steam
// (app/api/auth/steam). See app/syncAuth.ts.

// Seeds the hashes and sets the marker in one atomic step, or does nothing if the marker already
// exists. Values arrive already JSON-encoded from JS and are written as-is - no cjson round-trip,
// which drops null fields on Upstash. KEYS: the marker, then every hash it writes (declared, as
// Redis and Upstash expect of a script's keys). ARGV: marker value, then (index into KEYS, field,
// value) triples.
const SEED_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
for i = 2, #ARGV, 3 do redis.call('HSET', KEYS[tonumber(ARGV[i])], ARGV[i + 1], ARGV[i + 2]) end
redis.call('SET', KEYS[1], ARGV[1])
return 1
`;

// Returns whether the record exists, creating it (create=true) or seeding it from the legacy
// record. Seeding and the marker go in one script, so no op from another request can land between
// them (and be overwritten by a slower seeder), and a seed that fails leaves no marker behind -
// the next access simply tries again.
async function ensureRecord(client: Redis, steamId: string, create: boolean): Promise<boolean> {
  if (await client.exists(metaKey(steamId))) return true;
  const legacy = await client.get<LegacyData>(legacyKey(steamId));
  if (!legacy && !create) return false;
  const keys = [metaKey(steamId)];
  const args = [JSON.stringify({ createdAt: Date.now() })];
  if (legacy) {
    // The legacy record's tombstones hid deleted manual games that a stale whole-map write had put
    // back - drop those entries for good instead of carrying the tombstone list forward. Entries
    // the current format wouldn't accept (e.g. a status value since retired) are left behind too.
    const removed = new Set((legacy.manualRemovedIds ?? []).map(String));
    for (const map of SYNC_MAPS)
      for (const [id, value] of Object.entries(legacy[map] ?? {})) {
        if (map.startsWith("manual") && removed.has(id)) continue;
        if (!parseOp({ map, appid: Number(id), op: "set", value })) continue;
        const key = mapKey(steamId, map);
        if (!keys.includes(key)) keys.push(key);
        args.push(String(keys.indexOf(key) + 1), id, JSON.stringify(value));
      }
  }
  await client.eval(SEED_SCRIPT, keys, args);
  if (legacy) await client.expire(legacyKey(steamId), LEGACY_TTL_SECONDS);
  return true;
}

// Upstash JSON-parses hash values on read by default; parse here too in case that's turned off.
function decode(v: unknown): unknown {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

// The checked write: every touched field must still hold exactly the text this request read
// (or still be absent), else nothing is written and the request reads and decides again. The
// hashes it touches (one per map, at most seven) are declared in KEYS, as Redis and Upstash expect
// of a script's keys. ARGV comes in sixes: the hash's index in KEYS, field, "1"/"0" (was present),
// the text read, then "set"/"del"/"keep" and the new text. Values arrive JSON-encoded from JS and
// are written as-is (see SEED_SCRIPT).
const CAS_SCRIPT = `
for i = 1, #ARGV, 6 do
  local cur = redis.call('HGET', KEYS[tonumber(ARGV[i])], ARGV[i + 1])
  if ARGV[i + 2] == '1' then
    if cur ~= ARGV[i + 3] then return 0 end
  elseif cur then return 0 end
end
for i = 1, #ARGV, 6 do
  local key = KEYS[tonumber(ARGV[i])]
  if ARGV[i + 4] == 'set' then redis.call('HSET', key, ARGV[i + 1], ARGV[i + 5])
  elseif ARGV[i + 4] == 'del' then redis.call('HDEL', key, ARGV[i + 1]) end
end
return 1
`;
const CAS_ATTEMPTS = 5;

// Achievement values for a game Steam last answered as private (see the private mark in
// app/api/achievements/route.ts) are neither served nor written. A write that names one is skipped
// on its own - it counts as done for the client, and every other op of the request still applies.
const privKey = redisKeys.achievementPrivate;
const isAchievementSet = (o: SyncOp) => o.map === "achievementMap" && o.op === "set";

// Ops without a base (older clients, and achievement results), in request order, with achievement
// writes checked against the private mark in the same step. KEYS: the hashes, then the mark.
// ARGV comes in fours: the hash's index in KEYS, field, "set"/"aset"/"del", the new text.
const GUARDED_WRITE_SCRIPT = `
local mark = KEYS[#KEYS]
for i = 1, #ARGV, 4 do
  local key = KEYS[tonumber(ARGV[i])]
  local op = ARGV[i + 2]
  if op == 'del' then redis.call('HDEL', key, ARGV[i + 1])
  elseif op == 'set' or redis.call('HEXISTS', mark, ARGV[i + 1]) == 0 then
    redis.call('HSET', key, ARGV[i + 1], ARGV[i + 3])
  end
end
return 1
`;

// Applies ops that carry a base (see decideOps in app/syncOps.ts): read the touched fields as
// stored text, decide in JS, then write only if none of them changed in between. Returns the
// conflicted entries, or null if other writers kept winning the race (the client retries later).
async function applyChecked(raw: Redis, steamId: string, ops: SyncOp[]): Promise<string[] | null> {
  const touched = [...new Map(ops.map((o) => [entryKey(o), o])).values()];
  const guarded = [...new Set(ops.filter(isAchievementSet).map((o) => String(o.appid)))];
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    const tx = raw.multi();
    for (const o of touched) tx.hget(mapKey(steamId, o.map), String(o.appid));
    for (const id of guarded) tx.hget(privKey(steamId), id);
    const texts = (await tx.exec()) as (string | null)[];
    const read = new Map(touched.map((o, i) => [entryKey(o), texts[i]]));
    const marked = new Set(guarded.filter((_, i) => texts[touched.length + i] != null));
    const live = ops.filter((o) => !(isAchievementSet(o) && marked.has(String(o.appid))));
    const { outcomes, writes } = decideOps((map, appid): EntryState => {
      const t = read.get(`${map}:${appid}`);
      return t == null ? { has: false } : { has: true, value: decode(t) };
    }, live);
    const conflicts = live.filter((_, i) => outcomes[i] === "conflict").map(entryKey);
    if (!writes.size) return conflicts;
    const keys = [...new Set(touched.map((o) => mapKey(steamId, o.map)))];
    // An achievement write goes ahead only if its game is still unmarked when it lands.
    const unmarked = guarded.filter((id) => !marked.has(id));
    if (unmarked.length) keys.push(privKey(steamId));
    const markArgs = unmarked.flatMap((id) => [String(keys.length), id, "0", "", "keep", ""]);
    const args = touched.flatMap((o) => {
      const t = read.get(entryKey(o));
      const w = writes.get(entryKey(o));
      return [
        String(keys.indexOf(mapKey(steamId, o.map)) + 1),
        String(o.appid),
        t == null ? "0" : "1",
        t ?? "",
        !w ? "keep" : w.state.has ? "set" : "del",
        w?.state.has ? JSON.stringify(w.state.value) : "",
      ];
    });
    if (Number(await raw.eval(CAS_SCRIPT, keys, [...args, ...markArgs])) === 1) return conflicts;
  }
  return null;
}

async function readMaps(client: Redis, steamId: string): Promise<SyncMaps> {
  const tx = client.multi();
  for (const map of SYNC_MAPS) tx.hgetall(mapKey(steamId, map));
  tx.hkeys(privKey(steamId));
  const rows = (await tx.exec()) as unknown[];
  const maps = emptyMaps();
  SYNC_MAPS.forEach((map, i) => {
    const row = (rows[i] ?? {}) as Record<string, unknown>;
    for (const [id, v] of Object.entries(row)) maps[map][Number(id)] = decode(v);
  });
  // A marked game's value should already be gone (deleted with the mark); never served regardless.
  for (const id of (rows[SYNC_MAPS.length] as string[] | null) ?? [])
    delete maps.achievementMap[Number(id)];
  return maps;
}

export async function GET(request: NextRequest) {
  const steamId = request.nextUrl.searchParams.get("steamid");
  if (!isSteamId64(steamId))
    return NextResponse.json({ error: "steamid가 필요합니다." }, { status: 400 });
  const blocked = envBlocked(request);
  if (blocked) return blocked;
  const client = getRedis();
  if (!client) return NextResponse.json({ configured: false });
  const exists = await ensureRecord(client, steamId, false);
  const maps = exists ? await readMaps(client, steamId) : emptyMaps();
  // Readable by anyone with the id: only achievement results Steam recently confirmed public.
  maps.achievementMap = servableAchievements(maps.achievementMap, dayNumber(Date.now()));
  // linked: true = this caller's token owns the record, false = someone else's does, null = not
  // claimed yet (the first write will claim it). verified, only for a caller whose token may write:
  // that token was authorized by a Steam sign-in (see linkStatus).
  const status = await linkStatus(client, steamId, request.headers.get("x-sync-token") ?? "");
  const { linked } = status;
  const verified = linked === true ? { verified: status.verified } : {};
  return NextResponse.json({ configured: true, linked, ...verified, exists, ...maps });
}

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null);
  const steamId = body?.steamId;
  if (!isSteamId64(steamId))
    return NextResponse.json({ error: "steamId가 필요합니다." }, { status: 400 });
  const blocked = envBlocked(request);
  if (blocked) return blocked;
  const client = getRedis();
  if (!client) return NextResponse.json({ configured: false });
  const token = request.headers.get("x-sync-token") ?? "";
  if (!TOKEN_RE.test(token))
    return NextResponse.json({ error: "동기화 토큰이 필요합니다." }, { status: 401 });
  // A tab still running the code from before per-entry ops sends its whole (possibly stale) maps.
  // Applying that - even as add-only - would bring back entries deleted elsewhere, so it's refused;
  // that tab picks up the new code on its next reload. Checked before the claim below, so a
  // refused request never claims a record either.
  if (!("ops" in body))
    return NextResponse.json(
      { error: "페이지를 새로고침해 주세요.", outdated: true },
      { status: 409 },
    );
  const parsed = parseOps(body.ops);
  if (!parsed) return NextResponse.json({ error: "잘못된 동기화 요청이에요." }, { status: 400 });
  const { ops, dropped } = parsed;
  if (!(await authorizeWrite(client, steamId, hashToken(token), Date.now())))
    return NextResponse.json(
      { error: "다른 기기가 이 기록을 사용 중이에요.", locked: true },
      { status: 403 },
    );
  await ensureRecord(client, steamId, true);
  if (!ops.length) return NextResponse.json({ ok: true, linked: true, dropped, conflicts: [] });
  // A client from before base values sends none: its ops are written unconditionally, as they
  // always were - one transaction, in request order (a set then a delete of one entry ends deleted).
  if (ops.every((o) => o.had === undefined)) {
    if (ops.some(isAchievementSet)) {
      const keys = [...new Set(ops.map((o) => mapKey(steamId, o.map)))];
      const args = ops.flatMap((o) => [
        String(keys.indexOf(mapKey(steamId, o.map)) + 1),
        String(o.appid),
        o.op === "del" ? "del" : isAchievementSet(o) ? "aset" : "set",
        o.op === "set" ? JSON.stringify(o.value) : "",
      ]);
      await getRawRedis()!.eval(GUARDED_WRITE_SCRIPT, [...keys, privKey(steamId)], args);
      return NextResponse.json({ ok: true, linked: true, dropped, conflicts: [] });
    }
    const tx = client.multi();
    for (const o of ops) {
      if (o.op === "set")
        tx.hset(mapKey(steamId, o.map), { [String(o.appid)]: JSON.stringify(o.value) });
      else tx.hdel(mapKey(steamId, o.map), String(o.appid));
    }
    await tx.exec();
    return NextResponse.json({ ok: true, linked: true, dropped, conflicts: [] });
  }
  const raw = getRawRedis()!;
  const conflicts = await applyChecked(raw, steamId, ops);
  if (!conflicts)
    return NextResponse.json({ error: "잠시 후 다시 시도해 주세요.", busy: true }, { status: 503 });
  return NextResponse.json({ ok: true, linked: true, dropped, conflicts });
}
