import { expect, test, type Page } from "@playwright/test";
import { STEAM_ID, loadWishlist, mockApis } from "./helpers";

// 구매 후보: the site's own list of games someone may buy, kept per wishlist account.
const games = [
  { appid: 1, name: "Game 1", priceValue: 1000000, discountPercent: 50 }, // 20,000 -> 10,000
  { appid: 2, name: "Game 2", priceValue: 3000000 },
  { appid: 3, name: "Game 3", priceValue: null, comingSoon: true, price: "가격 정보 없음" },
];
const row = (page: Page, name: string) => page.locator("article.game", { hasText: name });
const add = (page: Page, name: string) =>
  row(page, name).getByRole("button", { name: "구매 후보에 담기" }).click();
const bar = (page: Page) => page.locator(".purchaseBar");
const sheet = (page: Page) => page.locator(".purchaseDialog");

test("add from the list and the cards, tick what counts, and it survives a reload", async ({
  page,
}) => {
  await mockApis(page, games);
  await loadWishlist(page);
  await expect(row(page, "Game 1")).toBeVisible();
  await expect(bar(page)).toHaveCount(0);

  await add(page, "Game 1");
  await add(page, "Game 3");
  await page.getByTitle("카드형").click();
  await page
    .locator(".cardCellOuter", { hasText: "Game 2" })
    .getByRole("button", { name: "구매 후보에 담기" })
    .click();
  await expect(bar(page).locator(".purchaseBadge")).toHaveText("3");
  await expect(bar(page)).toContainText("₩40,000");
  await expect(bar(page)).toContainText("1개 제외");

  await bar(page).getByRole("button").click();
  await expect(sheet(page)).toContainText("₩50,000"); // 정상가 20,000 + 30,000
  await expect(sheet(page)).toContainText("(−20%)"); // from the sums, not (50% + 0%) / 2
  await expect(sheet(page)).toContainText("가격을 알 수 없는 1개는 합계에서 뺐어요 (출시 예정 1)");
  await sheet(page).getByLabel("Game 2 합계에 포함").uncheck();
  await expect(sheet(page).locator(".purchaseTotalRow.final")).toContainText("₩10,000");
  await expect(sheet(page)).toContainText("선택 2/3");
  await expect(sheet(page).getByRole("link", { name: "Steam 찜목록 열기" })).toHaveAttribute(
    "href",
    `https://store.steampowered.com/wishlist/profiles/${STEAM_ID}/`,
  );

  await page.reload();
  await expect(bar(page).locator(".purchaseBadge")).toHaveText("3");
  await expect(bar(page)).toContainText("선택 2/3");
  await expect(bar(page)).toContainText("₩10,000");
});

test("another account's 구매 후보 never shows; poll picking hides the toggles", async ({
  page,
}) => {
  await page.addInitScript(() => {
    if (sessionStorage.getItem("seeded")) return;
    sessionStorage.setItem("seeded", "1");
    localStorage.setItem(
      "purchase:v1:76561198999999999",
      JSON.stringify({ items: [{ appid: 2, addedAt: 1, selected: true }], budgets: {} }),
    );
  });
  await mockApis(page, games);
  await loadWishlist(page);
  await expect(row(page, "Game 1")).toBeVisible();
  await expect(bar(page)).toHaveCount(0);
  await expect(row(page, "Game 2").getByRole("button", { name: "구매 후보에 담기" })).toBeVisible();

  await add(page, "Game 1");
  await expect(bar(page)).toBeVisible();
  await page.getByTitle("더보기").click();
  await page.locator(".moreActionsMenu").getByText("구매 투표 만들기").click();
  await expect(bar(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: /구매 후보에(서 빼기| 담기)/ })).toHaveCount(0);
  await row(page, "Game 1").click(); // picks for the poll, doesn't touch 구매 후보
  await expect(page.locator(".pollBar")).toContainText("1");
});
