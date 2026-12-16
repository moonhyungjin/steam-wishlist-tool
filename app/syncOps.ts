// Shared by /api/sync and useSyncedData: the synced data travels as per-entry operations ("set
// game 123's status to playing", "delete game 123's star") instead of whole maps. A whole-map
// write from a device that loaded a while ago used to wipe every change other devices had made
// since - with per-entry ops, two devices only ever overwrite each other on the very same entry,
// and a deletion is an explicit op instead of "the key is missing", so it reaches other devices.

export const SYNC_MAPS = [
  "statusMap",
  "ratingMap",
  "starMap",
  "achievementMap",
  "manualPlatform",
  "manualGames",
  "manualPlaytime",
] as const;
export type SyncMapName = (typeof SYNC_MAPS)[number];
export type SyncMaps = Record<SyncMapName, Record<number, unknown>>;

// "del" is its own op kind rather than "set to null" because null is a real value in
// achievementMap ("checked, this game has no achievements").
//
// had/prev: what the sending tab believed the entry was before this change - had: false = no
// entry at all, had: true with prev = that value (prev may be null). The server applies the op
// only if the entry still is that (or already is the op's result); otherwise it's a conflict and
// the server's value stays. An op without `had` applies unconditionally: what older clients send,
// and achievement results, which are copies of Steam's data rather than something the user typed.
// grp: ops made by one user action (adding a manual game sets two maps) - if one of them
// conflicts, none of them is applied. auto: never sent - a catch-up/first-upload op, whose
// conflict just means the server already has a value (it wins, nothing to show the user).
type OpBase = { had?: boolean; prev?: unknown; grp?: number; auto?: true };
export type SyncOp =
  | ({ map: SyncMapName; appid: number; op: "set"; value: unknown } & OpBase)
  | ({ map: SyncMapName; appid: number; op: "del" } & OpBase);

// Big enough for one achievement chunk (ACHIEVEMENT_CHUNK = 100) plus a first-sync upload in a few
// requests; the client batches to MAX_OPS_PER_REQUEST.
export const MAX_OPS_PER_REQUEST = 200;
const MAX_MANUAL_GAME_BYTES = 20_000;

const STATUSES = new Set(["playing", "completed", "incomplete", "dropped", "excluded"]);
const RATINGS = new Set(["like", "dislike"]);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function validValue(map: SyncMapName, v: unknown): boolean {
  switch (map) {
    case "statusMap":
      return typeof v === "string" && STATUSES.has(v);
    case "ratingMap":
      return typeof v === "string" && RATINGS.has(v);
    case "starMap":
      return isNum(v) && v >= 0.5 && v <= 5 && v * 2 === Math.round(v * 2);
    case "achievementMap":
      return (
        v === null ||
        (typeof v === "object" &&
          isNum((v as Record<string, unknown>).achieved) &&
          isNum((v as Record<string, unknown>).total) &&
          isNum((v as Record<string, unknown>).percent))
      );
    case "manualPlatform":
      return typeof v === "string" && v.length > 0 && v.length <= 32;
    case "manualGames":
      return (
        !!v &&
        typeof v === "object" &&
        !Array.isArray(v) &&
        JSON.stringify(v).length <= MAX_MANUAL_GAME_BYTES
      );
    case "manualPlaytime":
      return isNum(v) && v >= 0;
  }
}

// One op in canonical form, or null if it's malformed.
export function parseOp(o: unknown): SyncOp | null {
  if (!o || typeof o !== "object") return null;
  const raw = o as Record<string, unknown>;
  const { map, appid, op, value, had, grp } = raw;
  if (!SYNC_MAPS.includes(map as SyncMapName)) return null;
  // Manually-added non-Steam games use negative ids (see ManualAddPanel).
  if (!Number.isSafeInteger(appid) || appid === 0) return null;
  // The base is optional (older clients), but when given it must be complete: had: true without a
  // prev, or a had that isn't a boolean, can't be checked against anything.
  const base: OpBase = {};
  if (had !== undefined) {
    if (typeof had !== "boolean") return null;
    base.had = had;
    if (had) {
      if (!("prev" in raw) || JSON.stringify(raw.prev ?? null).length > MAX_MANUAL_GAME_BYTES)
        return null;
      base.prev = raw.prev;
    }
  }
  if (grp !== undefined) {
    if (!Number.isSafeInteger(grp)) return null;
    base.grp = grp as number;
  }
  if (op === "del") return { map: map as SyncMapName, appid: appid as number, op, ...base };
  if (op === "set" && validValue(map as SyncMapName, value))
    return { map: map as SyncMapName, appid: appid as number, op, value, ...base };
  return null;
}

