import { expect, test, type Page } from "@playwright/test";
import { STEAM_ID, mockApis } from "./helpers";

// The library's achievement column fills itself in: no per-game clicks, Steam's "private" answers
// never shown or kept, never-played games left alone unless asked for, and one browser asking
// Steam about a game once even with several tabs open.

const DAY = 86_400_000;
const today = () => Math.floor(Date.now() / DAY);
type Owned = { appid: number; name: string; playtimeMinutes: number; lastPlayedDaysAgo?: number };
const OWNED: Owned[] = [
  { appid: 1, name: "Half Done", playtimeMinutes: 300, lastPlayedDaysAgo: 2 },
  { appid: 2, name: "Not Started", playtimeMinutes: 60, lastPlayedDaysAgo: 40 },
  { appid: 3, name: "No Achievements", playtimeMinutes: 60, lastPlayedDaysAgo: 50 },
  { appid: 4, name: "Hidden Game", playtimeMinutes: 60, lastPlayedDaysAgo: 60 },
  { appid: 5, name: "Never Played", playtimeMinutes: 0 },
];
const STEAM: Record<number, unknown> = {
  1: { achieved: 1, total: 2, percent: 50 },
  2: { achieved: 0, total: 5, percent: 0 },
  3: null,
  5: { achieved: 0, total: 3, percent: 0 },
};

async function mockSteam(
  page: Page,
  opts: {
    sync?: Record<string, unknown>;
    answer?: (appids: number[]) => object | Promise<object>;
  } = {},
) {
  await mockApis(
    page,
    OWNED.map((o) => ({ appid: o.appid, name: o.name, priceValue: 100000 })),
  );
  await page.route("**/api/wishlist**", (r) => r.fulfill({ json: { count: 0, items: [] } }));
  await page.route("**/api/library**", (r) =>
    r.fulfill({
      json: {
        count: OWNED.length,
        items: OWNED.map((o) => ({
          appid: o.appid,
          playtimeMinutes: o.playtimeMinutes,
          lastPlayedTimestamp:
            o.lastPlayedDaysAgo == null ? null : Date.now() - o.lastPlayedDaysAgo * DAY,
          achievementStats: true,
        })),
      },
    }),
  );
  const asked: number[] = [];
  await page.route("**/api/achievements**", async (r) => {
    const appids = (new URL(r.request().url()).searchParams.get("appids") ?? "")
      .split(",")
      .map(Number);
    asked.push(...appids);
    if (opts.answer) {
      let json: object;
      try {
        json = await opts.answer(appids);
      } catch {
        return r.abort().catch(() => {});
      }
      return r.fulfill({ json }).catch(() => {});
    }
    const achievements: Record<number, unknown> = {};
    const priv: number[] = [];
    for (const id of appids) {
      if (id === 4) {
        achievements[id] = null;
        priv.push(id);
      } else if (id in STEAM) {
        const v = STEAM[id];
        achievements[id] = v && { ...(v as object), checkedOn: today() };
      }
    }
    return r.fulfill({ json: { achievements, private: priv, blocked: false } });
  });
  const posted: { ops: { map: string; appid: number; op: string; value?: unknown }[] }[] = [];
  await page.route("**/api/sync**", (r) => {
    if (r.request().method() === "GET")
      return r.fulfill({
        json: { configured: true, linked: true, exists: true, ...(opts.sync ?? {}) },
      });
    posted.push(r.request().postDataJSON());
    return r.fulfill({ json: { ok: true, linked: true, conflicts: [] } });
  });
  return { asked, posted };
}
const rowOf = (page: Page, name: string) => page.locator("article", { hasText: name });
async function openLibrary(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "라이브러리", exact: true }).click();
  await page.getByPlaceholder("Steam ID64").fill(STEAM_ID);
  await page.getByRole("button", { name: "라이브러리 가져오기" }).click();
}

