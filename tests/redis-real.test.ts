// The app's routes and Lua scripts against a REAL Redis server, through the real @upstash/redis SDK
// and a local stand-in for Upstash's REST endpoint (tests/realRedis/upstashAdapter.ts). Opt-in:
// skipped unless REAL_REDIS_PORT points at a throwaway local Redis, e.g.
//   docker run -d --rm --name swt-redis-verify -p 127.0.0.1:6390:6379 redis:7.4-alpine
//   REAL_REDIS_PORT=6390 npx vitest run tests/redis-real.test.ts
// Every test starts with FLUSHDB - never point this at a database that holds anything.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { RespConn, plain, startAdapter, type Adapter } from "./realRedis/upstashAdapter";

const PORT = Number(process.env.REAL_REDIS_PORT ?? 0);
const ID = "76561198000000077";
const A = "a".repeat(64);

type Routes = {
  sync: typeof import("../app/api/sync/route");
  poll: typeof import("../app/api/poll/route");
  vote: typeof import("../app/api/poll/[pollId]/route");
  util: typeof import("../app/serverUtil");
  keys: (typeof import("../app/redisKeys"))["redisKeys"];
};
let adapter: Adapter;
let db: RespConn;
let r: Routes;

// Direct Redis access for setup and checks, bypassing the app.
const redis = async (...args: (string | number)[]) => plain(await db.send(...args));
const hget = (map: string, appid: number) => redis("HGET", r.keys.syncMap(ID, map as never), appid);

const post = (ops: object[], token = A) =>
  r.sync.POST(
    new NextRequest("http://localhost/api/sync", {
      method: "POST",
      headers: { "content-type": "application/json", "x-sync-token": token },
      body: JSON.stringify({ steamId: ID, ops }),
    }),
  );
const send = async (...ops: object[]) => {
  const res = await post(ops);
  return { status: res.status, ...(await res.json()) };
};
const get = async () =>
  (await r.sync.GET(new NextRequest(`http://localhost/api/sync?steamid=${ID}`))).json();
const st = (o: object) => ({ map: "statusMap", appid: 1, ...o });
// How many EVALs of the sync CAS script went out since `from` (an index into adapter.log).
const casCalls = (from: number) =>
  adapter.log
    .slice(from)
    .flatMap((l) => l.commands)
    .filter((c) => c[0].toLowerCase() === "eval" && c[1].includes("HGET")).length;