// The well-formed ops of a request, plus how many were dropped. Malformed entries are skipped one
// by one rather than refusing the request: a client answers a refusal by dropping the whole batch
// (resending it would only be refused again), so one bad entry - say a status value an older
// version allowed and this one doesn't - would otherwise take up to MAX_OPS_PER_REQUEST good
// changes down with it. null only when the body isn't a usable op list at all.
export function parseOps(raw: unknown): { ops: SyncOp[]; dropped: number } | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_OPS_PER_REQUEST) return null;
  const ops = raw.map(parseOp).filter((o): o is SyncOp => o != null);
  return { ops, dropped: raw.length - ops.length };
}

export const emptyMaps = (): SyncMaps =>
  Object.fromEntries(SYNC_MAPS.map((m) => [m, {}])) as SyncMaps;

// Applies ops in order on top of maps, copying only the maps it touches.
export function applyOps(maps: SyncMaps, ops: SyncOp[]): SyncMaps {
  const next = { ...maps };
  const copied = new Set<SyncMapName>();
  for (const o of ops) {
    if (!copied.has(o.map)) {
      next[o.map] = { ...next[o.map] };
      copied.add(o.map);
    }
    if (o.op === "set") next[o.map][o.appid] = o.value;
    else delete next[o.map][o.appid];
  }
  return next;
}

// Every entry of `local` as a set op - the first upload into a record that doesn't exist yet.
// Each expects the server to have no entry (had: false), so one that got a value meanwhile keeps
// it; marked auto, since that isn't a conflict worth showing.
export function allEntriesAsOps(local: SyncMaps): SyncOp[] {
  return SYNC_MAPS.flatMap((map) =>
    Object.entries(local[map]).map(([id, value]): SyncOp => ({
      map,
      appid: Number(id),
      op: "set",
      value,
      ...(map === "achievementMap" ? {} : { had: false }),
      auto: true,
    })),
  );
}

// Entries this device has that the server has no value for at all - the one-time catch-up after
// the switch to per-entry sync, for changes the old whole-map writes lost on the way. The server's
// value wins wherever both have one.
export function missingEntriesAsOps(local: SyncMaps, server: SyncMaps): SyncOp[] {
  return allEntriesAsOps(local).filter((o) => !(o.appid in server[o.map]));
}

export const entryKey = (o: { map: string; appid: number }) => `${o.map}:${o.appid}`;

// "ok" plus the entries the server refused as conflicts (entryKey; the batch has one op per
// entry), "locked" = this browser may not write, "retry" = unknown whether it was applied,
// "tooLarge" = the request body was refused for its size (413), so nothing in it was applied.
export type SendResult = "ok" | "locked" | "retry" | "tooLarge" | { conflicts: string[] };

// Vercel refuses a function request over 4.5 MB with a 413. A batch stops growing past this many
// bytes of ops (UTF-8, as sent), well under that: 200 ops carrying a value and its base can
// otherwise get there, e.g. manually-added games near their size cap.
export const MAX_REQUEST_BYTES = 1_000_000;
const utf8 = new TextEncoder();
const opBytes = (o: SyncOp) => utf8.encode(JSON.stringify(o)).length;

// What a queue persists: its unconfirmed ops, whether it is paused (see SyncQueue), and how many
// of the first ops went out in a request whose answer never came (they're resent as that same
// batch, so the server can recognize them as already applied).
export type QueueState = { ops: SyncOp[]; paused: boolean; sent?: number };

