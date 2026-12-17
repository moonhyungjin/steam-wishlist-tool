import type { AchievementInfo } from "./types";
import type { SyncOp } from "./syncOps";

// Achievement results as they go into the synced achievementMap: a checked game's
// {achieved, total, percent}, or null for "checked, this game has no achievements".
export type AchievementValue = AchievementInfo | null;

export const DAY_MS = 24 * 60 * 60 * 1000;
// Whole UTC days since the epoch - the resolution checkedOn is stored at, so re-checking the same
// game twice in a day doesn't rewrite it.
export const dayNumber = (ms: number) => Math.floor(ms / DAY_MS);
// An unchanged result only rewrites the stored copy to move its checkedOn forward once it's this
// many days old - often enough to stay well inside ACHIEVEMENT_SERVE_DAYS, rarely enough that
// re-checking a game played every day doesn't write it every day.
export const CHECKED_ON_REFRESH_DAYS = 3;

const sameCounts = (a: AchievementInfo, b: AchievementInfo) =>
  a.achieved === b.achieved && a.total === b.total && a.percent === b.percent;

// The sync ops one batch of results needs against what's stored now - nothing for a result that
// matches what's already there, so a re-check that finds no change costs no Redis write. A game
// Steam answered as private loses whatever was stored for it.
export function achievementOps(
  current: Record<number, AchievementValue>,
  updates: Record<number, AchievementValue>,
  privateIds: number[] = [],
): SyncOp[] {
  const ops: SyncOp[] = [];
  for (const [key, value] of Object.entries(updates)) {
    const appid = Number(key);
    const has = appid in current;
    const prev = current[appid];
    if (value === null) {
      if (!has || prev !== null) ops.push({ map: "achievementMap", appid, op: "set", value });
      continue;
    }
    if (has && prev && sameCounts(prev, value)) {
      const a = prev.checkedOn;
      const b = value.checkedOn;
      if (a === b) continue;
      if (a != null && b != null && b - a < CHECKED_ON_REFRESH_DAYS) continue;
    }
    ops.push({ map: "achievementMap", appid, op: "set", value });
  }
  for (const appid of privateIds)
    if (appid in current) ops.push({ map: "achievementMap", appid, op: "del" });
  return ops;
}

// A well-formed stored value: null ("no achievements"), or whole counts with achieved <= total and
// a percent in 0-100. checkedOn, when present, is a whole UTC day no later than today (the server
// stamps it at check time, so a later day can only be made up). A value without checkedOn is still
// well-formed - it's what versions before checkedOn wrote, and what their open tabs still send.
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
export function validAchievementValue(v: unknown, today: number): boolean {
  if (v === null) return true;
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const { achieved, total, percent, checkedOn } = v as Record<string, unknown>;
  if (!isCount(achieved) || !isCount(total) || achieved > total) return false;
  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100)
    return false;
  if (checkedOn !== undefined && (!isCount(checkedOn) || checkedOn > today)) return false;
  return true;
}

// How long a stored value stays readable by others (/api/sync GET) after Steam last confirmed it
// public. Every device re-checks a game at least weekly (RECHECK_MS), so a value only goes this
// stale when nobody has opened the account since - by then it may describe a game made private in
// the meantime, so it's left out (not deleted, and not "no achievements": just not vouched for).
// A value from before checkedOn existed has never been vouched for this way and is left out too.
export const ACHIEVEMENT_SERVE_DAYS = 14;
export function servableAchievements(
  map: Record<number, unknown>,
  today: number,
): Record<number, unknown> {
  const out: Record<number, unknown> = {};
  for (const [appid, v] of Object.entries(map)) {
    // Anything malformed stays stored (never deleted from here) but isn't served.
    if (!validAchievementValue(v, today)) continue;
    if (v === null) out[Number(appid)] = v;
    else {
      const c = (v as { checkedOn?: number }).checkedOn;
      if (c !== undefined && today - c <= ACHIEVEMENT_SERVE_DAYS) out[Number(appid)] = v;
    }
  }
  return out;
}

// ---- What to check, and when (client) ----------------------------------------------------------
//
// Only the official per-game API is asked, one game per call, so the order matters: what the user
// just played comes first, games never played aren't asked at all unless the user asks for them,
// and a game is asked again only when it was played since, or its last answer has aged out.

