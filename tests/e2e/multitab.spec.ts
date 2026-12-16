import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { STEAM_ID, loadLibrary, mockApis, mockLibrary } from "./helpers";
import { applyOps, emptyMaps, type SyncMaps, type SyncOp } from "../../app/syncOps";

// Several tabs of ONE browser (pages of one context = one localStorage) against an in-test stand-in
// for /api/sync that applies ops the way the real route does (last arrival wins, a delete is an
// HDEL with no tombstone). Each tab's network can be cut on its own.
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
    const ops = (r.request().postDataJSON() as { ops: SyncOp[] }).ops;
    server.maps = applyOps(server.maps, ops);
    return r.fulfill({ json: { ok: true, linked: true } });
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

test("KNOWN: a tab closed with unsent changes loses them when another tab saves its own queue", async ({
  browser,
}) => {
  test.fail(); // the queue is one localStorage key per account, written whole by every tab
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

// The order changes reach the server, not the order the user made them, decides the result. This
// is the same between two devices; nothing on the server records when a change was made.
test("KNOWN: a change held offline in one tab brings back an entry deleted later in another", async ({
  browser,
}) => {
  test.fail();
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
  await a.page.waitForTimeout(1000);
  expect(1 in server.maps.statusMap).toBe(false); // the user's last action was the delete
});