// One op per entry, in the order each entry was last changed. The merged op keeps the FIRST op's
// base and the LAST op's result: 3 -> 4 -> 5 -> 2 becomes "was 3, now 2", which the server applies
// while it still holds 3. Keeping "was 5" would make a perfectly normal edit look like a conflict.
// If the first op had no base (unconditional), neither does the merged one.
export function compactOps(ops: SyncOp[]): SyncOp[] {
  const first = new Map<string, SyncOp>();
  const last = new Map<string, number>();
  const user = new Set<string>();
  ops.forEach((o, i) => {
    const k = entryKey(o);
    if (!first.has(k)) first.set(k, o);
    last.set(k, i);
    if (!o.auto) user.add(k);
  });
  const out: SyncOp[] = [];
  ops.forEach((o, i) => {
    const k = entryKey(o);
    if (last.get(k) !== i) return;
    const f = first.get(k)!;
    const merged = { ...o } as SyncOp & OpBase;
    delete merged.had;
    delete merged.prev;
    if (f.had !== undefined) {
      merged.had = f.had;
      if (f.had) merged.prev = f.prev;
    }
    // auto only if every op on the entry was automatic - a user edit in between is the user's
    if (user.has(k)) delete merged.auto;
    out.push(merged);
  });
  return out;
}

// JSON with object keys sorted, so two equal values compare equal however they were built (a
// Game object put together in a different key order is still the same game).
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

// An entry's state: absent, or present with a value (which may be null).
export type EntryState = { has: false } | { has: true; value: unknown };
const sameState = (a: EntryState, b: EntryState) =>
  a.has === b.has &&
  (!a.has || canonicalJson(a.value) === canonicalJson((b as { value: unknown }).value));
const resultOf = (o: SyncOp): EntryState =>
  o.op === "set" ? { has: true, value: o.value } : { has: false };
const baseOf = (o: SyncOp): EntryState => (o.had ? { has: true, value: o.prev } : { has: false });

export type OpOutcome = "applied" | "duplicate" | "conflict";

// The server's rule for a batch, shared with the tests' stand-in server so they can't drift apart.
// For each op, in order, against the entry as it stands (earlier ops in the batch included):
//   already the op's result          -> "duplicate" (a resend of something applied - nothing to do)
//   no base, or still the op's base  -> "applied"
//   anything else                    -> "conflict" (the entry stays as it is)
// If any op of a group conflicts, the group's other ops aren't applied either; that can turn later
// ops into conflicts too, hence the loop. `writes` is the final state of each entry that changed.
export function decideOps(
  read: (map: SyncMapName, appid: number) => EntryState,
  ops: SyncOp[],
): {
  outcomes: OpOutcome[];
  writes: Map<string, { map: SyncMapName; appid: number; state: EntryState }>;
} {
  const blocked = new Set<number>();
  for (;;) {
    const state = new Map<string, EntryState>();
    const current = (o: SyncOp) => state.get(entryKey(o)) ?? read(o.map, o.appid);
    const outcomes = ops.map((o): OpOutcome => {
      const cur = current(o);
      if (sameState(cur, resultOf(o))) return "duplicate";
      if (o.grp !== undefined && blocked.has(o.grp)) return "conflict";
      if (o.had === undefined || sameState(cur, baseOf(o))) {
        state.set(entryKey(o), resultOf(o));
        return "applied";
      }
      return "conflict";
    });
    const newlyBlocked = ops.filter(
      (o, i) => outcomes[i] === "conflict" && o.grp !== undefined && !blocked.has(o.grp),
    );
    if (newlyBlocked.length) {
      for (const o of newlyBlocked) blocked.add(o.grp!);
      continue;
    }
    const writes = new Map<string, { map: SyncMapName; appid: number; state: EntryState }>();
    for (const o of ops) {
      const k = entryKey(o);
      const s = state.get(k);
      if (s && !sameState(s, read(o.map, o.appid)))
        writes.set(k, { map: o.map, appid: o.appid, state: s });
    }
    return { outcomes, writes };
  }
}

