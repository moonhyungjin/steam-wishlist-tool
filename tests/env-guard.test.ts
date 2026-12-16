import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD } from "next/constants";
import { store } from "./redisMock";

// The environment check: a deployment in the wrong environment must not read or write user data
// (it would show an empty record, or mix preview and production data) - the build fails on Vercel
// without a valid VERCEL_ENV, and at run time every user-data route answers 503 before Redis.

// Counts every call the app makes on its Redis client, so "refused before any Redis access" is
// checked, not assumed.
const access = vi.hoisted(() => ({ calls: 0 }));
vi.mock("@upstash/redis", async () => {
  const real = await import("./redisMock");
  class Redis extends real.Redis {
    constructor(opts?: { automaticDeserialization?: boolean }) {
      super(opts);
      return new Proxy(this, {
        get(target, prop, receiver) {
          const v = Reflect.get(target, prop, receiver);
          if (typeof v !== "function") return v;
          return (...args: unknown[]) => {
            access.calls++;
            return (v as (...a: unknown[]) => unknown).apply(target, args);
          };
        },
      });
    }
  }
  return { ...real, Redis };
});
const host = vi.hoisted(() => ({ value: "localhost" }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: host.value }) }));
process.env.UPSTASH_REDIS_REST_URL = "http://fake";
process.env.UPSTASH_REDIS_REST_TOKEN = "fake";

const { redisEnvProblem, envPrefix } = await import("../app/redisKeys");
const sync = await import("../app/api/sync/route");
const poll = await import("../app/api/poll/route");
const pollById = await import("../app/api/poll/[pollId]/route");
const myPolls = await import("../app/api/my-polls/route");
const steamStart = await import("../app/api/auth/steam/start/route");
const steamCallback = await import("../app/api/auth/steam/callback/route");
const { generateMetadata } = await import("../app/poll/[pollId]/layout");
const nextConfig = (await import("../next.config")).default;

const PROD = "steam-wishlist-tool.vercel.app";
const PREVIEW = "steam-wishlist-tool-git-dev-hawawa1.vercel.app";
const ID = "76561198000000555";
const TOKEN = "a".repeat(64);
const VARS = [
  "VERCEL",
  "VERCEL_ENV",
  "SWT_BUILT_FOR",
  "VERCEL_PROJECT_PRODUCTION_URL",
  "VERCEL_GIT_COMMIT_REF",
];
const saved = Object.fromEntries(VARS.map((k) => [k, process.env[k]]));
function env(vars: Record<string, string>) {
  for (const k of VARS) delete process.env[k];
  Object.assign(process.env, vars);
}
beforeEach(() => {
  env({});
  store.clear();
  access.calls = 0;
  host.value = "localhost";
});
afterEach(() => {
  for (const k of VARS) delete process.env[k];
  Object.assign(
    process.env,
    Object.fromEntries(Object.entries(saved).filter(([, v]) => v !== undefined)),
  );
  vi.restoreAllMocks();
});

