import { createHash } from "node:crypto";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { mockApis } from "./helpers";

// "Steam으로 로그인해서 불러오기" next to the ID field: no account is named before the trip, Steam
// says which one it was, and the page opens it only once /api/sync confirms that a token this
// browser holds is now verified for it. A stand-in plays the server: /start picks the token the
// real callback would link (the account's own one if the browser sent it, else the fresh one) and
// sends the browser straight back as the callback would, with the attempt's id (a).
const A = "76561198000000000"; // an account this browser already looks at
const S = "76561198000000042"; // the account the user signs in to on Steam
const games = [
  { appid: 1, name: "Alpha Only", priceValue: 1000000 },
  { appid: 2, name: "Sigma Only", priceValue: 1000000 },
];
const owned: Record<string, number[]> = { [A]: [1], [S]: [2] };
const names: Record<string, string> = { [A]: "Alice", [S]: "Sigma" };
const sha = (t: string) => createHash("sha256").update(t).digest("hex");

type Fake = {
  signInAs: string | "cancel" | "unconfirmed"; // what Steam says
  returnUrl?: (sid: string) => string; // where /start sends the browser (default: back home)
  fresh?: string; // the token /start was called with (the last time)
  allFresh: string[];
  attempts: string[]; // each /start's attempt id, in order
  candidates?: Record<string, string>;
  verified: Record<string, string>; // account -> hash of its verified token
  postsDown: boolean;
  posted: { id: string; ops: unknown[] }[];
};
const fake = (signInAs: Fake["signInAs"] = S): Fake => ({
  signInAs,
  verified: {},
  allFresh: [],
  attempts: [],
  postsDown: false,
  posted: [],
});

async function open(page: Page, f: Fake) {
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
  await page.route("**/api/profile**", (r) =>
    r.fulfill({
      json: {
        profile: { personaName: names[id(r.request().url())], avatarUrl: null, profileUrl: null },
      },
    }),
  );
  await page.route("**/api/sync**", (r) => {
    const req = r.request();
    if (req.method() === "POST") {
      if (f.postsDown) return r.fulfill({ status: 503, json: { error: "down" } });
      const body = req.postDataJSON();
      f.posted.push({ id: body.steamId, ops: body.ops });
      return r.fulfill({ json: { ok: true, linked: true, conflicts: [] } });
    }
    const sid = id(req.url());
    const token = req.headers()["x-sync-token"] ?? "";
    const mine = f.verified[sid] === sha(token);
    return r.fulfill({
      json: {
        configured: true,
        exists: true,
        linked: mine ? true : f.verified[sid] ? false : null,
        ...(mine ? { verified: true } : {}),
      },
    });
  });
  await page.route("**/api/auth/steam/start", (r) => {
    const req = r.request();
    const body = req.postDataJSON();
    expect(body.signIn).toBe(true);
    f.fresh = req.headers()["x-sync-token"];
    f.allFresh.push(f.fresh);
    const a = f.allFresh.length.toString(16).padStart(16, "0");
    f.attempts.push(a);
    f.candidates = Object.fromEntries(
      (body.candidates as { steamId: string; tokenHash: string }[]).map((c) => [
        c.steamId,
        c.tokenHash,
      ]),
    );
    if (f.signInAs === "cancel")
      return r.fulfill({ json: { url: `/?steamLink=fail&a=${a}`, attempt: a } });
    if (f.signInAs !== "unconfirmed")
      f.verified[f.signInAs] = f.candidates[f.signInAs] ?? sha(f.fresh!);
    const sid = f.signInAs === "unconfirmed" ? S : f.signInAs;
    const url = f.returnUrl?.(sid) ?? `/?steamLink=ok&sid=${sid}&a=${a}`;
    return r.fulfill({ json: { url, attempt: a } });
  });
}

const signInButton = (page: Page) =>
  page.getByRole("button", { name: "Steam으로 로그인해서 불러오기" });
const notice = (page: Page) => page.locator(".signInNotice");
const stored = (page: Page, key: string) => page.evaluate((k) => localStorage.getItem(k), key);
async function seed(context: BrowserContext, items: Record<string, string>) {
  await context.addInitScript((kv) => {
    if (sessionStorage.getItem("seeded")) return;
    sessionStorage.setItem("seeded", "1");
    for (const [k, v] of Object.entries(kv)) localStorage.setItem(k, v);
  }, items);
}
async function loadAccount(page: Page, id: string, tab: "찜목록" | "라이브러리" = "찜목록") {
  await page.getByRole("button", { name: tab, exact: true }).click();
  if (!(await page.getByPlaceholder("Steam ID64").isVisible()))
    await page.getByRole("button", { name: "계정 변경" }).click();
  await page.getByPlaceholder("Steam ID64").fill(id);
  await page.getByRole("button", { name: `${tab} 가져오기` }).click();
}

