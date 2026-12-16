import { describe, expect, it } from "vitest";
import {
  SyncQueue,
  applyOps,
  applyOpsChecked,
  canonicalJson,
  compactOps,
  emptyMaps,
  missingEntriesAsOps,
  parseOp,
  MAX_OPS_PER_REQUEST,
  MAX_REQUEST_BYTES,
  type SendResult,
  type SyncOp,
} from "../app/syncOps";

const set = (appid: number, value: unknown, map: SyncOp["map"] = "statusMap"): SyncOp => ({
  map,
  appid,
  op: "set",
  value,
});
const del = (appid: number, map: SyncOp["map"] = "statusMap"): SyncOp => ({
  map,
  appid,
  op: "del",
});

// A fake server: applies what it receives in arrival order, by the real server's rules
// (applyOpsChecked). Each send waits until the test resolves it, so tests control exactly when
// (and with what result) a request "lands". "lost" = applied, but the answer never arrives.
function fakeServer() {
  let maps = emptyMaps();
  const received: SyncOp[][] = [];
  const waiting: { ops: SyncOp[]; resolve: (r: SendResult) => void }[] = [];
  return {
    get maps() {
      return maps;
    },
    set maps(m) {
      maps = m;
    },
    get inFlight() {
      return waiting.length;
    },
    received,
    send(ops: SyncOp[]) {
      received.push(ops);
      return new Promise<SendResult>((resolve) => waiting.push({ ops, resolve }));
    },
    async land(result: SendResult | "lost" = "ok") {
      const req = waiting.shift()!;
      if (result === "ok" || result === "lost") {
        const out = applyOpsChecked(maps, req.ops);
        maps = out.maps;
        req.resolve(result === "lost" ? "retry" : { conflicts: out.conflicts });
      } else req.resolve(result);
      await new Promise((r) => setTimeout(r, 0));
    },
  };
}
const makeQueue = (server: ReturnType<typeof fakeServer>, onLocked = () => {}) => {
  const persisted: SyncOp[][] = [];
  const conflicted: SyncOp[] = [];
  const q = new SyncQueue(
    (ops) => server.send(ops),
    (s) => void persisted.push([...s.ops]),
    onLocked,
    undefined,
    (ops) => void conflicted.push(...ops),
  );
  return { q, persisted, conflicted };
};
// A change as useSyncedData makes it: based on what the tab currently shows.
const was = (op: SyncOp, prev?: unknown): SyncOp => ({
  ...op,
  ...(prev === undefined ? { had: false } : { had: true, prev }),
});

