// Deploy and rollback between an earlier production version and this branch, against a REAL Redis:
// the sync route of a git ref (default 4a555c0, the last version with the single-key claim - a
// rollback to it is the one that changes who may write) and this branch's, on the
// same database with production's bare keys, as they'd share production's Upstash after a deploy
// or a rollback. Opt-in, like tests/redis-real.test.ts (run the two one after the other - both
// flush the database):
//   docker run -d --rm --name swt-redis-verify -p 127.0.0.1:6390:6379 redis:7.4-alpine
//   REAL_REDIS_PORT=6390 npx vitest run tests/rollback-real.test.ts
// The ref's files are copied out of git into tests/.rollback-main/ (git-ignored) for the run.
// The last describe does the same for the auth module of AUTH_REF (default a3fddc7, the first
// version with multi-token auth): this branch and that version must read each other's claims.
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { RespConn, plain, startAdapter, type Adapter } from "./realRedis/upstashAdapter";

const PORT = Number(process.env.REAL_REDIS_PORT ?? 0);
const REF = process.env.ROLLBACK_REF ?? "4a555c0";
const AUTH_REF = process.env.ROLLBACK_AUTH_REF ?? "a3fddc7";
const AUTH_SNAPSHOT = join(__dirname, ".rollback-auth");
const AUTH_FILES = ["app/syncAuth.ts", "app/redisKeys.ts", "app/countries.ts", "app/siteMeta.ts"];
const SNAPSHOT = join(__dirname, ".rollback-main");
const SNAPSHOT_FILES = ["app/api/sync/route.ts", "app/syncOps.ts"];

// Browsers' sync tokens (64 hex). T1: the owner's first browser (and any browser that entered its
// code - the code IS the token). T2: another browser of the owner, linked by Steam sign-in. T3: a
// new user's browser. TX: somebody else's browser that opened the same Steam ID.
const T1 = "1".repeat(64);
const T2 = "2".repeat(64);
const T3 = "3".repeat(64);
const T4 = "4".repeat(64);
const TX = "f".repeat(64);
const A = "76561198000000101"; // existing production user
const C = "76561198000000103"; // user created on the new version
const D = "76561198000000104"; // user created after a rollback

type SyncRoute = {
  GET(req: NextRequest): Promise<Response>;
  POST(req: NextRequest): Promise<Response>;
};
let adapter: Adapter;
let db: RespConn;
let main: SyncRoute;
let dev: SyncRoute;
let auth: typeof import("../app/syncAuth");
let util: typeof import("../app/serverUtil");

const redis = async (...args: (string | number)[]) => plain(await db.send(...args));
const get = async (route: SyncRoute, id: string, token?: string) =>
  (
    await route.GET(
      new NextRequest(`http://localhost/api/sync?steamid=${id}`, {
        headers: token ? { "x-sync-token": token } : {},
      }),
    )
  ).json();
const post = async (route: SyncRoute, id: string, token: string, ops: object[]) => {
  const res = await route.POST(
    new NextRequest("http://localhost/api/sync", {
      method: "POST",
      headers: { "content-type": "application/json", "x-sync-token": token },
      body: JSON.stringify({ steamId: id, ops }),
    }),
  );
  return { status: res.status, ...(await res.json()) };
};
// What each version's client sends: main's ops carry no base, the new client's do.
const status = (appid: number, value: string) => ({ map: "statusMap", appid, op: "set", value });
const based = (op: object, prev?: unknown) =>
  prev === undefined ? { ...op, had: false } : { ...op, had: true, prev };
// The Steam sign-in's last step, after Steam has confirmed the account (app/api/auth/steam/callback).
const steamSignIn = async (id: string, token: string) =>
  auth.linkVerified(util.getRedis()!, id, auth.hashToken(token), Date.now());
const legacyClaim = async (id: string) => {
  const raw = await redis("GET", `syncauth:${id}`);
  return raw == null ? null : (JSON.parse(String(raw)) as { hash: string; updatedAt: number });
};
const DAY = 24 * 60 * 60 * 1000;

