import { NextResponse, type NextRequest } from "next/server";
import { Redis } from "@upstash/redis";
import { redisEnvProblem } from "./redisKeys";

// Shared by the API routes (server-only: imports the Upstash client and reads env).

// Not configuring the env vars is a valid state (personal single-device use): every caller treats
// null as "no shared DB" instead of erroring.
let redis: Redis | null | undefined;
export function getRedis(): Redis | null {
  if (redis !== undefined) return redis;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  redis = url && token ? new Redis({ url, token }) : null;
  return redis;
}

// Same connection, but values come back as the stored text, byte for byte (no JSON parsing) -
// for compare-and-set scripts that need the exact string that was read.
let rawRedis: Redis | null | undefined;
export function getRawRedis(): Redis | null {
  if (rawRedis !== undefined) return rawRedis;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  rawRedis = url && token ? new Redis({ url, token, automaticDeserialization: false }) : null;
  return rawRedis;
}

// A counter for a fixed window: INCR and the window's EXPIRE in one script, so no failure between
// them can leave a counter that never expires. TTL < 0 also covers a key left without one by the
// old two-call version: its next hit gives it a window, so it can't block forever.
const INCR_IN_WINDOW_SCRIPT = `
local n = redis.call('INCR', KEYS[1])
if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return n
`;
export async function incrInWindow(client: Redis, key: string, seconds: number): Promise<number> {
  return Number(await client.eval(INCR_IN_WINDOW_SCRIPT, [key], [String(seconds)]));
}

export const jsonError = (error: string, status: number) =>
  NextResponse.json({ error }, { status });

// `?appids=1,2,3` -> distinct positive integers, or a 400 response when empty or over `max`.
export function parseAppids(raw: string, max: number): number[] | NextResponse {
  const appids = [
    ...new Set(
      raw
        .split(",")
        .map(Number)
        .filter((x) => Number.isInteger(x) && x > 0),
    ),
  ];
  if (!appids.length || appids.length > max)
    return jsonError(`appids는 1~${max}개까지입니다.`, 400);
  return appids;
}

// Every outbound call gets a deadline: a hung Steam/ITAD request would otherwise hold the function
// until the platform's own limit.
export const UPSTREAM_TIMEOUT_MS = 8000;
export function fetchUpstream(url: string | URL, init: RequestInit = {}): Promise<Response> {
  return fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    ...init,
  });
}

export const STEAM_ID_ERROR = "Steam ID64는 17자리 숫자여야 합니다.";
// The Steam Web API key is the server's own (STEAM_API_KEY) - visitors never supply one - so a
// missing key is a deployment problem, not a bad request.
export const NO_KEY_ERROR = "서버에 Steam API 키가 설정되어 있지 않습니다.";
export const NO_DB_ERROR = "서버 DB가 설정되어 있지 않습니다.";
export const ENV_ERROR =
  "서버 설정 문제로 지금은 기록을 불러오거나 저장할 수 없어요. 잠시 후 다시 시도해 주세요.";

// Every route that reads or writes user data calls this before touching Redis: a 503 when this
// deployment runs in the wrong environment (see redisEnvProblem), so it neither shows another
// environment's (or an empty) record nor writes into one. Clients keep what they have and retry.
export function envBlocked(request: NextRequest): NextResponse | null {
  const problem = redisEnvProblem(request.nextUrl.hostname);
  if (!problem) return null;
  console.error(`[redis env] refusing user data: ${problem}`);
  return NextResponse.json({ error: ENV_ERROR, unavailable: true }, { status: 503 });
}
