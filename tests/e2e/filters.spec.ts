import { expect, test, type Page } from "@playwright/test";
import { loadLibrary, loadWishlist, mockApis, mockLibrary } from "./helpers";

// genreIds 19 = 액션, 122 = RPG (both in GENRE_ALLOWLIST_IDS); mockApis' fullGame() hardcodes 액션,
// so these tests override /api/games where they need different genres.
async function mockGenreGames(page: Page, prices: Record<number, number | null> = {}) {
  await page.route("**/api/games**", (r) => {
    const mk = (appid: number, name: string, genre: string, id: number) => ({
      appid,
      name,
      headerImage: null,
      genres: [genre],
      genreIds: [id],
      releaseDate: null,
      releaseTimestamp: null,
      comingSoon: false,
      releaseUnannounced: false,
      earlyAccess: false,
      isFree: false,
      price: "₩ 10,000",
      initialPrice: null,
      priceValue: appid in prices ? prices[appid] : 1000000,
      discountPercent: 0,
      discountEndDate: null,
      discountEndTimestamp: null,
      reviewPositive: 90,
      koreanSupported: true,
      adultContent: false,
      isDemo: false,
      isDlc: false,
    });
    return r.fulfill({
      json: {
        games: {
          1: mk(1, "Action One", "액션", 19),
          2: mk(2, "Action Two", "액션", 19),
          3: mk(3, "Rpg One", "RPG", 122),
        },
      },
    });
  });
}

const ids = [{ appid: 1 }, { appid: 2 }, { appid: 3 }];
const base = ids.map((i) => ({ ...i, name: `g${i.appid}`, priceValue: 1000000 }));

test("genre filter narrows to the picked genre", async ({ page }) => {
  await mockApis(page, base);
  await mockGenreGames(page);
  await loadWishlist(page);
  await expect(page.getByText("Rpg One").first()).toBeVisible();
  await page.getByLabel(/^액션 \(2\)/).check({ force: true });
  await expect(page.getByText("Rpg One")).toHaveCount(0);
  await expect(page.getByText("Action One").first()).toBeVisible();
  await expect(page.getByText("Action Two").first()).toBeVisible();
});

