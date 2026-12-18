import { describe, expect, it } from "vitest";
import {
  REEL_LENGTH,
  REEL_WINNER_INDEX,
  buildReel,
  canLaunch,
  candidatesFrom,
  drawWinner,
  hasStorePage,
  randomInt,
} from "../app/roulette";

describe("roulette draw", () => {
  it("randomInt covers every value in range with roughly equal counts", () => {
    const n = 5;
    const counts = new Array(n).fill(0);
    for (let i = 0; i < 20000; i++) counts[randomInt(n)]++;
    for (const c of counts) expect(Math.abs(c - 4000)).toBeLessThan(400);
    expect(randomInt(1)).toBe(0);
  });

  it("draws only from candidates that aren't excluded, and none when all are", () => {
    const pool = [10, 20, 30];
    for (let i = 0; i < 200; i++) expect(drawWinner(pool, new Set([20]))).not.toBe(20);
    expect(drawWinner(pool, new Set(pool))).toBeNull();
    expect(drawWinner([], new Set())).toBeNull();
  });

  it("lists each game once, so a duplicate row doesn't double its odds", () => {
    expect(candidatesFrom([{ appid: 1 }, { appid: 2 }, { appid: 1 }])).toEqual([1, 2]);
  });
});

describe("roulette reel", () => {
  it("puts the winner at the stop position and uses only pool games", () => {
    const pool = Array.from({ length: 500 }, (_, i) => i + 1);
    const reel = buildReel(pool, 77, () => true);
    expect(reel).toHaveLength(REEL_LENGTH);
    expect(reel[REEL_WINNER_INDEX]).toBe(77);
    expect(new Set(reel).size).toBeLessThanOrEqual(REEL_LENGTH);
    for (const id of reel) expect(pool).toContain(id);
  });

  it("with two games, the winner's neighbours are the other game", () => {
    const reel = buildReel([1, 2], 1, () => true);
    expect(reel[REEL_WINNER_INDEX - 1]).toBe(2);
    expect(reel[REEL_WINNER_INDEX + 1]).toBe(2);
  });

  it("fills with covered games when there are any; uncovered winner still lands", () => {
    const reel = buildReel([1, 2, 3, 4], 4, (id) => id !== 4);
    reel.forEach((id, i) => {
      if (i !== REEL_WINNER_INDEX) expect(id).not.toBe(4);
    });
    expect(reel[REEL_WINNER_INDEX]).toBe(4);
  });
});

describe("roulette result actions", () => {
  it("store page only for a real Steam appid; launch only for a Steam-owned library game", () => {
    expect(hasStorePage(10)).toBe(true);
    expect(hasStorePage(-5)).toBe(false);
    expect(canLaunch("library", 10, undefined)).toBe(true);
    expect(canLaunch("library", 10, "steam")).toBe(true);
    expect(canLaunch("library", 10, "epic")).toBe(false);
    expect(canLaunch("library", -5, undefined)).toBe(false);
    expect(canLaunch("wishlist", 10, undefined)).toBe(false);
  });
});
