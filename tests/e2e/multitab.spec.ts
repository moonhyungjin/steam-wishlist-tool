import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { STEAM_ID, loadLibrary, mockApis, mockLibrary } from "./helpers";
import { applyOpsChecked, emptyMaps, parseOps, type SyncMaps } from "../../app/syncOps";

// Several tabs of ONE browser (pages of one context = one localStorage) against an in-test stand-in
// for /api/sync that applies ops the way the real route does (parseOps + decideOps: an op whose
// base no longer matches is a conflict; a delete is an HDEL with no tombstone). Each tab's network
// can be cut on its own.
const games = [
  { appid: 1, name: "Alpha Game", priceValue: 1000000 },
  { appid: 2, name: "Bravo Game", priceValue: 1000000 },
];
type Server = { maps: SyncMaps };
type Net = { down: boolean };

async function tab(context: BrowserContext, server: Server, net: Net = { down: false }) {
  const page = await context.newPage();
  await mockApis(page, games);
  await mockLibrary(page, [1, 2]);
  await page.route("**/api/sync**", (r) => {
    if (net.down) return r.fulfill({ status: 503, json: { error: "down" } });
    if (r.request().method() === "GET")
      return r.fulfill({ json: { configured: true, linked: true, exists: true, ...server.maps } });
    const { ops, dropped } = parseOps(r.request().postDataJSON().ops)!;
    const out = applyOpsChecked(server.maps, ops);
    server.maps = out.maps;
    return r.fulfill({ json: { ok: true, linked: true, dropped, conflicts: out.conflicts } });
  });
  return { page, net };
}
async function seedMerged(context: BrowserContext) {
  // skip the one-time catch-up upload, which isn't what these tests are about
  await context.addInitScript((id) => localStorage.setItem(`syncMerged:${id}`, "1"), STEAM_ID);
}
const row = (page: Page, name: string) => page.locator("article", { hasText: name });
async function pickStatus(page: Page, name: string, label: string) {
  await row(page, name).getByTitle("진행 상태").click();
  await row(page, name).locator(".statusOption", { hasText: label }).click();
}
// The first tab enters the id; later tabs find it remembered, with the library cached.
async function openAll(...tabs: { page: Page }[]) {
  await loadLibrary(tabs[0].page);
  await expect(row(tabs[0].page, "Alpha Game")).toBeVisible();
  for (const t of tabs.slice(1)) {
    await t.page.goto("/");
    await t.page.getByRole("button", { name: "라이브러리", exact: true }).click();
    await expect(row(t.page, "Alpha Game")).toBeVisible();
  }
}
const backOnline = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("online")));
const queued = (page: Page) =>
  page.evaluate(() =>
    Object.keys(localStorage)
      .filter((k) => k.startsWith("syncQueue:"))
      .map((k) => JSON.parse(localStorage.getItem(k)!).ops.length as number)
      .reduce((a, b) => a + b, 0),
  );

test("a tab closed with unsent changes doesn't lose them: another tab takes them over", async ({
  browser,
}) => {
  const server: Server = { maps: emptyMaps() };
  const context = await browser.newContext();
  await seedMerged(context);
  const a = await tab(context, server);
  const b = await tab(context, server);
  await openAll(a, b);
  a.net.down = b.net.down = true;

  await pickStatus(a.page, "Alpha Game", "플레이중");
  await pickStatus(b.page, "Bravo Game", "하차");
  await a.page.close(); // closed before it could send

  b.net.down = false;
  await backOnline(b.page);
  await expect.poll(() => server.maps.statusMap[2]).toBe("dropped");
  // a later tab picks up whatever is still saved
  const c = await tab(context, server);
  await c.page.goto("/");
  await c.page.getByRole("button", { name: "라이브러리", exact: true }).click();
  await expect.poll(() => server.maps.statusMap[1], { timeout: 3000 }).toBe("playing");
});

