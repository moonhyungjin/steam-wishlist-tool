import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { mockApis } from "../e2e/helpers";
import { RespConn } from "../realRedis/upstashAdapter";

// Steam sign-ins in several tabs of one browser at once, through the app's real start and callback
// routes, real cookies and a real local Redis (see tests/e2e-auth/server.ts). Only Steam is played
// here: each tab's trip to steamcommunity.com's login page is answered by the test, and can be
// held there while other tabs go ahead. Lists, profiles and game details are canned, as in
// tests/e2e; /api/sync and /api/auth/steam are the real ones.
const REDIS_PORT = Number(process.env.REAL_REDIS_PORT ?? 0);
const S = "76561198000000042";
const T = "76561198000000077";
const STEAM_OPENID = "https://steamcommunity.com/openid/login";
const games = [
  { appid: 1, name: "Sigma Only", priceValue: 1000000 },
  { appid: 2, name: "Tango Only", priceValue: 1000000 },
];
const owned: Record<string, number[]> = { [S]: [1], [T]: [2] };
const listOf = (id: string) => (id === S ? "Sigma Only" : "Tango Only");

let db: RespConn;
test.skip(!REDIS_PORT, "needs REAL_REDIS_PORT (a throwaway local Redis)");
test.beforeAll(async () => {
  db = await RespConn.open(REDIS_PORT);
});
test.afterAll(() => db?.close());
test.beforeEach(async () => {
  await db.send("FLUSHDB");
});

type Steam = {
  as: string | "cancel"; // what the user does on Steam's page
  nonce?: string; // this tab's attempt, as Steam received it
  reached: Promise<void>; // the tab is on Steam's page
  release: () => void; // ...and finishes there
};
async function tab(context: BrowserContext, as: Steam["as"]) {
  const page = await context.newPage();
  await mockApis(page, games);
  const id = (url: string) => new URL(url).searchParams.get("steamid") ?? "";
  await page.route("**/api/wishlist**", (r) => {
    const items = (owned[id(r.request().url())] ?? []).map((appid) => ({ appid }));
    return r.fulfill({ json: { count: items.length, items } });
  });
  await page.route("**/api/library**", (r) => {
    const items = (owned[id(r.request().url())] ?? []).map((appid) => ({
      appid,
      playtimeMinutes: 60,
    }));
    return r.fulfill({ json: { count: items.length, items } });
  });
  await page.route("**/api/achievements**", (r) => r.fulfill({ json: { achievements: {} } }));
  await page.route("**/api/sync**", (r) => r.continue()); // the real route
  let arrived!: () => void;
  let go!: () => void;
  const gate = new Promise<void>((res) => (go = res));
  const steam: Steam = {
    as,
    reached: new Promise<void>((res) => (arrived = res)),
    release: () => go(),
  };
  await page.route(`${STEAM_OPENID}**`, async (r) => {
    const returnTo = new URL(new URL(r.request().url()).searchParams.get("openid.return_to")!);
    steam.nonce = returnTo.searchParams.get("n")!;
    arrived();
    await gate;
    const back = new URL(returnTo.toString().replace("https://", "http://"));
    if (steam.as === "cancel") {
      back.searchParams.set("openid.ns", "http://specs.openid.net/auth/2.0");
      back.searchParams.set("openid.mode", "cancel");
    } else {
      const claimed = `https://steamcommunity.com/openid/id/${steam.as}`;
      for (const [k, v] of Object.entries({
        ns: "http://specs.openid.net/auth/2.0",
        mode: "id_res",
        op_endpoint: STEAM_OPENID,
        claimed_id: claimed,
        identity: claimed,
        return_to: returnTo.toString(),
        response_nonce: `2026-12-16T00:00:00Z${Math.random().toString(36).slice(2)}`,
        assoc_handle: "1234567890",
        signed: "signed,op_endpoint,claimed_id,identity,return_to,response_nonce,assoc_handle",
        sig: "c2lnbmF0dXJl",
      }))
        back.searchParams.set(`openid.${k}`, v);
    }
    return r.fulfill({ status: 302, headers: { location: back.toString() } });
  });
  return { page, steam };
}
type Tab = Awaited<ReturnType<typeof tab>>;

const signInButton = (page: Page) =>
  page.getByRole("button", { name: "Steam으로 로그인해서 불러오기" });
