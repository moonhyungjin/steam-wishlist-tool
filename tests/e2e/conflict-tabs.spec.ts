import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { STEAM_ID, loadLibrary, mockApis, mockLibrary } from "./helpers";
import { applyOpsChecked, emptyMaps, parseOps, type SyncMaps } from "../../app/syncOps";

// Conflicts kept for the user to decide on, with several tabs of one browser (one localStorage)
// getting, resolving and showing them at once. Same stand-in server rules as multitab.spec.ts.
const games = [1, 2, 3, 4].map((appid) => ({ appid, name: `Game ${appid}x`, priceValue: 1000000 }));
type Server = { maps: SyncMaps };
type Net = { down: boolean; hold?: Promise<void> };

async function tab(context: BrowserContext, server: Server, net: Net = { down: false }) {
  const page = await context.newPage();
  await mockApis(page, games);
  await mockLibrary(page, [1, 2, 3, 4]);
  await page.route("**/api/sync**", async (r) => {
    if (net.down) return r.fulfill({ status: 503, json: { error: "down" } });
    if (r.request().method() === "GET")
      return r.fulfill({ json: { configured: true, linked: true, exists: true, ...server.maps } });
    const { ops, dropped } = parseOps(r.request().postDataJSON().ops)!;
    await net.hold;
    const out = applyOpsChecked(server.maps, ops);
    server.maps = out.maps;
    return r.fulfill({ json: { ok: true, linked: true, dropped, conflicts: out.conflicts } });
  });
  return { page, net };
}
async function setup(
  browser: import("@playwright/test").Browser,
  statusMap: Record<number, string>,
) {
  const server: Server = { maps: emptyMaps() };
  server.maps.statusMap = { ...statusMap };
  const context = await browser.newContext();
  await context.addInitScript((id) => localStorage.setItem(`syncMerged:${id}`, "1"), STEAM_ID);
  return { server, context };
}
const row = (page: Page, n: number) => page.locator("article", { hasText: `Game ${n}x` });
async function pickStatus(page: Page, n: number, label: string) {
  await row(page, n).getByTitle("진행 상태").click();
  await row(page, n).locator(".statusOption", { hasText: label }).click();
}
async function openAll(...tabs: { page: Page }[]) {
  await loadLibrary(tabs[0].page);
  await expect(row(tabs[0].page, 1)).toBeVisible();
  for (const t of tabs.slice(1)) {
    await t.page.goto("/");
    await t.page.getByRole("button", { name: "라이브러리", exact: true }).click();
    await expect(row(t.page, 1)).toBeVisible();
  }
}
const online = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("online")));
const banner = (page: Page) => page.locator(".syncBanner", { hasText: "다시 적용" });
// Every conflicted entry kept in this browser, whatever the storage layout.
const keptConflicts = (page: Page) =>
  page.evaluate(() => {
    const out: string[] = [];
    for (const k of Object.keys(localStorage)) {
      if (!k.startsWith("syncConflict")) continue;
      const v = JSON.parse(localStorage.getItem(k)!);
      for (const o of Array.isArray(v) ? v : [v]) out.push(`${o.map}:${o.appid}`);
    }
    return out.sort();
  });

test("two tabs conflicting at the same moment on different games both keep theirs", async ({
  browser,
}) => {
  for (let round = 0; round < 5; round++) {
    const { server, context } = await setup(browser, { 1: "completed", 2: "completed" });
    const a = await tab(context, server);
    const b = await tab(context, server);
    await openAll(a, b);
    a.net.down = b.net.down = true;
    await pickStatus(a.page, 1, "플레이중");
    await pickStatus(b.page, 2, "플레이중");
    server.maps = { ...server.maps, statusMap: { 1: "dropped", 2: "dropped" } };
    a.net.down = b.net.down = false;
    await Promise.all([online(a.page), online(b.page)]);
    await expect(banner(a.page)).toBeVisible();
    await expect(banner(b.page)).toBeVisible();
    await expect.poll(() => keptConflicts(a.page)).toEqual(["statusMap:1", "statusMap:2"]);
    // each tab's banner catches up with the other's conflict
    await expect(banner(a.page)).toContainText("2개");
    await expect(banner(b.page)).toContainText("2개");
    await context.close();
  }
});

// One conflict on game 1 in tab a, and tab b holding an offline change to `bGame` that will
// conflict too once it's sent.
async function twoTabsWithConflicts(browser: import("@playwright/test").Browser, bGame = 3) {
  const { server, context } = await setup(browser, {
    1: "completed",
    2: "completed",
    3: "completed",
  });
  const a = await tab(context, server);
  const b = await tab(context, server);
  await openAll(a, b);
  a.net.down = b.net.down = true;
  await pickStatus(a.page, 1, "플레이중");
  await pickStatus(b.page, bGame, "하차");
  server.maps = {
    ...server.maps,
    // another device's value, unlike what either tab picked
    statusMap: { ...server.maps.statusMap, 1: "incomplete", [bGame]: "incomplete" },
  };
  a.net.down = false;
  await online(a.page);
  await expect(banner(a.page)).toContainText("1개");
  return { server, context, a, b };
}

test("the same game conflicting in two tabs keeps one entry: the later edit", async ({
  browser,
}) => {
  const { server, context, a, b } = await twoTabsWithConflicts(browser, 1);
  b.net.down = false;
  await online(b.page);
  // a's own conflict on that game is already stored: wait for b's to replace it.
  await expect
    .poll(() =>
      a.page.evaluate(() =>
        Object.keys(localStorage)
          .filter((x) => x.startsWith("syncConflict:"))
          .map((k) => JSON.parse(localStorage.getItem(k)!).value),
      ),
    )
    .toEqual(["dropped"]); // b's edit arrived last
  expect(await keptConflicts(a.page)).toEqual(["statusMap:1"]);
  expect(server.maps.statusMap[1]).toBe("incomplete");
  await context.close();
});

