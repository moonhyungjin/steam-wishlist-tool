import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { store, ttls } from "./redisMock";
import { redisKeys } from "../app/redisKeys";

vi.mock("@upstash/redis", () => import("./redisMock"));
process.env.UPSTASH_REDIS_REST_URL = "http://fake";
process.env.UPSTASH_REDIS_REST_TOKEN = "fake";

const { GET, POST } = await import("../app/api/sync/route");
const { hashToken, linkVerified } = await import("../app/syncAuth");

const ID = "76561198000000000";
const { Redis } = await import("@upstash/redis");
const client = () => new Redis({ url: "http://fake", token: "fake" });
const A = "a".repeat(64);
const B = "b".repeat(64);
const setStatus = (appid: number, value: string) => ({
  ops: [{ map: "statusMap", appid, op: "set", value }],
});
const post = (token: string | null, body: object = setStatus(1, "playing")) =>
  POST(
    new NextRequest("http://localhost/api/sync", {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { "x-sync-token": token } : {}) },
      body: JSON.stringify({ steamId: ID, ...body }),
    }),
  );
const get = (token?: string) =>
  GET(
    new NextRequest(`http://localhost/api/sync?steamid=${ID}`, {
      headers: token ? { "x-sync-token": token } : {},
    }),
  );

beforeEach(() => {
  store.clear();
  ttls.clear();
});

const DAYS_91 = 91 * 24 * 60 * 60 * 1000;
// Backdates a token's last write.
const age = (token: string, ms: number) =>
  (store.get(redisKeys.authTokens(ID)) as Map<string, number>).set(
    `h:${hashToken(token)}`,
    Date.now() - ms,
  );

describe("/api/sync write protection", () => {
  it("rejects a write with no (or a malformed) token", async () => {
    expect((await post(null)).status).toBe(401);
    expect((await post("short")).status).toBe(401);
    expect(store.size).toBe(0);
  });

  it("the first writer claims the record; its token keeps working", async () => {
    expect((await post(A)).status).toBe(200);
    expect((await post(A, setStatus(1, "completed"))).status).toBe(200);
    expect((await (await get(A)).json()).statusMap).toEqual({ 1: "completed" });
  });

  it("another token can't overwrite a claimed record, and the data is left untouched", async () => {
    await post(A, setStatus(1, "completed"));
    const res = await post(B, setStatus(1, "dropped"));
    expect(res.status).toBe(403);
    expect((await res.json()).locked).toBe(true);
    expect((await (await get(A)).json()).statusMap).toEqual({ 1: "completed" });
  });

  it("reports link state on GET: unclaimed, owner, stranger - and never leaks the hash", async () => {
    expect((await (await get(A)).json()).linked).toBeNull();
    await post(A);
    expect((await (await get(A)).json()).linked).toBe(true);
    const stranger = await (await get(B)).json();
    expect(stranger.linked).toBe(false);
    expect(stranger.statusMap).toEqual({ 1: "playing" }); // reads stay open
    expect(JSON.stringify(stranger)).not.toMatch(/hash|syncauth/i);
  });

  it("lets a new token take over a record untouched for 90+ days (lost-token recovery)", async () => {
    await post(A);
    age(A, DAYS_91);
    expect((await post(B)).status).toBe(200);
    expect((await post(A)).status).toBe(403); // the old token is now the stranger
  });

  it("keeps reading a claim stored in the old single-token shape", async () => {
    store.set(redisKeys.authLegacy(ID), { hash: hashToken(A), updatedAt: Date.now() });
    expect((await (await get(A)).json()).linked).toBe(true);
    expect((await post(B)).status).toBe(403);
    expect((await post(A)).status).toBe(200);
    // the old key is never rewritten, so an instance still on the old code keeps working
    expect(store.get(redisKeys.authLegacy(ID))).toEqual({
      hash: hashToken(A),
      updatedAt: expect.any(Number),
    });
  });
});

describe("Steam-verified links", () => {
  const C = "c".repeat(64);

  it("authorizes the signed-in browser and drops the unverified stray that claimed first", async () => {
    await post(A); // e.g. a browser that merely opened the page and wrote achievements
    await linkVerified(client(), ID, hashToken(B), Date.now());
    expect((await post(B)).status).toBe(200);
    expect((await post(A)).status).toBe(403);
    expect((await (await get(B)).json()).linked).toBe(true);
    expect((await (await get(A)).json()).linked).toBe(false);
  });

  it("keeps other verified browsers, and a code-linked copy of a verified token keeps working", async () => {
    await linkVerified(client(), ID, hashToken(A), Date.now());
    await linkVerified(client(), ID, hashToken(B), Date.now());
    expect((await post(A)).status).toBe(200);
    expect((await post(B)).status).toBe(200);
    expect((await post(C)).status).toBe(403);
  });

  it("claims an unclaimed record without creating its data", async () => {
    await linkVerified(client(), ID, hashToken(A), Date.now());
    expect((await (await get(A)).json()).exists).toBe(false); // the browser's first write still uploads everything
  });

  it("a verified owner's record can't be taken over, however long it sits unused", async () => {
    await linkVerified(client(), ID, hashToken(A), Date.now());
    age(A, DAYS_91);
    expect((await post(B)).status).toBe(403);
    expect((await post(A)).status).toBe(200);
  });

  it("concurrent links don't drop each other", async () => {
    await post(A);
    await Promise.all([B, C].map((t) => linkVerified(client(), ID, hashToken(t), Date.now())));
    expect((await post(B)).status).toBe(200);
    expect((await post(C)).status).toBe(200);
  });
});

