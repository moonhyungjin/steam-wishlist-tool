import { expect, test, type Page } from "@playwright/test";
import { fullGame, loadLibrary, loadWishlist, mockApis, mockLibrary } from "./helpers";

test("lowest-price markers show only on discounted games", async ({ page }) => {
  await mockApis(
    page,
    [
      // on sale, current price 10,000 vs recorded low 5,000 -> not at the low
      { appid: 1, name: "Sale Not Low", priceValue: 1000000, discountPercent: 50 },
      // on sale at exactly the recorded low
      { appid: 2, name: "Sale At Low", priceValue: 500000, discountPercent: 75 },
      // full price - must never carry a marker
      { appid: 3, name: "Full Price", priceValue: 2000000 },
    ],
    { 1: 5000, 2: 5000, 3: 1000 },
  );
  await loadWishlist(page);

  await expect(page.getByText("Sale Not Low").first()).toBeVisible();
  await expect(page.locator(".chip.notLowestPrice")).toHaveCount(1);
  await expect(page.locator(".chip.lowestPriceChip")).toHaveCount(1);
  await expect(page.locator(".chip.noPriceData")).toHaveCount(0);
  // the full-price game's chip is a plain price chip
  await expect(page.locator(".chip", { hasText: "20,000" }).first()).not.toHaveClass(
    /lowestPriceChip|notLowestPrice|noPriceData/,
  );
});

test("one load checks every discounted game's low, and one never answered shows ❔", async ({
  page,
}) => {
  const games = Array.from({ length: 61 }, (_, i) => ({
    appid: 100 + i,
    name: `Sale ${i}`,
    priceValue: 1000000,
    discountPercent: 50,
  }));
  await mockApis(page, games);
  // Like the real route: at most 40 lookups per request, the rest left out of the answer; 160 is
  // never answered (ITAD unreachable for it).
  await page.route("**/api/lowestprice**", (r) => {
    const ids = new URL(r.request().url()).searchParams.get("appids")!.split(",").map(Number);
    const prices: Record<number, unknown> = {};
    for (const id of ids.slice(0, 40))
      if (id !== 160)
        prices[id] = { amount: 5000, currency: "KRW", cut: 50, shop: "Steam", timestamp: null };
    return r.fulfill({ json: { prices, configured: true } });
  });
  await loadWishlist(page);
  await expect(page.locator(".chip.notLowestPrice").first()).toBeVisible();
  // Only 160 is left without an answer - scroll through the virtual list to see every row.
  const unchecked = new Set<string>();
  const list = page.locator(".gameList");
  for (let y = 0; y < 61 * 200; y += 400) {
    await list.evaluate((el, top) => el.scrollTo(0, top), y);
    for (const t of await page
      .locator("article.game:has(.chip.lowestUnchecked) h3")
      .allTextContents())
      unchecked.add(t.trim());
  }
  expect([...unchecked]).toEqual(["Sale 60"]);
});

test("a game whose sale ended drops its marker after a refresh (stale-low regression)", async ({
  page,
}) => {
  let saleOver = false;
  await mockApis(
    page,
    () => [
      saleOver
        ? { appid: 7, name: "Ended Sale", priceValue: 2000000 }
        : { appid: 7, name: "Ended Sale", priceValue: 1000000, discountPercent: 50 },
    ],
    { 7: 5000 },
  );
  await loadWishlist(page);
  await expect(page.locator(".chip.notLowestPrice")).toHaveCount(1);

  saleOver = true;
  await page.getByRole("button", { name: "찜목록 새로고침" }).click();
  await expect(page.locator(".chip", { hasText: "20,000" })).toBeVisible();
  await expect(
    page.locator(".chip.notLowestPrice, .chip.lowestPriceChip, .chip.noPriceData"),
  ).toHaveCount(0);
});

test("a 900-game wishlist stays virtualized and loads quickly", async ({ page }) => {
  const games = Array.from({ length: 900 }, (_, i) => ({
    appid: 1000 + i,
    name: `Game ${i}`,
    priceValue: 1000000,
    discountPercent: i % 3 === 0 ? 30 : 0,
  }));
  await mockApis(page, games);
  const t0 = Date.now();
  await loadWishlist(page);
  await expect(page.getByText("Game 0").first()).toBeVisible();
  const ms = Date.now() - t0;
  console.log(`900 games: first row visible after ${ms}ms`);
  const rendered = await page.getByText(/^Game \d+$/).count();
  expect(rendered).toBeLessThan(60);
  expect(ms).toBeLessThan(5000);
});