describe.skipIf(!PORT)(`deploy and rollback against ${REF} (real Redis)`, () => {
  beforeAll(async () => {
    for (const f of SNAPSHOT_FILES) {
      const out = join(SNAPSHOT, f);
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, execFileSync("git", ["show", `${REF}:${f}`]));
    }
    adapter = await startAdapter(PORT);
    db = await RespConn.open(PORT);
    process.env.UPSTASH_REDIS_REST_URL = adapter.url;
    process.env.UPSTASH_REDIS_REST_TOKEN = "local-test";
    // Production's keys (no prefix) for this branch's code too - this is a local container.
    process.env.VERCEL_ENV = "production";
    // A path built at run time: the snapshot doesn't exist when the project is type-checked.
    const snapshotRoute = "./.rollback-main/app/api/sync/route";
    main = (await import(/* @vite-ignore */ snapshotRoute)) as SyncRoute;
    dev = await import("../app/api/sync/route");
    auth = await import("../app/syncAuth");
    util = await import("../app/serverUtil");
  });
  afterAll(async () => {
    db?.close();
    await adapter?.close();
    delete process.env.VERCEL_ENV;
    rmSync(SNAPSHOT, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await redis("FLUSHDB");
  });

  it("migrating a legacy whole-record: both versions seed exactly the same hashes", async () => {
    const legacy = {
      statusMap: { 1: "playing", 2: "completed" },
      ratingMap: { 1: "like" },
      starMap: { 2: 4.5 },
      achievementMap: { 1: { achieved: 3, total: 10, percent: 30 }, 2: null },
      manualGames: {
        [-1]: { appid: -1, name: '한글 "따옴표" \\ 게임', headerImage: null, genres: [] },
        [-2]: { appid: -2, name: "지운 게임" },
      },
      manualPlatform: { [-1]: "epic", [-2]: "gog" },
      manualPlaytime: { [-1]: 120 },
      manualRemovedIds: [-2],
    };
    const [L1, L2] = ["76561198000000201", "76561198000000202"];
    await redis("SET", `sync:${L1}`, JSON.stringify(legacy));
    await redis("SET", `sync:${L2}`, JSON.stringify(legacy));
    const fromMain = await get(main, L1);
    const fromDev = await get(dev, L2);
    // The one deliberate difference: an achievement value with no check date isn't served until
    // it's checked again (it stays stored - the hashes below are identical).
    const { 1: undated, ...servedAchievements } = fromMain.achievementMap;
    expect(undated).toEqual(legacy.achievementMap[1]);
    expect(fromDev).toEqual({ ...fromMain, achievementMap: servedAchievements });
    const maps = ["statusMap", "ratingMap", "starMap", "achievementMap"];
    for (const map of [...maps, "manualPlatform", "manualGames", "manualPlaytime"])
      expect(await redis("HGETALL", `sync2:${L2}:${map}`)).toEqual(
        await redis("HGETALL", `sync2:${L1}:${map}`),
      );
    expect(fromMain.manualGames).toEqual({ [-1]: legacy.manualGames[-1] });
    expect(fromMain.achievementMap[2]).toBeNull();
  });

  it("an existing user moves to the new version: same data, same claim, and a new user starts clean", async () => {
    // production today
    expect((await post(main, A, T1, [status(1, "playing")])).status).toBe(200);
    const claim = await legacyClaim(A);
    // new version
    const seen = await get(dev, A, T1);
    expect(seen.linked).toBe(true);
    expect(seen.statusMap).toEqual({ 1: "playing" });
    expect((await get(dev, A, TX)).linked).toBe(false);
    const write = await post(dev, A, T1, [based(status(1, "completed"), "playing")]);
    expect(write).toMatchObject({ status: 200, conflicts: [] });
    expect((await post(dev, A, TX, [status(2, "playing")])).status).toBe(403);
    // the old claim is copied, never rewritten
    expect(await legacyClaim(A)).toEqual(claim);
    expect(Number(await redis("ZCARD", `syncauth2:${A}`))).toBe(1);
    // a brand-new user on the new version: claimed in the new keys only
    expect((await post(dev, C, T3, [based(status(5, "playing"))])).status).toBe(200);
    expect((await get(dev, C, T3)).linked).toBe(true);
    expect(await legacyClaim(C)).toBeNull();
  });

  it("rollback after Steam sign-ins: data intact, Steam-linked browsers lose write access, a dropped token works again", async () => {
    await post(main, A, T1, [status(1, "playing")]);
    // new version: the owner signs in through Steam on a second browser. T1 never signed in, so
    // the sign-in drops it (by design: an unproven browser may be a stranger's).
    await steamSignIn(A, T2);
    expect((await post(dev, A, T1, [based(status(1, "dropped"), "playing")])).status).toBe(403);
    expect((await post(dev, A, T2, [based(status(2, "completed"))])).status).toBe(200);
    // rollback
    const seen = await get(main, A, T1);
    expect(seen.statusMap).toEqual({ 1: "playing", 2: "completed" }); // game data: intact
    expect(seen.linked).toBe(true); // T1, dropped on the new version, is the owner again
    expect((await get(main, A, T2)).linked).toBe(false);
    expect((await post(main, A, T2, [status(3, "playing")])).status).toBe(403); // B: locked out
    expect((await post(main, A, T1, [status(3, "playing")])).status).toBe(200);
    // forward again: the new version's own list decides again (T1 out, T2 in), and what was
    // written during the rollback stays
    expect((await post(dev, A, T1, [based(status(4, "playing"))])).status).toBe(403);
    expect((await post(dev, A, T2, [based(status(4, "playing"))])).status).toBe(200);
    expect((await get(dev, A, T2)).statusMap).toEqual({
      1: "playing",
      2: "completed",
      3: "playing",
      4: "playing",
    });
  });

  it("rollback: a record created on the new version is unclaimed again, and any browser's first write claims it", async () => {
    await post(dev, C, T3, [based(status(5, "playing"))]);
    await steamSignIn(C, T3);
    // rollback
    const seen = await get(main, C, T3);
    expect(seen.statusMap).toEqual({ 5: "playing" });
    expect(seen.linked).toBeNull(); // main only knows syncauth:{id}, which was never written
    expect((await post(main, C, TX, [status(6, "dropped")])).status).toBe(200); // a stranger claims it
    expect((await post(main, C, T3, [status(7, "playing")])).status).toBe(403); // the owner is locked out
    // forward again: the owner's verified token is back in charge; the stranger's write remains
    expect((await post(dev, C, TX, [based(status(8, "playing"))])).status).toBe(403);
    expect((await post(dev, C, T3, [based(status(7, "playing"))])).status).toBe(200);
    expect((await get(dev, C)).statusMap).toEqual({ 5: "playing", 6: "dropped", 7: "playing" });
  });

  it("rollback after 90+ days on the new version: the never-refreshed old claim looks abandoned", async () => {
    await post(main, A, T1, [status(1, "playing")]);
    await steamSignIn(A, T1); // the owner proved themselves on the new version
    expect((await post(dev, A, T1, [based(status(1, "completed"), "playing")])).status).toBe(200);
    // The new version never touches syncauth:{id}; after 91 days of use its updatedAt is that old.
    const claim = (await legacyClaim(A))!;
    await redis(
      "SET",
      `syncauth:${A}`,
      JSON.stringify({ ...claim, updatedAt: claim.updatedAt - 91 * DAY }),
    );
    // rollback: main's 90-day takeover lets a stranger in, verified or not
    expect((await post(main, A, TX, [status(9, "dropped")])).status).toBe(200);
    expect((await post(main, A, T1, [status(1, "playing")])).status).toBe(403);
    // forward again: the verified owner is back, the stranger is out, its write stays
    expect((await post(dev, A, TX, [based(status(9, "playing"), "dropped")])).status).toBe(403);
    expect((await post(dev, A, T1, [based(status(9, "playing"), "dropped")])).status).toBe(200);
  });

  it("forward again after a rollback: users first claimed under the old version carry over", async () => {
    await post(main, D, T4, [status(1, "playing")]);
    const seen = await get(dev, D, T4);
    expect(seen.linked).toBe(true);
    expect((await post(dev, D, T4, [based(status(1, "completed"), "playing")])).conflicts).toEqual(
      [],
    );
    expect((await post(dev, D, TX, [based(status(2, "playing"))])).status).toBe(403);
  });

  it("mixed versions while switching: old clients' ops on the new server, new clients' ops on the old one", async () => {
    // a tab still on the old code, after the deploy: no base, applied unconditionally as before
    await post(dev, A, T1, [status(1, "playing")]);
    expect((await post(dev, A, T1, [status(1, "completed")])).status).toBe(200);
    expect((await get(dev, A)).statusMap).toEqual({ 1: "completed" });
    // a tab still on the new code, after a rollback: main ignores the base - no conflict check
    const stale = await post(main, A, T1, [based(status(1, "dropped"), "playing")]);
    expect(stale.status).toBe(200);
    expect((await get(main, A)).statusMap).toEqual({ 1: "dropped" });
    // grouped manual-game ops are accepted too
    const game = { appid: -5, name: '수동 "게임"', headerImage: null, genres: [], price: "" };
    const grouped = await post(main, A, T1, [
      { ...based({ map: "manualGames", appid: -5, op: "set", value: game }), grp: 1 },
      { ...based({ map: "manualPlatform", appid: -5, op: "set", value: "epic" }), grp: 1 },
    ]);
    expect(grouped.status).toBe(200);
    // what one version stored, the other reads identically
    expect(await get(main, A)).toEqual(await get(dev, A));
    expect((await get(main, A)).manualGames[-5]).toEqual(game);
  });

  describe(`auth written by this branch and by ${AUTH_REF} (real Redis)`, () => {
    type Auth = typeof import("../app/syncAuth");
    let old: Pick<Auth, "linkState" | "authorizeWrite" | "linkVerified">;
    let now: Auth;
    let client: () => NonNullable<ReturnType<typeof util.getRedis>>;
    beforeAll(async () => {
      for (const f of AUTH_FILES) {
        const out = join(AUTH_SNAPSHOT, f);
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, execFileSync("git", ["show", `${AUTH_REF}:${f}`]));
      }
      const snapshotAuth = "./.rollback-auth/app/syncAuth";
      old = (await import(/* @vite-ignore */ snapshotAuth)) as Auth;
      now = auth;
      client = () => util.getRedis()!;
    });
    afterAll(() => rmSync(AUTH_SNAPSHOT, { recursive: true, force: true }));
    const h = (t: string) => now.hashToken(t);

    it("claims, Steam links and the 10-token limit made here mean the same there", async () => {
      expect(await now.authorizeWrite(client(), A, h(T1), Date.now())).toBe(true);
      await now.linkVerified(client(), A, h(T2), Date.now());
      expect(await old.linkState(client(), A, T1)).toBe(false); // unverified stray, dropped
      expect(await old.linkState(client(), A, T2)).toBe(true);
      expect(await old.authorizeWrite(client(), A, h(T2), Date.now())).toBe(true);
      expect(await old.authorizeWrite(client(), A, h(TX), Date.now())).toBe(false);
      const many = Array.from({ length: 11 }, (_, i) => (i + 0x10).toString(16).padStart(64, "0"));
      for (const [i, t] of many.entries())
        await now.linkVerified(client(), A, h(t), Date.now() + i);
      expect(await old.linkState(client(), A, many[0])).toBe(false);
      expect(await old.linkState(client(), A, many[10])).toBe(true);
    });

    it("and what that version wrote reads the same here, verified state included", async () => {
      expect(await old.authorizeWrite(client(), C, h(T3), Date.now())).toBe(true);
      expect(await now.linkStatus(client(), C, T3)).toEqual({ linked: true, verified: false });
      await old.linkVerified(client(), C, h(T4), Date.now());
      expect(await now.linkStatus(client(), C, T4)).toEqual({ linked: true, verified: true });
      expect(await now.linkStatus(client(), C, T3)).toEqual({ linked: false, verified: false });
      expect(await now.authorizeWrite(client(), C, h(T4), Date.now())).toBe(true);
      expect(await now.authorizeWrite(client(), C, h(TX), Date.now())).toBe(false);
    });

    it("a legacy claim migrated by either version, and a takeover made here, look the same to both", async () => {
      await client().set(`syncauth:${D}`, { hash: h(T1), updatedAt: Date.now() - 91 * DAY });
      expect(await now.linkState(client(), D, T1)).toBe(true);
      expect(await old.linkState(client(), D, T1)).toBe(true);
      expect(await now.authorizeWrite(client(), D, h(T3), Date.now())).toBe(true);
      expect(await old.linkState(client(), D, T1)).toBe(false);
      expect(await old.linkState(client(), D, T3)).toBe(true);
      await redis("FLUSHDB");
      await client().set(`syncauth:${D}`, { hash: h(T1), updatedAt: Date.now() });
      expect(await old.linkState(client(), D, T1)).toBe(true); // migrated by that version
      expect(await now.linkStatus(client(), D, T1)).toEqual({ linked: true, verified: false });
      expect(await now.authorizeWrite(client(), D, h(TX), Date.now())).toBe(false);
    });
  });
});