test("a change made offline survives closing the whole browser and is sent on the next visit", async ({
  browser,
}) => {
  const server: Server = { maps: emptyMaps() };
  const first = await browser.newContext();
  await seedMerged(first);
  const a = await tab(first, server);
  await loadLibrary(a.page);
  a.net.down = true;
  await pickStatus(a.page, "Alpha Game", "플레이중");
  await expect.poll(() => queued(a.page)).toBe(1);
  const saved = await first.storageState();
  await first.close();
  expect(server.maps.statusMap).toEqual({});

  const second = await browser.newContext({ storageState: saved });
  const b = await tab(second, server);
  await b.page.goto("/");
  await b.page.getByRole("button", { name: "라이브러리", exact: true }).click();
  await expect.poll(() => server.maps.statusMap[1]).toBe("playing");
  await expect.poll(() => queued(b.page)).toBe(0);
});

test("two open tabs going back online both deliver their own offline changes", async ({
  browser,
}) => {
  const server: Server = { maps: emptyMaps() };
  const context = await browser.newContext();
  await seedMerged(context);
  const a = await tab(context, server);
  const b = await tab(context, server);
  await openAll(a, b);
  a.net.down = b.net.down = true;
  await pickStatus(a.page, "Alpha Game", "플레이중");
  await pickStatus(b.page, "Bravo Game", "하차");
  a.net.down = b.net.down = false;
  await backOnline(a.page);
  await backOnline(b.page);
  await expect.poll(() => server.maps.statusMap).toEqual({ 1: "playing", 2: "dropped" });
});

// A change made offline on top of a value that has since changed is refused as a conflict and
// shown, instead of overwriting (here: bringing back) what the other tab did later.
test("a change held offline in one tab doesn't bring back an entry deleted later in another", async ({
  browser,
}) => {
  const server: Server = { maps: emptyMaps() };
  server.maps.statusMap = { 1: "completed" };
  const context = await browser.newContext();
  await seedMerged(context);
  const a = await tab(context, server);
  const b = await tab(context, server);
  await openAll(a, b);
  for (const t of [a, b])
    await expect(row(t.page, "Alpha Game").getByTitle("진행 상태")).toHaveText(/완료/);
  a.net.down = true;
  await pickStatus(a.page, "Alpha Game", "플레이중"); // 1st: held in a
  await pickStatus(b.page, "Alpha Game", "완료"); // 2nd: clears it, reaches the server
  await expect.poll(() => 1 in server.maps.statusMap).toBe(false);

  a.net.down = false;
  await backOnline(a.page);
  await expect(a.page.locator(".syncBanner", { hasText: "다시 적용" })).toBeVisible();
  expect(1 in server.maps.statusMap).toBe(false); // the user's last action was the delete
  // the conflicted tab shows the server's state again, not its refused change
  await expect(row(a.page, "Alpha Game").getByTitle("진행 상태")).not.toHaveText(/플레이중/);
});

// KNOWN LIMIT (ABA): the server keeps no record of deletions, so an entry that was added and then
// removed elsewhere looks exactly like one that was never there. A change made offline against
// "nothing there" still applies, and the removal is undone.
test("KNOWN: an offline add against an entry added and removed in another tab brings it back", async ({
  browser,
}) => {
  test.fail();
  const server: Server = { maps: emptyMaps() };
  const context = await browser.newContext();
  await seedMerged(context);
  const a = await tab(context, server);
  const b = await tab(context, server);
  await openAll(a, b);
  a.net.down = true;
  await pickStatus(a.page, "Alpha Game", "플레이중"); // held in a, expecting no entry
  await pickStatus(b.page, "Alpha Game", "완료");
  await expect.poll(() => server.maps.statusMap[1]).toBe("completed");
  await pickStatus(b.page, "Alpha Game", "완료"); // cleared again
  await expect.poll(() => 1 in server.maps.statusMap).toBe(false);

  a.net.down = false;
  await backOnline(a.page);
  await a.page.waitForTimeout(1000);
  expect(1 in server.maps.statusMap).toBe(false);
});