const FILTER_GAMES = [
  { appid: 1, name: "Alpha Sale", priceValue: 1000000, discountPercent: 50 },
  { appid: 2, name: "Bravo Low", priceValue: 500000, discountPercent: 75 },
  { appid: 3, name: "Charlie Full", priceValue: 2000000 },
  { appid: 4, name: "Delta Sale", priceValue: 800000, discountPercent: 20 },
];
// Alpha: sale but not at its low; Bravo: sale at its low; Delta: sale, no ITAD data (not returned)
const FILTER_LOWS = { 1: 5000, 2: 5000 };

const visibleNames = (page: import("@playwright/test").Page) =>
  page
    .getByText(/^(Alpha|Bravo|Charlie|Delta) /)
    .evaluateAll((els) => [...new Set(els.map((e) => e.textContent?.trim()))]);

test("name search narrows the list", async ({ page }) => {
  await mockApis(page, FILTER_GAMES, FILTER_LOWS);
  await loadWishlist(page);
  await expect(page.getByText("Alpha Sale").first()).toBeVisible();
  await page.getByPlaceholder("게임 이름 검색").fill("brav");
  await expect(page.getByText("Bravo Low").first()).toBeVisible();
  await expect(page.getByText("Alpha Sale")).toHaveCount(0);
  await expect(page.getByText("Charlie Full")).toHaveCount(0);
});

test("the 할인 중 filter keeps only discounted games", async ({ page }) => {
  await mockApis(page, FILTER_GAMES, FILTER_LOWS);
  await loadWishlist(page);
  await expect(page.getByText("Charlie Full").first()).toBeVisible();
  await page
    .getByLabel(/^할인 중/)
    .first()
    .check({ force: true });
  await expect(page.getByText("Charlie Full")).toHaveCount(0);
  expect(await visibleNames(page)).toEqual(
    expect.arrayContaining(["Alpha Sale", "Bravo Low", "Delta Sale"]),
  );
});

test("최저가 아닌 게임 제외 drops only the confirmed not-at-low game", async ({ page }) => {
  await mockApis(page, FILTER_GAMES, FILTER_LOWS);
  await loadWishlist(page);
  await expect(page.locator(".chip.notLowestPrice")).toHaveCount(1);
  await page.getByLabel("최저가 아닌 게임 제외").check({ force: true });
  await expect(page.getByText("Alpha Sale")).toHaveCount(0); // ❌ - excluded
  await expect(page.getByText("Bravo Low").first()).toBeVisible(); // 🏷️ at its low
  await expect(page.getByText("Charlie Full").first()).toBeVisible(); // full price - never judged
  await expect(page.getByText("Delta Sale").first()).toBeVisible(); // no ITAD data - kept
});

test("sorting by discount puts the deepest sale first and full price last", async ({ page }) => {
  await mockApis(page, FILTER_GAMES, FILTER_LOWS);
  await loadWishlist(page);
  await page.getByText("할인율 높은순").first().click();
  await expect
    .poll(async () => (await visibleNames(page)).join("|"))
    .toBe("Bravo Low|Alpha Sale|Delta Sale|Charlie Full");
});

test("creating a purchase poll: pick two games, get a share link", async ({ page }) => {
  await mockApis(page, FILTER_GAMES, FILTER_LOWS);
  let posted: { candidates: { appid: number; price: string }[]; question: string } | null = null;
  await page.route("**/api/poll", async (r) => {
    posted = r.request().postDataJSON();
    await r.fulfill({ json: { pollId: "abc123" } });
  });
  await loadWishlist(page);
  await expect(page.getByText("Alpha Sale").first()).toBeVisible();

  await page.getByTitle("더보기").click();
  await page.getByText("구매 투표 만들기").click();
  const create = page.getByRole("button", { name: "투표 링크 만들기" });
  await expect(create).toBeDisabled(); // needs at least 2 picks

  await page.getByText("Alpha Sale").first().click();
  await expect(create).toBeDisabled();
  await page.getByText("Bravo Low").first().click();
  await expect(create).toBeEnabled();
  await create.click();

  await expect(page.getByText("투표 링크가 만들어졌어요!")).toBeVisible();
  await expect(page.locator(".pollLinkInput")).toHaveValue(/\/poll\/abc123$/);
  expect(posted!.candidates.map((c) => c.appid).sort()).toEqual([1, 2]);
  expect(posted!.candidates.every((c) => c.price !== "")).toBe(true); // a purchase poll shows prices
  expect(posted!.question).toBe("어떤 게임을 살까요?");
});

