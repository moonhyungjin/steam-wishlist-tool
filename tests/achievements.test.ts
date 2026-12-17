import { describe, expect, it } from "vitest";
import {
  DAY_MS,
  achievementOps,
  adoptFromChecks,
  checksAfter,
  planAchievementChecks,
  servableAchievements,
  validAchievementValue,
  type AchievementChecks,
} from "../app/achievements";
import { answerToBatch } from "../app/achievementRunner";
import { parseOp } from "../app/syncOps";

describe("servableAchievements", () => {
  it("keeps null and recently confirmed values, drops stale and undated ones", () => {
    const at = (checkedOn?: number) => ({ achieved: 1, total: 2, percent: 50, checkedOn });
    expect(
      servableAchievements({ 1: at(100), 2: at(86), 3: at(85), 4: at(), 5: null }, 100),
    ).toEqual({ 1: at(100), 2: at(86), 5: null });
  });

  it("serves nothing malformed or dated in the future, and deletes nothing", () => {
    const ok = { achieved: 1, total: 2, percent: 50, checkedOn: 100 };
    const stored = {
      1: ok,
      2: { ...ok, checkedOn: 101 }, // tomorrow
      3: { ...ok, checkedOn: 1e9 }, // far future - would never age out
      4: { ...ok, checkedOn: 99.5 },
      5: { ...ok, checkedOn: "100" },
      6: { ...ok, achieved: 3 }, // more than total
      7: { ...ok, percent: 150 },
      8: { ...ok, achieved: -1 },
      9: { achieved: 1, total: 2, checkedOn: 100 }, // no percent
      10: "x",
      11: [1, 2],
    };
    const copy = structuredClone(stored);
    expect(servableAchievements(stored, 100)).toEqual({ 1: ok });
    expect(stored).toEqual(copy);
  });
});

describe("validAchievementValue (sync writes)", () => {
  const today = 100;
  it("accepts null, current results, and results from versions before checkedOn", () => {
    expect(validAchievementValue(null, today)).toBe(true);
    expect(
      validAchievementValue({ achieved: 0, total: 5, percent: 0, checkedOn: 100 }, today),
    ).toBe(true);
    expect(
      validAchievementValue({ achieved: 5, total: 5, percent: 100, checkedOn: 90 }, today),
    ).toBe(true);
    expect(validAchievementValue({ achieved: 3, total: 10, percent: 30 }, today)).toBe(true);
  });
  it.each([
    ["checkedOn tomorrow", { achieved: 1, total: 2, percent: 50, checkedOn: 101 }],
    ["fractional checkedOn", { achieved: 1, total: 2, percent: 50, checkedOn: 99.5 }],
    ["negative checkedOn", { achieved: 1, total: 2, percent: 50, checkedOn: -1 }],
    ["checkedOn as text", { achieved: 1, total: 2, percent: 50, checkedOn: "99" }],
    ["achieved over total", { achieved: 3, total: 2, percent: 50 }],
    ["fractional counts", { achieved: 1.5, total: 2, percent: 75 }],
    ["negative counts", { achieved: -1, total: 2, percent: 0 }],
    ["percent over 100", { achieved: 1, total: 2, percent: 101 }],
    ["percent below 0", { achieved: 1, total: 2, percent: -1 }],
    ["percent NaN", { achieved: 1, total: 2, percent: NaN }],
    ["array", [1, 2]],
  ])("refuses %s", (_, value) => {
    expect(validAchievementValue(value, today)).toBe(false);
  });
  it("is what a sync write is checked against", () => {
    const day = Math.floor(Date.now() / DAY_MS);
    const op = (value: unknown) => parseOp({ map: "achievementMap", appid: 7, op: "set", value });
    expect(op({ achieved: 1, total: 2, percent: 50, checkedOn: day })).not.toBeNull();
    expect(op({ achieved: 1, total: 2, percent: 50 })).not.toBeNull();
    expect(op({ achieved: 1, total: 2, percent: 50, checkedOn: day + 30 })).toBeNull();
    expect(op({ achieved: 9, total: 2, percent: 50, checkedOn: day })).toBeNull();
  });
});

const v = (achieved: number, total: number, checkedOn?: number) => ({
  achieved,
  total,
  percent: Math.round((achieved / total) * 100),
  ...(checkedOn != null ? { checkedOn } : {}),
});