describe("SyncQueue", () => {
  it("sends one request at a time, so quick changes to one entry land in order", async () => {
    const server = fakeServer();
    const { q } = makeQueue(server);
    q.enqueue([set(1, "playing")]);
    q.enqueue([set(1, "completed")]);
    q.enqueue([del(1)]);
    expect(server.inFlight).toBe(1);
    await server.land();
    await server.land();
    expect(server.maps.statusMap).toEqual({});
    expect(q.size).toBe(0);
  });

  it("keeps ops the server didn't confirm and sends them on the next flush", async () => {
    const server = fakeServer();
    const { q, persisted } = makeQueue(server);
    q.enqueue([set(1, "playing")]);
    await server.land("retry");
    expect(q.size).toBe(1);
    expect(persisted.at(-1)).toEqual([set(1, "playing")]);
    void q.flush();
    await server.land();
    expect(server.maps.statusMap).toEqual({ 1: "playing" });
    expect(persisted.at(-1)).toEqual([]);
  });

  it("pauses and keeps everything when the record is locked, sending nothing more", async () => {
    const server = fakeServer();
    let locked = false;
    const { q, persisted } = makeQueue(server, () => (locked = true));
    q.enqueue([set(1, "playing")]);
    q.enqueue([set(2, "playing")]); // waiting behind the request that gets refused
    await server.land("locked");
    expect(locked).toBe(true);
    expect(q.paused).toBe(true);
    expect(q.size).toBe(2);
    expect(server.inFlight).toBe(0);
    q.enqueue([set(3, "dropped")]);
    expect(server.inFlight).toBe(0);
    expect(persisted.at(-1)).toEqual([set(1, "playing"), set(2, "playing"), set(3, "dropped")]);
    // held ops are still replayed over a pull, so the screen doesn't snap back
    expect(applyOps(emptyMaps(), q.opsSince(q.mark())).statusMap).toEqual({
      1: "playing",
      2: "playing",
      3: "dropped",
    });
  });

  it("resume sends the held ops; clear drops them and un-pauses", async () => {
    const server = fakeServer();
    const { q } = makeQueue(server);
    q.enqueue([set(1, "playing")]);
    await server.land("locked");
    q.resume();
    await server.land();
    expect(server.maps.statusMap).toEqual({ 1: "playing" });
    expect(q.size).toBe(0);

    q.pause();
    q.enqueue([set(2, "playing")]);
    q.clear();
    expect(q.paused).toBe(false);
    expect(q.size).toBe(0);
    q.enqueue([set(3, "playing")]);
    expect(server.inFlight).toBe(1);
  });

  it("restores a paused queue from what it persisted", () => {
    const server = fakeServer();
    const q = new SyncQueue(
      (ops) => server.send(ops),
      () => {},
      () => {},
      {
        ops: [set(1, "playing")],
        paused: true,
      },
    );
    q.enqueue([set(2, "playing")]);
    expect(server.inFlight).toBe(0);
    expect(q.size).toBe(2);
  });

  it("while paused, keeps one op per entry", () => {
    const server = fakeServer();
    const q = new SyncQueue(
      (ops) => server.send(ops),
      () => {},
      () => {},
      { ops: [], paused: true },
    );
    q.enqueue([set(1, "playing")]);
    q.enqueue([set(1, "completed"), set(5, 4, "starMap")]);
    q.enqueue([del(1)]);
    expect(q.opsSince(0)).toEqual([set(5, 4, "starMap"), del(1)]);
  });

  it("replays ops confirmed after a pull's GET left, plus the unconfirmed ones", async () => {
    const server = fakeServer();
    const { q } = makeQueue(server);
    q.enqueue([set(1, "playing")]);
    await server.land();
    const mark = q.mark(); // GET goes out now; the server reads {1: playing}
    const snapshot = server.maps;
    q.enqueue([set(2, "dropped")]);
    await server.land(); // confirmed after the GET read the record
    q.enqueue([del(1)]); // still in flight when the GET answers
    const merged = applyOps(snapshot, q.opsSince(mark));
    expect(merged.statusMap).toEqual({ 2: "dropped" });
    await server.land();
    expect(server.maps.statusMap).toEqual(merged.statusMap);
  });

  it("a clear while a request is in flight doesn't eat ops queued after it", async () => {
    const server = fakeServer();
    const { q } = makeQueue(server);
    q.enqueue([set(1, "playing")]);
    q.clear();
    q.enqueue([set(2, "playing")]);
    await server.land();
    expect(q.size).toBe(1);
    await server.land();
    expect(q.size).toBe(0);
    expect(server.maps.statusMap).toEqual({ 1: "playing", 2: "playing" });
  });
});

describe("compactOps", () => {
  it("keeps the last op per entry and both halves of a multi-map change", () => {
    const ops = [
      set(-1, "epic", "manualPlatform"),
      set(-1, { name: "X" }, "manualGames"),
      set(1, "playing"),
      set(1, "completed"),
    ];
    expect(compactOps(ops)).toEqual([ops[0], ops[1], ops[3]]);
    const seq = [...ops, set(-1, "steam", "manualPlatform")];
    expect(applyOps(emptyMaps(), compactOps(seq))).toEqual(applyOps(emptyMaps(), seq));
  });
});

describe("merging", () => {
  it("catch-up uploads only entries the server has no value for", () => {
    const local = emptyMaps();
    local.statusMap = { 1: "playing", 2: "completed" };
    local.achievementMap = { 9: null };
    const server = emptyMaps();
    server.statusMap = { 2: "dropped" };
    expect(missingEntriesAsOps(local, server)).toEqual([
      { ...set(1, "playing"), had: false, auto: true },
      { ...set(9, null, "achievementMap"), auto: true },
    ]);
  });

  it("applyOps leaves the input maps untouched", () => {
    const maps = emptyMaps();
    maps.starMap = { 1: 3 };
    const next = applyOps(maps, [del(1, "starMap"), set(2, 4, "starMap")]);
    expect(maps.starMap).toEqual({ 1: 3 });
    expect(next.starMap).toEqual({ 2: 4 });
  });
});