const notice = (page: Page) => page.locator(".signInNotice");
async function startSignIn(t: Tab, opts: { library?: boolean; remember?: boolean } = {}) {
  await t.page.goto("/");
  if (opts.library) await t.page.getByRole("button", { name: "라이브러리", exact: true }).click();
  if (opts.remember === false) await t.page.getByLabel("이 정보 저장").uncheck();
  await signInButton(t.page).click();
  await t.steam.reached;
}
// Lets the tab finish on Steam's page and waits until the callback has sent it back to the app.
async function finish(t: Tab) {
  const home = t.page.waitForRequest(
    (r) => r.isNavigationRequest() && new URL(r.url()).searchParams.has("steamLink"),
  );
  t.steam.release();
  await home;
  await t.page.waitForLoadState("domcontentloaded");
}
// "확인했어요", or "...계정으로 바꿨어요" when another tab had meanwhile opened another account here.
async function signedInAs(t: Tab, id: string) {
  await expect(notice(t.page)).toContainText(
    /Steam 로그인(을 확인했어요|으로 확인한 계정\(\d+\)으로 바꿨어요)/,
  );
  await expect(t.page.getByText(listOf(id)).first()).toBeVisible();
  const token = await t.page.evaluate((k) => localStorage.getItem(k), `syncToken:${id}`);
  const r = await t.page.request.get(`/api/sync?steamid=${id}`, {
    headers: { "x-sync-token": token ?? "" },
  });
  expect(await r.json()).toMatchObject({ linked: true, verified: true });
}

test("one sign-in on its own, through the real routes and cookies", async ({ browser }) => {
  const context = await browser.newContext();
  const A = await tab(context, S);
  await startSignIn(A);
  await finish(A);
  await signedInAs(A, S);
  await context.close();
});

for (const [a, b] of [
  [S, S],
  [S, T],
] as const)
  for (const order of ["A first", "B first"] as const)
    test(`two tabs sign in at once (${a === b ? "same account" : "different accounts"}), ${order}`, async ({
      browser,
    }) => {
      const context = await browser.newContext();
      const A = await tab(context, a);
      const B = await tab(context, b);
      await startSignIn(A);
      await startSignIn(B);
      // Each check right after its tab is back: a tab that opens while another is still filling
      // in the same list restores that half-filled cache (unrelated to signing in).
      for (const [t, id] of order === "A first"
        ? ([
            [A, a],
            [B, b],
          ] as const)
        : ([
            [B, b],
            [A, a],
          ] as const)) {
        await finish(t);
        await signedInAs(t, id);
      }
      await context.close();
    });

test("one tab cancels on Steam's page, the other still signs in", async ({ browser }) => {
  const context = await browser.newContext();
  const A = await tab(context, "cancel");
  const B = await tab(context, S);
  await startSignIn(A);
  await startSignIn(B);
  await finish(A);
  await expect(notice(A.page)).toContainText("Steam 로그인을 확인하지 못했어요");
  await finish(B);
  await signedInAs(B, S);
  await context.close();
});

test("one tab's attempt expires, the other still signs in, and the first can try again", async ({
  browser,
}) => {
  const context = await browser.newContext();
  const A = await tab(context, S);
  const B = await tab(context, T);
  const freshA: string[] = [];
  A.page.on("request", (r) => {
    if (r.url().endsWith("/api/auth/steam/start")) freshA.push(r.headers()["x-sync-token"]);
  });
  await startSignIn(A, { library: true, remember: false });
  await startSignIn(B);
  // What the server's 10 minutes do. The page keeps its entry longer (30), so this late return
  // still finds it: back on the library tab, "이 정보 저장" off, told the time ran out.
  await db.send("DEL", `local:steamlink:${A.steam.nonce}`);
  await finish(A);
  await expect(notice(A.page)).toContainText("로그인 시간이 지났어요");
  await expect(A.page.getByRole("heading", { name: "My Steam Library" })).toBeVisible();
  await expect(A.page.getByLabel("이 정보 저장")).not.toBeChecked();
  // its fresh token was never authorized, and isn't kept anywhere
  const r = await A.page.request.get(`/api/sync?steamid=${S}`, {
    headers: { "x-sync-token": freshA[0] },
  });
  expect((await r.json()).linked).not.toBe(true);
  expect(
    await A.page.evaluate(
      (t) => Object.values(localStorage).filter((v) => v.includes(t)).length,
      freshA[0],
    ),
  ).toBe(0);
  await finish(B);
  await signedInAs(B, T);
  // trying again works (Steam's page answers right away now)
  const back = A.page.waitForRequest(
    (q) => q.isNavigationRequest() && new URL(q.url()).searchParams.has("steamLink"),
  );
  await signInButton(A.page).click();
  await back;
  await signedInAs(A, S);
  expect(await A.page.evaluate(() => localStorage.getItem("steamSignIn"))).toBeNull();
  await context.close();
});