describe("achievementOps", () => {
  it("writes nothing for a result equal to what's stored", () => {
    expect(achievementOps({ 1: v(3, 10), 2: null }, { 1: v(3, 10), 2: null })).toEqual([]);
  });
  it("writes a changed count, a new game and a first null", () => {
    const ops = achievementOps({ 1: v(3, 10), 2: v(1, 4) }, { 1: v(4, 10), 3: v(0, 5), 4: null });
    expect(ops.map((o) => o.appid)).toEqual([1, 3, 4]);
  });
  it("null replaces a value, and a value replaces null", () => {
    expect(achievementOps({ 1: v(1, 2) }, { 1: null })).toHaveLength(1);
    expect(achievementOps({ 1: null }, { 1: v(0, 2) })).toHaveLength(1);
  });
  it("moves checkedOn forward only once it's a few days old", () => {
    expect(achievementOps({ 1: v(3, 10, 100) }, { 1: v(3, 10, 101) })).toEqual([]);
    expect(achievementOps({ 1: v(3, 10, 100) }, { 1: v(3, 10, 103) })).toHaveLength(1);
    // A value from before checkedOn existed gets one.
    expect(achievementOps({ 1: v(3, 10) }, { 1: v(3, 10, 100) })).toHaveLength(1);
  });
  it("deletes what's stored for a private game, and nothing when there's nothing", () => {
    expect(achievementOps({ 1: v(3, 10), 2: null }, {}, [1, 2, 3])).toEqual([
      { map: "achievementMap", appid: 1, op: "del" },
      { map: "achievementMap", appid: 2, op: "del" },
    ]);
  });
});

const NOW = 1_800_000_000_000;
const today = Math.floor(NOW / DAY_MS);
const plan = (over: Partial<Parameters<typeof planAchievementChecks>[0]>) =>
  planAchievementChecks({
    items: [],
    map: {},
    checks: {},
    categories: {},
    visible: new Set(),
    now: NOW,
    includeUnplayed: false,
    ...over,
  });
const item = (appid: number, pt: number, playedDaysAgo: number | null, stats?: boolean) => ({
  appid,
  playtimeMinutes: pt,
  lastPlayedTimestamp: playedDaysAgo == null ? null : NOW - playedDaysAgo * DAY_MS,
  ...(stats != null ? { achievementStats: stats } : {}),
});
const check = (daysAgo: number, s: "ok" | "none" | "private" | "failed", over = {}) => ({
  at: NOW - daysAgo * DAY_MS,
  played: null as number | null,
  pt: 10,
  s,
  ...over,
});

