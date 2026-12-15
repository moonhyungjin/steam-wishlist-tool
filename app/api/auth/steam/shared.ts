import { Redis } from "@upstash/redis";
import { syncKeyPrefix } from "../../../syncAuth";

let redis: Redis | null | undefined;
export function getRedis(): Redis | null {
  if (redis !== undefined) return redis;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  redis = url && token ? new Redis({ url, token }) : null;
  return redis;
}

// One sign-in attempt, between /start and /callback: which account it is for and which browser
// token gets authorized if Steam confirms it. Single use, gone after 10 minutes.
export type PendingLink = { steamId: string; tokenHash: string };
export const PENDING_TTL_SECONDS = 10 * 60;
export const pendingKey = (nonce: string) => `${syncKeyPrefix()}steamlink:${nonce}`;

// Ties the attempt to the browser that started it: /callback only accepts a nonce that matches
// this cookie, so a sign-in finished in another browser (or replayed by someone else) does nothing.
export const NONCE_COOKIE = "steam_link_nonce";
export const COOKIE_PATH = "/api/auth/steam";
export const NONCE_RE = /^[0-9a-f]{64}$/;
