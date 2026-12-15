import { NextResponse } from "next/server";
import { Redis } from "@upstash/redis";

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