describe("planAchievementChecks", () => {
  it("skips never-played, never-checked games unless asked for them", () => {
    const items = [item(1, 0, null), item(2, 30, 100)];
    expect(plan({ items })).toEqual([2]);
    expect(plan({ items, includeUnplayed: true })).toEqual([2, 1]);
  });
  it("counts a last-played time without playtime as play", () => {
    expect(plan({ items: [item(1, 0, 3)] })).toEqual([1]);
  });
  it("orders: played since / recent, then shown by filters, then the rest, then due, then unlikely", () => {
    const items = [
      item(1, 50, 400), // never checked, old play
      item(2, 50, 400), // never checked, shown
      item(3, 50, 2), // never checked, recent
      item(4, 60, 1), // checked before this play
      item(5, 50, 400), // checked 8 days ago
      item(6, 50, 400, false), // never checked, stats flag off
      item(7, 50, 400), // checked 2 days ago: nothing due
    ];
    const checks: AchievementChecks = {
      4: { ...check(3, "ok"), played: NOW - 3 * DAY_MS, pt: 50 },
      5: { ...check(8, "ok"), played: NOW - 400 * DAY_MS, pt: 50 },
      7: { ...check(2, "ok"), played: NOW - 400 * DAY_MS, pt: 50 },
    };
    expect(plan({ items, checks, visible: new Set([2]) })).toEqual([4, 3, 2, 1, 5, 6]);
  });
  it("holds each answer for its own window", () => {
    const items = [1, 2, 3, 4, 5, 6].map((a) => item(a, 50, 400));
    const old = { played: NOW - 400 * DAY_MS, pt: 50 };
    const checks: AchievementChecks = {
      1: { ...check(6, "ok"), ...old },
      2: { ...check(7, "ok"), ...old },
      3: { ...check(29, "none"), ...old },
      4: { ...check(30, "none"), ...old },
      5: { ...check(6, "private"), ...old },
      6: { ...check(7, "private"), ...old },
    };
    expect(plan({ items, checks }).sort()).toEqual([2, 4, 6]);
  });
  it("tries a failed game again only after its wait, unless asked", () => {
    const items = [item(1, 50, 400)];
    const old = { played: NOW - 400 * DAY_MS, pt: 50 };
    const at = (ms: number) => ({ 1: { ...check(0, "failed"), ...old, at: NOW - ms, n: 1 } });
    expect(plan({ items, checks: at(30_000) })).toEqual([]);
    expect(plan({ items, checks: at(61_000) })).toEqual([1]);
    expect(plan({ items, checks: at(30_000), includeUnplayed: true })).toEqual([1]);
  });
  it("re-checks a result from another device when played on or after its day", () => {
    const v = { achieved: 1, total: 2, percent: 50, checkedOn: today };
    // Played earlier the same day it was checked: can't tell which came first, so once.
    expect(plan({ items: [item(1, 50, 0)], map: { 1: v } })).toEqual([1]);
    expect(plan({ items: [item(1, 50, 2)], map: { 1: v } })).toEqual([]);
    expect(plan({ items: [item(1, 50, 30)], map: { 1: { ...v, checkedOn: today - 8 } } })).toEqual([
      1,
    ]);
    // A result from before checkedOn existed is due.
    expect(
      plan({ items: [item(1, 50, 30)], map: { 1: { achieved: 1, total: 2, percent: 50 } } }),
    ).toEqual([1]);
  });
  it("after this device checks, a same-day replay doesn't loop", () => {
    const it1 = item(1, 50, 0);
    const v = { achieved: 1, total: 2, percent: 50, checkedOn: today };
    const checks = checksAfter(
      {},
      { ok: { 1: v }, none: [], private: [], failed: [] },
      new Map([[1, it1]]),
      NOW,
    );
    expect(plan({ items: [it1], map: { 1: v }, checks })).toEqual([]);
    // Played again after that check: due again.
    expect(
      plan({ items: [{ ...it1, lastPlayedTimestamp: NOW + 1000 }], map: { 1: v }, checks }),
    ).toEqual([1]);
  });
});

describe("checksAfter / adoptFromChecks", () => {
  it("counts failures in a row and keeps the earlier value", () => {
    const v = { achieved: 1, total: 2, percent: 50 };
    let c = checksAfter({}, { ok: { 1: v }, none: [], private: [], failed: [] }, new Map(), NOW);
    c = checksAfter(c, { ok: {}, none: [], private: [], failed: [1] }, new Map(), NOW);
    c = checksAfter(c, { ok: {}, none: [], private: [], failed: [1] }, new Map(), NOW);
    expect(c[1]).toMatchObject({ s: "failed", n: 2, v });
  });
  it("adopts another tab's fresh answers, never over a newer one", () => {
    const v = { achieved: 2, total: 2, percent: 100, checkedOn: today };
    const checks: AchievementChecks = {
      1: { ...check(0, "ok"), v },
      2: check(0, "none", { v: null }),
      3: check(0, "private"),
      4: { ...check(9, "ok"), v }, // too old to vouch for
      5: { ...check(2, "ok"), v: { ...v, achieved: 1, percent: 50 } },
    };
    const map = { 2: { achieved: 0, total: 1, percent: 0 }, 3: null, 5: { ...v } };
    expect(adoptFromChecks(map, checks, NOW)).toEqual({ set: { 1: v, 2: null }, remove: [3] });
  });
});

describe("answerToBatch", () => {
  it("sorts an answer into results; unanswered fail unless Steam said stop", () => {
    const d = {
      achievements: { 1: { achieved: 1, total: 2, percent: 50 }, 2: null, 3: null, 9: null },
      private: [3],
    };
    expect(answerToBatch([1, 2, 3, 4], d)).toEqual({
      ok: { 1: { achieved: 1, total: 2, percent: 50 } },
      none: [2],
      private: [3],
      failed: [4],
    });
    expect(answerToBatch([1, 4], { ...d, blocked: true }).failed).toEqual([]);
  });
});