test("loading the library fills in achievements by itself", async ({ page }) => {
  const { asked, posted } = await mockSteam(page);
  await openLibrary(page);
  await expect(rowOf(page, "Half Done").getByText("업적 50% (1/2)")).toBeVisible();
  // Checked and none unlocked is 0% - not the same as not checked.
  await expect(rowOf(page, "Not Started").getByText("업적 0% (0/5)")).toBeVisible();
  await expect(rowOf(page, "Hidden Game").getByText("업적 비공개")).toBeVisible();
  // No achievements: nothing. Never played: not asked, and nothing - not 0%.
  await expect(rowOf(page, "No Achievements").getByText(/업적/)).toHaveCount(0);
  await expect(rowOf(page, "Never Played").getByText(/업적/)).toHaveCount(0);
  expect(asked.includes(5)).toBe(false);
  // Most recently played first.
  expect(asked[0]).toBe(1);
  // The progress note goes away when done; no per-game buttons to click.
  await expect(page.locator(".achievementProgress")).toHaveCount(0);
  await expect(page.locator("article").getByRole("button", { name: /업적/ })).toHaveCount(0);
  // What went to the server: results with their day, and nothing for the private game.
  const ops = posted.flatMap((p) => p.ops).filter((o) => o.map === "achievementMap");
  expect(ops.find((o) => o.appid === 1)?.value).toMatchObject({ checkedOn: today() });
  expect(ops.some((o) => o.appid === 4 && o.op === "set")).toBe(false);
});

test("a game Steam answers as private loses what another device stored for it", async ({
  page,
}) => {
  const old = { achieved: 1, total: 2, percent: 50, checkedOn: today() - 9 };
  const { posted } = await mockSteam(page, { sync: { achievementMap: { 4: old } } });
  await openLibrary(page);
  await expect(rowOf(page, "Hidden Game").getByText("업적 비공개")).toBeVisible();
  await expect(rowOf(page, "Hidden Game").getByText("업적 50%")).toHaveCount(0);
  await expect
    .poll(() => posted.flatMap((p) => p.ops).some((o) => o.appid === 4 && o.op === "del"))
    .toBe(true);
  const stored = await page.evaluate(() => localStorage.getItem("library:achievements") ?? "");
  expect(stored).not.toContain('"4"');
});

test("re-checking an unchanged result writes nothing", async ({ page }) => {
  // Another device checked 1 on the day it was last played - which came first can't be told, so
  // it's asked again, and the same answer (a day-old check date included) goes nowhere.
  const v = { achieved: 1, total: 2, percent: 50, checkedOn: today() - 2 };
  const { asked, posted } = await mockSteam(page, { sync: { achievementMap: { 1: v } } });
  await openLibrary(page);
  await expect(rowOf(page, "Half Done").getByText("업적 50% (1/2)")).toBeVisible();
  await expect(page.locator(".achievementProgress")).toHaveCount(0);
  expect(asked.includes(1)).toBe(true);
  const ops = posted.flatMap((p) => p.ops).filter((o) => o.map === "achievementMap");
  expect(ops.some((o) => o.appid === 1)).toBe(false);
});

test("never-played games are only asked for from the menu", async ({ page }) => {
  const { asked } = await mockSteam(page);
  await openLibrary(page);
  await expect(rowOf(page, "Half Done").getByText("업적 50% (1/2)")).toBeVisible();
  await expect(page.locator(".achievementProgress")).toHaveCount(0);
  expect(asked.includes(5)).toBe(false);
  await page.getByTitle("더보기").click();
  await page.getByRole("button", { name: "미확인 업적 불러오기" }).click();
  await expect(rowOf(page, "Never Played").getByText("업적 0% (0/3)")).toBeVisible();
  // Only what was still unchecked went out again.
  expect(asked.filter((a) => a === 1)).toHaveLength(1);
});

test("a reopened page picks up unchecked games without loading the library again", async ({
  page,
}) => {
  // The first visit's pass never gets an answer - the tab is closed mid-way.
  await mockSteam(page, { answer: () => new Promise<object>(() => {}) });
  await openLibrary(page);
  await expect(page.locator(".achievementProgress")).toBeVisible();
  await page.unrouteAll({ behavior: "ignoreErrors" });
  const reopened = await mockSteam(page);
  let libraryAsked = 0;
  page.on("request", (q) => {
    if (q.url().includes("/api/library")) libraryAsked++;
  });
  await page.reload();
  await page.getByRole("button", { name: "라이브러리", exact: true }).click();
  await expect(rowOf(page, "Half Done").getByText("업적 50% (1/2)")).toBeVisible();
  await expect(page.locator(".achievementProgress")).toHaveCount(0);
  expect(libraryAsked).toBe(0);
  expect([...reopened.asked].sort()).toEqual([1, 2, 3, 4]);
});

