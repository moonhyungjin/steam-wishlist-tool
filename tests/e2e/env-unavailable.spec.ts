import { expect, test, type Page } from "@playwright/test";
import { STEAM_ID, loadLibrary, mockApis, mockLibrary } from "./helpers";
import { applyOpsChecked, emptyMaps, parseOps } from "../../app/syncOps";

// The sync server refusing user data because its deployment runs in the wrong environment (a 503
// with unavailable: true, see redisEnvProblem): the page keeps what it shows and what it hasn't
// sent, says so, and sends it once the server is back.
const games = [1, 2].map((appid) => ({ appid, name: `Game ${appid}x`, priceValue: 1000000 }));
const row = (page: Page, n: number) => page.locator("article", { hasText: `Game ${n}x` });
const notice = (page: Page) =>
  page.locator(".syncBanner", { hasText: "동기화 서버를 쓸 수 없어서" });

test("a sync server in the wrong environment: cache and unsent changes kept, sent after recovery", async ({
  page,
}) => {
  const server = { maps: emptyMaps(), down: true };
  server.maps.statusMap = { 1: "playing" };
  await page.addInitScript((id) => {
    if (sessionStorage.getItem("seeded")) return;
    sessionStorage.setItem("seeded", "1");
    localStorage.setItem(`syncMerged:${id}`, "1");
    localStorage.setItem("library:status", JSON.stringify({ 1: "playing" })); // this device's cache
  }, STEAM_ID);
  await mockApis(page, games);
  await mockLibrary(page, [1, 2]);
  await page.route("**/api/sync**", async (r) => {
    if (server.down)
      return r.fulfill({ status: 503, json: { error: "서버 설정 문제", unavailable: true } });
    if (r.request().method() === "GET")
      return r.fulfill({ json: { configured: true, linked: true, exists: true, ...server.maps } });
    const { ops, dropped } = parseOps(r.request().postDataJSON().ops)!;
    const out = applyOpsChecked(server.maps, ops);
    server.maps = out.maps;
    return r.fulfill({ json: { ok: true, linked: true, dropped, conflicts: out.conflicts } });
  });

  await loadLibrary(page);
  await expect(notice(page)).toBeVisible();
  await expect(row(page, 1)).toContainText("플레이중"); // not wiped as if the record were empty
  await row(page, 2).getByTitle("진행 상태").click();
  await row(page, 2).locator(".statusOption", { hasText: "하차" }).click();
  await page.waitForTimeout(300);
  expect(server.maps.statusMap).toEqual({ 1: "playing" });
  const queued = await page.evaluate(() =>
    Object.keys(localStorage)
      .filter((k) => k.startsWith("syncQueue:"))
      .flatMap((k) => JSON.parse(localStorage.getItem(k)!).ops ?? []),
  );
  expect(queued.map((o: { appid: number }) => o.appid)).toContain(2);

  // a reload while it's still down keeps both
  await page.reload();
  await page.getByRole("button", { name: "라이브러리", exact: true }).click();
  await expect(row(page, 1)).toContainText("플레이중");
  await expect(row(page, 2)).toContainText("하차");

  // back: the held change goes up, the notice goes away
  server.down = false;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect.poll(() => server.maps.statusMap).toEqual({ 1: "playing", 2: "dropped" });
  await expect(notice(page)).toBeHidden();
});
