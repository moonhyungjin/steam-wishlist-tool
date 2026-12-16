import { beforeEach, describe, expect, it } from "vitest";
import {
  dropConflictEntries,
  dropUnchanged,
  keepConflicts,
  listConflicts,
  withConflictLock,
} from "../app/syncConflicts";
import { env } from "../app/syncTabs";
import type { SyncOp } from "../app/syncOps";

// localStorage as two tabs see it; `failWrites` makes setItem throw (storage full).
function fakeStorage() {
  const m = new Map<string, string>();
  const s = {
    failWrites: false,
    get length() {
      return m.size;
    },
    key: (i: number) => [...m.keys()][i] ?? null,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (s.failWrites) throw new DOMException("full", "QuotaExceededError");
      m.set(k, String(v));
    },
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
  };
  return s;
}

const ID = "76561198000000001";
const OTHER = "76561198000000002";
const op = (appid: number, value = "playing"): SyncOp => ({
  map: "statusMap",
  appid,
  op: "set",
  value,
  had: true,
  prev: "completed",
});
let storage: ReturnType<typeof fakeStorage>;
beforeEach(() => {
  storage = fakeStorage();
  env.storage = () => storage as unknown as Storage;
  env.locks = () => null;
});

describe("kept conflicts", () => {
  it("two tabs keeping conflicts for different games both stay (no shared list to overwrite)", () => {
    // each tab read nothing yet, then wrote - what lost one of them with a single list
    keepConflicts(ID, [op(1)]);
    keepConflicts(ID, [op(2)]);
    expect(listConflicts(ID).map((c) => c.op.appid)).toEqual([1, 2]);
  });

  it("the same game twice keeps the later edit", () => {
    keepConflicts(ID, [op(1, "playing")]);
    keepConflicts(ID, [op(1, "dropped")]);
    expect(listConflicts(ID).map((c) => c.op)).toEqual([op(1, "dropped")]);
  });

  it("discarding drops only what was shown, as it was shown", () => {
    keepConflicts(ID, [op(1), op(2)]);
    const shown = listConflicts(ID);
    keepConflicts(ID, [op(2, "dropped"), op(3)]); // another tab, after the banner rendered
    dropUnchanged(shown);
    expect(listConflicts(ID).map((c) => c.op)).toEqual([op(2, "dropped"), op(3)]);
  });

  it("a superseding edit drops its entries only", () => {
    keepConflicts(ID, [op(1), op(2)]);
    expect(dropConflictEntries(ID, ["statusMap:1"])).toBe(true);
    expect(dropConflictEntries(ID, ["statusMap:9"])).toBe(false);
    expect(listConflicts(ID).map((c) => c.op.appid)).toEqual([2]);
  });

  it("keeps each account's conflicts apart", () => {
    keepConflicts(ID, [op(1)]);
    keepConflicts(OTHER, [op(2)]);
    expect(listConflicts(ID).map((c) => c.op.appid)).toEqual([1]);
    expect(listConflicts(OTHER).map((c) => c.op.appid)).toEqual([2]);
  });

  it("reports a conflict that storage refused, instead of pretending it was kept", () => {
    storage.failWrites = true;
    expect(keepConflicts(ID, [op(1)])).toBe(false);
  });

  it("folds in the single list this was briefly stored as", () => {
    storage.setItem(`syncConflicts:${ID}`, JSON.stringify([op(1), op(2)]));
    keepConflicts(ID, [op(2, "dropped")]); // newer than the list's entry: wins
    expect(listConflicts(ID).map((c) => c.op)).toEqual([op(1), op(2, "dropped")]);
    expect(storage.getItem(`syncConflicts:${ID}`)).toBeNull();
  });

  it("runs adds and resolutions of one account one at a time when Web Locks exist", async () => {
    const order: string[] = [];
    let tail = Promise.resolve();
    env.locks = () => ({
      request: (_name: string, cb: () => Promise<unknown>) => {
        const run = tail.then(cb);
        tail = run.then(() => {});
        return run;
      },
      query: async () => ({ held: [] }),
    });
    await Promise.all([
      withConflictLock(ID, () => order.push("a")),
      withConflictLock(ID, () => order.push("b")),
    ]);
    expect(order).toEqual(["a", "b"]);
  });
});
