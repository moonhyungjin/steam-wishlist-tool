import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { store } from "./redisMock";
import { redisKeys } from "../app/redisKeys";

vi.mock("@upstash/redis", () => import("./redisMock"));
process.env.UPSTASH_REDIS_REST_URL = "http://fake";
process.env.UPSTASH_REDIS_REST_TOKEN = "fake";
process.env.STEAM_API_KEY = "test-key";

const { GET } = await import("../app/api/achievements/route");
const { Redis } = await import("@upstash/redis");
const client = () => new Redis({ url: "http://fake", token: "fake" });

const ID = "76561198000000000";
const today = Math.floor(Date.now() / 86_400_000);
// Steam's per-game answers, by appid: [status, body, headers?]
let steam: Record<number, [number, unknown, Record<string, string>?]> = {};
const calls: number[] = [];

beforeEach(() => {
  store.clear();
  steam = {};
  calls.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL) => {
      const u = new URL(String(url));
      expect(u.hostname).toBe("api.steampowered.com");
      const appid = Number(u.searchParams.get("appid"));
      calls.push(appid);
      const [status, body, headers] = steam[appid] ?? [500, {}];
      return new Response(JSON.stringify(body), { status, headers });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const ask = async (appids: number[]) =>
  (
    await GET(
      new NextRequest(`http://localhost/api/achievements?steamid=${ID}&appids=${appids.join(",")}`),
    )
  ).json();
const list = (achieved: number, total: number) => ({
  playerstats: {
    success: true,
    achievements: Array.from({ length: total }, (_, i) => ({ achieved: i < achieved ? 1 : 0 })),
  },
});
const PRIVATE = [403, { playerstats: { error: "Profile is not public", success: false } }] as [
  number,
  unknown,
];

describe("/api/achievements", () => {
  it("stamps results with the day, tells none from zero, and lists private games apart", async () => {
    steam = {
      1: [200, list(3, 4)],
      2: [200, list(0, 5)],
      3: [400, { playerstats: { error: "Requested app has no stats", success: false } }],
      4: PRIVATE,
      5: [500, {}],
    };
    const d = await ask([1, 2, 3, 4, 5]);
    expect(d.achievements[1]).toEqual({ achieved: 3, total: 4, percent: 75, checkedOn: today });
    expect(d.achievements[2]).toEqual({ achieved: 0, total: 5, percent: 0, checkedOn: today });
    expect(d.achievements[3]).toBeNull();
    // Null too, for pages from before `private` existed - but listed, and nothing more.
    expect(d.achievements[4]).toBeNull();
    expect(d.private).toEqual([4]);
    expect("5" in d.achievements).toBe(false);
    expect(d.blocked).toBe(false);
  });

  it("deletes a private game's stored result from the shared record, and nothing else", async () => {
    const key = redisKeys.syncMap(ID, "achievementMap");
    await client().hset(key, { 4: '{"achieved":1,"total":2,"percent":50}', 1: "null" });
    steam = { 4: PRIVATE, 1: [200, list(1, 1)] };
    await ask([1, 4]);
    expect(await client().hget(key, "4")).toBeNull();
    expect(await client().hget(key, "1")).toBe("null");
  });

  it("stops at a refusal without recording anything for it, passing on Steam's wait", async () => {
    steam = {
      1: [200, list(1, 2)],
      2: [429, {}, { "retry-after": "120" }],
      3: [200, list(1, 2)],
    };
    const d = await ask([1, 2, 3]);
    expect(d.blocked).toBe(true);
    expect(d.retryAfter).toBe(120);
    expect("2" in d.achievements).toBe(false);
  });

  it("treats a refused key as a stop, not as 'no achievements'", async () => {
    steam = { 1: [401, {}] };
    const d = await ask([1]);
    expect(d.blocked).toBe(true);
    expect(d.achievements).toEqual({});
  });

  it("only one per-game call per game", async () => {
    steam = { 1: [200, list(1, 2)], 2: [200, list(1, 2)] };
    await ask([1, 2]);
    expect(calls.sort()).toEqual([1, 2]);
  });
});