// This device's own record of each check - when, what the game's play record looked like then,
// and what Steam said. Kept in localStorage for the current account only, never synced: it's how
// this device knows what's due without asking Steam, and how its tabs share what they've done.
export type AchievementCheckState = "ok" | "none" | "private" | "failed";
export type AchievementCheck = {
  at: number; // ms
  played: number | null; // the game's lastPlayedTimestamp when checked
  pt: number; // its playtimeMinutes when checked
  s: AchievementCheckState;
  n?: number; // consecutive failures
  v?: AchievementValue; // the result (ok/none), for this device's other tabs
};
export type AchievementChecks = Record<number, AchievementCheck>;
export const ACHIEVEMENT_CHECKS_KEY = "library:achievementChecks";

// How long an answer holds before the game is asked again (unless played since).
export const RECHECK_MS: Record<Exclude<AchievementCheckState, "failed">, number> = {
  ok: 7 * DAY_MS,
  none: 30 * DAY_MS,
  private: 7 * DAY_MS,
};
// Each game's weekly slot: the day of the week (UTC day number mod 7) it's re-checked on, fixed per
// account and game - the same on every device and every reload. A game is asked again once its
// slot day has come round since its last check (or, at the latest, once that check is 7 days old).
// Right after a first full load every game is due within 1-7 days instead of all on day 7; from
// then on its checks fall on its slot day, 7 days apart. A daily visitor's re-checks spread over
// the week, one coming every few days gets its share at each visit, and no game goes longer than
// 7 days between checks (visits allowing).
export const RECHECK_SLOTS = 7;
export function recheckSlot(steamId: string, appid: number): number {
  let h = 0x811c9dc5;
  for (const ch of `${steamId}:${appid}`) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193);
  return (h >>> 0) % RECHECK_SLOTS;
}
// Whether an ok/private answer given on day `last` is due again today.
function weeklyDue(steamId: string, appid: number, last: number, today: number): boolean {
  if (today - last >= RECHECK_SLOTS) return true;
  const since =
    (((today - recheckSlot(steamId, appid)) % RECHECK_SLOTS) + RECHECK_SLOTS) % RECHECK_SLOTS;
  return today - since > last;
}

// After the 1st, 2nd, 3rd... failure in a row (network, Steam 5xx), the next automatic try.
const FAIL_RETRY_MS = [60_000, 5 * 60_000, 30 * 60_000, DAY_MS];
// Never checked but played this recently: asked first, with what was played since a check.
const RECENT_PLAY_MS = 14 * DAY_MS;

export function loadAchievementChecks(steamId: string): AchievementChecks {
  try {
    const saved = JSON.parse(localStorage.getItem(ACHIEVEMENT_CHECKS_KEY) ?? "null");
    if (saved?.steamId === steamId && saved.checks && typeof saved.checks === "object")
      return saved.checks;
  } catch {}
  return {};
}
export function saveAchievementChecks(steamId: string, checks: AchievementChecks) {
  try {
    localStorage.setItem(ACHIEVEMENT_CHECKS_KEY, JSON.stringify({ steamId, checks }));
  } catch {}
}

type PlanItem = {
  appid: number;
  playtimeMinutes?: number;
  lastPlayedTimestamp?: number | null;
  achievementStats?: boolean;
};
export type PlanInput = {
  steamId: string;
  items: PlanItem[];
  map: Record<number, AchievementValue>;
  checks: AchievementChecks;
  // Store data, for the "achievements listed" hint.
  categories: Record<number, boolean | undefined>;
  // Games the current filters show, asked before the rest of the never-checked ones.
  visible: Set<number>;
  now: number;
  // The user asked for every unchecked game: never-played ones too, and failed ones right away.
  includeUnplayed: boolean;
};