describe("/api/sync per-entry ops", () => {
  const read = async () => (await get(A)).json();

  it("changes to different games from two writes both survive", async () => {
    await post(A, setStatus(1, "playing"));
    await post(A, { ops: [{ map: "ratingMap", appid: 2, op: "set", value: "like" }] });
    await post(A, setStatus(3, "dropped"));
    const d = await read();
    expect(d.statusMap).toEqual({ 1: "playing", 3: "dropped" });
    expect(d.ratingMap).toEqual({ 2: "like" });
  });

  it("deleting the last entry of a map really empties it", async () => {
    await post(A, setStatus(1, "playing"));
    await post(A, { ops: [{ map: "statusMap", appid: 1, op: "del" }] });
    expect((await read()).statusMap).toEqual({});
  });

  it("applies ops in order within one request", async () => {
    await post(A, {
      ops: [
        { map: "starMap", appid: 5, op: "set", value: 4 },
        { map: "starMap", appid: 5, op: "del" },
        { map: "starMap", appid: 6, op: "set", value: 3 },
        { map: "starMap", appid: 6, op: "set", value: 4.5 },
      ],
    });
    expect((await read()).starMap).toEqual({ 6: 4.5 });
  });

  it("keeps empty arrays and a null achievement exactly as sent", async () => {
    const game = { appid: -1, name: "Epic Game", genres: [], genreIds: [], headerImage: null };
    await post(A, {
      ops: [
        { map: "manualGames", appid: -1, op: "set", value: game },
        { map: "achievementMap", appid: 7, op: "set", value: null },
      ],
    });
    const d = await read();
    expect(d.manualGames).toEqual({ "-1": game });
    expect(d.achievementMap).toEqual({ 7: null });
  });

  it("reports whether a record exists", async () => {
    expect((await read()).exists).toBe(false);
    await post(A);
    expect((await read()).exists).toBe(true);
  });

  it("refuses an old whole-map body with 409 and leaves the record untouched and unclaimed", async () => {
    const res = await post(A, { statusMap: { 1: "playing" } });
    expect(res.status).toBe(409);
    expect(store.size).toBe(0);
  });

  it("refuses a body that isn't an op list, and claims nothing", async () => {
    for (const ops of [[], "x", null, Array(201).fill({ map: "starMap", appid: 1, op: "del" })]) {
      expect((await post(A, { ops })).status).toBe(400);
    }
    expect(store.size).toBe(0);
  });

  it("skips malformed ops one by one and applies the rest", async () => {
    const res = await post(A, {
      ops: [
        { map: "statusMap", appid: 1, op: "set", value: "playing" },
        { map: "nope", appid: 1, op: "set", value: "x" },
        { map: "statusMap", appid: 1.5, op: "set", value: "playing" },
        { map: "statusMap", appid: 2, op: "set", value: "planned" }, // retired status
        { map: "starMap", appid: 1, op: "set", value: 4.2 },
        { map: "ratingMap", appid: 1, op: "set", value: null },
        { map: "ratingMap", appid: 3, op: "set", value: "like" },
      ],
    });
    expect(res.status).toBe(200);
    expect((await res.json()).dropped).toBe(5);
    const d = await read();
    expect(d.statusMap).toEqual({ 1: "playing" });
    expect(d.starMap).toEqual({});
    expect(d.ratingMap).toEqual({ 3: "like" });
  });

  it("seeds from the legacy whole-record JSON once, dropping tombstoned manual games", async () => {
    store.set(redisKeys.syncLegacy(ID), {
      statusMap: { 1: "completed", [-9]: "playing", 4: "planned", abc: "playing" },
      ratingMap: {},
      manualGames: {
        [-9]: { appid: -9, name: "Gone", genres: [] },
        [-8]: { appid: -8, genres: [] },
      },
      manualPlatform: { [-9]: "epic", [-8]: "stove" },
      manualRemovedIds: [-9],
    });
    const d = await read();
    expect(d.exists).toBe(true);
    expect(d.statusMap).toEqual({ 1: "completed", "-9": "playing" });
    expect(Object.keys(d.manualGames)).toEqual(["-8"]);
    expect(d.manualPlatform).toEqual({ "-8": "stove" });
    expect(d.manualRemovedIds).toBeUndefined();
    // later writes go on top of the seeded data, and the legacy copy is never read again
    await post(A, setStatus(2, "playing"));
    store.set(redisKeys.syncLegacy(ID), { statusMap: { 99: "dropped" } });
    expect((await read()).statusMap).toEqual({ 1: "completed", "-9": "playing", 2: "playing" });
  });

  it("a locked write changes nothing", async () => {
    await post(A, setStatus(1, "playing"));
    expect((await post(B, { ops: [{ map: "statusMap", appid: 1, op: "del" }] })).status).toBe(403);
    expect((await read()).statusMap).toEqual({ 1: "playing" });
  });
});