describe.skipIf(!PORT)("real Redis (local container)", () => {
  beforeAll(async () => {
    adapter = await startAdapter(PORT);
    db = await RespConn.open(PORT);
    process.env.UPSTASH_REDIS_REST_URL = adapter.url;
    process.env.UPSTASH_REDIS_REST_TOKEN = "local-test";
    delete process.env.VERCEL_ENV;
    r = {
      sync: await import("../app/api/sync/route"),
      poll: await import("../app/api/poll/route"),
      vote: await import("../app/api/poll/[pollId]/route"),
      util: await import("../app/serverUtil"),
      keys: (await import("../app/redisKeys")).redisKeys,
    };
  });
  afterAll(async () => {
    db?.close();
    await adapter?.close();
  });
  beforeEach(async () => {
    await redis("FLUSHDB");
    adapter.before.length = 0;
  });

  describe("sync compare-and-set (CAS_SCRIPT)", () => {
    beforeEach(async () => {
      expect((await send(st({ op: "set", value: "playing", had: false }))).conflicts).toEqual([]);
    });

    it("adds, modifies and deletes, storing the exact JSON text", async () => {
      expect(await hget("statusMap", 1)).toBe('"playing"');
      expect(
        (await send(st({ op: "set", value: "completed", had: true, prev: "playing" }))).conflicts,
      ).toEqual([]);
      expect(await hget("statusMap", 1)).toBe('"completed"');
      expect((await send(st({ op: "del", had: true, prev: "completed" }))).conflicts).toEqual([]);
      expect(await hget("statusMap", 1)).toBeNull();
    });

    it("refuses a stale base and leaves the value alone", async () => {
      const res = await send(st({ op: "set", value: "dropped", had: true, prev: "completed" }));
      expect(res.conflicts).toEqual(["statusMap:1"]);
      expect(await hget("statusMap", 1)).toBe('"playing"');
      const add = await send(st({ op: "set", value: "dropped", had: false }));
      expect(add.conflicts).toEqual(["statusMap:1"]);
    });

    it("deleting what isn't there, and resending what was applied, write nothing", async () => {
      const from = adapter.log.length;
      expect((await send(st({ appid: 9, op: "del", had: false }))).conflicts).toEqual([]);
      expect((await send(st({ op: "set", value: "playing", had: false }))).conflicts).toEqual([]);
      expect(casCalls(from)).toBe(0);
    });

    it("a batch resent after its answer was lost counts as applied", async () => {
      const batch = [
        st({ op: "set", value: "completed", had: true, prev: "playing" }),
        st({ appid: 2, op: "set", value: "dropped", had: false }),
        { map: "starMap", appid: 1, op: "set", value: 4.5, had: false },
      ];
      expect((await send(...batch)).conflicts).toEqual([]);
      const from = adapter.log.length;
      expect((await send(...batch)).conflicts).toEqual([]);
      expect(casCalls(from)).toBe(0);
      expect((await get()).statusMap).toEqual({ 1: "completed", 2: "dropped" });
    });

    it("applies the good ops of a mixed batch and refuses only the stale one", async () => {
      const res = await send(
        st({ op: "set", value: "dropped", had: true, prev: "completed" }),
        st({ appid: 2, op: "set", value: "playing", had: false }),
        { map: "ratingMap", appid: 3, op: "set", value: "like", had: false },
      );
      expect(res.conflicts).toEqual(["statusMap:1"]);
      const d = await get();
      expect(d.statusMap).toEqual({ 1: "playing", 2: "playing" });
      expect(d.ratingMap).toEqual({ 3: "like" });
    });

    it("a manual game's maps go in together or not at all", async () => {
      const game = { appid: -4, name: "Manual", headerImage: null, genres: ["액션", "RPG"] };
      const group = (grp: number, platformBase: object) => [
        { map: "manualGames", appid: -4, op: "set", value: game, had: false, grp },
        { map: "manualPlatform", appid: -4, op: "set", value: "epic", grp, ...platformBase },
      ];
      await send({ map: "manualPlatform", appid: -4, op: "set", value: "gog", had: false });
      const refused = await send(...group(1, { had: false }));
      expect(refused.conflicts.sort()).toEqual(["manualGames:-4", "manualPlatform:-4"]);
      expect(await hget("manualGames", -4)).toBeNull();
      const ok = await send(...group(2, { had: true, prev: "gog" }));
      expect(ok.conflicts).toEqual([]);
      expect((await get()).manualGames).toEqual({ [-4]: game });
    });

    it("tells null from absent, and the text 'null' from a missing field", async () => {
      const ach = { map: "achievementMap", appid: 7 };
      const info = { achieved: 1, total: 2, percent: 50 };
      await send({ ...ach, op: "set", value: null, had: false });
      expect(await hget("achievementMap", 7)).toBe("null");
      const raw = r.util.getRawRedis()!;
      expect(await raw.hget(r.keys.syncMap(ID, "achievementMap"), "7")).toBe("null");
      expect(await raw.hget(r.keys.syncMap(ID, "achievementMap"), "8")).toBeNull();
      expect((await send({ ...ach, op: "set", value: info, had: false })).conflicts).toEqual([
        "achievementMap:7",
      ]);
      expect(
        (await send({ ...ach, op: "set", value: info, had: true, prev: null })).conflicts,
      ).toEqual([]);
      await send({ ...ach, op: "del", had: true, prev: info });
      expect(
        (await send({ ...ach, op: "set", value: info, had: true, prev: null })).conflicts,
      ).toEqual(["achievementMap:7"]);
      expect((await get()).achievementMap).toEqual({});
    });

    it("compares numbers, strings, objects and arrays by value; key order doesn't matter, array order does", async () => {
      await send({ map: "starMap", appid: 5, op: "set", value: 3.5, had: false });
      expect(
        (await send({ map: "starMap", appid: 5, op: "set", value: 4, had: true, prev: 3.5 }))
          .conflicts,
      ).toEqual([]);
      expect(
        (await send({ map: "starMap", appid: 5, op: "set", value: 5, had: true, prev: "4" }))
          .conflicts,
      ).toEqual(["starMap:5"]);
      const game = {
        appid: -6,
        name: "X",
        headerImage: null,
        tags: ["a", "b"],
        meta: { y: 1, x: [2] },
      };
      await send({ map: "manualGames", appid: -6, op: "set", value: game, had: false });
      const reordered = {
        meta: { x: [2], y: 1 },
        tags: ["a", "b"],
        headerImage: null,
        name: "X",
        appid: -6,
      };
      const renamed = { ...game, name: "Y" };
      expect(
        (
          await send({
            map: "manualGames",
            appid: -6,
            op: "set",
            value: renamed,
            had: true,
            prev: reordered,
          })
        ).conflicts,
      ).toEqual([]);
      const swapped = { ...renamed, tags: ["b", "a"] };
      expect(
        (
          await send({
            map: "manualGames",
            appid: -6,
            op: "set",
            value: game,
            had: true,
            prev: swapped,
          })
        ).conflicts,
      ).toEqual(["manualGames:-6"]);
    });

    it("keeps Korean, emoji and special characters intact through the script", async () => {
      const name = '한글 이름 🎮 "따옴표" \\ 역슬래시\n줄바꿈 \u0000 끝';
      const game = { appid: -7, name, headerImage: null };
      await send({ map: "manualGames", appid: -7, op: "set", value: game, had: false });
      expect(await hget("manualGames", -7)).toBe(JSON.stringify(game));
      expect((await get()).manualGames[-7].name).toBe(name);
      const next = { ...game, name: name + "!" };
      expect(
        (
          await send({
            map: "manualGames",
            appid: -7,
            op: "set",
            value: next,
            had: true,
            prev: game,
          })
        ).conflicts,
      ).toEqual([]);
      expect((await get()).manualGames[-7].name).toBe(name + "!");
    });

    it("re-reads and decides again when the value changes between the read and the script", async () => {
      adapter.before.push({
        match: "HGET', KEYS[tonumber",
        run: async () =>
          void (await redis("HSET", r.keys.syncMap(ID, "statusMap"), "1", '"dropped"')),
      });
      const from = adapter.log.length;
      const res = await send(st({ op: "set", value: "completed", had: true, prev: "playing" }));
      expect(casCalls(from)).toBe(1); // refused by the script; the re-read then sees a conflict
      expect(res.conflicts).toEqual(["statusMap:1"]);
      expect(await hget("statusMap", 1)).toBe('"dropped"');
    });

    it("gives up after 5 lost races with 503, writing nothing", async () => {
      const key = r.keys.syncMap(ID, "manualGames");
      await send({
        map: "manualGames",
        appid: -8,
        op: "set",
        value: { appid: -8, name: "N" },
        had: false,
      });
      // Same value, different text each time: every read still matches the base, every script fails.
      const texts = ['{"name":"N","appid":-8}', '{"appid":-8,"name":"N"}'];
      for (let i = 0; i < 5; i++)
        adapter.before.push({
          match: "HGET', KEYS[tonumber",
          run: async () => void (await redis("HSET", key, "-8", texts[i % 2])),
        });
      const from = adapter.log.length;
      const res = await send({
        map: "manualGames",
        appid: -8,
        op: "set",
        value: { appid: -8, name: "M" },
        had: true,
        prev: { appid: -8, name: "N" },
      });
      expect(res.status).toBe(503);
      expect(casCalls(from)).toBe(5);
      expect(JSON.parse(String(await redis("HGET", key, "-8"))).name).toBe("N");
    });

    it("200 ops in one request (the maximum) go through one read and one script", async () => {
      const ops = Array.from({ length: 200 }, (_, i) => ({
        map: "starMap",
        appid: 1000 + i,
        op: "set",
        value: (i % 10) / 2 + 0.5,
        had: false,
      }));
      const from = adapter.log.length;
      const res = await send(...ops);
      expect(res.conflicts).toEqual([]);
      expect(Object.keys((await get()).starMap)).toHaveLength(200);
      const sent = adapter.log.slice(from);
      const reads = sent.filter(
        (l) => l.path === "/multi-exec" && l.commands[0][0].toLowerCase() === "hget",
      );
      expect(reads).toHaveLength(1);
      expect(reads[0].commands).toHaveLength(200);
      expect(casCalls(from)).toBe(1);
      // the same 200 again: all duplicates, no script
      const again = adapter.log.length;
      expect((await send(...ops)).conflicts).toEqual([]);
      expect(casCalls(again)).toBe(0);
    });

    it("ops without a base (older clients) are still written as before", async () => {
      const from = adapter.log.length;
      expect((await send(st({ op: "set", value: "dropped" }))).conflicts).toEqual([]);
      expect(casCalls(from)).toBe(0);
      expect(await hget("statusMap", 1)).toBe('"dropped"');
    });
  });

  describe("sync CAS under concurrency", () => {
    it("of many clients editing one entry from the same base, exactly one wins (x10 rounds)", async () => {
      const game = (name: string) => ({ appid: -9, name, headerImage: null });
      const mg = (o: object) => ({ map: "manualGames", appid: -9, ...o });
      await send(mg({ op: "set", value: game("v-start"), had: false }));
      for (let round = 0; round < 10; round++) {
        const base = game(round === 0 ? "v-start" : `v${round - 1}`);
        const results = await Promise.all(
          Array.from({ length: 12 }, (_, i) =>
            send(mg({ op: "set", value: game(`r${round}-c${i}`), had: true, prev: base })),
          ),
        );
        const winners = results.filter((x) => x.status === 200 && x.conflicts.length === 0);
        const losers = results.filter((x) => x.status === 200 && x.conflicts.length === 1);
        const busy = results.filter((x) => x.status === 503);
        expect(winners.length).toBe(1);
        expect(winners.length + losers.length + busy.length).toBe(12);
        // the stored value is the winner's, then the next round starts from a known value
        const winner = results.indexOf(winners[0]);
        expect(JSON.parse(String(await hget("manualGames", -9))).name).toBe(`r${round}-c${winner}`);
        await redis(
          "HSET",
          r.keys.syncMap(ID, "manualGames"),
          "-9",
          JSON.stringify(game(`v${round}`)),
        );
      }
    }, 30_000); // many parallel requests, each a new connection through the stand-in

    it("concurrent edits of different entries all land", async () => {
      await send(st({ appid: 999, op: "set", value: "playing", had: false })); // claim the record
      const results = await Promise.all(
        Array.from({ length: 40 }, (_, i) =>
          send({ map: "starMap", appid: i + 1, op: "set", value: 3, had: false }),
        ),
      );
      const busy = results.filter((x) => x.status === 503).length;
      expect(results.every((x) => x.status === 200 || x.status === 503)).toBe(true);
      expect(Object.keys((await get()).starMap)).toHaveLength(40 - busy);
    }, 30_000); // many parallel requests, each a new connection through the stand-in
  });

  describe("other scripts", () => {
    it("rate limit (INCR_IN_WINDOW): counts in one window, and repairs a key left without a TTL", async () => {
      const client = r.util.getRedis()!;
      const key = r.keys.steamLoginRate("203.0.113.9");
      expect(await r.util.incrInWindow(client, key, 600)).toBe(1);
      expect(await r.util.incrInWindow(client, key, 600)).toBe(2);
      const ttl = Number(await redis("TTL", key));
      expect(ttl).toBeGreaterThan(590);
      await redis("SET", key, "7"); // what the old two-call version could leave: no expiry
      expect(Number(await redis("TTL", key))).toBe(-1);
      expect(await r.util.incrInWindow(client, key, 600)).toBe(8);
      expect(Number(await redis("TTL", key))).toBeGreaterThan(590);
      const counts = await Promise.all(
        Array.from({ length: 20 }, () => r.util.incrInWindow(client, key, 600)),
      );
      expect(new Set(counts).size).toBe(20);
      expect(Math.max(...counts)).toBe(28);
    });

    it("legacy record migration (SEED_SCRIPT): seeds once, keeps null and arrays, drops tombstoned games", async () => {
      const legacy = {
        statusMap: { 1: "playing" },
        achievementMap: { 7: null },
        manualGames: {
          [-1]: { appid: -1, name: "남김", headerImage: null },
          [-2]: { appid: -2, name: "삭제됨" },
        },
        manualPlatform: { [-1]: "epic", [-2]: "gog" },
        manualRemovedIds: [-2],
      };
      await r.util.getRedis()!.set(r.keys.syncLegacy(ID), legacy);
      const from = adapter.log.length;
      const reads = await Promise.all(Array.from({ length: 8 }, () => get()));
      // every hash the seed writes is declared in KEYS: marker first, then one per map, once each
      const seeds = adapter.log
        .slice(from)
        .flatMap((e) => e.commands)
        .filter((c) => c[0].toLowerCase() === "eval" && c[1].includes("EXISTS"));
      expect(seeds.length).toBeGreaterThan(0);
      for (const c of seeds)
        expect(c.slice(3, 3 + Number(c[2]))).toEqual([
          r.keys.syncMeta(ID),
          r.keys.syncMap(ID, "statusMap"),
          r.keys.syncMap(ID, "achievementMap"),
          r.keys.syncMap(ID, "manualPlatform"),
          r.keys.syncMap(ID, "manualGames"),
        ]);
      for (const d of reads) {
        expect(d.statusMap).toEqual({ 1: "playing" });
        expect(d.achievementMap).toEqual({ 7: null });
        expect(Object.keys(d.manualGames)).toEqual(["-1"]);
        expect(d.manualPlatform).toEqual({ [-1]: "epic" });
      }
      expect(await hget("achievementMap", 7)).toBe("null");
      expect(Number(await redis("TTL", r.keys.syncLegacy(ID)))).toBeGreaterThan(0);
      // a write after seeding isn't undone by a late seeder
      await send(st({ op: "set", value: "completed", had: true, prev: "playing" }));
      await get();
      expect((await get()).statusMap).toEqual({ 1: "completed" });
    });

    it("poll votes (vote CAS): 30 concurrent votes are all counted, nulls survive", async () => {
      const created = await r.poll.POST(
        new NextRequest("http://localhost/api/poll", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            candidates: [
              { appid: 1, name: "한글 게임", headerImage: null, price: "" },
              { appid: 2, name: 'Quote "2"', headerImage: "https://x/2.jpg", price: "??1,000" },
            ],
          }),
        }),
      );
      const { pollId } = await created.json();
      const vote = (appid: number) =>
        r.vote.POST(
          new NextRequest(`http://localhost/api/poll/${pollId}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ appid }),
          }),
          { params: Promise.resolve({ pollId }) },
        );
      const results = await Promise.all(Array.from({ length: 30 }, (_, i) => vote((i % 2) + 1)));
      expect(results.every((x) => x.status === 200)).toBe(true);
      const stored = JSON.parse(String(await redis("GET", r.keys.poll(pollId))));
      expect(stored.votes).toEqual({ 1: 15, 2: 15 });
      expect(stored.candidates[0]).toMatchObject({
        name: "한글 게임",
        headerImage: null,
        price: "",
      });
      expect(Number(await redis("TTL", r.keys.poll(pollId)))).toBeGreaterThan(29 * 24 * 3600);
    });
  });
});