// Appids to ask about, most wanted first:
//   0 played since its last check, or never checked and played in the last two weeks
//   1 never checked, played, shown by the current filters
//   2 never checked, played; or failed and due for another try
//   3 answer due again (ok/private: on its weekly slot day, at most 7 days - see recheckSlot;
//     none: 30 days), or a result with no check date
//   4 any of the above that likely has no achievements (stats flag off / no category 22),
//     or a "none" this device has no date for
// A game never played and never checked isn't asked (includeUnplayed aside) - it shows nothing,
// not 0%, until it's played or asked for.
export function planAchievementChecks(p: PlanInput): number[] {
  const out: { appid: number; tier: number; played: number; pt: number }[] = [];
  const today = dayNumber(p.now);
  for (const item of p.items) {
    const appid = item.appid;
    const played = item.lastPlayedTimestamp ?? null;
    const pt = item.playtimeMinutes ?? 0;
    const hasPlay = pt > 0 || played != null;
    const check = p.checks[appid];
    const value = p.map[appid];
    let tier: number | null = null;
    if (check) {
      if ((played ?? 0) > (check.played ?? 0) || pt > check.pt) tier = 0;
      else if (check.s === "failed") {
        const wait = FAIL_RETRY_MS[Math.min((check.n ?? 1) - 1, FAIL_RETRY_MS.length - 1)];
        if (p.includeUnplayed || p.now >= check.at + wait) tier = 2;
      } else if (check.s === "none") {
        if (p.now - check.at >= RECHECK_MS.none) tier = 3;
      } else {
        // Another device's later check of the same answer counts too (its day is in the synced
        // value), so devices don't each re-check every game every week.
        const theirs = check.s === "ok" && value ? value.checkedOn : undefined;
        const last = Math.max(dayNumber(check.at), theirs ?? -Infinity);
        if (weeklyDue(p.steamId, appid, last, today)) tier = 3;
      }
    } else if (value === null) {
      if (hasPlay) tier = 4;
    } else if (value !== undefined) {
      // Checked on another device (or before this record existed): only its day is known, so
      // any play from that day on counts as since - re-checked once here, then this device's
      // own record takes over.
      if (value.checkedOn == null) tier = 3;
      else {
        const start = value.checkedOn * DAY_MS;
        if (played != null && played >= start) tier = 0;
        else if (weeklyDue(p.steamId, appid, value.checkedOn, today)) tier = 3;
      }
    } else if (hasPlay || p.includeUnplayed) {
      if (played != null && p.now - played < RECENT_PLAY_MS) tier = 0;
      else tier = p.visible.has(appid) ? 1 : 2;
    }
    if (tier == null) continue;
    const unlikely = item.achievementStats === false || p.categories[appid] === false;
    if (unlikely && tier < 4) tier = 4;
    out.push({ appid, tier, played: played ?? 0, pt });
  }
  out.sort((a, b) => a.tier - b.tier || b.played - a.played || b.pt - a.pt);
  return out.map((x) => x.appid);
}

export type AchievementBatch = {
  ok: Record<number, AchievementInfo>;
  none: number[];
  private: number[];
  failed: number[];
};
export function checksAfter(
  checks: AchievementChecks,
  batch: AchievementBatch,
  items: Map<number, PlanItem>,
  now: number,
): AchievementChecks {
  const next = { ...checks };
  const put = (appid: number, s: AchievementCheckState, v?: AchievementValue) => {
    const item = items.get(appid);
    const prev = checks[appid];
    next[appid] = {
      at: now,
      played: item?.lastPlayedTimestamp ?? null,
      pt: item?.playtimeMinutes ?? 0,
      s,
      ...(s === "failed" ? { n: prev?.s === "failed" ? (prev.n ?? 1) + 1 : 1 } : {}),
      ...(v !== undefined ? { v } : {}),
    };
    // A failure keeps the earlier answer's value around for the other tabs.
    if (s === "failed" && prev?.v !== undefined) next[appid].v = prev.v;
  };
  for (const [id, v] of Object.entries(batch.ok)) put(Number(id), "ok", v);
  for (const id of batch.none) put(id, "none", null);
  for (const id of batch.private) put(id, "private");
  for (const id of batch.failed) put(id, "failed");
  return next;
}

// What this device's check record says the map should hold that it doesn't (another tab of this
// browser checked it, and the server copy a pull brought in doesn't have it yet). Only answers
// still within their recheck window, and never over a newer one from another device.
export function adoptFromChecks(
  map: Record<number, AchievementValue>,
  checks: AchievementChecks,
  now: number,
): { set: Record<number, AchievementValue>; remove: number[] } {
  const set: Record<number, AchievementValue> = {};
  const remove: number[] = [];
  for (const [id, c] of Object.entries(checks)) {
    const appid = Number(id);
    if (c.s === "failed" || now - c.at >= RECHECK_MS[c.s]) continue;
    const cur = map[appid];
    if (cur && cur.checkedOn != null && cur.checkedOn > dayNumber(c.at)) continue;
    if (c.s === "private") {
      if (appid in map) remove.push(appid);
    } else if (c.s === "none") {
      if (cur !== null) set[appid] = null;
    } else if (c.v && (!cur || !sameCounts(cur, c.v))) set[appid] = c.v;
  }
  return { set, remove };
}
