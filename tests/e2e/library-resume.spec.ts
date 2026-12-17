import { expect, test } from "@playwright/test";
import { STEAM_ID, fullGame, mockApis, mockLibrary } from "./helpers";

// A library cache saved mid-load (the tab closed before every game's details arrived) comes back
// with just the missing ones fetched - not "게임 정보 불러오는 중" for good, and not the whole list
// fetched again.
test("a half-filled library cache fetches only the missing games on the next visit", async ({
  page,
}) => {
  const all = [
    { appid: 1, name: "Cached One", priceValue: 100000 },
    { appid: 2, name: "Missing Two", priceValue: 100000 },
    { appid: 3, name: "Gone Three", priceValue: 100000 },
  ];
  // Steam knows 1 and 2; 3 is delisted and never resolves.
  await mockApis(page, all.slice(0, 2));
  await mockLibrary(page, [1, 2, 3]);
  // The page opens on the wishlist tab and loads it; an empty one keeps its requests out of this.
  await page.route("**/api/wishlist**", (r) => r.fulfill({ json: { count: 0, items: [] } }));
  const asked: number[][] = [];
  page.on("request", (req) => {
    if (req.url().includes("/api/games"))
      asked.push(
        (new URL(req.url()).searchParams.get("appids") ?? "").split(",").map(Number).sort(),
      );
  });
  await page.addInitScript(
    ({ id, game }) => {
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      localStorage.setItem("steamid", id);
      localStorage.setItem(
        "library:cache",
        JSON.stringify({
          version: 13,
          country: "KR",
          steamId: id,
          items: [1, 2, 3].map((appid) => ({ appid, playtimeMinutes: 60 })),
          games: { 1: game },
        }),
      );
    },
    { id: STEAM_ID, game: fullGame(all[0]) },
  );
  await page.goto("/");
  await page.getByRole("button", { name: "라이브러리", exact: true }).click();
  await expect(page.getByText("Missing Two")).toBeVisible();
  await expect(page.getByText("게임 정보를 찾지 못했어요")).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText("게임 정보 불러오는 중")).toHaveCount(0);
  // Only the missing two were asked for (then the one that didn't come back, once more).
  expect(asked.flat().includes(1)).toBe(false);
  expect(asked[0]).toEqual([2, 3]);
  // The cache now holds the fetched game, so a reload asks for nothing but the delisted one.
  const cached = await page.evaluate(
    () => Object.keys(JSON.parse(localStorage.getItem("library:cache") ?? "{}").games ?? {}).length,
  );
  expect(cached).toBe(2);
});

// A game whose details did arrive but carry no genres has nothing to show there - it isn't
// "loading".
test("a loaded game without genres doesn't say it's loading", async ({ page }) => {
  await mockApis(page, [{ appid: 1, name: "No Tags", priceValue: 100000 }]);
  await page.route("**/api/games**", (r) =>
    r.fulfill({
      json: {
        games: {
          1: { ...fullGame({ appid: 1, name: "No Tags", priceValue: 100000 }), genres: [] },
        },
      },
    }),
  );
  await mockLibrary(page, [1]);
  await page.goto("/");
  await page.getByRole("button", { name: "라이브러리", exact: true }).click();
  await page.getByPlaceholder("Steam ID64").fill(STEAM_ID);
  await page.getByRole("button", { name: "라이브러리 가져오기" }).click();
  await expect(page.getByText("No Tags")).toBeVisible();
  await expect(page.getByText("게임 정보 불러오는 중")).toHaveCount(0);
});
