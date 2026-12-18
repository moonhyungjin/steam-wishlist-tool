"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Game, Item } from "./types";
import {
  EMPTY_PURCHASE,
  addCandidate,
  commitPurchase,
  parsePurchaseStore,
  purchaseStorageKey,
  removeCandidates,
  replayPurchase,
  setAllSelected,
  setBudget,
  setSelected,
  summarize,
  type PurchaseOp,
  type PurchaseStore,
} from "./purchase";

// 구매 후보 state for the account whose wishlist is on screen (ownerId; "" = none loaded).
// persist = "이 정보 저장": off keeps the list in memory only, like the rest of that account's data.
// Each change re-reads localStorage before writing, so two tabs adding games don't overwrite each
// other; the storage event brings the other tab's changes in. When a write fails, the edits since
// are kept and replayed over the stored copy until a write succeeds (see commitPurchase), and
// `purchaseUnsaved` tells the UI.
// wishlist: that account's list as loaded (what the totals and the rows' toggles are about).
// onWishlistTab: the sheet only opens over the wishlist.
export function usePurchase({
  ownerId,
  persist,
  country,
  currency,
  wishlist,
  onWishlistTab,
}: {
  ownerId: string;
  persist: boolean;
  country: string;
  currency: string;
  wishlist: { items: Item[]; games: Record<number, Game>; loading: boolean };
  onWishlistTab: boolean;
}) {
  const key = ownerId ? purchaseStorageKey(ownerId) : "";
  const [store, setStore] = useState<PurchaseStore>(EMPTY_PURCHASE);
  const [unsaved, setUnsaved] = useState(false);
  // Read by update() between renders: two edits in one tick must see each other.
  const storeRef = useRef(store);
  const pendingRef = useRef<PurchaseOp[]>([]);

  useEffect(() => {
    let next = EMPTY_PURCHASE;
    if (key && persist)
      try {
        next = parsePurchaseStore(localStorage.getItem(key));
      } catch {}
    storeRef.current = next;
    pendingRef.current = [];
    // Loading another account's list (or none) is exactly a sync from an external store.
    /* eslint-disable react-hooks/set-state-in-effect */
    setStore(next);
    setUnsaved(false);
    /* eslint-enable react-hooks/set-state-in-effect */
    if (!key || !persist) return;
    const onStorage = (e: StorageEvent) => {
      if (e.key !== key) return;
      // The other tab's copy, with our own unsaved edits still on top.
      const incoming = replayPurchase(parsePurchaseStore(e.newValue), pendingRef.current);
      storeRef.current = incoming;
      setStore(incoming);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [key, persist]);

  function update(op: PurchaseOp) {
    if (!key) return;
    let storage: Storage | null = null;
    if (persist)
      try {
        storage = localStorage;
      } catch {}
    const r = commitPurchase(storage, key, storeRef.current, pendingRef.current, op);
    storeRef.current = r.store;
    pendingRef.current = r.pending;
    setStore(r.store);
    setUnsaved(r.pending.length > 0);
  }

  const inPurchase = useMemo(() => new Set(store.items.map((e) => e.appid)), [store]);
  // Only a settled, loaded wishlist can say a candidate left it (an account switch or a reload
  // empties or reshuffles the list for a moment).
  const { items, games, loading } = wishlist;
  const onWishlist = useMemo(
    () => (ownerId && !loading && items.length ? new Set(items.map((i) => i.appid)) : null),
    [ownerId, loading, items],
  );
  const summary = useMemo(() => summarize(store, games, onWishlist), [store, games, onWishlist]);
  const [open, setOpen] = useState(false);

  return {
    purchase: store,
    inPurchase,
    purchaseOnWishlist: onWishlist,
    purchaseSummary: summary,
    purchaseOpen: open && onWishlistTab && !!ownerId,
    openPurchase: () => setOpen(true),
    closePurchase: () => setOpen(false),
    purchaseUnsaved: unsaved,
    purchaseBudget: store.budgets[country] as number | undefined,
    // Decided on the newest copy, not on what the last render showed - once: a replay after a
    // failed save repeats that same add or remove.
    togglePurchase(appid: number, g: Game | undefined) {
      const price = g && g.price !== "" ? g.priceValue : null;
      const added = price != null ? { price, currency, country } : undefined;
      const now = Date.now();
      let adding: boolean | undefined;
      update((s) => {
        adding ??= !s.items.some((e) => e.appid === appid);
        return adding ? addCandidate(s, appid, now, added) : removeCandidates(s, [appid]);
      });
    },
    removePurchase: (appids: number[]) => update((s) => removeCandidates(s, appids)),
    selectPurchase: (appid: number, on: boolean) => update((s) => setSelected(s, appid, on)),
    selectAllPurchase: (on: boolean) => update((s) => setAllSelected(s, on)),
    // Empties the games listed when it was done - a replay doesn't drop ones another tab added since.
    clearPurchase: () => {
      let ids: number[] | undefined;
      update((s) => removeCandidates(s, (ids ??= s.items.map((e) => e.appid))));
    },
    setPurchaseBudget: (cents: number | null) => update((s) => setBudget(s, country, cents)),
    // Tries the failed save again: the kept edits over the newest stored copy.
    retryPurchaseSave: () => update((s) => s),
  };
}
