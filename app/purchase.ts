import type { Game } from "./types";

// 구매 후보: the wishlist games someone is thinking of buying, with what's ticked for the running
// total and a budget per store region. This site's own list only - nothing here touches the real
// Steam cart. Kept in localStorage per account (the account whose wishlist is on screen), never
// synced to the server.

export type PurchaseEntry = {
  appid: number;
  addedAt: number;
  // Counted in the totals. A new entry starts ticked.
  selected: boolean;
  // The price when it was added, if it was known then - for a later "price changed since" view.
  added?: { price: number; currency: string; country: string };
};
export type PurchaseStore = {
  items: PurchaseEntry[];
  // Per country code, in Steam's cents-scaled units - a KR budget never carries over to US.
  budgets: Record<string, number>;
};

export const EMPTY_PURCHASE: PurchaseStore = { items: [], budgets: {} };
export const purchaseStorageKey = (ownerId: string) => `purchase:v1:${ownerId}`;

const isCount = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;

// Anything malformed is dropped piece by piece rather than throwing out of a render.
export function parsePurchaseStore(raw: string | null): PurchaseStore {
  let data: unknown;
  try {
    data = JSON.parse(raw ?? "null");
  } catch {
    return EMPTY_PURCHASE;
  }
  if (!data || typeof data !== "object") return EMPTY_PURCHASE;
  const { items, budgets } = data as { items?: unknown; budgets?: unknown };
  const seen = new Set<number>();
  const cleanItems: PurchaseEntry[] = [];
  for (const it of Array.isArray(items) ? items : []) {
    const e = it as Partial<PurchaseEntry> | null;
    if (!e || !Number.isInteger(e.appid) || e.appid! <= 0 || seen.has(e.appid!)) continue;
    seen.add(e.appid!);
    const a = e.added;
    cleanItems.push({
      appid: e.appid!,
      addedAt: isCount(e.addedAt) ? e.addedAt : 0,
      selected: e.selected !== false,
      ...(a && isCount(a.price) && typeof a.currency === "string" && typeof a.country === "string"
        ? { added: { price: a.price, currency: a.currency, country: a.country } }
        : {}),
    });
  }
  const cleanBudgets: Record<string, number> = {};
  if (budgets && typeof budgets === "object")
    for (const [k, v] of Object.entries(budgets)) if (isCount(v) && v > 0) cleanBudgets[k] = v;
  return { items: cleanItems, budgets: cleanBudgets };
}

// --- operations (pure; each returns a new store) ---

export function addCandidate(
  s: PurchaseStore,
  appid: number,
  now: number,
  added?: PurchaseEntry["added"],
): PurchaseStore {
  if (s.items.some((e) => e.appid === appid)) return s;
  const entry: PurchaseEntry = { appid, addedAt: now, selected: true, ...(added ? { added } : {}) };
  return { ...s, items: [...s.items, entry] };
}
export function removeCandidates(s: PurchaseStore, appids: Iterable<number>): PurchaseStore {
  const drop = new Set(appids);
  return { ...s, items: s.items.filter((e) => !drop.has(e.appid)) };
}
export function setSelected(s: PurchaseStore, appid: number, selected: boolean): PurchaseStore {
  return { ...s, items: s.items.map((e) => (e.appid === appid ? { ...e, selected } : e)) };
}
export function setAllSelected(s: PurchaseStore, selected: boolean): PurchaseStore {
  return { ...s, items: s.items.map((e) => ({ ...e, selected })) };
}
export function setBudget(s: PurchaseStore, country: string, cents: number | null): PurchaseStore {
  const budgets = { ...s.budgets };
  if (cents != null && cents > 0) budgets[country] = Math.round(cents);
  else delete budgets[country];
  return { ...s, budgets };
}

// --- saving ---

export type PurchaseStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

// One edit: applied to the newest copy, then written back. The newest copy is what's stored -
// another tab may have changed it. A write can fail (quota full, storage blocked): the edits made
// since are kept in `pending` and replayed, in order, over the stored copy at the next attempt, so
// neither they nor what another tab saved meanwhile is lost. Each op must give the same result when
// replayed (the hook fixes a toggle's add-or-remove on its first run). When storage can't even be
// read, memory - which already holds the pending edits - is the base.
// storage = null means "don't persist" (이 정보 저장 off).
export type PurchaseOp = (s: PurchaseStore) => PurchaseStore;
export function commitPurchase(
  storage: PurchaseStorage | null,
  key: string,
  memory: PurchaseStore,
  pending: PurchaseOp[],
  op: PurchaseOp,
): { store: PurchaseStore; pending: PurchaseOp[] } {
  if (!storage) return { store: op(memory), pending: [] };
  const ops = [...pending, op];
  let store: PurchaseStore;
  try {
    store = replayPurchase(parsePurchaseStore(storage.getItem(key)), ops);
  } catch {
    store = op(memory);
  }
  try {
    if (store.items.length || Object.keys(store.budgets).length)
      storage.setItem(key, JSON.stringify(store));
    else storage.removeItem(key);
    return { store, pending: [] };
  } catch {
    return { store, pending: ops };
  }
}
export const replayPurchase = (s: PurchaseStore, ops: PurchaseOp[]) =>
  ops.reduce((x, f) => f(x), s);

