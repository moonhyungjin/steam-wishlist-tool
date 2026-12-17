import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

process.env.STEAM_API_KEY = "test-key";
const { GET: library } = await import("../app/api/library/route");
const { GET: games } = await import("../app/api/games/route");

afterEach(() => vi.unstubAllGlobals());
const answer = (body: unknown) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })),
  );

describe("achievement-check priority signals", () => {
  it("library items carry has_community_visible_stats", async () => {
    answer({
      response: {
        games: [
          { appid: 1, playtime_forever: 5, has_community_visible_stats: true, name: "x" },
          { appid: 2, playtime_forever: 0 },
        ],
      },
    });
    const d = await (
      await library(new NextRequest("http://localhost/api/library?steamid=76561198000000000"))
    ).json();
    expect(d.items.map((x: { achievementStats: boolean }) => x.achievementStats)).toEqual([
      true,
      false,
    ]);
    // Names and icons that appinfo brings along aren't passed on.
    expect(d.items[0].name).toBeUndefined();
  });

  it("games carry whether the store lists Steam achievements, or nothing when unknown", async () => {
    answer({
      response: {
        store_items: [
          { appid: 1, success: 1, name: "a", categories: { feature_categoryids: [2, 22] } },
          { appid: 2, success: 1, name: "b", categories: { feature_categoryids: [2] } },
          { appid: 3, success: 1, name: "c" },
        ],
      },
    });
    const d = await (
      await games(new NextRequest("http://localhost/api/games?appids=1,2,3"))
    ).json();
    expect(d.games[1].achievementsCategory).toBe(true);
    expect(d.games[2].achievementsCategory).toBe(false);
    expect(d.games[3].achievementsCategory).toBeUndefined();
  });
});