test("a first visit: signing in fills in the account and loads its list", async ({ page }) => {
  const f = fake();
  await open(page, f);
  await page.goto("/");
  await signInButton(page).click();
  await expect(page.getByText("Sigma Only").first()).toBeVisible();
  await expect(page.locator(".profileName")).toHaveText("Sigma");
  await expect(notice(page)).toContainText("Steam 로그인을 확인했어요");
  expect(f.candidates).toEqual({});
  expect(await stored(page, `syncToken:${S}`)).toBe(f.fresh);
  expect(await stored(page, "steamid")).toBe(S); // "이 정보 저장" was on
  expect(await stored(page, "steamSignIn")).toBeNull();
  expect(page.url()).not.toMatch(/steamLink|sid=/);
  await page.getByRole("button", { name: "계정 변경" }).click();
  await expect(page.getByPlaceholder("Steam ID64")).toHaveValue(S);
});

test("signing in again as the same account keeps its token", async ({ page, context }) => {
  const E = "e".repeat(64);
  await seed(context, { [`syncToken:${S}`]: E, steamid: S });
  const f = fake();
  await open(page, f);
  await page.goto("/");
  // the remembered account opens by itself
  await expect(page.getByText("Sigma Only").first()).toBeVisible();
  await page.getByRole("button", { name: "계정 변경" }).click();
  await signInButton(page).click();
  await expect(notice(page)).toContainText("Steam 로그인을 확인했어요");
  expect(f.candidates).toEqual({ [S]: sha(E) });
  expect(await stored(page, `syncToken:${S}`)).toBe(E);
  await expect(page.getByText("Sigma Only").first()).toBeVisible();
});

test("signing in while another account is open switches to the signed-in one, leaving nothing of the other", async ({
  page,
  context,
}) => {
  const TA = "a".repeat(64);
  await seed(context, { [`syncToken:${A}`]: TA });
  const f = fake();
  await open(page, f);
  await page.goto("/");
  await loadAccount(page, A, "라이브러리");
  await expect(page.getByText("Alpha Only").first()).toBeVisible();
  await loadAccount(page, A, "찜목록");
  await expect(page.locator(".profileName")).toHaveText("Alice");
  await page.getByRole("button", { name: "계정 변경" }).click();
  await signInButton(page).click();

  await expect(notice(page)).toContainText(`Steam 로그인으로 확인한 계정(${S})으로 바꿨어요`);
  await expect(page.getByText("Sigma Only").first()).toBeVisible();
  await expect(page.getByText("Alpha Only")).toHaveCount(0);
  await expect(page.locator(".profileName")).toHaveText("Sigma");
  // A's token went along only as A's; S got the fresh one, A's is untouched
  expect(f.candidates).toEqual({ [A]: sha(TA) });
  expect(await stored(page, `syncToken:${S}`)).toBe(f.fresh);
  expect(await stored(page, `syncToken:${A}`)).toBe(TA);
  // the other tab doesn't show A's library under S's name
  await page.getByRole("button", { name: "라이브러리", exact: true }).click();
  await expect(page.getByText("Alpha Only")).toHaveCount(0);
  await page.reload();
  await expect(page.getByText("Alpha Only")).toHaveCount(0);
});

test("typing another account's id switches the same way: nothing of the other is left on either tab", async ({
  page,
}) => {
  const f = fake();
  await open(page, f);
  await page.goto("/");
  await loadAccount(page, A, "라이브러리");
  await expect(page.getByText("Alpha Only").first()).toBeVisible();
  await loadAccount(page, A, "찜목록");
  await expect(page.locator(".profileName")).toHaveText("Alice");
  await loadAccount(page, S, "찜목록");
  await expect(page.getByText("Sigma Only").first()).toBeVisible();
  await expect(page.getByText("Alpha Only")).toHaveCount(0);
  await expect(page.locator(".profileName")).toHaveText("Sigma");
  // the library tab doesn't show A's library under S, now or after a reload
  await page.getByRole("button", { name: "라이브러리", exact: true }).click();
  await expect(page.getByText("Alpha Only")).toHaveCount(0);
  expect(JSON.parse((await stored(page, "library:cache")) ?? "null")?.steamId).not.toBe(A);
  await page.reload();
  await expect(page.getByText("Sigma Only").first()).toBeVisible();
  await page.getByRole("button", { name: "라이브러리", exact: true }).click();
  await expect(page.getByText("Alpha Only")).toHaveCount(0);
});