describe("base values (compare-and-set)", () => {
  it("compacting keeps the first base and the last result: 3 -> 4 -> 5 -> 2 is 'was 3, now 2'", () => {
    const ops = [
      was(set(1, 4, "starMap"), 3),
      was(set(1, 5, "starMap"), 4),
      was(set(1, 2, "starMap"), 5),
    ];
    expect(compactOps(ops)).toEqual([was(set(1, 2, "starMap"), 3)]);
    const server = emptyMaps();
    server.starMap = { 1: 3 };
    const out = applyOpsChecked(server, compactOps(ops));
    expect(out.conflicts).toEqual([]);
    expect(out.maps.starMap).toEqual({ 1: 2 });
  });

  it("set -> delete -> set of one entry compacts to one op that still expects the original", () => {
    const ops = [was(set(1, "playing")), was(del(1), "playing"), was(set(1, "dropped"))];
    expect(compactOps(ops)).toEqual([was(set(1, "dropped"))]);
    const back = [was(del(1), "playing"), was(set(1, "playing"))];
    expect(compactOps(back)).toEqual([was(set(1, "playing"), "playing")]); // a no-op: duplicate
    expect(applyOpsChecked(emptyMaps(), compactOps(back)).conflicts).toEqual(["statusMap:1"]);
  });

  it("an entry stays auto only if every change to it was automatic", () => {
    const auto = { ...set(9, null, "achievementMap"), auto: true as const };
    expect(compactOps([auto, auto])[0].auto).toBe(true);
    expect(compactOps([auto, set(9, null, "achievementMap")])[0].auto).toBeUndefined();
  });

  it("compares values by content: key order doesn't matter, null isn't absent", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: null }] })).toBe(
      canonicalJson({ a: [{ c: null, d: 2 }], b: 1 }),
    );
    const maps = emptyMaps();
    maps.achievementMap = { 9: null };
    // deleting what this tab thought was absent: the server's null is a real value -> conflict
    expect(applyOpsChecked(maps, [was(del(9, "achievementMap"))]).conflicts).toEqual([
      "achievementMap:9",
    ]);
    expect(applyOpsChecked(maps, [was(del(9, "achievementMap"), null)]).conflicts).toEqual([]);
    expect(applyOpsChecked(maps, [was(set(9, { a: 1 }, "achievementMap"))]).conflicts).toEqual([
      "achievementMap:9",
    ]);
  });

  it("parses a base only when it is complete", () => {
    expect(parseOp({ ...set(1, "playing"), had: true })).toBeNull();
    expect(parseOp({ ...set(1, "playing"), had: 1 })).toBeNull();
    expect(parseOp({ ...set(1, "playing"), grp: 1.5 })).toBeNull();
    expect(parseOp({ ...set(1, "playing"), had: true, prev: null })).toEqual(
      was(set(1, "playing"), null),
    );
    expect(parseOp({ ...del(1), had: false, auto: true })).toEqual(was(del(1))); // auto stays local
  });
});

