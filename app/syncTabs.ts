// Where each tab keeps its unsent sync ops, and how the ops of a closed tab get picked up.
//
// Every tab has its own queue under its own key, so two tabs can't overwrite each other's unsent
// changes in one shared localStorage entry. The tab id is made fresh on every page load (not kept
// in sessionStorage, which a duplicated tab copies), and the tab holds a Web Lock named after it
// for as long as the page lives: the browser releases it when the tab closes or crashes, and only
// then. A tab that's merely in the background or asleep keeps its lock, so its queue is never
// mistaken for a closed tab's.
//
// Adoption: a tab takes over every queue of the same account whose owner's lock is no longer held
// (plus the single shared queue this app used before), under one exclusive lock per account, so
// two tabs never adopt the same queue. It first saves the adopted ops into its own queue, then
// removes the orphan key - a crash between the two leaves a duplicate, never a loss. The adopted
// keys are also listed in the adopter's own entry until they're gone, so a leftover duplicate is
// recognized and dropped instead of being sent a second time.
//
// Without Web Locks (very old browsers) there's no way to tell a closed tab from an open one, so
// the tab falls back to the old single shared key, with the old behavior.
import type { QueueState } from "./syncOps";

type Locks = {
  request(name: string, cb: () => Promise<unknown>): Promise<unknown>;
  query(): Promise<{ held?: { name?: string }[] }>;
};
// Swappable for tests.
export const env = {
  locks: () =>
    (typeof navigator !== "undefined"
      ? (navigator as unknown as { locks?: Locks }).locks
      : undefined) ?? null,
  storage: (): Storage | null => {
    try {
      return typeof localStorage !== "undefined" ? localStorage : null;
    } catch {
      return null;
    }
  },
};

const LOCK_PREFIX = "syncTab:";
export const legacyQueueKey = (steamId: string) => `syncQueue:${steamId}`;
const tabQueuePrefix = (steamId: string) => `syncQueue:${steamId}:`;

function newTabId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
}

// What a queue entry holds: the queue's state, plus the keys it has adopted (see above).
type Stored = QueueState & { adopted?: string[] };

export function parseStored(raw: string | null): Stored | null {
  try {
    const parsed = JSON.parse(raw ?? "null");
    // A plain array is what the shared queue was stored as before the queue could pause.
    if (Array.isArray(parsed)) return { ops: parsed, paused: false };
    if (parsed && Array.isArray(parsed.ops))
      return {
        ops: parsed.ops,
        paused: parsed.paused === true,
        sent: Number.isSafeInteger(parsed.sent) ? parsed.sent : 0,
        adopted: Array.isArray(parsed.adopted)
          ? parsed.adopted.filter((k: unknown) => typeof k === "string")
          : undefined,
      };
  } catch {}
  return null;
}

export class TabQueues {
  readonly tabId = newTabId();
  readonly perTab: boolean;
  // Resolves once this tab holds its lock: nothing is written under its key before that, so
  // another tab can never see the key without the lock and take it.
  readonly ready: Promise<void>;
  private owned = false;
  private unsaved = new Map<string, Stored>();
  private adopted = new Map<string, Set<string>>(); // steamId -> keys adopted, not yet confirmed gone
  private last = new Map<string, QueueState>(); // steamId -> what was last saved

  constructor() {
    const locks = env.locks();
    this.perTab = !!locks;
    if (!locks) {
      this.owned = true;
      this.ready = Promise.resolve();
      return;
    }
    this.ready = new Promise<void>((resolve) => {
      // Held until the page goes away. The name is unique, so this is granted at once.
      void locks
        .request(LOCK_PREFIX + this.tabId, () => {
          this.owned = true;
          for (const [key, state] of this.unsaved) this.write(key, state);
          this.unsaved.clear();
          resolve();
          return new Promise(() => {});
        })
        .catch(() => resolve());
    });
  }

  keyFor(steamId: string) {
    return this.perTab ? tabQueuePrefix(steamId) + this.tabId : legacyQueueKey(steamId);
  }

  // This tab's own saved queue for the account (only there if it used the account earlier).
  load(steamId: string): QueueState {
    const s = parseStored(env.storage()?.getItem(this.keyFor(steamId)) ?? null);
    return s ? { ops: s.ops, paused: s.paused, sent: s.sent } : { ops: [], paused: false };
  }

  // Returns whether the state is in storage now (not merely buffered until the lock is held).
  save(steamId: string, state: QueueState): boolean {
    this.last.set(steamId, state);
    const key = this.keyFor(steamId);
    const adopted = [...(this.adopted.get(steamId) ?? [])];
    const stored: Stored = adopted.length ? { ...state, adopted } : state;
    if (!this.owned) {
      this.unsaved.set(key, stored);
      return false;
    }
    return this.write(key, stored);
  }

  private write(key: string, stored: Stored): boolean {
    const storage = env.storage();
    if (!storage) return false;
    try {
      if (stored.ops.length || stored.paused || stored.adopted?.length)
        storage.setItem(key, JSON.stringify(stored));
      else storage.removeItem(key);
      return true;
    } catch {
      return false;
    }
  }

  // Hands every orphaned queue of the account to `absorb` (which must save it into this tab's own
  // queue before returning), then removes it. Returns how many queues were taken over.
  async adopt(steamId: string, absorb: (state: QueueState) => void): Promise<number> {
    const locks = env.locks();
    const storage = env.storage();
    if (!locks || !storage) return 0;
    await this.ready;
    if (!this.owned) return 0;
    let taken = 0;
    await locks
      .request(`syncAdopt:${steamId}`, async () => {
        const held = new Set(
          ((await locks.query()).held ?? [])
            .map((l) => l.name ?? "")
            .filter((n) => n.startsWith(LOCK_PREFIX))
            .map((n) => n.slice(LOCK_PREFIX.length)),
        );
        const prefix = tabQueuePrefix(steamId);
        const own = this.keyFor(steamId);
        const keys: string[] = [];
        for (let i = 0; i < storage.length; i++) {
          const k = storage.key(i);
          if (k && k.startsWith(prefix) && k !== own && !held.has(k.slice(prefix.length)))
            keys.push(k);
        }
        const all = [legacyQueueKey(steamId), ...keys];
        const stored = new Map(all.map((k) => [k, parseStored(storage.getItem(k))]));
        // Keys a crashed adopter already absorbed but didn't get to remove. Never the shared
        // legacy key: a tab still running the old code may have written it again since - a
        // duplicate is recoverable, a dropped change isn't.
        const legacy = legacyQueueKey(steamId);
        const absorbedAlready = new Set(
          [...stored.values()].flatMap((s) => s?.adopted ?? []).filter((k) => k !== legacy),
        );
        const mine = this.adopted.get(steamId) ?? new Set<string>();
        this.adopted.set(steamId, mine);
        for (const k of all) {
          const s = stored.get(k);
          if (!s) continue;
          if (!absorbedAlready.has(k) && (s.ops.length || s.paused)) {
            mine.add(k);
            absorb({ ops: s.ops, paused: s.paused });
            taken++;
          }
          try {
            storage.removeItem(k);
          } catch {}
        }
        // Everything listed is gone now; the next save drops the list.
        for (const k of [...mine]) if (storage.getItem(k) == null) mine.delete(k);
        const last = this.last.get(steamId);
        if (last) this.save(steamId, last);
      })
      .catch(() => {});
    return taken;
  }
}

let shared: TabQueues | null = null;
export function tabQueues(): TabQueues {
  shared ??= new TabQueues();
  return shared;
}