test("a sign-in started by the page code before attempt ids still finishes after the update", async ({
  page,
  context,
}) => {
  const X = "7".repeat(64);
  await seed(context, {
    steamSignIn: JSON.stringify([{ token: X, view: "library", remember: true, at: Date.now() }]),
  });
  const f = fake();
  f.verified[S] = sha(X); // the callback linked the old page's fresh token
  await open(page, f);
  await page.goto(`/?steamLink=ok&sid=${S}&a=${"0".repeat(16)}`);
  await expect(notice(page)).toContainText("Steam 로그인을 확인했어요");
  await expect(page.getByRole("heading", { name: "My Steam Library" })).toBeVisible();
  await expect(page.getByText("Sigma Only").first()).toBeVisible();
  expect(await stored(page, `syncToken:${S}`)).toBe(X);
  expect(await stored(page, "steamSignIn")).toBeNull();
});

test("a browser with several accounts: each sign-in keeps that account's own token", async ({
  page,
  context,
}) => {
  const [TA, TS] = ["a".repeat(64), "5".repeat(64)];
  await seed(context, { [`syncToken:${A}`]: TA, [`syncToken:${S}`]: TS });
  const f = fake(S);
  await open(page, f);
  await page.goto("/");
  await signInButton(page).click();
  await expect(page.getByText("Sigma Only").first()).toBeVisible();
  expect(f.candidates).toEqual({ [A]: sha(TA), [S]: sha(TS) });
  expect(await stored(page, `syncToken:${S}`)).toBe(TS);

  f.signInAs = A;
  await page.getByRole("button", { name: "계정 변경" }).click();
  await signInButton(page).click();
  await expect(page.getByText("Alpha Only").first()).toBeVisible();
  await expect(page.getByText("Sigma Only")).toHaveCount(0);
  expect(await stored(page, `syncToken:${A}`)).toBe(TA);
  expect(await stored(page, `syncToken:${S}`)).toBe(TS);
});

test("a cancelled sign-in says so and changes nothing", async ({ page }) => {
  const f = fake("cancel");
  await open(page, f);
  await page.goto("/");
  await loadAccount(page, A);
  await expect(page.getByText("Alpha Only").first()).toBeVisible();
  await page.getByRole("button", { name: "계정 변경" }).click();
  await signInButton(page).click();
  await expect(notice(page)).toContainText("Steam 로그인을 확인하지 못했어요");
  await expect(page.getByText("Alpha Only").first()).toBeVisible();
  expect(await stored(page, `syncToken:${S}`)).toBeNull();
  expect(await stored(page, "steamSignIn")).toBeNull();
  await page.getByRole("button", { name: "계정 변경" }).click();
  await expect(page.getByPlaceholder("Steam ID64")).toHaveValue(A);
});

test("an account the server doesn't confirm, or a made-up link, opens nothing", async ({
  page,
}) => {
  const f = fake("unconfirmed");
  await open(page, f);
  await page.goto("/");
  await loadAccount(page, A);
  await expect(page.getByText("Alpha Only").first()).toBeVisible();
  await page.getByRole("button", { name: "계정 변경" }).click();
  await signInButton(page).click();
  await expect(notice(page)).toContainText("Steam 로그인을 확인하지 못했어요");
  await expect(page.getByText("Sigma Only")).toHaveCount(0);
  expect(await stored(page, `syncToken:${S}`)).toBeNull();

  // a link someone else made, with no sign-in started here
  f.verified[S] = sha("9".repeat(64));
  await page.goto(`/?steamLink=ok&sid=${S}`);
  await expect(page.getByText("Alpha Only").first()).toBeVisible();
  await expect(notice(page)).toHaveCount(0);
  await expect(page.locator(".syncBanner")).toHaveCount(0);
  expect(await stored(page, `syncToken:${S}`)).toBeNull();
  expect(page.url()).not.toMatch(/steamLink|sid=/);
});

test("leaving Steam's page without finishing changes nothing, and a later sign-in still works", async ({
  page,
}) => {
  const f = fake();
  f.returnUrl = () => "/"; // e.g. the back button on Steam's page
  await open(page, f);
  await page.goto("/");
  await loadAccount(page, A);
  await page.getByRole("button", { name: "계정 변경" }).click();
  await signInButton(page).click();
  await page.waitForURL("**/");
  await expect(page.getByText("Alpha Only").first()).toBeVisible();
  await expect(notice(page)).toHaveCount(0);
  f.returnUrl = undefined;
  await page.getByRole("button", { name: "계정 변경" }).click();
  await signInButton(page).click();
  await expect(page.getByText("Sigma Only").first()).toBeVisible();
});