describe("which environments may use their data", () => {
  const ok: [string, Record<string, string>, string, string][] = [
    ["production", { VERCEL_ENV: "production", SWT_BUILT_FOR: "production" }, PROD, ""],
    [
      "production, through the deployment's own URL",
      { VERCEL_ENV: "production", SWT_BUILT_FOR: "production" },
      "steam-wishlist-tool-abc123-hawawa1.vercel.app",
      "",
    ],
    ["preview", { VERCEL_ENV: "preview", SWT_BUILT_FOR: "preview" }, PREVIEW, "preview:"],
    ["vercel dev", { VERCEL_ENV: "development" }, "localhost:3000", "dev:"],
    ["a local production build (next start)", {}, "localhost:3200", "local:"],
  ];
  it.each(ok)("%s", (_, vars, h, prefix) => {
    env(vars);
    expect(redisEnvProblem(h)).toBeNull();
    expect(envPrefix()).toBe(prefix);
  });

  const refused: [string, Record<string, string>, string][] = [
    ["the production domain without VERCEL_ENV (system variables not exposed)", {}, PROD],
    [
      "a production build whose VERCEL_ENV is gone at run time",
      { SWT_BUILT_FOR: "production" },
      "steam-wishlist-tool-abc123-hawawa1.vercel.app",
    ],
    [
      "the production domain running as a preview",
      { VERCEL_ENV: "preview", SWT_BUILT_FOR: "preview" },
      PROD,
    ],
    [
      "a preview build running with production's VERCEL_ENV (would write production data)",
      { VERCEL_ENV: "production", SWT_BUILT_FOR: "preview" },
      PREVIEW,
    ],
    [
      "a production alias, any case, with a port",
      {},
      "Steam-Wishlist-Tool-Git-Main-Hawawa1.vercel.app:443",
    ],
    [
      "a custom production domain (VERCEL_PROJECT_PRODUCTION_URL) without VERCEL_ENV",
      { VERCEL_PROJECT_PRODUCTION_URL: "games.example.com" },
      "games.example.com",
    ],
  ];
  it.each(refused)("refused: %s", (_, vars, h) => {
    env(vars);
    expect(redisEnvProblem(h)).not.toBeNull();
  });
});

