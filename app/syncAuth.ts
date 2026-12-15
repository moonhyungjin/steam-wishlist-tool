import { createHash } from "node:crypto";
import type { Redis } from "@upstash/redis";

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

// Previews and local dev share production's Upstash database, so their sync data lives under its
// own prefix: testing a sign-in on a preview must not touch the real records.
export function syncKeyPrefix(): string {
  if (process.env.VERCEL_ENV === "production") return "";
  if (process.env.VERCEL_ENV === "preview") return "preview:";
  if (process.env.NODE_ENV === "development") return "dev:";
  return "";
}

export const TOKEN_RE = /^[0-9a-f]{64}$/;
export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

// A record nobody has written to for this long can be re-claimed by a new token, so a lost token
// never locks someone out forever - but only while no token on it was verified through Steam: once
// the owner has proven themselves, a stray browser that merely viewed the id can't take over.
export const STALE_TAKEOVER_MS = 90 * 24 * 60 * 60 * 1000;
// Oldest tokens fall off past this many, so the set can't grow without bound.
const MAX_TOKENS = 10;

const legacyAuthKey = (id: string) => `${syncKeyPrefix()}syncauth:${id}`;
const tokensKey = (id: string) => `${syncKeyPrefix()}syncauth2:${id}`;
const verifiedKey = (id: string) => `${syncKeyPrefix()}syncauth2v:${id}`;
// Members carry a prefix so Upstash's automatic JSON parsing can never turn an all-digit hash into
// a number on the way back.
const member = (hash: string) => `h:${hash}`;

type LegacyAuth = { hash: string; updatedAt: number };

// Copies the legacy single claim into the token set if the set is still empty.
async function migrateLegacy(client: Redis, id: string): Promise<void> {
  if ((await client.zcard(tokensKey(id))) > 0) return;
  const legacy = await client.get<LegacyAuth>(legacyAuthKey(id));
  if (legacy && TOKEN_RE.test(legacy.hash))
    await client.zadd(
      tokensKey(id),
      { nx: true },
      { score: legacy.updatedAt, member: member(legacy.hash) },
    );
}

async function trim(client: Redis, id: string): Promise<void> {
  if ((await client.zcard(tokensKey(id))) > MAX_TOKENS)
    await client.zremrangebyrank(tokensKey(id), 0, -(MAX_TOKENS + 1));
}

// true = this token may write the record, false = another token owns it, null = nobody has
// claimed it yet (the first write will).
export async function linkState(client: Redis, id: string, token: string): Promise<boolean | null> {
  await migrateLegacy(client, id);
  if ((await client.zcard(tokensKey(id))) === 0) return null;
  if (!TOKEN_RE.test(token)) return false;
  return (await client.zscore(tokensKey(id), member(hashToken(token)))) != null;
}

// Authorizes a write by `hash`, claiming an unclaimed record or taking over an abandoned
// unverified one, and marks the token as just used. false = locked out.
export async function authorizeWrite(
  client: Redis,
  id: string,
  hash: string,
  now: number,
): Promise<boolean> {
  await migrateLegacy(client, id);
  const key = tokensKey(id);
  if ((await client.zscore(key, member(hash))) != null) {
    await client.zadd(key, { xx: true }, { score: now, member: member(hash) });
    return true;
  }
  const newest = (await client.zrange(key, -1, -1, { withScores: true })) as (string | number)[];
  if (newest.length === 0) {
    await client.zadd(key, { score: now, member: member(hash) });
    return true;
  }
  const lastUsed = Number(newest[1]);
  if (now - lastUsed < STALE_TAKEOVER_MS) return false;
  if ((await client.scard(verifiedKey(id))) > 0) return false;
  // Abandoned and never verified: the new token replaces every old one.
  await client.del(key);
  await client.zadd(key, { score: now, member: member(hash) });
  return true;
}

// A Steam sign-in proved this browser belongs to the account: authorize its token as verified and
// drop every token that never proved itself (e.g. a stray browser that merely opened the page and
// claimed the record through an automatic write). Verified tokens of other browsers stay.
export async function linkVerified(
  client: Redis,
  id: string,
  hash: string,
  now: number,
): Promise<void> {
  await migrateLegacy(client, id);
  const key = tokensKey(id);
  await client.sadd(verifiedKey(id), member(hash));
  await client.zadd(key, { score: now, member: member(hash) });
  const verified = new Set((await client.smembers(verifiedKey(id))).map(String));
  const all = ((await client.zrange(key, 0, -1)) as unknown[]).map(String);
  const stray = all.filter((m) => !verified.has(m));
  if (stray.length) await client.zrem(key, ...stray);
  await trim(client, id);
}
