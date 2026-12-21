import { expect, test, type Page } from "@playwright/test";
import { loadLibrary, loadWishlist, mockApis, mockLibrary } from "./helpers";

// 룰렛: the reel runs its short reduced-motion path here, so a spin settles in well under a second.
test.use({ reducedMotion: "reduce" });

const games = [1, 2, 3].map((appid) => ({ appid, name: `Game ${appid}`, priceValue: 1000000 }));
const names = /^Game [123]$/;

async function menu(page: Page, label: string | RegExp) {
  await page.getByTitle("더보기").click();
  await page.locator(".moreActionsMenu").getByText(label).click();
}
const dialog = (page: Page) => page.locator(".rouletteDialog");
const resultName = (page: Page) => dialog(page).locator(".rouletteResultName");

test("wishlist: spin over the current list, then open the winner's store page", async ({ page }) => {
  await mockApis(page, games);
  await loadWishlist(page);
  await expect(page.getByText("Game 1").first()).toBeVisible();
  await menu(page, "룰렛: 뭐 살까?");
  await expect(dialog(page).getByRole("heading", { name: "뭐 살까?" })).toBeVisible();
  await expect(dialog(page).getByRole("radio", { name: /지금 목록\s*3개/ })).toBeChecked();
  await dialog(page).getByRole("button", { name: "돌리기" }).click();
  await expect(resultName(page)).toHaveText(names);
  const winner = await resultName(page).textContent();
  const appid = winner!.replace("Game ", "");
  await expect(dialog(page).getByRole("link", { name: "Steam 상점에서 보기" })).toHaveAttribute(
    "href",
    `https://store.steampowered.com/app/${appid}`,
  );
  await expect(dialog(page)).toContainText("남은 후보 3개");
});

test("library: picked games only, launch offered, and a respin without the winner", async ({
  page,
}) => {
  await mockApis(page, games);
  await mockLibrary(page, [1, 2, 3]);
  await loadLibrary(page);
  await expect(page.getByText("Game 1").first()).toBeVisible();
  await menu(page, "룰렛: 뭐 할까?");
  await dialog(page).getByRole("radio", { name: /직접 고르기/ }).click();
  await dialog(page).getByRole("button", { name: "목록에서 고르기" }).click();
  await expect(dialog(page)).toBeHidden();
  await page.getByText("Game 1").first().click();
  await page.getByText("Game 3").first().click();
  await expect(page.locator(".rouletteBar")).toContainText("룰렛 후보 2개 선택됨");
  await page.locator(".rouletteBar").getByRole("button", { name: "돌리기" }).click();
  await expect(resultName(page)).toHaveText(/^Game [13]$/);
  await expect(dialog(page).getByRole("button", { name: "게임 실행" })).toBeVisible();
  const first = await resultName(page).textContent();
  await dialog(page).getByRole("button", { name: "이 게임 빼고 다시" }).click();
  await expect(resultName(page)).toHaveText(first === "Game 1" ? "Game 3" : "Game 1");
  await expect(dialog(page)).toContainText("후보가 하나뿐이에요");
  await expect(dialog(page).getByRole("button", { name: "이 게임 빼고 다시" })).toBeDisabled();
});

test("no candidates can't spin; one candidate is the result straight away", async ({ page }) => {
  await mockApis(page, games);
  await loadWishlist(page);
  await expect(page.getByText("Game 1").first()).toBeVisible();
  const search = page.getByPlaceholder("게임 이름 검색");

  await search.fill("zzz");
  await menu(page, "룰렛: 뭐 살까?");
  await expect(dialog(page).getByRole("radio", { name: /지금 목록\s*0개/ })).toBeVisible();
  await expect(dialog(page).getByRole("button", { name: "돌리기" })).toBeDisabled();
  await dialog(page).getByRole("button", { name: "룰렛 닫기" }).click();

  await search.fill("Game 2");
  await menu(page, "룰렛: 뭐 살까?");
  await dialog(page).getByRole("button", { name: "돌리기" }).click();
  await expect(resultName(page)).toHaveText("Game 2");
  await expect(dialog(page)).toContainText("후보가 하나뿐이에요");
  await expect(dialog(page).locator(".rouletteViewport")).toHaveCount(0);
});

test("a poll's picks and the roulette's picks never touch each other", async ({ page }) => {
  await mockApis(page, games);
  await mockLibrary(page, [1, 2, 3]);
  await loadLibrary(page);
  await expect(page.getByText("Game 1").first()).toBeVisible();

  await menu(page, "플레이 투표 만들기");
  await page.getByText("Game 1").first().click();
  await expect(page.locator(".pollBar").first()).toContainText("1개 선택됨");
  await page.getByTitle("더보기").click();
  await expect(page.locator(".moreActionsMenu").getByText("룰렛: 뭐 할까?")).toBeDisabled();
  await page.getByTitle("더보기").click();
  await expect(page.locator(".pollBar").first()).toContainText("1개 선택됨");
  await page.locator(".pollBar").getByRole("button", { name: "투표 만들기 닫기" }).click();

  await menu(page, "룰렛: 뭐 할까?");
  await dialog(page).getByRole("radio", { name: /직접 고르기/ }).click();
  await dialog(page).getByRole("button", { name: "목록에서 고르기" }).click();
  await page.getByText("Game 2").first().click();
  await expect(page.locator(".rouletteBar")).toContainText("룰렛 후보 1개 선택됨");
  await page.getByTitle("더보기").click();
  await expect(page.locator(".moreActionsMenu").getByText("플레이 투표 만들기")).toBeDisabled();
});

test.describe("full-length spin", () => {
  test.use({ reducedMotion: "no-preference" });

  // The pick bar's 돌리기 opens the dialog and spins at once: the reel used to measure its stop
  // while the dialog was still closed (every size 0), so it barely moved and then jumped.
  test("a spin started from the pick bar travels along the reel", async ({ page }) => {
    await mockApis(page, games);
    await loadWishlist(page);
    await expect(page.getByText("Game 1").first()).toBeVisible();
    await menu(page, "룰렛: 뭐 살까?");
    await dialog(page).getByRole("radio", { name: /직접 고르기/ }).click();
    await dialog(page).getByRole("button", { name: "목록에서 고르기" }).click();
    await page.getByText("Game 1").first().click();
    await page.getByText("Game 2").first().click();
    await page.locator(".rouletteBar").getByRole("button", { name: "돌리기" }).click();
    await page.waitForTimeout(1500);
    const x = await dialog(page)
      .locator(".rouletteStrip")
      .evaluate((s) => new DOMMatrix(getComputedStyle(s).transform).m41);
    expect(x).toBeLessThan(-1000);
    await dialog(page).getByRole("button", { name: "건너뛰기" }).click();
    await expect(resultName(page)).toHaveText(/^Game [12]$/);
  });
});