test("the refresh button shows a 'due' dot after a day and clears it after refreshing", async ({
  page,
}) => {
  await mockApis(page, FILTER_GAMES, FILTER_LOWS);
  await loadWishlist(page);
  await expect(page.getByText("Alpha Sale").first()).toBeVisible();
  // a refresh just completed -> nothing due
  await expect(page.locator(".refreshBtn .refreshDot")).toHaveCount(0);

  // pretend the last refresh was 25h ago, then reload (data restores from the local cache)
  await page.evaluate(() =>
    localStorage.setItem("wishlist:refreshedAt", String(Date.now() - 25 * 60 * 60 * 1000)),
  );
  await page.reload();
  await expect(page.getByText("Alpha Sale").first()).toBeVisible();
  await expect(page.locator(".refreshBtn .refreshDot")).toHaveCount(1);

  await page.getByRole("button", { name: /찜목록 새로고침/ }).click();
  await expect(page.locator(".refreshBtn .refreshDot")).toHaveCount(0);
});

// Region change: every price field is in the old currency. A game the new region doesn't return
// (or a request that fails) must not keep the old price, in the list or in the cache that gets
// stamped with the new region.
async function pickCountry(page: Page, label: string) {
  await page.getByTitle("더보기").click();
  await page.locator(".moreActionsMenu").getByText("국가 설정").click();
  await page.locator(".countryOption", { hasText: label }).click();
}
async function mockRegionalGames(page: Page, usFails: () => boolean) {
  await page.route("**/api/games**", (r) => {
    const url = new URL(r.request().url());
    const ids = (url.searchParams.get("appids") ?? "").split(",").map(Number);
    const us = url.searchParams.get("cc") === "US";
    if (us && usFails()) return r.fulfill({ status: 502, json: { error: "Steam 요청 실패" } });
    const out: Record<number, unknown> = {};
    for (const id of ids) {
      // game 2 isn't sold in the US store: Steam leaves it out of the answer
      if (us && id === 2) continue;
      out[id] = fullGame({
        appid: id,
        name: `Game ${id}`,
        priceValue: us ? 999 : 1000000,
        price: us ? "$9.99" : "₩ 10,000",
      });
    }
    return r.fulfill({ json: { games: out } });
  });
}
const cachedPrices = (page: Page) =>
  page.evaluate(() => {
    const c = JSON.parse(localStorage.getItem("wishlist:cache") ?? "null");
    if (!c) return null;
    const games = c.games as Record<string, { price: string }>;
    return { country: c.country, prices: Object.values(games).map((g) => g.price) };
  });

test("a region change leaves no old-currency price behind, even for games the new region omits", async ({
  page,
}) => {
  await mockApis(
    page,
    [1, 2].map((appid) => ({ appid, name: `Game ${appid}`, priceValue: 1000000 })),
  );
  await mockRegionalGames(page, () => false);
  await loadWishlist(page);
  await expect(page.locator(".chip", { hasText: "₩ 10,000" })).toHaveCount(2);

  await pickCountry(page, "미국");
  await expect(page.locator(".chip", { hasText: "$9.99" })).toHaveCount(1);
  await expect(page.locator(".chip", { hasText: "₩" })).toHaveCount(0);
  await expect.poll(() => cachedPrices(page)).toEqual({ country: "US", prices: ["$9.99", ""] });

  // and back: KR -> US -> KR restores won prices for both
  await pickCountry(page, "대한민국");
  await expect(page.locator(".chip", { hasText: "₩ 10,000" })).toHaveCount(2);
  await expect(page.locator(".chip", { hasText: "$" })).toHaveCount(0);
  await expect
    .poll(() => cachedPrices(page))
    .toEqual({ country: "KR", prices: ["₩ 10,000", "₩ 10,000"] });
});

test("a failed price request after a region change doesn't keep the old currency, and is retried", async ({
  page,
}) => {
  let usFails = true;
  let usCalls = 0;
  await mockApis(
    page,
    [1, 2].map((appid) => ({ appid, name: `Game ${appid}`, priceValue: 1000000 })),
  );
  await mockRegionalGames(page, () => {
    usCalls++;
    // the first US request fails, the retry gets through
    const fail = usFails;
    usFails = false;
    return fail;
  });
  await loadWishlist(page);
  await expect(page.locator(".chip", { hasText: "₩ 10,000" })).toHaveCount(2);

  await pickCountry(page, "미국");
  await expect(page.locator(".chip", { hasText: "₩" })).toHaveCount(0);
  await expect(page.locator(".chip", { hasText: "$9.99" })).toHaveCount(1);
  expect(usCalls).toBe(2);
  await expect.poll(() => cachedPrices(page)).toEqual({ country: "US", prices: ["$9.99", ""] });
});