test("a conflicted change can be re-applied or discarded from the sync banner", async ({
  browser,
}) => {
  const server: Server = { maps: emptyMaps() };
  server.maps.statusMap = { 1: "completed", 2: "completed" };
  const context = await browser.newContext();
  await seedMerged(context);
  const a = await tab(context, server);
  const b = await tab(context, server);
  await openAll(a, b);
  for (const t of [a, b])
    await expect(row(t.page, "Bravo Game").getByTitle("진행 상태")).toHaveText(/완료/);
  a.net.down = true;
  await pickStatus(a.page, "Alpha Game", "플레이중");
  await pickStatus(a.page, "Bravo Game", "플레이중");
  await pickStatus(b.page, "Alpha Game", "하차");
  await expect.poll(() => server.maps.statusMap[1]).toBe("dropped");

  a.net.down = false;
  await backOnline(a.page);
  const banner = a.page.locator(".syncBanner", { hasText: "다시 적용" });
  await expect(banner).toContainText("1개");
  await expect.poll(() => server.maps.statusMap).toEqual({ 1: "dropped", 2: "playing" });
  await expect(row(a.page, "Alpha Game").getByTitle("진행 상태")).toHaveText(/하차/);

  await banner.getByRole("button", { name: "다시 적용" }).click();
  await expect(banner).toBeHidden();
  await expect.poll(() => server.maps.statusMap[1]).toBe("playing");

  // and once more, this time thrown away
  a.net.down = true;
  await pickStatus(a.page, "Alpha Game", "완료");
  server.maps = { ...server.maps, statusMap: { ...server.maps.statusMap, 1: "dropped" } };
  a.net.down = false;
  await backOnline(a.page);
  await expect(banner).toBeVisible();
  await banner.getByRole("button", { name: "버리기" }).click();
  await expect(banner).toBeHidden();
  await expect(row(a.page, "Alpha Game").getByTitle("진행 상태")).toHaveText(/하차/);
  expect(server.maps.statusMap[1]).toBe("dropped");
  expect(
    await a.page.evaluate((id) => localStorage.getItem(`syncConflicts:${id}`), STEAM_ID),
  ).toBeNull();
});

test("the old shared queue left by an earlier version is sent and removed", async ({ browser }) => {
  const server: Server = { maps: emptyMaps() };
  const context = await browser.newContext();
  await seedMerged(context);
  await context.addInitScript((id) => {
    if (sessionStorage.getItem("seeded")) return;
    sessionStorage.setItem("seeded", "1");
    localStorage.setItem(
      `syncQueue:${id}`,
      JSON.stringify({ ops: [{ map: "starMap", appid: 2, op: "set", value: 4 }], paused: false }),
    );
  }, STEAM_ID);
  const a = await tab(context, server);
  await loadLibrary(a.page);
  await expect.poll(() => server.maps.starMap).toEqual({ 2: 4 });
  await expect
    .poll(() => a.page.evaluate((id) => localStorage.getItem(`syncQueue:${id}`), STEAM_ID))
    .toBeNull();
});

test("a tab in the background keeps its unsent changes; they aren't taken while it's open", async ({
  browser,
}) => {
  const server: Server = { maps: emptyMaps() };
  const context = await browser.newContext();
  await seedMerged(context);
  const a = await tab(context, server);
  await openAll(a);
  a.net.down = true;
  await pickStatus(a.page, "Alpha Game", "플레이중");
  const b = await tab(context, server);
  await b.page.goto("/");
  await b.page.getByRole("button", { name: "라이브러리", exact: true }).click();
  await b.page.bringToFront(); // a is now a background tab
  await b.page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await b.page.waitForTimeout(500);
  const keys = await b.page.evaluate(() =>
    Object.keys(localStorage).filter((k) => k.startsWith("syncQueue:")),
  );
  expect(keys).toHaveLength(1); // still a's own key
  expect(server.maps.statusMap).toEqual({});
  a.net.down = false;
  await backOnline(a.page);
  await expect.poll(() => server.maps.statusMap[1]).toBe("playing");
});