// decideOps applied to plain maps: what the tests' stand-in server does with a request.
export function applyOpsChecked(
  maps: SyncMaps,
  ops: SyncOp[],
): { maps: SyncMaps; conflicts: string[] } {
  const { outcomes, writes } = decideOps(
    (map, appid) => (appid in maps[map] ? { has: true, value: maps[map][appid] } : { has: false }),
    ops,
  );
  const next = applyOps(
    maps,
    [...writes.values()].map((w): SyncOp =>
      w.state.has
        ? { map: w.map, appid: w.appid, op: "set", value: w.state.value }
        : { map: w.map, appid: w.appid, op: "del" },
    ),
  );
  return { maps: next, conflicts: ops.filter((_, i) => outcomes[i] === "conflict").map(entryKey) };
}

// The device's outgoing ops, sent one request at a time in the order they were made, so two
// quick changes to the same entry can't reach the server out of order. An op leaves the queue
// only once the server has answered for it - applied, or refused as a conflict (handed to
// onConflict, never counted as saved). A pull replays opsSince(mark) on top of what the server
// returned: everything still unconfirmed, plus anything applied after the pull's GET left.
//
// Each request is compacted (one op per entry) and, if its answer never arrives, the very same
// ops are resent as one batch before anything newer: the server then sees each entry already at
// the op's result and counts it as applied, instead of a conflict with its own earlier write.
//
// When the server refuses this browser (it isn't linked to the record), the queue pauses instead of
// dropping its ops: they stay on this device and keep being replayed over every pull, so the
// screen doesn't snap back to the server copy. Nothing is sent while paused. Once the browser is
// linked, the owner decides whether the held changes go up (resume) or are dropped (clear).
export class SyncQueue {
  private pending: SyncOp[];
  private acked: { seq: number; op: SyncOp }[] = [];
  private seq = 0;
  private inFlight = false;
  // A flush asked for while a request was out (say, "back online" arriving just before that
  // request's failure): one more try once it's answered, instead of waiting for the next edit.
  private again = false;
  private generation = 0;
  private isPaused: boolean;
  // How many of the first pending ops went out without an answer (see the class comment).
  private sent: number;
  // Byte cap for the next request - halved after a 413 until the batch is down to one group.
  private budget = MAX_REQUEST_BYTES;

  constructor(
    private send: (ops: SyncOp[]) => Promise<SendResult>,
    // false = the state could not be stored (e.g. storage full); anything else = stored.
    private persist: (state: QueueState) => boolean | void,
    private onLocked: () => void,
    initial: QueueState = { ops: [], paused: false },
    // Keeps refused ops for the user; false (or a promise of it) = they could not be stored.
    private onConflict: (ops: SyncOp[]) => boolean | void | Promise<boolean | void> = () => {},
  ) {
    this.pending = [...initial.ops];
    this.isPaused = initial.paused;
    this.sent = Math.min(initial.sent ?? 0, this.pending.length);
  }

  get size() {
    return this.pending.length;
  }
  get paused() {
    return this.isPaused;
  }

  private save(): boolean {
    return this.persist({ ops: this.pending, paused: this.isPaused, sent: this.sent }) !== false;
  }

  // Held ops can pile up for a long time - keep one per entry, but never merge into the ops of an
  // unanswered request (the server may already have applied them).
  private compactHeld() {
    if (this.inFlight) return;
    this.pending = [
      ...this.pending.slice(0, this.sent),
      ...compactOps(this.pending.slice(this.sent)),
    ];
  }

  // Returns whether the queue, with these ops in it, was stored (survives a reload).
  enqueue(ops: SyncOp[]): boolean {
    if (!ops.length) return true;
    this.pending.push(...ops);
    if (this.isPaused) this.compactHeld();
    const stored = this.save();
    void this.flush();
    return stored;
  }

  // Another tab's leftover queue (it was closed with ops unsent): appended, and held if it was.
  absorb(state: QueueState) {
    if (!state.ops.length && !state.paused) return;
    this.pending.push(...state.ops);
    if (state.paused) this.isPaused = true;
    this.save();
    void this.flush();
  }

