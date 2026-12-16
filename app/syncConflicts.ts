// Changes the server refused as conflicts (see decideOps), kept in this browser until the user
// re-applies or discards them. Every tab of the browser shares them, so they're stored one
// localStorage key per entry (syncConflict:{id}:{map}:{appid}) instead of one list: adding a
// conflict is a single setItem that can't overwrite what another tab added at the same moment
// (a shared list's read-merge-write did - one tab's conflict went missing). Adding and resolving
// also run one at a time per account under a Web Lock, and an entry is removed only once what
// replaces it is safely stored (see useSyncedData's applyConflicts / discardConflicts).
import { entryKey, type SyncOp } from "./syncOps";
import { env } from "./syncTabs";

const prefix = (steamId: string) => `syncConflict:${steamId}:`;
// The single list this was briefly stored as (dev/preview only), folded in on first read.
const legacyKey = (steamId: string) => `syncConflicts:${steamId}`;

export type KeptConflict = { key: string; raw: string; op: SyncOp };
export const isConflictKey = (key: string | null) => key === null || key.startsWith("syncConflict");

export function listConflicts(steamId: string): KeptConflict[] {
  const storage = env.storage();
  if (!storage) return [];
  try {
    const legacy = storage.getItem(legacyKey(steamId));
    if (legacy) {
      const ops = JSON.parse(legacy);
      if (Array.isArray(ops))
        for (const o of ops) {
          const k = prefix(steamId) + entryKey(o);
          if (storage.getItem(k) == null) storage.setItem(k, JSON.stringify(o));
        }
      storage.removeItem(legacyKey(steamId));
    }
  } catch {}
  const out: KeptConflict[] = [];
  const p = prefix(steamId);
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key?.startsWith(p)) continue;
    const raw = storage.getItem(key);
    if (raw == null) continue;
    try {
      const op = JSON.parse(raw);
      if (op && typeof op === "object" && typeof op.map === "string") out.push({ key, raw, op });
    } catch {}
  }
  return out.sort((a, b) => (a.key < b.key ? -1 : 1));
}

// One per entry: a later conflict of the same entry replaces the earlier one (it's the newer
// edit). Returns false if any could not be stored.
export function keepConflicts(steamId: string, ops: SyncOp[]): boolean {
  const storage = env.storage();
  let ok = !!storage;
  for (const o of ops)
    try {
      storage?.setItem(prefix(steamId) + entryKey(o), JSON.stringify(o));
    } catch {
      ok = false;
    }
  return ok;
}

// The entries' conflicts, whatever they hold (a fresh edit or a re-apply superseded them).
export function dropConflictEntries(steamId: string, entryKeys: Iterable<string>): boolean {
  const storage = env.storage();
  let dropped = false;
  for (const k of entryKeys)
    try {
      const key = prefix(steamId) + k;
      if (storage?.getItem(key) != null) {
        storage.removeItem(key);
        dropped = true;
      }
    } catch {}
  return dropped;
}

// Only what is still exactly as it was seen: a conflict another tab added or replaced since stays.
export function dropUnchanged(items: KeptConflict[]) {
  const storage = env.storage();
  for (const { key, raw } of items)
    try {
      if (storage?.getItem(key) === raw) storage.removeItem(key);
    } catch {}
}

export async function withConflictLock<T>(steamId: string, fn: () => T): Promise<T> {
  const locks = env.locks();
  if (!locks) return fn();
  let result!: T;
  await locks.request(`syncConflicts:${steamId}`, async () => {
    result = fn();
  });
  return result;
}
