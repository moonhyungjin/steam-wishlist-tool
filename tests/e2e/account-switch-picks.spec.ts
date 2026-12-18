import { expect, test, type Page } from "@playwright/test";
import { loadWishlist, mockApis, STEAM_ID } from "./helpers";

// Picks and drafts belong to the account they were made under: switching accounts on the same tab
// must not carry roulette picks, poll picks or an unsaved budget over to the next account.
const games = [1, 2, 3].map((appid) => ({ appid, name: `Game ${appid}`, priceValue: 1000000 }));
const B = "76561198000000001";
const row = (page: Page, name: string) => page.locator("article.game", { hasText: name });
async function menu(page: Page, label: string) {
  await page.getByTitle("더보기").click();
  await page.locator(".moreActionsMenu").getByText(label).click();
}

test("switching accounts drops roulette and poll picks and an unsaved budget", async ({ page }) => {
  await mockApis(page, games);
  await loadWishlist(page);
  await expect(row(page, "Game 1")).toBeVisible();

  // 룰렛: pick one, then close pick mode (the picks stay for this account).
  await menu(page, "룰렛: 뭐 살까?");
  await page.locator(".rouletteDialog").getByRole("radio", { name: /직접 고르기/ }).click();
  await page.getByRole("button", { name: "목록에서 고르기" }).click();
  await row(page, "Game 1").click();
  await expect(page.locator(".rouletteBar")).toContainText("1개");
  await page.getByRole("button", { name: "룰렛 후보 고르기 닫기" }).click();

  // 구매 후보: type a budget, leave without saving.
  await row(page, "Game 3").getByRole("button", { name: "구매 후보에 담기" }).click();
  await page.locator(".purchaseBarBtn").click();
  await page.getByRole("button", { name: "예산 설정" }).click();
  await page.locator("#purchaseBudgetInput").fill("54321");
  await page.keyboard.press("Escape");
  await page.locator(".purchaseBarBtn").click();
  await expect(page.locator("#purchaseBudgetInput")).toHaveCount(0);
  await page.getByRole("button", { name: "구매 후보 닫기" }).click();

  // 투표: pick one and keep the poll open.
  await menu(page, "구매 투표 만들기");
  await row(page, "Game 2").click();
  await expect(page.locator(".pollBar")).toContainText("1");

  await page.getByRole("button", { name: "계정 변경" }).click();
  await page.getByPlaceholder("Steam ID64").fill(B);
  await page.getByRole("button", { name: "찜목록 가져오기" }).click();
  await expect(row(page, "Game 1")).toBeVisible();

  await expect(page.locator(".pollBar")).toHaveCount(0);
  await expect(page.locator(".purchaseBar")).toHaveCount(0);
  await menu(page, "룰렛: 뭐 살까?");
  await expect(
    page.locator(".rouletteDialog").getByRole("radio", { name: /직접 고르기\s*0개/ }),
  ).toBeVisible();
});

// 계정 변경 with another id only typed (not loaded) leaves the first account's list on screen: a
// poll made from it is still that account's.
test("a poll made after typing another id is owned by the account on screen", async ({ page }) => {
  await mockApis(page, games);
  let owner: string | undefined;
  await page.route("**/api/poll", async (r) => {
    owner = r.request().postDataJSON().ownerSteamId;
    await r.fulfill({ json: { pollId: "abc123" } });
  });
  await loadWishlist(page);
  await menu(page, "구매 투표 만들기");
  await row(page, "Game 1").click();
  await row(page, "Game 2").click();

  await page.getByRole("button", { name: "계정 변경" }).click();
  await page.getByPlaceholder("Steam ID64").fill(B);
  await page.getByRole("button", { name: "투표 링크 만들기" }).click();

  await expect(page.getByText("투표 링크가 만들어졌어요!")).toBeVisible();
  expect(owner).toBe(STEAM_ID);
});
