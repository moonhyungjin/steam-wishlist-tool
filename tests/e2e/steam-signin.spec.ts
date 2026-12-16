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
  await page.locator(".moreActionsMenu").getByText("기기 동기화").click();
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

test("the code is folded away under the Steam sign-in, and still works when opened", async ({
  page,
}) => {
  const panel = await libraryWithLink(page, { linked: false });
  await expect(loginButton(page)).toBeVisible();
  const code = panel.getByPlaceholder("코드를 붙여 넣으세요");
  await expect(code).toBeHidden();
  await expect(panel.getByText("이 기기의 코드")).toBeHidden();
  await panel.getByText("Steam 로그인 없이 코드로 연결").click();
  await expect(code).toBeVisible();
  await panel.getByRole("button", { name: "보기" }).click();
  const mine = await page.evaluate(() => localStorage.getItem("syncToken:76561198000000000"));
  await expect(panel.locator(".syncCode")).toHaveText(mine!);
  await code.fill("e".repeat(64));
  await panel.getByRole("button", { name: "연결", exact: true }).click();
  expect(await page.evaluate(() => localStorage.getItem("syncToken:76561198000000000"))).toBe(
    "e".repeat(64),
  );
  await panel.getByText("Steam 로그인 없이 코드로 연결").click();
  await expect(code).toBeHidden();
});
