import { expect, test, type Page } from "@playwright/test";
import { loadLibrary, mockApis, mockLibrary } from "./helpers";

// The sync panel and Steam sign-in, against stand-ins for /api/sync and /api/auth/steam.
const games = [1, 2, 3].map((appid) => ({ appid, name: `Game ${appid}`, priceValue: 1000000 }));

async function libraryWithLink(page: Page, link: { linked: boolean | null; verified?: boolean }) {
  await mockApis(page, games);
  await mockLibrary(page, [1, 2, 3]);
  await page.route("**/api/sync**", (r) =>
    r.request().method() === "GET"
      ? r.fulfill({ json: { configured: true, exists: true, ...link } })
      : r.fulfill({ json: { ok: true, linked: true, conflicts: [] } }),
  );
  await loadLibrary(page);
  await expect(page.getByText("Game 1").first()).toBeVisible();
  await page.getByTitle("더보기").click();
  await page.locator(".moreActionsMenu").getByText("동기화 코드").click();
  return page.locator(".myPollsPanel");
}
const loginButton = (page: Page) => page.getByRole("button", { name: "Steam으로 로그인해서 연결" });

test("a link made by Steam sign-in says so, and doesn't offer the sign-in again", async ({
  page,
}) => {
  const panel = await libraryWithLink(page, { linked: true, verified: true });
  await expect(panel).toContainText("Steam 로그인으로 확인된 연결이에요");
  await expect(loginButton(page)).toHaveCount(0);
});

test("a link made another way, or none, still offers the Steam sign-in", async ({ page }) => {
  const panel = await libraryWithLink(page, { linked: true, verified: false });
  await expect(panel).toContainText("이 기기가 이 기록에 연결돼 있어요.");
  await expect(panel).not.toContainText("Steam 로그인으로 확인된");
  await expect(loginButton(page)).toBeVisible();
});

test("a locked browser is never shown as verified, even if the server said so", async ({
  page,
}) => {
  const panel = await libraryWithLink(page, { linked: false, verified: true });
  await expect(panel).toContainText("이 기기는 이 기록에 연결되지 않아");
  await expect(panel).not.toContainText("Steam 로그인으로 확인된");
  await expect(loginButton(page)).toBeVisible();
});
