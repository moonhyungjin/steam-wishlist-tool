import { expect, test } from "@playwright/test";
import { STEAM_ID, fullGame, mockApis } from "./helpers";

const games = [1, 2].map((appid) => ({ appid, name: `Game ${appid}`, priceValue: 1000000 }));

// A remembered account whose cached list is from an older CACHE_VERSION loads it again on its own,
// instead of opening on an empty list.
test("an outdated list cache with a remembered id loads the list again by itself", async ({
  page,
}) => {
  await mockApis(page, games);
  await page.addInitScript(
    ({ id, game }) => {
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      localStorage.setItem("steamid", id);
      localStorage.setItem(
        "wishlist:cache",
        JSON.stringify({
          version: 1,
          country: "KR",
          steamId: id,
          items: [{ appid: 1 }],
          games: { 1: game },
        }),
      );
    },
    { id: STEAM_ID, game: fullGame({ appid: 1, name: "Old Cached", priceValue: 1 }) },
  );
  const asked = page.waitForRequest("**/api/wishlist**");
  await page.goto("/");
  await asked;
  await expect(page.getByText("Game 2").first()).toBeVisible();
  await expect(page.getByText("Old Cached")).toHaveCount(0);
});

// "이 정보 저장" off leaves nothing behind: no id, no list cache (an old one is dropped too), so a
// reload opens empty.
test("a load with 이 정보 저장 off keeps no id and no list cache", async ({ page }) => {
  await mockApis(page, games);
  await page.addInitScript(
    ({ id }) => {
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      localStorage.setItem(
        "wishlist:cache",
        JSON.stringify({ version: 14, country: "KR", steamId: id, items: [], games: {} }),
      );
    },
    { id: STEAM_ID },
  );
  await page.goto("/");
  await page.getByPlaceholder("Steam ID64").fill(STEAM_ID);
  await page.getByLabel("이 정보 저장").uncheck();
  await page.getByRole("button", { name: "찜목록 가져오기" }).click();
  await expect(page.getByText("Game 2").first()).toBeVisible();
  const stored = await page.evaluate(() => ({
    id: localStorage.getItem("steamid"),
    cache: localStorage.getItem("wishlist:cache"),
  }));
  expect(stored).toEqual({ id: null, cache: null });
  await page.reload();
  await expect(page.getByPlaceholder("Steam ID64")).toHaveValue("");
  await expect(page.getByText("Game 2")).toHaveCount(0);
});