test("price filter keeps games at or under the picked ceiling", async ({ page }) => {
  await mockApis(page, base);
  await mockGenreGames(page, { 1: 900000, 2: 2500000, 3: null });
  await loadWishlist(page);
  await expect(page.getByText("Rpg One").first()).toBeVisible();
  await page.getByLabel(/^1만원 이하 \(/).check({ force: true });
  await expect(page.getByText("Action One").first()).toBeVisible();
  await expect(page.getByText("Action Two")).toHaveCount(0);
  await expect(page.getByText("Rpg One")).toHaveCount(0);
  await page.getByLabel(/^3만원 이하 \(2\)/).check({ force: true });
  await expect(page.getByText("Action Two").first()).toBeVisible();
  await expect(page.getByText("Rpg One")).toHaveCount(0);
  await page.getByLabel(/^3만원 이하/).uncheck({ force: true });
  await expect(page.getByText("Rpg One").first()).toBeVisible();
});

test.describe("library filters (status / rating / stars from synced data)", () => {
  async function setup(page: Page) {
    await mockApis(page, base);
    await mockGenreGames(page);
    await mockLibrary(page, [1, 2, 3], {
      statusMap: { 1: "completed", 2: "playing" },
      ratingMap: { 1: "like", 3: "dislike" },
      starMap: { 2: 5 },
    });
    await loadLibrary(page);
    await expect(page.getByText("Action One").first()).toBeVisible();
  }
  const open = (page: Page, title: string) =>
    page.locator(".fieldToggle", { hasText: title }).first().click();

  test("진행 상태 filter", async ({ page }) => {
    await setup(page);
    await open(page, "진행 상태");
    await page.getByLabel(/^완료 \(/).check({ force: true });
    await expect(page.getByText("Action One").first()).toBeVisible();
    await expect(page.getByText("Action Two")).toHaveCount(0);
    await expect(page.getByText("Rpg One")).toHaveCount(0);
  });

  test("추천 filter (single-select)", async ({ page }) => {
    await setup(page);
    await open(page, "추천");
    await page.getByLabel(/비추천 \(/).check({ force: true });
    await expect(page.getByText("Rpg One").first()).toBeVisible();
    await expect(page.getByText("Action One")).toHaveCount(0);
    await expect(page.getByText("Action Two")).toHaveCount(0);
  });

  test("a reload (pull-to-refresh) keeps the tab and filters; a new tab starts on defaults", async ({
    page,
  }) => {
    await setup(page);
    await page.getByLabel(/^액션 \(2\)/).check({ force: true });
    await expect(page.getByText("Rpg One")).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole("heading", { name: "Library", exact: true })).toBeVisible();
    await expect(page.getByText("Action One").first()).toBeVisible();
    await expect(page.getByText("Rpg One")).toHaveCount(0);
    await expect(page.getByLabel(/^액션 \(2\)/)).toBeChecked();

    const fresh = await page.context().newPage();
    await mockApis(fresh, base);
    await mockGenreGames(fresh);
    await fresh.goto("/");
    await expect(fresh.getByRole("heading", { name: "Wishlist", exact: true })).toBeVisible();
  });

  test("별점 filter", async ({ page }) => {
    await setup(page);
    await open(page, "별점");
    // options are SVG stars, no text - the list is ordered 5 stars first
    await page
      .locator(".filterGroup", { hasText: "별점" })
      .locator(".sortCheck input")
      .first()
      .check({ force: true });
    await expect(page.getByText("Action Two").first()).toBeVisible();
    await expect(page.getByText("Action One")).toHaveCount(0);
    await expect(page.getByText("Rpg One")).toHaveCount(0);
  });
});

test("switching accounts drops the previous account's synced status/ratings", async ({ page }) => {
  const A = "76561198000000000";
  const B = "76561198000000001";
  await mockApis(page, base);
  await mockGenreGames(page);
  await mockLibrary(page, [1, 2, 3]);
  // per-account sync: A has data, B has none
  await page.route("**/api/sync**", (r) => {
    if (r.request().method() !== "GET") return r.fulfill({ json: {} });
    const id = new URL(r.request().url()).searchParams.get("steamid");
    return r.fulfill({
      json:
        id === A
          ? { configured: true, statusMap: { 1: "completed" }, ratingMap: { 1: "like" } }
          : { configured: true },
    });
  });
  await loadLibrary(page);
  await expect(page.getByText("Action One").first()).toBeVisible();
  // account A: one game has a status, the other two show "상태 없음"
  await expect(page.getByText("상태 없음")).toHaveCount(2);

  await page.getByRole("button", { name: "계정 변경" }).click();
  await page.getByPlaceholder("Steam ID64").fill(B);
  await page.getByRole("button", { name: "라이브러리 가져오기" }).click();
  await expect(page.getByText("Action One").first()).toBeVisible();
  // account A's "완료" badge must not leak onto account B's library
  await expect(page.getByText("상태 없음")).toHaveCount(3);
});

test("sync write protection: a second device is locked until it enters the owner's code", async ({
  page,
}) => {
  const OWNER = "c".repeat(64);
  const seenOnPost: string[] = [];
  await mockApis(page, base);
  await mockGenreGames(page);
  await mockLibrary(page, [1, 2, 3]);
  // stand-in for /api/sync's claim logic: OWNER's token owns the record
  await page.route("**/api/sync**", (r) => {
    const token = r.request().headers()["x-sync-token"] ?? "";
    if (r.request().method() === "GET")
      return r.fulfill({ json: { configured: true, linked: token === OWNER } });
    seenOnPost.push(token);
    return token === OWNER
      ? r.fulfill({ json: { ok: true, linked: true } })
      : r.fulfill({ status: 403, json: { error: "locked", locked: true } });
  });
  await loadLibrary(page);
  await expect(page.getByText("Action One").first()).toBeVisible();

  // this browser minted its own random 64-hex token and the menu says it's not connected
  await page.getByTitle("더보기").click();
  await expect(page.locator(".moreActionsTag.warn", { hasText: "연결 필요" })).toBeVisible();
  await page.getByText("기기 동기화", { exact: false }).first().click();
  await expect(page.getByText("변경 내용이 서버에 저장되지 않아요")).toBeVisible();

  // entering the wrong shape is refused, the right code connects (folded under the Steam sign-in)
  await page.getByText("Steam 로그인 없이 코드로 연결").click();
  await page.getByPlaceholder("코드를 붙여 넣으세요").fill("not-a-code");
  await page.getByRole("button", { name: "연결", exact: true }).click();
  await expect(page.getByText("코드 형식이 올바르지 않아요")).toBeVisible();
  await page.getByPlaceholder("코드를 붙여 넣으세요").fill(OWNER);
  await page.getByRole("button", { name: "연결", exact: true }).click();
  await expect(page.getByText("이 기기가 이 기록에 연결돼 있어요")).toBeVisible();
  const stored = await page.evaluate(() => localStorage.getItem("syncToken:76561198000000000"));
  expect(stored).toBe(OWNER);
  for (const t of seenOnPost) expect(t).toMatch(/^[0-9a-f]{64}$/);
});