test("a pending entry older than the page keeps them is dropped, never used", async ({
  browser,
}) => {
  const context = await browser.newContext();
  const stale = {
    token: "f".repeat(64),
    view: "library",
    remember: true,
    attempt: "0123456789abcdef",
  };
  await context.addInitScript((entry) => {
    if (sessionStorage.getItem("seeded")) return;
    sessionStorage.setItem("seeded", "1");
    localStorage.setItem(
      "steamSignIn",
      JSON.stringify([{ ...entry, at: Date.now() - 31 * 60 * 1000 }]),
    );
  }, stale);
  const A = await tab(context, S);
  await A.page.goto(`/?steamLink=expired&a=${stale.attempt}`);
  await expect(A.page.locator(".syncBanner.signInNotice")).toHaveCount(0);
  await expect(A.page.getByRole("heading", { name: "My Steam Wishlist" })).toBeVisible();
  await startSignIn(A);
  await finish(A);
  await signedInAs(A, S);
  expect(await A.page.evaluate(() => localStorage.getItem("steamSignIn"))).toBeNull();
  await context.close();
});

test("the sync panel's sign-in and the ID-field sign-in at once", async ({ browser }) => {
  const context = await browser.newContext();
  const P = await tab(context, T);
  const N = await tab(context, S);
  await P.page.goto("/");
  await P.page.getByRole("button", { name: "라이브러리", exact: true }).click();
  await P.page.getByPlaceholder("Steam ID64").fill(T);
  await P.page.getByRole("button", { name: "라이브러리 가져오기" }).click();
  await expect(P.page.getByText("Tango Only").first()).toBeVisible();
  await P.page.getByTitle("더보기").click();
  await P.page.locator(".moreActionsMenu").getByText("기기 동기화").click();
  await P.page.getByRole("button", { name: "Steam으로 로그인해서 연결" }).click();
  await P.steam.reached;
  // N opens on the account P has open (the tabs share localStorage)
  await N.page.goto("/");
  await expect(N.page.getByText("Tango Only").first()).toBeVisible();
  await N.page.getByRole("button", { name: "계정 변경" }).click();
  await signInButton(N.page).click();
  await N.steam.reached;
  await finish(P);
  await expect(P.page.locator(".syncBanner.ok")).toContainText(
    "Steam 로그인으로 이 브라우저를 연결했어요",
  );
  await finish(N);
  await signedInAs(N, S);
  await P.page.getByTitle("더보기").click();
  await P.page.locator(".moreActionsMenu").getByText("기기 동기화").click();
  await expect(P.page.locator(".myPollsPanel")).toContainText("Steam 로그인으로 확인된 연결이에요");
  await context.close();
});

for (const order of ["A first", "B first"] as const)
  test(`each tab gets back its own tab and '이 정보 저장', ${order}`, async ({ browser }) => {
    const context = await browser.newContext();
    const A = await tab(context, S); // wishlist, remember on
    const B = await tab(context, T); // library, remember off
    await startSignIn(A);
    await startSignIn(B, { library: true, remember: false });
    for (const [t, id] of order === "A first"
      ? ([
          [A, S],
          [B, T],
        ] as const)
      : ([
          [B, T],
          [A, S],
        ] as const)) {
      await finish(t);
      await signedInAs(t, id);
    }
    await expect(A.page.getByRole("heading", { name: "My Steam Wishlist" })).toBeVisible();
    await expect(B.page.getByRole("heading", { name: "My Steam Library" })).toBeVisible();
    await B.page.getByRole("button", { name: "계정 변경" }).click();
    await expect(B.page.getByLabel("이 정보 저장")).not.toBeChecked();
    await A.page.getByRole("button", { name: "계정 변경" }).click();
    await expect(A.page.getByLabel("이 정보 저장")).toBeChecked();
    await context.close();
  });

test("a tab reusing its account's token and a tab with a fresh one don't end each other's attempt", async ({
  browser,
}) => {
  const context = await browser.newContext();
  const E = "e".repeat(64);
  await context.addInitScript(
    ([k, v]) => {
      if (!localStorage.getItem(k)) localStorage.setItem(k, v);
    },
    [`syncToken:${S}`, E],
  );
  const A = await tab(context, S); // has its own token for S
  const B = await tab(context, T); // fresh token for T
  await startSignIn(A);
  await startSignIn(B);
  await finish(A);
  await signedInAs(A, S);
  expect(await A.page.evaluate((k) => localStorage.getItem(k), `syncToken:${S}`)).toBe(E);
  await finish(B);
  await signedInAs(B, T);
  await context.close();
});
