import { describe, expect, it } from "vitest";
import { achievementOps, servableAchievements } from "../app/achievements";

describe("servableAchievements", () => {
  it("keeps null and recently confirmed values, drops stale and undated ones", () => {
    const at = (checkedOn?: number) => ({ achieved: 1, total: 2, percent: 50, checkedOn });
    expect(
      servableAchievements({ 1: at(100), 2: at(86), 3: at(85), 4: at(), 5: null }, 100),
    ).toEqual({ 1: at(100), 2: at(86), 5: null });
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