describe("the build check (next.config.ts)", () => {
  const build = (vars: Record<string, string>, phase = PHASE_PRODUCTION_BUILD) => {
    env(vars);
    return nextConfig(phase).env?.SWT_BUILT_FOR;
  };

  it("leaves local builds, next dev and CI elsewhere alone", () => {
    expect(build({})).toBe("");
    expect(build({ VERCEL_ENV: "production" })).toBe(""); // not on Vercel: nothing inlined
    expect(build({ VERCEL: "1" }, PHASE_DEVELOPMENT_SERVER)).toBe("");
  });

  it("fails a Vercel build without a valid VERCEL_ENV", () => {
    expect(() => build({ VERCEL: "1" })).toThrow(/VERCEL_ENV/);
    expect(() => build({ VERCEL: "1", VERCEL_ENV: "staging" })).toThrow(/VERCEL_ENV/);
  });

  it("recognizes Vercel's build directory when even VERCEL is missing", () => {
    vi.spyOn(process, "cwd").mockReturnValue("/vercel/path0");
    expect(() => build({})).toThrow(/VERCEL_ENV/);
    expect(build({ VERCEL_ENV: "preview" })).toBe("preview");
  });

  it("inlines the environment, and production builds come only from main", () => {
    expect(build({ VERCEL: "1", VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main" })).toBe(
      "production",
    );
    expect(build({ VERCEL: "1", VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "dev" })).toBe(
      "preview",
    );
    expect(() =>
      build({ VERCEL: "1", VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "dev" }),
    ).toThrow(/main/);
  });
});

describe("user-data routes in a wrong environment", () => {
  const url = (path: string, h = PROD) => `https://${h}${path}`;
  const json = (path: string, body: unknown, h = PROD, headers: Record<string, string> = {}) =>
    new NextRequest(url(path, h), {
      method: "POST",
      headers: { "content-type": "application/json", "x-sync-token": TOKEN, ...headers },
      body: JSON.stringify(body),
    });
  const params = (pollId: string) => ({ params: Promise.resolve({ pollId }) });
  // A production user's existing record and a shared poll, under production's (bare) keys.
  function seedProduction() {
    store.set(`sync2:${ID}`, { createdAt: 1 });
    store.set(`sync2:${ID}:statusMap`, new Map([["1", '"completed"']]));
    store.set("poll:shared1", {
      createdAt: 1,
      question: "Q",
      candidates: [{ appid: 1, name: "A", headerImage: null, price: "" }],
      votes: { 1: 3 },
    });
  }
  const snapshot = () =>
    JSON.stringify([...store].map(([k, v]) => [k, v instanceof Map ? [...v] : v]));

  it("every one answers 503 before any Redis access, and existing data is untouched", async () => {
    seedProduction();
    const before = snapshot();
    const responses = [
      await sync.GET(new NextRequest(url(`/api/sync?steamid=${ID}`))),
      await sync.POST(
        json("/api/sync", {
          steamId: ID,
          ops: [
            {
              map: "statusMap",
              appid: 1,
              op: "set",
              value: "dropped",
              had: true,
              prev: "completed",
            },
          ],
        }),
      ),
      await poll.POST(
        json("/api/poll", {
          candidates: [1, 2].map((appid) => ({ appid, name: `G${appid}` })),
          ownerSteamId: ID,
        }),
      ),
      await pollById.GET(new NextRequest(url("/api/poll/shared1")), params("shared1")),
      await pollById.POST(json("/api/poll/shared1", { appid: 1 }), params("shared1")),
      await myPolls.GET(new NextRequest(url(`/api/my-polls?steamid=${ID}`))),
      await myPolls.DELETE(
        new NextRequest(url(`/api/my-polls?steamid=${ID}&pollid=shared1`), {
          method: "DELETE",
          headers: { "x-sync-token": TOKEN },
        }),
      ),
      await steamStart.POST(
        json("/api/auth/steam/start", { steamId: ID }, PROD, { origin: `https://${PROD}` }),
      ),
    ];
    for (const res of responses) {
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ unavailable: true });
    }
    const nonce = "b".repeat(64);
    const back = await steamCallback.GET(
      new NextRequest(url(`/api/auth/steam/callback?n=${nonce}`), {
        headers: { cookie: `steam_link_nonce=${nonce}` },
      }),
    );
    expect(back.headers.get("location")).toContain("steamLink=fail");
    host.value = PROD;
    expect((await generateMetadata(params("shared1"))).title).not.toMatch(/^Q · /);
    expect(access.calls).toBe(0);
    expect(snapshot()).toBe(before);
  });

  it("works again, with the same data, once the environment is right", async () => {
    seedProduction();
    const down = await sync.GET(new NextRequest(url(`/api/sync?steamid=${ID}`)));
    expect(down.status).toBe(503);
    env({ VERCEL_ENV: "production", SWT_BUILT_FOR: "production" });
    const up = await (await sync.GET(new NextRequest(url(`/api/sync?steamid=${ID}`)))).json();
    expect(up).toMatchObject({ configured: true, exists: true, statusMap: { 1: "completed" } });
    const shared = await pollById.GET(new NextRequest(url("/api/poll/shared1")), params("shared1"));
    expect(shared.status).toBe(200);
    host.value = PROD;
    expect((await generateMetadata(params("shared1"))).title).toMatch(/^Q · /);
  });

  it("keeps preview and production data apart", async () => {
    seedProduction();
    // a preview's settings on the production domain: refused, nothing written anywhere
    env({ VERCEL_ENV: "preview", SWT_BUILT_FOR: "preview" });
    const add = {
      steamId: ID,
      ops: [{ map: "statusMap", appid: 2, op: "set", value: "playing", had: false }],
    };
    expect((await sync.POST(json("/api/sync", add))).status).toBe(503);
    // the same preview on its own domain: its own keys, production's record untouched
    expect((await sync.POST(json("/api/sync", add, PREVIEW))).status).toBe(200);
    expect(store.get(`preview:sync2:${ID}:statusMap`)).toEqual(new Map([["2", '"playing"']]));
    expect(store.get(`sync2:${ID}:statusMap`)).toEqual(new Map([["1", '"completed"']]));
  });
});

// Any route or page added later that reads user data from Redis has to make the same check.
it("every server file that uses Redis checks the environment first (or only touches shared caches)", () => {
  const SHARED_CACHES = ["app/api/lowestprice/route.ts", "app/api/metacritic/route.ts"];
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(name)) files.push(p.replace(/\\/g, "/"));
    }
  };
  walk("app");
  const users = files.filter(
    (f) => f !== "app/serverUtil.ts" && /get(Raw)?Redis\(\)/.test(readFileSync(f, "utf8")),
  );
  expect(users.length).toBeGreaterThan(5);
  for (const f of users.filter((f) => !SHARED_CACHES.includes(f)))
    expect(readFileSync(f, "utf8"), f).toMatch(/envBlocked\(|redisEnvProblem\(/);
});