for (const action of ["다시 적용", "버리기"] as const)
  test(`${action} in one tab while another tab gets a new conflict keeps the new one`, async ({
    browser,
  }) => {
    const { server, context, a, b } = await twoTabsWithConflicts(browser);
    // b's conflict comes back only after a's click has run its course
    let release!: () => void;
    b.net.hold = new Promise<void>((r) => (release = r));
    b.net.down = false;
    await online(b.page);
    await banner(a.page).getByRole("button", { name: action }).click();
    await expect(banner(a.page)).toBeHidden();
    release();
    await expect.poll(() => keptConflicts(a.page)).toEqual(["statusMap:3"]);
    await expect(banner(a.page)).toContainText("1개");
    await expect(banner(b.page)).toContainText("1개");
    expect(server.maps.statusMap[1]).toBe(action === "다시 적용" ? "playing" : "incomplete");
    expect(server.maps.statusMap[3]).toBe("incomplete");
    await context.close();
  });

test("resolving in one tab clears the other tab's banner", async ({ browser }) => {
  const { context, a, b } = await twoTabsWithConflicts(browser);
  await expect(banner(b.page)).toContainText("1개"); // b learns of a's conflict
  await banner(b.page).getByRole("button", { name: "버리기" }).click();
  await expect(banner(a.page)).toBeHidden();
  await expect(banner(b.page)).toBeHidden();
  await context.close();
});

test("conflicts survive closing the browser, and stay with their own account", async ({
  browser,
}) => {
  const { server, context, a } = await twoTabsWithConflicts(browser);
  await a.page.evaluate(() =>
    localStorage.setItem(
      "syncConflict:76561198000000999:statusMap:4",
      JSON.stringify({ map: "statusMap", appid: 4, op: "set", value: "playing" }),
    ),
  );
  const saved = await context.storageState();
  await context.close();
  const again = await browser.newContext({ storageState: saved });
  const c = await tab(again, server);
  await c.page.goto("/");
  await c.page.getByRole("button", { name: "라이브러리", exact: true }).click();
  // this account's two (a's, and b's unsent change, taken over and refused), not the other's
  await expect(banner(c.page)).toContainText("2개");
  expect(await keptConflicts(c.page)).toEqual(["statusMap:1", "statusMap:3", "statusMap:4"]);
  await again.close();
});

test("a re-apply whose queue can't be stored keeps the conflict for another try", async ({
  browser,
}) => {
  const { server, context, a } = await twoTabsWithConflicts(browser);
  a.net.down = true; // so nothing goes up from memory either
  await a.page.evaluate(() => {
    const real = Storage.prototype.setItem;
    (window as unknown as { realSetItem: typeof real }).realSetItem = real;
    Storage.prototype.setItem = function (k: string, v: string) {
      if (k.startsWith("syncQueue:")) throw new DOMException("full", "QuotaExceededError");
      return real.call(this, k, v);
    };
  });
  await banner(a.page).getByRole("button", { name: "다시 적용" }).click();
  await a.page.waitForTimeout(300);
  expect(await keptConflicts(a.page)).toEqual(["statusMap:1"]);
  await expect(banner(a.page)).toBeVisible();

  await a.page.evaluate(() => {
    Storage.prototype.setItem = (
      window as unknown as { realSetItem: Storage["setItem"] }
    ).realSetItem;
  });
  a.net.down = false;
  await banner(a.page).getByRole("button", { name: "다시 적용" }).click();
  await expect(banner(a.page)).toBeHidden();
  await expect.poll(() => server.maps.statusMap[1]).toBe("playing");
  expect(await keptConflicts(a.page)).toEqual([]);
  await context.close();
});

test("a conflict that can't be stored stays in the tab's queue, and is kept after a reload", async ({
  browser,
}) => {
  const { server, context } = await setup(browser, { 1: "incomplete" });
  const a = await tab(context, server);
  await openAll(a);
  server.maps.statusMap[1] = "completed"; // another device, unseen here
  await a.page.evaluate(() => {
    const real = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k: string, v: string) {
      if (k.startsWith("syncConflict")) throw new DOMException("full", "QuotaExceededError");
      return real.call(this, k, v);
    };
  });
  await pickStatus(a.page, 1, "플레이중");
  await a.page.waitForTimeout(500);
  expect(await keptConflicts(a.page)).toEqual([]);
  // still in this tab's saved queue
  const queued = await a.page.evaluate(() =>
    Object.keys(localStorage)
      .filter((k) => k.startsWith("syncQueue:"))
      .flatMap((k) => JSON.parse(localStorage.getItem(k)!).ops ?? [])
      .map((o: { map: string; appid: number }) => `${o.map}:${o.appid}`),
  );
  expect(queued).toContain("statusMap:1");
  // a reload (storage works again) picks the queue up, gets the conflict again and keeps it
  await a.page.reload();
  await a.page.getByRole("button", { name: "라이브러리", exact: true }).click();
  await expect(banner(a.page)).toContainText("1개");
  expect(await keptConflicts(a.page)).toEqual(["statusMap:1"]);
  expect(server.maps.statusMap[1]).toBe("completed");
  await context.close();
});
