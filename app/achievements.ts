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
    if (v === null) out[Number(appid)] = v;
    else if (v && typeof v === "object") {
      const c = (v as { checkedOn?: unknown }).checkedOn;
      if (typeof c === "number" && today - c <= ACHIEVEMENT_SERVE_DAYS) out[Number(appid)] = v;
    }
  }
  return out;
}
