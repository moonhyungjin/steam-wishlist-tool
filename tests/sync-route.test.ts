import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { evalCalls, store, ttls } from "./redisMock";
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

  it("GET says verified only to a caller whose own token may write and came from a Steam sign-in", async () => {
    const body = async (token?: string) => (await get(token)).json();
    expect(await body()).not.toHaveProperty("verified"); // unclaimed, no token
    await post(A);
    expect((await body(A)).verified).toBe(false); // claimed by writing - not verified
    await linkVerified(client(), ID, hashToken(B), Date.now());
    expect((await body(B)).verified).toBe(true);
    expect(await body()).not.toHaveProperty("verified"); // no token: nothing about anyone's link
    expect(await body("short")).not.toHaveProperty("verified");
    const dropped = await body(A); // the stray the sign-in dropped
    expect(dropped.linked).toBe(false);
    expect(dropped).not.toHaveProperty("verified");
    // a verified token that fell off the 10-token limit is no longer shown as verified
    for (let i = 0; i < 10; i++)
      await linkVerified(client(), ID, hashToken(String(i).repeat(64)), Date.now() + 1 + i);
    const trimmed = await body(B);
    expect(trimmed.linked).toBe(false);
    expect(trimmed).not.toHaveProperty("verified");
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

  it("serves only achievement results Steam confirmed public recently", async () => {
    const today = Math.floor(Date.now() / 86_400_000);
    const at = (checkedOn?: number) => ({ achieved: 1, total: 2, percent: 50, checkedOn });
    await post(A, {
      ops: [
        { map: "achievementMap", appid: 1, op: "set", value: at(today) },
        { map: "achievementMap", appid: 2, op: "set", value: at(today - 14) },
        { map: "achievementMap", appid: 3, op: "set", value: at(today - 15) },
        {
          map: "achievementMap",
          appid: 4,
          op: "set",
          value: { achieved: 1, total: 2, percent: 50 },
        },
        { map: "achievementMap", appid: 5, op: "set", value: null },
        { map: "statusMap", appid: 3, op: "set", value: "playing" },
      ],
    });
    const d = await read();
    expect(Object.keys(d.achievementMap).sort()).toEqual(["1", "2", "5"]);
    // Left out of what's served, not deleted - and nothing else is affected.
    expect(d.statusMap).toEqual({ 3: "playing" });
    expect(await client().hget(redisKeys.syncMap(ID, "achievementMap"), "3")).toBeTruthy();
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

describe("/api/sync checked writes (base values)", () => {
  const op = (o: object) => ({ map: "statusMap", appid: 1, ...o });
  const send = (...ops: object[]) => post(A, { ops });
  const status = async () => (await (await get(A)).json()).statusMap;
  beforeEach(async () => {
    await send(op({ op: "set", value: "playing", had: false }));
    evalCalls.cas = 0;
  });

  it("applies an op whose base matches, refuses one whose base is stale", async () => {
    let res = await (
      await send(op({ op: "set", value: "completed", had: true, prev: "playing" }))
    ).json();
    expect(res.conflicts).toEqual([]);
    expect(await status()).toEqual({ 1: "completed" });
    res = await (
      await send(op({ op: "set", value: "dropped", had: true, prev: "playing" }))
    ).json();
    expect(res.conflicts).toEqual(["statusMap:1"]);
    expect(await status()).toEqual({ 1: "completed" });
  });

  it("a delete follows the same rules, and an add expects the entry to be absent", async () => {
    let res = await (await send(op({ op: "del", had: true, prev: "dropped" }))).json();
    expect(res.conflicts).toEqual(["statusMap:1"]);
    res = await (await send(op({ op: "set", value: "dropped", had: false }))).json();
    expect(res.conflicts).toEqual(["statusMap:1"]);
    res = await (await send(op({ op: "del", had: true, prev: "playing" }))).json();
    expect(res.conflicts).toEqual([]);
    expect(await status()).toEqual({});
  });

  it("a resend after a lost answer counts as applied, not as a conflict with itself", async () => {
    const change = op({ op: "set", value: "completed", had: true, prev: "playing" });
    await send(change);
    const writes = evalCalls.cas;
    const res = await (await send(change)).json();
    expect(res.conflicts).toEqual([]);
    expect(evalCalls.cas).toBe(writes); // nothing to write the second time
    const del = op({ op: "del", had: true, prev: "completed" });
    await send(del);
    expect((await (await send(del)).json()).conflicts).toEqual([]);
  });

  it("tells absent from null (achievementMap stores null)", async () => {
    const ach = { map: "achievementMap", appid: 7 };
    const ACH = { achieved: 1, total: 2, percent: 50 };
    await send({ ...ach, op: "set", value: null, had: false });
    expect((await (await get(A)).json()).achievementMap).toEqual({ 7: null });
    let res = await (await send({ ...ach, op: "set", value: ACH, had: false })).json();
    expect(res.conflicts).toEqual(["achievementMap:7"]);
    res = await (await send({ ...ach, op: "set", value: ACH, had: true, prev: null })).json();
    expect(res.conflicts).toEqual([]);
    await send({ ...ach, op: "del", had: true, prev: ACH });
    res = await (await send({ ...ach, op: "set", value: ACH, had: true, prev: null })).json();
    expect(res.conflicts).toEqual(["achievementMap:7"]); // absent is not null
  });

  it("compares objects by content, not key order", async () => {
    const game = { appid: -5, name: "X", img: "" };
    await send({ map: "manualGames", appid: -5, op: "set", value: game, had: false });
    const res = await (
      await send({
        map: "manualGames",
        appid: -5,
        op: "set",
        value: { ...game, name: "Y" },
        had: true,
        prev: { img: "", name: "X", appid: -5 },
      })
    ).json();
    expect(res.conflicts).toEqual([]);
  });

  it("a group is all or nothing: one conflict holds back the rest of it", async () => {
    const res = await (
      await send(
        {
          map: "manualGames",
          appid: -9,
          op: "set",
          value: { appid: -9, name: "Z" },
          had: false,
          grp: 1,
        },
        op({ op: "set", value: "dropped", had: true, prev: "completed", grp: 1 }),
        { map: "starMap", appid: 2, op: "set", value: 4, had: false },
      )
    ).json();
    expect(res.conflicts).toEqual(["manualGames:-9", "statusMap:1"]);
    const data = await (await get(A)).json();
    expect(data.manualGames).toEqual({});
    expect(data.starMap).toEqual({ 2: 4 });
  });

  it("decides again when another write lands between the read and the write", async () => {
    evalCalls.beforeCas = () =>
      (store.get(redisKeys.syncMap(ID, "statusMap")) as Map<string, string>).set(
        "1",
        '"completed"',
      );
    const res = await (
      await send(op({ op: "set", value: "dropped", had: true, prev: "playing" }))
    ).json();
    expect(evalCalls.cas).toBe(1); // the first try was refused; the second read decided "conflict"
    expect(res.conflicts).toEqual(["statusMap:1"]);
    expect(await status()).toEqual({ 1: "completed" });
  });

  it("ops without a base (older clients) are still written unconditionally", async () => {
    const res = await (await send(op({ op: "set", value: "dropped" }))).json();
    expect(res.conflicts).toEqual([]);
    expect(evalCalls.cas).toBe(0);
    expect(await status()).toEqual({ 1: "dropped" });
  });

  it("refuses a base that can't be checked: had without prev, or a non-boolean had", async () => {
    const res = await (
      await send(op({ op: "set", value: "dropped", had: true }), op({ op: "del", had: "yes" }))
    ).json();
    expect(res.dropped).toBe(2);
    expect(await status()).toEqual({ 1: "playing" });
  });
});
