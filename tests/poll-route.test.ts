import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { store, ttls } from "./redisMock";
import { redisKeys } from "../app/redisKeys";

vi.mock("@upstash/redis", () => import("./redisMock"));
process.env.UPSTASH_REDIS_REST_URL = "https://example.test";
process.env.UPSTASH_REDIS_REST_TOKEN = "test";

const { POST, MAX_LISTED_POLLS, MY_POLLS_TTL_SECONDS } = await import("../app/api/poll/route");

const OWNER = "76561198000000001";
const candidates = [1, 2].map((appid) => ({ appid, name: `Game ${appid}`, price: "₩ 1,000" }));
const create = (body: object) =>
  POST(
    new NextRequest("http://localhost/api/poll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ candidates, ...body }),
    }),
  );

beforeEach(() => {
  store.clear();
  ttls.clear();
});

describe("/api/poll POST", () => {
  it("lists the poll under its creator, with the list's expiry, in the same step", async () => {
    const { pollId } = await (await create({ ownerSteamId: OWNER })).json();
    const list = store.get(redisKeys.myPolls(OWNER)) as Map<string, number>;
    expect([...list.keys()]).toEqual([pollId]);
    expect(ttls.get(redisKeys.myPolls(OWNER))).toBe(MY_POLLS_TTL_SECONDS);
  });

  it("keeps only the most recent polls in the list", async () => {
    for (let i = 0; i < MAX_LISTED_POLLS + 2; i++) await create({ ownerSteamId: OWNER });
    expect((store.get(redisKeys.myPolls(OWNER)) as Map<string, number>).size).toBe(
      MAX_LISTED_POLLS,
    );
  });
});
