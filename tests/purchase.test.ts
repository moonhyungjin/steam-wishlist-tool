import { describe, expect, it } from "vitest";
import { blankGame } from "../app/gameLogic";
import type { Game } from "../app/types";
import {
  EMPTY_PURCHASE,
  addCandidate,
  budgetStatus,
  commitPurchase,
  endsSoon,
  parseBudgetInput,
  parsePurchaseStore,
  purchaseStorageKey,
  setAllSelected,
  setBudget,
  setSelected,
  summarize,
} from "../app/purchase";

const game = (appid: number, over: Partial<Game>): Game => ({
  ...blankGame(appid, `Game ${appid}`),
  price: "₩ 1",
  ...over,
});
// 10,000 -> 5,000 (50%), 30,000 -> 27,000 (10%)
const games: Record<number, Game> = {
  1: game(1, { priceValue: 500000, originalPriceValue: 1000000, discountPercent: 50 }),
  2: game(2, { priceValue: 2700000, originalPriceValue: 3000000, discountPercent: 10 }),
  3: game(3, { isFree: true, priceValue: null }),
  4: game(4, { comingSoon: true, priceValue: null }),
  5: game(5, { priceValue: null }), // loaded, no price in this region
  6: game(6, { price: "", priceValue: null }), // blanked by a region change
  7: game(7, { priceValue: 0, originalPriceValue: 1000000, discountPercent: 100 }),
};
const storeWith = (...appids: number[]) =>
  appids.reduce((s, id) => addCandidate(s, id, 1), EMPTY_PURCHASE);

describe("구매 후보 totals", () => {
  it("discount rate comes from the sums, not the mean of each game's %", () => {
    const s = summarize(storeWith(1, 2), games, null);
    expect(s.originalSum).toBe(4000000);
    expect(s.finalSum).toBe(3200000);
    expect(s.discountSum).toBe(800000);
    expect(s.discountRate).toBe(20); // the mean of 50% and 10% would be 30%
  });

  it("unknown prices are left out and counted by reason, never summed as 0", () => {
    const s = summarize(storeWith(1, 3, 4, 5, 6, 99), games, new Set([1, 3, 4, 5, 6]));
    expect(s.finalSum).toBe(500000);
    expect(s.counted).toBe(2); // 1 and the free game 3
    expect(s.excluded).toEqual({ soon: 1, noPrice: 1, loading: 1, gone: 1 });
  });

  it("a paid game at 100% off adds its regular price to the 정상가 total", () => {
    const s = summarize(storeWith(7), games, null);
    expect(s.finalSum).toBe(0);
    expect(s.originalSum).toBe(1000000);
    expect(s.discountRate).toBe(100);
  });

  it("only ticked games count; new ones start ticked", () => {
    let st = storeWith(1, 2);
    expect(st.items.every((e) => e.selected)).toBe(true);
    st = setSelected(st, 2, false);
    expect(summarize(st, games, null)).toMatchObject({ total: 2, selected: 1, finalSum: 500000 });
    st = setAllSelected(st, false);
    expect(summarize(st, games, null)).toMatchObject({ selected: 0, finalSum: 0 });
  });

  it("adding the same game twice keeps one entry", () => {
    expect(addCandidate(storeWith(1), 1, 2).items).toHaveLength(1);
  });
});

describe("budget", () => {
  it("remaining, over and usage", () => {
    expect(budgetStatus(3200000, 5000000)).toEqual({
      budget: 5000000,
      remaining: 1800000,
      over: 0,
      usage: 64,
    });
    expect(budgetStatus(6000000, 5000000)).toMatchObject({ remaining: 0, over: 1000000, usage: 120 });
    expect(budgetStatus(100, undefined)).toBeNull();
  });

  it("is kept per country; clearing one leaves the other", () => {
    let st = setBudget(EMPTY_PURCHASE, "KR", 5000000);
    st = setBudget(st, "US", 5000);
    st = setBudget(st, "KR", null);
    expect(st.budgets).toEqual({ US: 5000 });
  });

  it("typed in whole units", () => {
    expect(parseBudgetInput("50,000")).toBe(5000000);
    expect(parseBudgetInput("29.99")).toBe(2999);
    expect(parseBudgetInput("0")).toBeNull();
    expect(parseBudgetInput("abc")).toBeNull();
  });
});

describe("storage", () => {
  // Two tabs share one localStorage; `fullIn` says which one's writes currently fail.
  function sharedStorage() {
    const data = new Map<string, string>();
    const tab = (full: () => boolean) => ({
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (full()) throw new DOMException("full", "QuotaExceededError");
        data.set(k, v);
      },
      removeItem: (k: string) => void data.delete(k),
    });
    return { data, tab };
  }
  const key = purchaseStorageKey("76561198000000001");
  const add = (appid: number) => (s: typeof EMPTY_PURCHASE) => addCandidate(s, appid, appid);

  it("a failed write keeps its edits and the next good write stores all of them", () => {
    const { data, tab } = sharedStorage();
    let full = true;
    const a = tab(() => full);
    let r = commitPurchase(a, key, EMPTY_PURCHASE, [], add(1));
    expect(r.pending).toHaveLength(1);
    r = commitPurchase(a, key, r.store, r.pending, add(2));
    expect(r.store.items.map((e) => e.appid)).toEqual([1, 2]);
    full = false;
    r = commitPurchase(a, key, r.store, r.pending, (s) => s);
    expect(r.pending).toEqual([]);
    expect(parsePurchaseStore(data.get(key)!).items.map((e) => e.appid)).toEqual([1, 2]);
  });

  it("retrying after a failed write keeps what another tab saved meanwhile", () => {
    const { data, tab } = sharedStorage();
    let aFull = true;
    const a = tab(() => aFull);
    const b = tab(() => false);
    const ra = commitPurchase(a, key, EMPTY_PURCHASE, [], add(1));
    commitPurchase(b, key, EMPTY_PURCHASE, [], add(2));
    aFull = false;
    commitPurchase(a, key, ra.store, ra.pending, (s) => s);
    expect(parsePurchaseStore(data.get(key)!).items.map((e) => e.appid)).toEqual([2, 1]);
  });

  it("one key per account", () => {
    expect(purchaseStorageKey("76561198000000001")).not.toBe(
      purchaseStorageKey("76561198000000002"),
    );
  });

  it("broken or foreign data reads as empty, bad entries are dropped", () => {
    expect(parsePurchaseStore("{oops")).toEqual(EMPTY_PURCHASE);
    expect(parsePurchaseStore('"x"')).toEqual(EMPTY_PURCHASE);
    const s = parsePurchaseStore(
      JSON.stringify({
        items: [{ appid: 1, addedAt: 5, selected: false }, { appid: 1 }, { appid: "2" }, null],
        budgets: { KR: 100, US: -1, JP: "x" },
      }),
    );
    expect(s).toEqual({ items: [{ appid: 1, addedAt: 5, selected: false }], budgets: { KR: 100 } });
  });
});

it("ending soon means within 48 hours, not already over", () => {
  const now = 1_000_000_000_000;
  const at = (h: number) => game(1, { discountEndTimestamp: now + h * 3600_000 });
  expect(endsSoon(at(47), now)).toBe(true);
  expect(endsSoon(at(49), now)).toBe(false);
  expect(endsSoon(at(-1), now)).toBe(false);
});
