import { defineConfig } from "@playwright/test";

// Steam sign-in through the app's real /api/auth/steam routes, real browser cookies and a real
// (throwaway, local) Redis - see tests/e2e-auth/server.ts. Opt-in, like the other real-Redis tests:
//   docker run -d --rm --name swt-redis-verify -p 127.0.0.1:6390:6379 redis:7.4-alpine
//   REAL_REDIS_PORT=6390 npx playwright test -c playwright.auth.config.ts
const PORT = 3300;
export default defineConfig({
  testDir: "tests/e2e-auth",
  workers: 1,
  reporter: "list",
  // The installed Chrome (as the QA runs here use); Playwright's own browsers aren't downloaded.
  use: {
    baseURL: `http://localhost:${PORT}`,
    viewport: { width: 1280, height: 900 },
    channel: "chrome",
  },
  webServer: process.env.REAL_REDIS_PORT
    ? {
        command: `npm run build && node tests/e2e-auth/server.ts`,
        url: `http://localhost:${PORT}`,
        reuseExistingServer: false,
        timeout: 300_000,
        env: { AUTH_E2E_PORT: String(PORT) },
      }
    : undefined,
});