  // The next request's ops: the unanswered ones again, or up to MAX_OPS_PER_REQUEST ops and
  // `budget` bytes without cutting a group (one user action) in two. The first op, or the first
  // group, goes out whole even when it alone is over the budget.
  private nextBatchLength(budget = this.budget): number {
    if (this.sent) return this.sent;
    const max = Math.min(MAX_OPS_PER_REQUEST, this.pending.length);
    let n = max;
    let bytes = 0;
    for (let i = 0; i < max; i++) {
      bytes += opBytes(this.pending[i]);
      if (bytes > budget && i > 0) {
        n = i;
        break;
      }
    }
    const grp = this.pending[n - 1]?.grp;
    if (n < this.pending.length && grp !== undefined && this.pending[n]?.grp === grp) {
      while (n > 1 && this.pending[n - 1].grp === grp) n--;
      if (n === 1 && this.pending[0].grp === grp)
        while (n < max && this.pending[n].grp === grp) n++;
    }
    return n;
  }

  async flush() {
    if (this.isPaused) return;
    if (this.inFlight) {
      this.again = true;
      return;
    }
    this.inFlight = true;
    this.again = false;
    // Too-large actions that couldn't be kept, moved behind the rest during this flush.
    const deferred = new Set<SyncOp>();
    try {
      while (this.pending.length && !this.isPaused) {
        const gen = this.generation;
        const length = this.nextBatchLength();
        const batch = compactOps(this.pending.slice(0, length));
        this.sent = length;
        this.save();
        const result = await this.send(batch).catch((): SendResult => "retry");
        if (gen !== this.generation) continue; // cleared while in flight - nothing to remove
        if (result === "retry") {
          if (!this.again) break;
          this.again = false;
          continue;
        }
        this.sent = 0;
        if (result === "tooLarge") {
          // Nothing was applied. Split smaller and send again; a single group that is still too
          // large can never go through, so it leaves the queue for onConflict, which keeps the
          // user's ops on this device and offers them again instead of dropping them.
          if (length > this.nextBatchLength(0)) {
            this.budget = Math.floor(this.budget / 2);
            this.save();
            continue;
          }
          const kept = (await this.onConflict(batch)) !== false;
          if (gen !== this.generation) continue;
          const group = this.pending.splice(0, length);
          // Couldn't be stored: it stays queued, behind everything else - which still goes out now.
          if (!kept) {
            this.pending.push(...group);
            for (const op of group) deferred.add(op);
          }
          this.save();
          if (deferred.has(this.pending[0])) break;
          continue;
        }
        this.budget = MAX_REQUEST_BYTES;
        if (result === "locked") {
          // Refused outright, so nothing was applied.
          this.isPaused = true;
          this.inFlight = false;
          this.compactHeld();
          this.save();
          this.onLocked();
          return;
        }
        const conflicts = new Set(typeof result === "object" ? result.conflicts : []);
        const refused: SyncOp[] = [];
        for (const op of batch) {
          if (conflicts.has(entryKey(op))) refused.push(op);
          else this.acked.push({ seq: ++this.seq, op });
        }
        if (this.acked.length > 2000) this.acked.splice(0, this.acked.length - 2000);
        // Refused ops leave the queue only once they're kept for the user: until then they stay
        // here and in storage, so a failed write - or the page closing while it waits for the
        // conflict lock - loses nothing. Kept twice at worst (the list holds one per entry).
        const kept = !refused.length || (await this.onConflict(refused)) !== false;
        if (gen !== this.generation) continue;
        const done = this.pending.splice(0, length);
        // Not kept: sent again with the next flush (refused again, or applied if the entry is
        // back at their base). Ops queued after them still go out in that same request.
        if (!kept) this.pending.unshift(...done.filter((o) => conflicts.has(entryKey(o))));
        this.save();
        if (!kept) break;
      }
    } finally {
      this.inFlight = false;
    }
  }

  // Stop sending (the server already said no) but keep everything.
  pause() {
    if (this.isPaused) return;
    this.isPaused = true;
    this.save();
  }

  resume() {
    if (!this.isPaused) return;
    this.isPaused = false;
    this.save();
    void this.flush();
  }

  // Call right before a pull's GET goes out.
  mark(): number {
    return this.seq;
  }

  opsSince(mark: number): SyncOp[] {
    return [...this.acked.filter((a) => a.seq > mark).map((a) => a.op), ...this.pending];
  }

  // Drops every unsent op and un-pauses.
  clear() {
    this.generation++;
    this.pending = [];
    this.sent = 0;
    this.isPaused = false;
    this.save();
  }
}
