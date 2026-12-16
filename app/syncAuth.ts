import { createHash } from "node:crypto";
import type { Redis } from "@upstash/redis";
import { redisKeys } from "./redisKeys";

// Server-only: who may write an account's synced record (see app/api/sync/route.ts).
//
// Each browser holds a random 64-hex token (app/syncToken.ts); only its SHA-256 is stored. A record
// can have several authorized tokens - one per browser that proved itself - kept in a sorted set
// scored by when that token last wrote. Tokens authorized by a Steam sign-in are also in a plain
// set of verified hashes. Two keys instead of one JSON value, so no request ever rewrites the whole
// list: a write only refreshes its own score, a Steam link only adds its own entry, and concurrent
// requests can't drop each other's hashes.
//
// Before multi-token auth the claim lived in `syncauth:{id}` as { hash, updatedAt }. That key is
// read (once, while the new set is still empty) but never written, so an instance still running
// the old code keeps working against it.

export const TOKEN_RE = /^[0-9a-f]{64}$/;
export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

// A record nobody has written to for this long can be re-claimed by a new token, so a lost token
// never locks someone out forever - but only while no token on it was verified through Steam: once
// the owner has proven themselves, a stray browser that merely viewed the id can't take over.
export const STALE_TAKEOVER_MS = 90 * 24 * 60 * 60 * 1000;
// Oldest tokens fall off past this many, so the set can't grow without bound.
const MAX_TOKENS = 10;

const legacyAuthKey = redisKeys.authLegacy;
const tokensKey = redisKeys.authTokens;
const verifiedKey = redisKeys.authVerified;
// Members carry a prefix so Upstash's automatic JSON parsing can never turn an all-digit hash into
// a number on the way back.
const member = (hash: string) => `h:${hash}`;

// Every step below runs as one Lua script, so each decision and the change it leads to happen
// together: no other request can claim, take over, link or migrate in between (two first writes
// can't both claim, a takeover can't evict a token that is writing or being verified right now, and
// a migration can't re-import a claim a takeover just replaced). KEYS: the token set, the verified
// set, the legacy claim. The legacy claim is the JSON text { "hash": ..., "updatedAt": ... }; it is
// matched as text rather than decoded, since Lua's cjson isn't something to rely on everywhere.
const MIGRATE = `
local tokens, verified, legacy = KEYS[1], KEYS[2], KEYS[3]
if redis.call('ZCARD', tokens) == 0 then
  local raw = redis.call('GET', legacy)
  if raw then
    local h = string.match(raw, '"hash"%s*:%s*"([0-9a-f]+)"')
    local t = string.match(raw, '"updatedAt"%s*:%s*([0-9]+)')
    if h and #h == 64 and t then redis.call('ZADD', tokens, 'NX', t, 'h:' .. h) end
  end
end
`;

// -1 = nobody has claimed the record, 0 = this token may not write, 1 = it may, 2 = it may and it
// was verified through a Steam sign-in. ARGV: the token's member, or "" for no valid token.
const STATE_SCRIPT = `-- auth:state
${MIGRATE}
if redis.call('ZCARD', tokens) == 0 then return -1 end
if ARGV[1] == '' or not redis.call('ZSCORE', tokens, ARGV[1]) then return 0 end
if redis.call('SISMEMBER', verified, ARGV[1]) == 1 then return 2 end
return 1
`;

// 1 = authorized (and marked as just used), 0 = locked out. ARGV: member, now, takeover age.
const WRITE_SCRIPT = `-- auth:write
${MIGRATE}
local m, now = ARGV[1], ARGV[2]
if redis.call('ZSCORE', tokens, m) then
  redis.call('ZADD', tokens, 'XX', now, m)
  return 1
end
local newest = redis.call('ZRANGE', tokens, -1, -1, 'WITHSCORES')
if #newest == 0 then
  redis.call('ZADD', tokens, now, m)
  return 1
end
if tonumber(now) - tonumber(newest[2]) < tonumber(ARGV[3]) then return 0 end
if redis.call('SCARD', verified) > 0 then return 0 end
redis.call('DEL', tokens)
redis.call('ZADD', tokens, now, m)
return 1
`;

// ARGV: member, now, how many tokens to keep.
const VERIFY_SCRIPT = `-- auth:verify
${MIGRATE}
local m = ARGV[1]
redis.call('SADD', verified, m)
redis.call('ZADD', tokens, ARGV[2], m)
for _, x in ipairs(redis.call('ZRANGE', tokens, 0, -1)) do
  if redis.call('SISMEMBER', verified, x) == 0 then redis.call('ZREM', tokens, x) end
end
local extra = redis.call('ZCARD', tokens) - tonumber(ARGV[3])
if extra > 0 then redis.call('ZREMRANGEBYRANK', tokens, 0, extra - 1) end
return 1
`;

const keys = (id: string) => [tokensKey(id), verifiedKey(id), legacyAuthKey(id)];

export type LinkStatus = { linked: boolean | null; verified: boolean };

// linked: true = this token may write the record, false = another token owns it, null = nobody has
// claimed it yet (the first write will). verified: the token itself was authorized by a Steam
// sign-in - a property of the token, not of the device (a code-linked browser holds the same
// token), and only ever true while the token may write. Reads only, apart from the one-time
// migration of a legacy claim.
export async function linkStatus(client: Redis, id: string, token: string): Promise<LinkStatus> {
  const arg = TOKEN_RE.test(token) ? member(hashToken(token)) : "";
  const state = Number(await client.eval(STATE_SCRIPT, keys(id), [arg]));
  return { linked: state < 0 ? null : state > 0, verified: state === 2 };
}

export async function linkState(client: Redis, id: string, token: string): Promise<boolean | null> {
  return (await linkStatus(client, id, token)).linked;
}

// Authorizes a write by `hash`, claiming an unclaimed record or taking over an abandoned
// unverified one, and marks the token as just used. false = locked out.
export async function authorizeWrite(
  client: Redis,
  id: string,
  hash: string,
  now: number,
): Promise<boolean> {
  const args = [member(hash), String(now), String(STALE_TAKEOVER_MS)];
  return Number(await client.eval(WRITE_SCRIPT, keys(id), args)) === 1;
}

// A Steam sign-in proved this browser belongs to the account: authorize its token as verified and
// drop every token that never proved itself (e.g. a stray browser that merely opened the page and
// claimed the record through an automatic write). Verified tokens of other browsers stay; past
// MAX_TOKENS the least recently used go.
export async function linkVerified(
  client: Redis,
  id: string,
  hash: string,
  now: number,
): Promise<void> {
  await client.eval(VERIFY_SCRIPT, keys(id), [member(hash), String(now), String(MAX_TOKENS)]);
}