test("the previous account's unsent changes and kept conflicts stay, and go up when it's opened again", async ({
  page,
  context,
}) => {
  const f = fake();
  await seed(context, {
    [`syncMerged:${A}`]: "1",
    [`syncConflict:${A}:ratingMap:1`]: JSON.stringify({
      map: "ratingMap",
      appid: 1,
      op: "set",
      value: "like",
      had: false,
    }),
  });
  await open(page, f);
  await page.goto("/");
  await loadAccount(page, A, "라이브러리");
  await expect(page.getByText("Alpha Only").first()).toBeVisible();
  f.postsDown = true;
  const row = page.locator("article", { hasText: "Alpha Only" });
  await row.getByTitle("진행 상태").click();
  await row.locator(".statusOption", { hasText: "플레이중" }).click();
  const queued = () =>
    page.evaluate((id) => {
      for (const k of Object.keys(localStorage))
        if (k.startsWith(`syncQueue:${id}`) && localStorage.getItem(k)!.includes("playing"))
          return true;
      return false;
    }, A);
  await expect.poll(queued).toBe(true);

  await page.getByRole("button", { name: "계정 변경" }).click();
  await signInButton(page).click();
  await expect(page.getByText("Sigma Only").first()).toBeVisible();
  expect(await queued()).toBe(true);
  expect(await stored(page, `syncConflict:${A}:ratingMap:1`)).not.toBeNull();

  f.postsDown = false;
  await loadAccount(page, A, "라이브러리");
  await expect(page.getByText("Alpha Only").first()).toBeVisible();
  await expect
    .poll(() => f.posted.some((p) => p.id === A && JSON.stringify(p.ops).includes("playing")))
    .toBe(true);
});

test("'이 정보 저장' left off stays off across the trip to Steam", async ({ page }) => {
  const f = fake();
  await open(page, f);
  await page.goto("/");
  await page.getByLabel("이 정보 저장").uncheck();
  await signInButton(page).click();
  await expect(page.getByText("Sigma Only").first()).toBeVisible();
  expect(await stored(page, "steamid")).toBeNull();
  await page.getByRole("button", { name: "계정 변경" }).click();
  await expect(page.getByLabel("이 정보 저장")).not.toBeChecked();
});

test("on a phone, a return that lands in another tab still finishes, on the tab it started from", async ({
  browser,
}) => {
  const context = await browser.newContext({ viewport: { width: 360, height: 740 } });
  const first = await context.newPage();
  const f = fake();
  f.returnUrl = () => "about:blank";
  await open(first, f);
  await first.goto("/");
  await first.getByRole("button", { name: "라이브러리", exact: true }).click();
  await signInButton(first).click();
  await first.waitForURL("about:blank");
  const back = await context.newPage();
  await open(back, f);
  await back.goto(`/?steamLink=ok&sid=${S}&a=${f.attempts[0]}`);
  await expect(back.getByRole("heading", { name: "My Steam Library" })).toBeVisible();
  await expect(back.getByText("Sigma Only").first()).toBeVisible();
  expect(await stored(back, `syncToken:${S}`)).toBe(f.fresh);
  await context.close();
});

test("two tabs signing in at once, and a sync-panel return meanwhile, don't take each other's attempt", async ({
  browser,
}) => {
  const context = await browser.newContext();
  const f = fake(S);
  f.returnUrl = () => "about:blank";
  const one = await context.newPage();
  await open(one, f);
  await one.goto("/");
  await signInButton(one).click();
  await one.waitForURL("about:blank");
  f.signInAs = A;
  const two = await context.newPage();
  await open(two, f);
  await two.goto("/");
  await signInButton(two).click();
  await two.waitForURL("about:blank");
  const [freshS, freshA] = f.allFresh;

  // a third tab comes back from the sync panel's own sign-in: not theirs to take
  const panel = await context.newPage();
  await open(panel, f);
  await panel.goto("/");
  await panel.evaluate(() =>
    sessionStorage.setItem("steamLinkReturn", JSON.stringify({ view: "wishlist" })),
  );
  await panel.goto(`/?steamLink=ok&a=${"9".repeat(16)}`);
  await expect(notice(panel)).toHaveCount(0);
  expect(JSON.parse((await stored(panel, "steamSignIn"))!)).toHaveLength(2);

  await one.goto(`/?steamLink=ok&sid=${S}&a=${f.attempts[0]}`);
  await expect(one.getByText("Sigma Only").first()).toBeVisible();
  expect(await stored(one, `syncToken:${S}`)).toBe(freshS);
  await two.goto(`/?steamLink=ok&sid=${A}&a=${f.attempts[1]}`);
  await expect(two.getByText("Alpha Only").first()).toBeVisible();
  expect(await stored(two, `syncToken:${A}`)).toBe(freshA);
  expect(await stored(two, "steamSignIn")).toBeNull();
  await context.close();
});