describe("SyncQueue with conflicts", () => {
  it("resends a batch whose answer was lost as that same batch, and it counts as applied", async () => {
    const server = fakeServer();
    const { q, conflicted } = makeQueue(server);
    q.enqueue([was(set(1, "playing"))]);
    q.enqueue([was(set(1, "completed"), "playing")]); // queued behind the unanswered request
    await server.land("lost");
    expect(server.maps.statusMap).toEqual({ 1: "playing" });
    void q.flush();
    expect(server.received.at(-1)).toEqual([was(set(1, "playing"))]); // not merged with the next
    await server.land();
    await server.land();
    expect(conflicted).toEqual([]);
    expect(server.maps.statusMap).toEqual({ 1: "completed" });
    expect(q.size).toBe(0);
  });

  it("a change made while its entry's request is in flight applies after it", async () => {
    const server = fakeServer();
    const { q, conflicted } = makeQueue(server);
    q.enqueue([was(set(5, 3, "starMap"))]);
    q.enqueue([was(set(5, 4, "starMap"), 3)]);
    q.enqueue([was(set(5, 5, "starMap"), 4)]);
    await server.land();
    expect(server.received.at(-1)).toEqual([was(set(5, 5, "starMap"), 3)]); // 3 -> 4 -> 5 merged
    await server.land();
    expect(conflicted).toEqual([]);
    expect(server.maps.starMap).toEqual({ 5: 5 });
  });

  it("a stale offline change is handed back as a conflict, never counted as saved", async () => {
    const server = fakeServer();
    server.maps = applyOps(emptyMaps(), [set(1, "completed")]); // another device changed it
    const { q, conflicted } = makeQueue(server);
    q.enqueue([was(set(1, "dropped"), "playing"), was(set(2, 4, "starMap"))]);
    await server.land();
    expect(conflicted).toEqual([was(set(1, "dropped"), "playing")]);
    expect(server.maps.statusMap).toEqual({ 1: "completed" }); // only that entry keeps the server's
    expect(server.maps.starMap).toEqual({ 2: 4 }); // the rest applied normally
    expect(q.opsSince(0)).toEqual([was(set(2, 4, "starMap"))]); // not replayed over a pull
  });

  it("a later change to a conflicted entry doesn't slip through on the stale base", async () => {
    const server = fakeServer();
    server.maps = applyOps(emptyMaps(), [set(1, "completed")]);
    const { q, conflicted } = makeQueue(server);
    q.enqueue([was(set(1, "dropped"), "playing")]);
    q.enqueue([was(set(1, "playing"), "dropped")]); // made on top of the doomed change
    await server.land();
    await server.land();
    expect(conflicted.map((o) => (o.op === "set" ? o.value : null))).toEqual([
      "dropped",
      "playing",
    ]);
    expect(server.maps.statusMap).toEqual({ 1: "completed" });
  });

  it("a multi-map change (manual game) is all or nothing", async () => {
    const server = fakeServer();
    server.maps = applyOps(emptyMaps(), [set(-3, "gog", "manualPlatform")]);
    const { q, conflicted } = makeQueue(server);
    q.enqueue([
      { ...was(set(-3, { appid: -3, name: "X" }, "manualGames")), grp: 7 },
      { ...was(set(-3, "epic", "manualPlatform")), grp: 7 },
    ]);
    await server.land();
    expect(conflicted).toHaveLength(2);
    expect(server.maps.manualGames).toEqual({});
    expect(server.maps.manualPlatform).toEqual({ [-3]: "gog" });
  });

  it("splits batches between user actions, and a change across the split still applies", async () => {
    const server = fakeServer();
    const conflicted: SyncOp[] = [];
    const filler = Array.from({ length: MAX_OPS_PER_REQUEST - 2 }, (_, i) =>
      was(set(100 + i, 1, "starMap")),
    );
    // a queue left behind by a tab that was offline (persisted ops aren't compacted)
    const ops = [
      ...filler,
      was(set(1, 2, "starMap")), // last op of the first batch
      { ...was(set(-3, { appid: -3, name: "X" }, "manualGames")), grp: 1 },
      { ...was(set(-3, "epic", "manualPlatform")), grp: 1 }, // would straddle the boundary
      was(set(1, 3, "starMap"), 2),
    ];
    const q = new SyncQueue(
      (o) => server.send(o),
      () => {},
      () => {},
      { ops, paused: false },
      (o) => void conflicted.push(...o),
    );
    void q.flush();
    expect(server.received[0]).toHaveLength(MAX_OPS_PER_REQUEST - 1);
    await server.land();
    expect(server.received[1].map((o) => o.map)).toEqual([
      "manualGames",
      "manualPlatform",
      "starMap",
    ]);
    await server.land();
    expect(conflicted).toEqual([]);
    expect(server.maps.starMap[1]).toBe(3);
  });

  it("absorbs another tab's leftover queue, held if it was held", async () => {
    const server = fakeServer();
    const { q } = makeQueue(server);
    q.absorb({ ops: [was(set(4, "playing"))], paused: true });
    expect(q.paused).toBe(true);
    expect(q.opsSince(0)).toEqual([was(set(4, "playing"))]);
    expect(server.inFlight).toBe(0);
  });

  // KNOWN LIMIT (ABA): the server keeps no record of deletions, so "absent" now looks the same as
  // "never had it". A change made offline against an empty entry still lands after another device
  // set and then removed that entry - the removal is undone. See docs in the final report.
  it("KNOWN LIMIT: an offline add against an entry deleted elsewhere brings it back", async () => {
    const server = fakeServer();
    const { q: a, conflicted } = makeQueue(server);
    a.pause(); // device A offline
    a.enqueue([was(set(1, "playing"))]);
    server.maps = applyOps(server.maps, [set(1, "completed")]); // device B adds...
    server.maps = applyOps(server.maps, [del(1)]); // ...and removes it
    a.resume();
    await server.land();
    expect(conflicted).toEqual([]);
    expect(server.maps.statusMap).toEqual({ 1: "playing" }); // resurrected
  });
});