test("a library load still running under the old region can't bring its prices back", async ({
  page,
}) => {
  await mockApis(
    page,
    [1, 2].map((appid) => ({ appid, name: `Game ${appid}`, priceValue: 1000000 })),
  );
  await mockLibrary(page, [1, 2]);
  let releaseKr!: () => void;
  const krGate = new Promise<void>((r) => (releaseKr = r));
  let krAsked!: () => void;
  const krSeen = new Promise<void>((r) => (krAsked = r));
  await page.route("**/api/games**", async (r) => {
    const url = new URL(r.request().url());
    const ids = (url.searchParams.get("appids") ?? "").split(",").map(Number);
    const us = url.searchParams.get("cc") === "US";
    if (!us) {
      krAsked();
      await krGate; // the old-region answer arrives late
    }
    const out: Record<number, unknown> = {};
    for (const id of ids)
      out[id] = fullGame({
        appid: id,
        name: `Game ${id}`,
        priceValue: us ? 999 : 1000000,
        price: us ? "$9.99" : "₩ 10,000",
      });
    return r.fulfill({ json: { games: out } }).catch(() => {});
  });
  let posted: { candidates: { price: string }[] } | null = null;
  await page.route("**/api/poll", async (r) => {
    posted = r.request().postDataJSON();
    await r.fulfill({ json: { pollId: "abc123" } });
  });

  await loadLibrary(page);
  await krSeen;
  await pickCountry(page, "미국");
  releaseKr();
  await expect(page.getByText("Game 2").first()).toBeVisible();
  await page.waitForTimeout(500); // let a late old-region answer land, if it's going to

  await page.getByTitle("더보기").click();
  await page.locator(".moreActionsMenu").getByText("플레이 투표 만들기").click();
  await page.getByText("Game 1").first().click();
  await page.getByText("Game 2").first().click();
  await page.getByRole("button", { name: "투표 링크 만들기" }).click();
  await expect(page.getByText("투표 링크가 만들어졌어요!")).toBeVisible();
  // a play poll carries no price at all, so no old-region price can reach it
  expect(posted!.candidates.map((c) => c.price)).toEqual(["", ""]);
  const cached = await page.evaluate(() => {
    const c = JSON.parse(localStorage.getItem("library:cache") ?? "null");
    const games = c.games as Record<string, { price: string }>;
    return { country: c.country, prices: Object.values(games).map((g) => g.price) };
  });
  expect(cached).toEqual({ country: "US", prices: ["$9.99", "$9.99"] });
});

// A browser not linked to the account still makes and shares polls; the poll just isn't put in
// "내가 만든 투표", so the link bar says to copy it - one line, no dialog.
for (const listed of [false, true])
  test(`poll link bar ${listed ? "has no note when the poll was listed" : "tells an unlinked browser to copy the link"}`, async ({
    page,
  }) => {
    await mockApis(page, FILTER_GAMES, FILTER_LOWS);
    let token: string | undefined;
    await page.route("**/api/poll", async (r) => {
      token = r.request().headers()["x-sync-token"];
      await r.fulfill({ json: { pollId: "abc123", listed } });
    });
    await loadWishlist(page);
    await page.getByTitle("더보기").click();
    await page.getByText("구매 투표 만들기").click();
    await page.getByText("Alpha Sale").first().click();
    await page.getByText("Bravo Low").first().click();
    await page.getByRole("button", { name: "투표 링크 만들기" }).click();
    await expect(page.getByText("투표 링크가 만들어졌어요!")).toBeVisible();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    await expect(page.locator(".pollBarNote")).toHaveCount(listed ? 0 : 1);
  });

test("내가 만든 투표 shows 제거 only to a browser that may edit the list", async ({ page }) => {
  await mockApis(page, FILTER_GAMES, FILTER_LOWS);
  let canEdit = false;
  const poll = {
    pollId: "abc123",
    question: "어떤 게임을 살까요?",
    createdAt: Date.now(),
    candidateCount: 2,
    totalVotes: 0,
    leader: null,
  };
  await page.route("**/api/my-polls**", (r) =>
    r.fulfill({ json: { configured: true, canEdit, polls: [poll] } }),
  );
  await loadWishlist(page);
  for (const editable of [false, true]) {
    canEdit = editable;
    await page.getByTitle("더보기").click();
    await page.locator(".moreActionsMenu").getByText("내가 만든 투표").click();
    await expect(page.locator(".myPollsItem")).toHaveCount(1);
    await expect(page.locator(".myPollsItem").getByText("링크 복사")).toBeVisible();
    await expect(page.locator(".myPollsItem").getByRole("button", { name: "제거" })).toHaveCount(
      editable ? 1 : 0,
    );
    await page.getByTitle("더보기").click();
    await page.locator(".moreActionsMenu").getByText("내가 만든 투표").click(); // close
  }
});
