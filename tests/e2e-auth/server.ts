// Test-only server for tests/e2e-auth: the app's real production build (next start's handler),
// with its real routes and Lua scripts, against a throwaway local Redis through the Upstash
// stand-in. Only two things are not real:
// - Steam's check_authentication answer (the server-side half of the sign-in) comes from here;
//   the browser half (steamcommunity.com's login page) is played by the tests themselves.
// - Sign-in only runs on an allowed https origin, so requests are presented to the app as
//   https://localhost:PORT (x-forwarded-proto, and the Origin header) and that origin is allowed
//   through VERCEL_URL, while the browser itself stays on http://localhost:PORT: a small proxy in
//   front of the app does both directions (see the end of this file).
// Run by playwright.auth.config.ts. Never point REAL_REDIS_PORT at anything that holds data.
import { createServer, request } from "node:http";
// Node runs this file as is (type stripping), and its ES modules need the file extension.
// @ts-expect-error TS5097: allowImportingTsExtensions is off for the app
import { startAdapter } from "../realRedis/upstashAdapter.ts";

const PORT = Number(process.env.AUTH_E2E_PORT ?? 3300);
const REDIS_PORT = Number(process.env.REAL_REDIS_PORT ?? 0);
if (!REDIS_PORT) throw new Error("REAL_REDIS_PORT must point at a throwaway local Redis");

const adapter = await startAdapter(REDIS_PORT);
// Set before Next loads .env.local, which never overrides variables already set: the app can only
// ever reach the local stand-in.
process.env.UPSTASH_REDIS_REST_URL = adapter.url;
process.env.UPSTASH_REDIS_REST_TOKEN = "local-test";
delete process.env.VERCEL_ENV;
delete process.env.VERCEL;
process.env.VERCEL_URL = `localhost:${PORT}`;

// Steam's answer to check_authentication. An assertion whose signature is "bad" is refused.
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url.startsWith("https://steamcommunity.com/")) {
    const body = new URLSearchParams(String(init?.body ?? ""));
    const valid =
      body.get("openid.mode") === "check_authentication" && body.get("openid.sig") !== "bad";
    return new Response(`ns:http://specs.openid.net/auth/2.0\nis_valid:${valid}\n`);
  }
  return realFetch(input, init);
}) as typeof fetch;

const { default: next } = await import("next");
const app = next({ dev: false, dir: process.cwd(), hostname: "localhost", port: PORT });
await app.prepare();
if (process.env.UPSTASH_REDIS_REST_URL !== adapter.url) throw new Error("Redis URL was overridden");
const handle = app.getRequestHandler();

const httpsOrigin = `https://localhost:${PORT}`;
const httpOrigin = `http://localhost:${PORT}`;

// The app listens on PORT + 1; this proxy on PORT presents each request to it as https and sends
// its redirects back to http.
const appServer = createServer((req, res) => void handle(req, res)).listen(PORT + 1, "localhost");
createServer((req, res) => {
  const headers = { ...req.headers, "x-forwarded-proto": "https", host: `localhost:${PORT}` };
  if (headers.origin === httpOrigin) headers.origin = httpsOrigin;
  const upstream = request(
    { host: "localhost", port: PORT + 1, path: req.url, method: req.method, headers },
    (up) => {
      const out = { ...up.headers };
      if (typeof out.location === "string")
        out.location = out.location.split(httpsOrigin).join(httpOrigin);
      res.writeHead(up.statusCode ?? 502, out);
      up.pipe(res);
    },
  );
  upstream.on("error", () => res.writeHead(502).end());
  req.pipe(upstream);
}).listen(PORT, "localhost", () => console.log(`auth e2e server on ${httpOrigin}`));
process.on("SIGTERM", () => appServer.close());
