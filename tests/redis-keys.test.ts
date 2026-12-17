import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { store, ttls } from "./redisMock";
import { envPrefix, redisKeys } from "../app/redisKeys";

vi.mock("@upstash/redis", () => import("./redisMock"));
// The poll layout reads the request's host (see redisEnvProblem); outside Next there's no request.
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "localhost" }) }));
process.env.UPSTASH_REDIS_REST_URL = "http://fake";
process.env.UPSTASH_REDIS_REST_TOKEN = "fake";

const { POST: createPoll } = await import("../app/api/poll/route");
const { GET: getPoll, POST: vote } = await import("../app/api/poll/[pollId]/route");
const { GET: listMine, DELETE: removeMine } = await import("../app/api/my-polls/route");
const { generateMetadata } = await import("../app/poll/[pollId]/layout");
const { hashToken } = await import("../app/syncAuth");
const TOKEN = "a".repeat(64);

const OWNER = "76561198000000001";
const params = (pollId: string) => ({ params: Promise.resolve({ pollId }) });
const req = (path: string, init?: { method: string; body?: object }) =>
  new NextRequest(`http://localhost${path}`, {
    method: init?.method ?? "GET",
    headers: { "content-type": "application/json", "x-sync-token": TOKEN },
    body: init ? JSON.stringify(init.body) : undefined,
  });

beforeEach(() => {
  store.clear();
  ttls.clear();
});
afterEach(() => vi.unstubAllEnvs());

function env(vercelEnv: string | undefined, nodeEnv = "production") {
  vi.stubEnv("VERCEL_ENV", vercelEnv);
  vi.stubEnv("NODE_ENV", nodeEnv);
}

describe("envPrefix", () => {
  it("keeps production bare, previews and next dev as before, and a local next start apart", () => {
    env("production");
    expect(envPrefix()).toBe("");
    env("preview");
    expect(envPrefix()).toBe("preview:");
    env("development");
    expect(envPrefix()).toBe("dev:");
    env(undefined, "development"); // next dev
    expect(envPrefix()).toBe("dev:");
    env(undefined, "production"); // next start with .env.local - used to be production's keys
    expect(envPrefix()).toBe("local:");
  });

  it("production keys are exactly the ones already in the database", () => {
    env("production");
    expect([
      redisKeys.syncMeta(OWNER),
      redisKeys.syncMap(OWNER, "statusMap"),
      redisKeys.syncLegacy(OWNER),
      redisKeys.authLegacy(OWNER),
      redisKeys.authTokens(OWNER),
      redisKeys.authVerified(OWNER),
      redisKeys.steamLink("n"),
      redisKeys.steamLoginRate("1.2.3.4"),
      redisKeys.poll("abc"),
      redisKeys.myPolls(OWNER),
    ]).toEqual([
      `sync2:${OWNER}`,
      `sync2:${OWNER}:statusMap`,
      `sync:${OWNER}`,
      `syncauth:${OWNER}`,
      `syncauth2:${OWNER}`,
      `syncauth2v:${OWNER}`,
      "steamlink:n",
      "ratelimit:steamlogin:1.2.3.4",
      "poll:abc",
      `mypolls:${OWNER}`,
    ]);
  });

  it("the private-achievement mark follows the environment prefix like the record it guards", () => {
    env("production");
    expect(redisKeys.achievementPrivate(OWNER)).toBe(`achpriv:${OWNER}`);
    env("preview");
    expect(redisKeys.achievementPrivate(OWNER)).toBe(`preview:achpriv:${OWNER}`);
    env(undefined);
    expect(redisKeys.achievementPrivate(OWNER)).toBe(`local:achpriv:${OWNER}`);
  });

  it("price and Metacritic caches are shared by every environment", () => {
    for (const e of ["production", "preview", undefined]) {
      env(e);
      expect(redisKeys.lowestPrice("KR", 1)).toBe("price:1");
      expect(redisKeys.lowestPrice("US", 1)).toBe("price:US:1");
      expect(redisKeys.metacritic(1)).toBe("metacritic:1");
    }
  });
});

describe("polls in a preview stay out of production's keys, on every path", () => {
  it("create, view, share metadata, vote, list and remove all use preview: keys", async () => {
    env("preview");
    store.set(redisKeys.authTokens(OWNER), new Map([[`h:${hashToken(TOKEN)}`, Date.now()]]));
    const candidates = [1, 2].map((appid) => ({ appid, name: `Game ${appid}`, price: "₩ 1" }));
    const created = await createPoll(
      req("/api/poll", {
        method: "POST",
        body: { candidates, ownerSteamId: OWNER, question: "Q" },
      }),
    );
    const { pollId } = await created.json();
    expect([...store.keys()].sort()).toEqual([
      `preview:mypolls:${OWNER}`,
      `preview:poll:${pollId}`,
      `preview:syncauth2:${OWNER}`,
    ]);

    expect((await getPoll(req(`/api/poll/${pollId}`), params(pollId))).status).toBe(200);
    expect((await generateMetadata(params(pollId))).title).toMatch(/^Q · /);
    const voted = await vote(
      req(`/api/poll/${pollId}`, { method: "POST", body: { appid: 1 } }),
      params(pollId),
    );
    expect((await voted.json()).votes[1]).toBe(1);
    const mine = await (await listMine(req(`/api/my-polls?steamid=${OWNER}`))).json();
    expect(mine.polls.map((p: { pollId: string }) => p.pollId)).toEqual([pollId]);
    await removeMine(req(`/api/my-polls?steamid=${OWNER}&pollid=${pollId}`, { method: "DELETE" }));
    expect((store.get(`preview:mypolls:${OWNER}`) as Map<string, number>).size).toBe(0);

    // the same id isn't visible from production
    env("production");
    expect((await getPoll(req(`/api/poll/${pollId}`), params(pollId))).status).toBe(404);
  });

  it("a poll link already shared from production keeps working there", async () => {
    env("production");
    store.set("poll:old123", {
      createdAt: 1,
      question: "옛 투표",
      candidates: [{ appid: 1, name: "A", headerImage: null, price: "₩ 1" }],
      votes: { 1: 2 },
    });
    const res = await getPoll(req("/api/poll/old123"), params("old123"));
    expect((await res.json()).votes[1]).toBe(2);
    expect((await generateMetadata(params("old123"))).title).toMatch(/^옛 투표 · /);
  });
});