test("two tabs of one browser don't ask Steam about the same game twice", async ({ context }) => {
  const a = await context.newPage();
  const b = await context.newPage();
  const asked: number[] = [];
  for (const p of [a, b]) {
    const m = await mockSteam(p, {
      answer: async (appids) => {
        asked.push(...appids);
        await new Promise((r) => setTimeout(r, 1500));
        return {
          achievements: Object.fromEntries(
            appids
              .filter((x) => x in STEAM)
              .map((x) => [x, STEAM[x] && { ...(STEAM[x] as object), checkedOn: today() }]),
          ),
        };
      },
    });
    void m;
  }
  await openLibrary(a);
  // Opened while the first tab's pass is still waiting for Steam - without the shared lock it
  // would ask about the very same games.
  await expect(a.locator(".achievementProgress")).toBeVisible();
  // The second tab shares the first one's storage: it opens on the restored library and picks
  // up the checks from there, behind the first tab's pass.
  await b.goto("/");
  await b.getByRole("button", { name: "라이브러리", exact: true }).click();
  await expect(rowOf(a, "Half Done").getByText("업적 50% (1/2)")).toBeVisible();
  await expect(rowOf(b, "Half Done").getByText("업적 50% (1/2)")).toBeVisible();
  await expect(a.locator(".achievementProgress")).toHaveCount(0);
  await expect(b.locator(".achievementProgress")).toHaveCount(0);
  expect(new Set(asked).size).toBe(asked.length);
});

test("going offline pauses the checks and coming back resumes them", async ({ page, context }) => {
  let gate = true;
  await mockSteam(page, {
    answer: async (appids) => {
      if (gate) {
        gate = false;
        await context.setOffline(true);
        throw new Error("offline");
      }
      return {
        achievements: Object.fromEntries(
          appids
            .filter((x) => x in STEAM)
            .map((x) => [x, STEAM[x] && { ...(STEAM[x] as object), checkedOn: today() }]),
        ),
      };
    },
  });
  await openLibrary(page);
  await expect(page.locator(".achievementProgress")).toContainText("업적 확인 대기");
  await context.setOffline(false);
  await expect(rowOf(page, "Half Done").getByText("업적 50% (1/2)")).toBeVisible();
  await expect(page.locator(".achievementProgress")).toHaveCount(0);
});

test("when Steam says stop, the pass waits and then carries on", async ({ page }) => {
  await page.clock.install();
  let refusals = 1;
  await mockSteam(page, {
    answer: (appids) => {
      if (refusals-- > 0) return { achievements: {}, blocked: true, retryAfter: 90 };
      return {
        achievements: Object.fromEntries(
          appids
            .filter((x) => x in STEAM)
            .map((x) => [x, STEAM[x] && { ...(STEAM[x] as object), checkedOn: today() }]),
        ),
      };
    },
  });
  await openLibrary(page);
  await expect(page.locator(".achievementProgress")).toContainText("업적 확인 대기");
  await page.clock.runFor(60_000);
  await expect(page.locator(".achievementProgress")).toContainText("업적 확인 대기");
  await page.clock.runFor(31_000);
  await expect(rowOf(page, "Half Done").getByText("업적 50% (1/2)")).toBeVisible();
});

test("a request that keeps failing is retried a few times, then marked for a later retry", async ({
  page,
}) => {
  await page.clock.install();
  await mockSteam(page, {
    answer: () => {
      throw new Error("down");
    },
  });
  await openLibrary(page);
  await expect(page.locator(".achievementProgress")).toBeVisible();
  // Not marked failed on the first cut-off answer - only after the retries are spent.
  await expect(page.locator("article").getByRole("button", { name: "업적 다시 확인" })).toHaveCount(
    0,
  );
  await page.clock.runFor(5_000);
  await page.clock.runFor(10_000);
  await expect(
    rowOf(page, "Half Done").getByRole("button", { name: "업적 다시 확인" }),
  ).toBeVisible();
  await expect(page.locator(".achievementProgress")).toHaveCount(0);
});
