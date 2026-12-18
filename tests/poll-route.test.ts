import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { store, ttls } from "./redisMock";
import { redisKeys } from "../app/redisKeys";

vi.mock("@upstash/redis", () => import("./redisMock"));
process.env.UPSTASH_REDIS_REST_URL = "https://example.test";
process.env.UPSTASH_REDIS_REST_TOKEN = "test";

const { POST, MAX_LISTED_POLLS, MY_POLLS_TTL_SECONDS } = await import("../app/api/poll/route");
const { GET: listMine, DELETE: removeMine } = await import("../app/api/my-polls/route");
const { hashToken } = await import("../app/syncAuth");

const OWNER = "76561198000000001";
const MINE = "a".repeat(64); // linked to OWNER's synced record
const OTHER = "b".repeat(64); // some other browser
const candidates = [1, 2].map((appid) => ({ appid, name: `Game ${appid}`, price: "₩ 1,000" }));
const headers = (token?: string): Record<string, string> => ({
  "content-type": "application/json",
  ...(token ? { "x-sync-token": token } : {}),
});
const create = (token?: string) =>
  POST(
    new NextRequest("http://localhost/api/poll", {
      method: "POST",
      headers: headers(token),
      body: JSON.stringify({ candidates, ownerSteamId: OWNER }),
    }),
  );
const list = (token?: string) =>
  listMine(
    new NextRequest(`http://localhost/api/my-polls?steamid=${OWNER}`, { headers: headers(token) }),
  );
const remove = (pollId: string, token?: string) =>
  removeMine(
    new NextRequest(`http://localhost/api/my-polls?steamid=${OWNER}&pollid=${pollId}`, {
      method: "DELETE",
      headers: headers(token),
    }),
  );
const listed = () => [...((store.get(redisKeys.myPolls(OWNER)) as Map<string, number>) ?? [])];
// OWNER's synced record, owned by MINE (as after its first sync write).
const linkMine = () =>
  store.set(redisKeys.authTokens(OWNER), new Map([[`h:${hashToken(MINE)}`, Date.now()]]));

beforeEach(() => {
  store.clear();
  ttls.clear();
});

describe("/api/poll POST", () => {
  it("a linked browser gets the poll in its list, with the list's expiry, in the same step", async () => {
    linkMine();
    const body = await (await create(MINE)).json();
    expect(body.listed).toBe(true);
    expect(listed().map(([id]) => id)).toEqual([body.pollId]);
    expect(ttls.get(redisKeys.myPolls(OWNER))).toBe(MY_POLLS_TTL_SECONDS);
  });

  it("keeps only the most recent polls in the list", async () => {
    linkMine();
    for (let i = 0; i < MAX_LISTED_POLLS + 2; i++) await create(MINE);
    expect(listed().length).toBe(MAX_LISTED_POLLS);
  });

  it("anyone can still create a poll; an unlinked browser just isn't listed", async () => {
    linkMine();
    for (const token of [undefined, OTHER]) {
      const res = await create(token);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.listed).toBe(false);
      expect(store.has(redisKeys.poll(body.pollId))).toBe(true);
    }
    expect(listed()).toEqual([]);
  });

  it("creating a poll never claims an account's unclaimed synced record", async () => {
    const body = await (await create(OTHER)).json();
    expect(body.listed).toBe(false);
    expect(store.has(redisKeys.authTokens(OWNER))).toBe(false);
  });
});

describe("/api/my-polls", () => {
  it("anyone can read the list; only the linked browser may edit it", async () => {
    linkMine();
    const { pollId } = await (await create(MINE)).json();
    for (const [token, canEdit] of [
      [undefined, false],
      [OTHER, false],
      [MINE, true],
    ] as const) {
      const body = await (await list(token)).json();
      expect(body.polls.map((p: { pollId: string }) => p.pollId)).toEqual([pollId]);
      expect(body.canEdit).toBe(canEdit);
    }
  });

  it("removing needs the linked browser's token", async () => {
    linkMine();
    const { pollId } = await (await create(MINE)).json();
    expect((await remove(pollId)).status).toBe(403);
    expect((await remove(pollId, OTHER)).status).toBe(403);
    expect(listed().length).toBe(1);
    expect((await remove(pollId, MINE)).status).toBe(200);
    expect(listed()).toEqual([]);
    // the poll itself is untouched
    expect(store.has(redisKeys.poll(pollId))).toBe(true);
  });

  it("an unclaimed record can't be edited, and checking doesn't claim it", async () => {
    expect((await remove("whatever", OTHER)).status).toBe(403);
    expect(store.has(redisKeys.authTokens(OWNER))).toBe(false);
  });
});

describe("/api/poll POST candidate details", () => {
  it("keeps up to 3 genre names and a 0-100 review score; drops anything else", async () => {
    const res = await POST(
      new NextRequest("http://localhost/api/poll", {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({
          candidates: [
            {
              appid: 1,
              name: "A",
              price: "",
              genres: ["액션", " ", 5, "RPG", "인디", "캐주얼"],
              reviewPositive: 92,
            },
            { appid: 2, name: "B", price: "", genres: "액션", reviewPositive: 140 },
          ],
        }),
      }),
    );
    const { pollId } = await res.json();
    const saved = store.get(redisKeys.poll(pollId)) as { candidates: Record<string, unknown>[] };
    expect(saved.candidates[0]).toMatchObject({
      genres: ["액션", "RPG", "인디"],
      reviewPositive: 92,
    });
    expect(saved.candidates[1]).toMatchObject({ genres: [], reviewPositive: null });
  });
});