describe("SyncQueue request size", () => {
  const bytes = (ops: SyncOp[]) => new TextEncoder().encode(JSON.stringify(ops)).length;
  // A manually-added game near the server's size cap, in Korean (3 bytes per character in UTF-8),
  // edited: the op carries the new value and the old one as its base.
  const bigGame = (appid: number, grp: number): SyncOp[] => {
    const game = (v: string) => ({ appid, name: v.repeat(19_000) });
    return [
      { ...was(set(appid, game("가"), "manualGames"), game("나")), grp },
      { ...was(set(appid, "epic", "manualPlatform"), "gog"), grp },
    ];
  };
  // The server holds the old values those edits are based on.
  const serverWithGames = (n: number) => {
    const server = fakeServer();
    const maps = emptyMaps();
    for (let i = 1; i <= n; i++) {
      maps.manualGames[-i] = { appid: -i, name: "나".repeat(19_000) };
      maps.manualPlatform[-i] = "gog";
    }
    server.maps = maps;
    return server;
  };

  it("splits by bytes as well as by count, never cutting a group", async () => {
    const server = serverWithGames(40);
    const { q, conflicted } = makeQueue(server);
    const ops = Array.from({ length: 40 }, (_, i) => bigGame(-(i + 1), i + 1)).flat();
    expect(bytes(ops)).toBeGreaterThan(4_500_000); // one request would be over Vercel's limit
    q.enqueue(ops);
    while (server.inFlight) await server.land();
    expect(server.received.length).toBeGreaterThan(1);
    for (const req of server.received) {
      expect(bytes(req)).toBeLessThanOrEqual(MAX_REQUEST_BYTES + 200_000);
      expect(req.length % 2).toBe(0);
      for (let i = 0; i < req.length; i += 2) expect(req[i].grp).toBe(req[i + 1].grp);
    }
    expect(server.received.flat()).toHaveLength(ops.length);
    expect(Object.values(server.maps.manualPlatform)).toEqual(Array(40).fill("epic"));
    expect(conflicted).toEqual([]);
  });

  it("a 413 splits the batch smaller and sends it again; nothing is dropped", async () => {
    const server = serverWithGames(6);
    const { q, conflicted } = makeQueue(server);
    const ops = Array.from({ length: 6 }, (_, i) => bigGame(-(i + 1), i + 1)).flat();
    q.enqueue(ops);
    expect(server.received[0]).toHaveLength(12);
    await server.land("tooLarge");
    expect(server.received[1].length).toBeLessThan(12);
    while (server.inFlight) await server.land();
    expect(Object.values(server.maps.manualPlatform)).toEqual(Array(6).fill("epic"));
    expect(conflicted).toEqual([]);
  });

  it("a single action still refused for its size is kept for the user, and the rest goes on", async () => {
    const server = fakeServer();
    const conflicted: SyncOp[] = [];
    const q = new SyncQueue(
      (o) => server.send(o),
      () => {},
      () => {},
      { ops: [...bigGame(-1, 1), was(set(5, "playing"))], paused: false },
      (o) => void conflicted.push(...o),
    );
    void q.flush();
    // both actions together, then smaller and smaller until the game goes alone
    while (server.received.at(-1)!.length > 2) await server.land("tooLarge");
    expect(server.received.at(-1)!.map((o) => o.map)).toEqual(["manualGames", "manualPlatform"]);
    await server.land("tooLarge");
    expect(conflicted.map((o) => o.map)).toEqual(["manualGames", "manualPlatform"]);
    expect(server.received.at(-1)).toEqual([was(set(5, "playing"))]);
    await server.land();
    expect(server.maps.statusMap).toEqual({ 5: "playing" });
    expect(q.size).toBe(0);
  });
});

