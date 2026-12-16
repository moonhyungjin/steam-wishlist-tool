import { beforeEach, describe, expect, it } from "vitest";
import { TabQueues, env, legacyQueueKey } from "../app/syncTabs";
import type { QueueState, SyncOp } from "../app/syncOps";

// Web Locks as the browser runs them: exclusive per name, a held lock stays held until its
// callback's promise settles - for a tab lock, until the tab "closes" (release).
function fakeLocks() {
  const held = new Map<string, () => void>();
  const tails = new Map<string, Promise<unknown>>();
  let grantLater = false;
  const grants: (() => void)[] = [];
  return {
    held,
    // Tab locks are granted only when the test says so (to check nothing is written before).
    holdGrants() {
      grantLater = true;
    },
    grantAll() {
      grantLater = false;
      grants.splice(0).forEach((g) => g());
    },
    release(name: string) {
      held.get(name)?.();
    },
    api: {
      request(name: string, cb: () => Promise<unknown>) {
        const prev = tails.get(name) ?? Promise.resolve();
        const run = prev.then(
          () =>
            new Promise<unknown>((resolve, reject) => {
              const start = () => {
                let done!: () => void;
                const released = new Promise<void>((r) => (done = r));
                held.set(name, done);
                Promise.race([cb(), released]).then(
                  (v) => {
                    held.delete(name);
                    resolve(v);
                  },
                  (e) => {
                    held.delete(name);
                    reject(e);
                  },
                );
              };
              if (grantLater && name.startsWith("syncTab:")) grants.push(start);
              else start();
            }),
        );
        tails.set(
          name,
          run.catch(() => {}),
        );
        return run;
      },
      async query() {
        return { held: [...held.keys()].map((name) => ({ name })) };
      },
    },
  };
}

function fakeStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    key: (i: number) => [...m.keys()][i] ?? null,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
  };
}

const ID = "76561198000000001";
const OTHER = "76561198000000002";
const op = (appid: number): SyncOp => ({ map: "statusMap", appid, op: "set", value: "playing" });
const state = (...ids: number[]): QueueState => ({ ops: ids.map(op), paused: false });

let locks: ReturnType<typeof fakeLocks>;
let storage: Storage;
beforeEach(() => {
  locks = fakeLocks();
  storage = fakeStorage();
  env.locks = () => locks.api;
  env.storage = () => storage;
});

// A tab that has started and holds its lock.
async function openTab() {
  const t = new TabQueues();
  await t.ready;
  return t;
}
// A queue that absorbs into a plain array and saves through the tab, as SyncQueue does.
function collector(tab: TabQueues, id = ID) {
  const ops: SyncOp[] = [];
  let paused = false;
  return {
    ops,
    get paused() {
      return paused;
    },
    absorb(s: QueueState) {
      ops.push(...s.ops);
      paused ||= s.paused;
      tab.save(id, { ops, paused });
    },
  };
}

describe("per-tab sync queues", () => {
  it("every tab (a duplicated one too) gets its own id and key", async () => {
    const a = await openTab();
    const b = await openTab();
    expect(a.tabId).not.toBe(b.tabId);
    expect(a.keyFor(ID)).not.toBe(b.keyFor(ID));
    expect(a.keyFor(ID)).toBe(`syncQueue:${ID}:${a.tabId}`);
  });

  it("writes nothing under its key until it holds its lock", async () => {
    locks.holdGrants();
    const t = new TabQueues();
    t.save(ID, state(1));
    expect(storage.getItem(t.keyFor(ID))).toBeNull();
    locks.grantAll();
    await t.ready;
    expect(JSON.parse(storage.getItem(t.keyFor(ID))!).ops).toEqual([op(1)]);
  });

  it("takes over a closed tab's queue, never an open (background) tab's", async () => {
    const open = await openTab();
    const closed = await openTab();
    open.save(ID, state(1));
    closed.save(ID, state(2));
    locks.release(`syncTab:${closed.tabId}`);
    const me = await openTab();
    const q = collector(me);
    expect(await me.adopt(ID, (s) => q.absorb(s))).toBe(1);
    expect(q.ops).toEqual([op(2)]);
    expect(storage.getItem(closed.keyFor(ID))).toBeNull();
    expect(storage.getItem(open.keyFor(ID))).not.toBeNull();
    expect(JSON.parse(storage.getItem(me.keyFor(ID))!).ops).toEqual([op(2)]);
  });

  it("migrates the old shared queue, plain-array form included", async () => {
    storage.setItem(legacyQueueKey(ID), JSON.stringify([op(3)]));
    const me = await openTab();
    const q = collector(me);
    await me.adopt(ID, (s) => q.absorb(s));
    expect(q.ops).toEqual([op(3)]);
    expect(storage.getItem(legacyQueueKey(ID))).toBeNull();
  });

  it("two tabs adopting at once take each orphan exactly once", async () => {
    for (const n of [1, 2, 3]) {
      const t = await openTab();
      t.save(ID, state(n));
      locks.release(`syncTab:${t.tabId}`);
    }
    const a = await openTab();
    const b = await openTab();
    const qa = collector(a);
    const qb = collector(b);
    await Promise.all([a.adopt(ID, (s) => qa.absorb(s)), b.adopt(ID, (s) => qb.absorb(s))]);
    expect([...qa.ops, ...qb.ops].map((o) => o.appid).sort()).toEqual([1, 2, 3]);
  });

  it("keeps a held (locked-device) queue held", async () => {
    const t = await openTab();
    t.save(ID, { ops: [op(4)], paused: true });
    locks.release(`syncTab:${t.tabId}`);
    const me = await openTab();
    const q = collector(me);
    await me.adopt(ID, (s) => q.absorb(s));
    expect(q.paused).toBe(true);
  });

  it("leaves other accounts' queues alone", async () => {
    const t = await openTab();
    t.save(OTHER, state(5));
    locks.release(`syncTab:${t.tabId}`);
    const me = await openTab();
    const q = collector(me);
    expect(await me.adopt(ID, (s) => q.absorb(s))).toBe(0);
    expect(storage.getItem(t.keyFor(OTHER))).not.toBeNull();
  });

  it("a crash between saving the adopted ops and removing the orphan doesn't send them twice", async () => {
    const orphan = await openTab();
    orphan.save(ID, state(6));
    locks.release(`syncTab:${orphan.tabId}`);
    // The adopter saved the ops (listing the orphan) and then the browser died.
    const adopter = await openTab();
    storage.setItem(
      adopter.keyFor(ID),
      JSON.stringify({ ops: [op(6)], paused: false, adopted: [orphan.keyFor(ID)] }),
    );
    locks.release(`syncTab:${adopter.tabId}`);
    const me = await openTab();
    const q = collector(me);
    await me.adopt(ID, (s) => q.absorb(s));
    expect(q.ops).toEqual([op(6)]);
    expect(storage.getItem(orphan.keyFor(ID))).toBeNull();
    // and the list doesn't linger in the adopter's own entry
    expect(JSON.parse(storage.getItem(me.keyFor(ID))!).adopted).toBeUndefined();
  });

  it("falls back to the old shared key without Web Locks", async () => {
    env.locks = () => null;
    const t = new TabQueues();
    expect(t.perTab).toBe(false);
    expect(t.keyFor(ID)).toBe(legacyQueueKey(ID));
    t.save(ID, state(7));
    expect(t.load(ID).ops).toEqual([op(7)]);
    expect(await t.adopt(ID, () => {})).toBe(0);
  });
});
