import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { evalCalls, store, ttls } from "./redisMock";
import { redisKeys } from "../app/redisKeys";

// A game Steam answers as private stays out of the shared record until Steam itself says it's
// public again - whatever old tabs, offline queues or older versions send in the meantime.

vi.mock("@upstash/redis", () => import("./redisMock"));
process.env.UPSTASH_REDIS_REST_URL = "http://fake";
process.env.UPSTASH_REDIS_REST_TOKEN = "fake";
process.env.STEAM_API_KEY = "test-key";

const achievementsRoute = await import("../app/api/achievements/route");
const syncRoute = await import("../app/api/sync/route");
const { Redis } = await import("@upstash/redis");
const client = () => new Redis({ url: "http://fake", token: "fake" });

const ID = "76561198000000000";
const TOKEN = "a".repeat(64);
const today = Math.floor(Date.now() / 86_400_000);
const MAP = redisKeys.syncMap(ID, "achievementMap");
const MARK = redisKeys.achievementPrivate(ID);

let steam: Record<number, [number, unknown] | "throw"> = {};
beforeEach(() => {
  store.clear();
  ttls.clear();
  steam = {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL) => {
      const appid = Number(new URL(String(url)).searchParams.get("appid"));
      const a = steam[appid] ?? [500, {}];
      if (a === "throw") throw new Error("network");
      return new Response(JSON.stringify(a[1]), { status: a[0] });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const PUBLIC = (achieved: number, total: number): [number, unknown] => [
  200,
  {
    playerstats: {
      success: true,
      achievements: Array.from({ length: total }, (_, i) => ({ achieved: i < achieved ? 1 : 0 })),
    },
  },
];
const PRIVATE: [number, unknown] = [
  403,
  { playerstats: { error: "Profile is not public", success: false } },
];
const ask = async (...appids: number[]) =>
  (
    await achievementsRoute.GET(
      new NextRequest(`http://localhost/api/achievements?steamid=${ID}&appids=${appids.join(",")}`),
    )
  ).json();
const post = async (ops: object[]) =>
  syncRoute.POST(
    new NextRequest("http://localhost/api/sync", {
      method: "POST",
      headers: { "content-type": "application/json", "x-sync-token": TOKEN },
      body: JSON.stringify({ steamId: ID, ops }),
    }),
  );
const read = async () =>
  (await syncRoute.GET(new NextRequest(`http://localhost/api/sync?steamid=${ID}`))).json();
const value = (achieved = 1, checkedOn = today) => ({
  achieved,
  total: 2,
  percent: achieved * 50,
  checkedOn,
});
const ach = (appid: number, v: unknown = value()) => ({
  map: "achievementMap",
  appid,
  op: "set",
  value: v,
});
const marked = async () => (await client().hkeys(MARK)).sort();

describe("a game Steam answered as private", () => {
  it("loses its stored value and gets marked, in one step - nothing else is touched", async () => {
    await post([ach(1), ach(2), { map: "statusMap", appid: 1, op: "set", value: "playing" }]);
    steam = { 1: PRIVATE, 2: PUBLIC(1, 2) };
    await ask(1, 2);
    expect(await client().hget(MAP, "1")).toBeNull();
    expect(await client().hget(MAP, "2")).not.toBeNull();
    expect(await marked()).toEqual(["1"]);
    const d = await read();
    expect(Object.keys(d.achievementMap)).toEqual(["2"]);
    expect(d.statusMap).toEqual({ 1: "playing" });
    // The mark itself is never part of what GET serves.
    expect(JSON.stringify(d)).not.toMatch(/achpriv/);
  });

  it("can't be written back by a queued op, an older tab, or a mixed batch - the rest still applies", async () => {
    steam = { 1: PRIVATE };
    await ask(1);
    // Today's client: achievement ops carry no base, so they take the base-less path.
    expect((await post([ach(1)])).status).toBe(200);
    // A batch with based ops (the checked path), mixing the private game with user edits.
    const res = await post([
      { ...ach(1), had: false },
      { map: "statusMap", appid: 1, op: "set", value: "completed", had: false },
      { map: "starMap", appid: 1, op: "set", value: 4.5, had: false },
      { map: "ratingMap", appid: 1, op: "set", value: "like", had: false },
      ach(3),
    ]);
    expect(res.status).toBe(200);
    expect((await res.json()).conflicts).toEqual([]);
    // An old version's write: no checkedOn, no base.
    await post([ach(1, { achieved: 2, total: 2, percent: 100 }), ach(4, null)]);
    expect(await client().hget(MAP, "1")).toBeNull();
    const d = await read();
    expect(d.statusMap).toEqual({ 1: "completed" });
    expect(d.starMap).toEqual({ 1: 4.5 });
    expect(d.ratingMap).toEqual({ 1: "like" });
    expect(Object.keys(d.achievementMap).sort()).toEqual(["3", "4"]);
  });

  it("stays marked through Steam trouble: 429, 5xx, 401, other 4xx, network errors", async () => {
    steam = { 1: PRIVATE };
    await ask(1);
    for (const answer of [[429, {}], [500, {}], [503, {}], [401, {}], "throw"] as const) {
      steam = { 1: answer as [number, unknown] | "throw" };
      await ask(1);
      expect(await marked()).toEqual(["1"]);
    }
    steam = { 1: [400, {}] }; // "no stats" - not an answer about privacy either
    await ask(1);
    expect(await marked()).toEqual(["1"]);
    await post([ach(1)]);
    expect(await client().hget(MAP, "1")).toBeNull();
  });

  it("comes back once Steam answers public again - the same day too", async () => {
    steam = { 1: PRIVATE };
    await ask(1);
    steam = { 1: PUBLIC(2, 2) };
    const d = await ask(1);
    expect(await marked()).toEqual([]);
    await post([ach(1, d.achievements[1])]);
    expect((await read()).achievementMap).toEqual({ 1: value(2) });
    // And private once more.
    steam = { 1: PRIVATE };
    await ask(1);
    expect((await read()).achievementMap).toEqual({});
  });

  it("isn't lifted by a public answer to a request sent before the private one", async () => {
    // The mark carries when its Steam request was sent; this one is "newer" than any request
    // this test sends from here on.
    await client().hset(MARK, { 1: String(Date.now() + 60_000) });
    steam = { 1: PUBLIC(1, 2) };
    await ask(1);
    expect(await marked()).toEqual(["1"]);
    await post([ach(1)]);
    expect(await client().hget(MAP, "1")).toBeNull();
  });

  it("a mark set while a write is in flight still keeps the value out (checked write)", async () => {
    await post([{ map: "statusMap", appid: 9, op: "set", value: "playing", had: false }]);
    steam = { 1: PRIVATE };
    // Another request marks the game right between this write's read and its write.
    evalCalls.beforeCas = () => {
      (store.get(MARK) as Map<string, string> | undefined) ??
        store.set(MARK, new Map<string, string>());
      (store.get(MARK) as Map<string, string>).set("1", String(Date.now()));
    };
    const res = await post([
      { ...ach(1), had: false },
      { map: "statusMap", appid: 2, op: "set", value: "dropped", had: false },
    ]);
    expect(res.status).toBe(200);
    expect(await client().hget(MAP, "1")).toBeNull();
    expect((await read()).statusMap).toEqual({ 9: "playing", 2: "dropped" });
  });

  it("is hidden from GET even if a value got stored some other way", async () => {
    await post([ach(1), ach(2)]);
    await client().hset(MARK, { 1: String(Date.now()) });
    expect(Object.keys((await read()).achievementMap)).toEqual(["2"]);
  });

  it("a record with no marks reads and writes exactly as before", async () => {
    await post([ach(1), ach(2, null)]);
    expect((await read()).achievementMap).toEqual({ 1: value(), 2: null });
    expect(store.has(MARK)).toBe(false);
  });
});