describe("SyncQueue: refused ops leave the queue only once they're kept", () => {
  // A queue whose conflict list answers as the test says: true (stored), false (storage full) or
  // a promise that never settles (the page closes while waiting for the conflict lock).
  function keeping(server: ReturnType<typeof fakeServer>, answer: () => unknown) {
    const persisted: SyncOp[][] = [];
    const offered: SyncOp[][] = [];
    const q = new SyncQueue(
      (ops) => server.send(ops),
      (s) => void persisted.push([...s.ops]),
      () => {},
      undefined,
      (ops) => {
        offered.push(ops);
        return answer() as boolean | Promise<boolean>;
      },
    );
    return { q, persisted, offered };
  }
  const conflictingServer = () => {
    const server = fakeServer();
    server.maps = applyOps(emptyMaps(), [set(1, "completed")]); // another device changed it
    return server;
  };
  const stale = was(set(1, "dropped"), "playing");

  it("a conflict list that can't be written keeps the op queued (and stored), sent again later", async () => {
    const server = conflictingServer();
    let ok = false;
    const { q, persisted, offered } = keeping(server, () => ok);
    q.enqueue([stale, was(set(2, 4, "starMap"))]);
    await server.land();
    expect(server.maps.starMap).toEqual({ 2: 4 }); // the rest went through
    expect(persisted.at(-1)).toEqual([stale]); // the refused op is still saved
    expect(server.inFlight).toBe(0); // and not resent in a loop
    // later: the next flush resends it along with what came after, and this time it's kept
    ok = true;
    q.enqueue([was(set(3, "playing"))]);
    expect(server.received.at(-1)).toEqual([stale, was(set(3, "playing"))]);
    await server.land();
    expect(offered).toHaveLength(2);
    expect(server.maps.statusMap).toEqual({ 1: "completed", 3: "playing" });
    expect(q.size).toBe(0);
  });

  it("closing the page while the conflict is being kept loses nothing: it's still in the saved queue", async () => {
    const server = conflictingServer();
    const { q, persisted } = keeping(server, () => new Promise(() => {}));
    q.enqueue([stale]);
    await server.land();
    expect(persisted.at(-1)).toEqual([stale]);
    expect(q.size).toBe(1);
  });

  it("one refused op that can't be kept doesn't hold back the others", async () => {
    const server = conflictingServer();
    const { q } = keeping(server, () => false);
    q.enqueue([stale]);
    await server.land();
    for (let i = 0; i < 3; i++) {
      q.enqueue([was(set(10 + i, 3, "starMap"))]);
      await server.land();
    }
    expect(server.maps.starMap).toEqual({ 10: 3, 11: 3, 12: 3 });
    expect(q.opsSince(Infinity)).toEqual([stale]);
  });

  it("a too-large action that can't be kept goes behind the rest instead of blocking it", async () => {
    const server = fakeServer();
    const persisted: SyncOp[][] = [];
    const game = { appid: -1, name: "x" };
    const big = [
      { ...was(set(-1, game, "manualGames")), grp: 1 },
      { ...was(set(-1, "epic", "manualPlatform")), grp: 1 },
    ];
    const q = new SyncQueue(
      (o) => server.send(o),
      (s) => void persisted.push([...s.ops]),
      () => {},
      { ops: [...big], paused: false },
      () => false,
    );
    void q.flush();
    await server.land("tooLarge");
    expect(server.inFlight).toBe(0); // stopped, no loop
    q.enqueue([was(set(5, "playing"))]);
    // whatever goes out together with the game is refused for size, and split off from it
    let requests = 0;
    while (server.inFlight) {
      const req = server.received.at(-1)!;
      await server.land(req.some((o) => o.map === "manualGames") ? "tooLarge" : "ok");
      expect(++requests).toBeLessThan(40); // bounded: the size cap halves each time
    }
    expect(server.maps.statusMap).toEqual({ 5: "playing" });
    expect(persisted.at(-1)).toEqual(big); // still saved, never dropped
  });
});

describe("SyncQueue retries", () => {
  it("a flush asked for while a failing request is out tries once more after it", async () => {
    const server = fakeServer();
    const { q } = makeQueue(server);
    q.enqueue([set(1, "playing")]);
    void q.flush(); // "back online" arrives before the failure does
    await server.land("retry");
    expect(server.inFlight).toBe(1);
    await server.land();
    expect(server.maps.statusMap).toEqual({ 1: "playing" });
    expect(server.inFlight).toBe(0); // and no more than once
  });
});