// --- prices ---

// Why a candidate is or isn't in the totals. Checked in this order:
//   gone     - no longer on the wishlist (bought, or removed) - only judged once it's loaded
//   loading  - no details yet, or prices blanked by a region change / a chunk that failed
//   priced   - has a current price (a pre-order counts; so does a paid game at 100% off)
//   free     - free to play (Steam lists no price option at all for those)
//   soon     - not out yet and no price
//   noPrice  - loaded, but this region shows no price (region lock, delisted, ...)
export type PriceState = "gone" | "loading" | "priced" | "free" | "soon" | "noPrice";
export const COUNTED: ReadonlySet<PriceState> = new Set(["priced", "free"]);

export function priceState(g: Game | undefined, onWishlist: boolean): PriceState {
  if (!onWishlist) return "gone";
  if (!g || g.price === "") return "loading";
  if (g.priceValue != null && !(g.priceValue === 0 && g.isFree)) return "priced";
  if (g.isFree) return "free";
  if (g.comingSoon) return "soon";
  return "noPrice";
}

// Regular price; /api/games sends it whenever it sends a current price.
export const originalOf = (g: Game): number => g.originalPriceValue ?? g.priceValue ?? 0;

export type PurchaseSummary = {
  total: number;
  selected: number;
  // Selected and priced (free included) - what the sums are over.
  counted: number;
  // Selected but left out of the sums, by reason.
  excluded: Partial<Record<PriceState, number>>;
  originalSum: number;
  finalSum: number;
  discountSum: number;
  // From the sums (not an average of each game's %), 0-100, rounded.
  discountRate: number;
};

// wishlist = the appids on the loaded wishlist, or null while it isn't loaded (nothing is "gone"
// then - an account switch empties the list for a moment).
export function summarize(
  s: PurchaseStore,
  games: Record<number, Game>,
  wishlist: ReadonlySet<number> | null,
): PurchaseSummary {
  const sum: PurchaseSummary = {
    total: s.items.length,
    selected: 0,
    counted: 0,
    excluded: {},
    originalSum: 0,
    finalSum: 0,
    discountSum: 0,
    discountRate: 0,
  };
  for (const e of s.items) {
    if (!e.selected) continue;
    sum.selected++;
    const g = games[e.appid];
    const state = priceState(g, !wishlist || wishlist.has(e.appid));
    if (state === "priced") {
      sum.counted++;
      sum.finalSum += g!.priceValue!;
      sum.originalSum += Math.max(originalOf(g!), g!.priceValue!);
    } else if (state === "free") {
      sum.counted++;
    } else {
      sum.excluded[state] = (sum.excluded[state] ?? 0) + 1;
    }
  }
  sum.discountSum = sum.originalSum - sum.finalSum;
  sum.discountRate =
    sum.originalSum > 0 ? Math.round((sum.discountSum / sum.originalSum) * 100) : 0;
  return sum;
}

export type BudgetStatus = {
  budget: number;
  remaining: number;
  over: number;
  // Percent of the budget the ticked total uses; can go past 100.
  usage: number;
};
export function budgetStatus(finalSum: number, budget: number | undefined): BudgetStatus | null {
  if (!budget || budget <= 0) return null;
  return {
    budget,
    remaining: Math.max(0, budget - finalSum),
    over: Math.max(0, finalSum - budget),
    usage: Math.round((finalSum / budget) * 100),
  };
}

export const ENDING_SOON_MS = 48 * 60 * 60 * 1000;
export function endsSoon(g: Game | undefined, now: number): boolean {
  const end = g?.discountEndTimestamp;
  return !!end && end > now && end - now <= ENDING_SOON_MS;
}

// Budget typed in whole currency units ("50000", "29.99") -> Steam's cents-scaled units.
export function parseBudgetInput(text: string): number | null {
  const n = Number(text.replace(/[,\s]/g, ""));
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 100);
}
