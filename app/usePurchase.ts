"use client";
import { useEffect, useMemo, useState } from "react";
import type { Game } from "./types";
import {
  EMPTY_PURCHASE,
  addCandidate,
  clearCandidates,
  parsePurchaseStore,
  purchaseStorageKey,
  removeCandidates,
  setAllSelected,
  setBudget,
  setSelected,
  type PurchaseStore,
} from "./purchase";

// 구매 후보 state for the account whose wishlist is on screen (ownerId; "" = none loaded).
// persist = "이 정보 저장": off keeps the list in memory only, like the rest of that account's data.
// Each change re-reads localStorage before writing, so two tabs adding games don't overwrite each
// other; the storage event brings the other tab's changes in.
export function usePurchase(ownerId: string, persist: boolean, country: string, currency: string) {
  const key = ownerId ? purchaseStorageKey(ownerId) : "";
  const [store, setStore] = useState<PurchaseStore>(EMPTY_PURCHASE);

  useEffect(() => {
    let next = EMPTY_PURCHASE;
    if (key && persist)
      try {
        next = parsePurchaseStore(localStorage.getItem(key));
      } catch {}
    // Loading another account's list (or none) is exactly a sync from an external store.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setStore(next);
    if (!key || !persist) return;
    const onStorage = (e: StorageEvent) => {
      if (e.key === key) setStore(parsePurchaseStore(e.newValue));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [key, persist]);

  function update(op: (s: PurchaseStore) => PurchaseStore) {
    if (!key) return;
    if (!persist) {
      setStore(op);
      return;
    }
    let latest = store;
    try {
      latest = parsePurchaseStore(localStorage.getItem(key));
    } catch {}
    const next = op(latest);
    try {
      if (next.items.length || Object.keys(next.budgets).length)
        localStorage.setItem(key, JSON.stringify(next));
      else localStorage.removeItem(key);
    } catch {}
    setStore(next);
  }

  const inPurchase = useMemo(() => new Set(store.items.map((e) => e.appid)), [store]);

  return {
    purchase: store,
    inPurchase,
    purchaseBudget: store.budgets[country] as number | undefined,
    togglePurchase(appid: number, g: Game | undefined) {
      if (inPurchase.has(appid)) {
        update((s) => removeCandidates(s, [appid]));
        return;
      }
      const price = g && g.price !== "" ? g.priceValue : null;
      const added = price != null ? { price, currency, country } : undefined;
      update((s) => addCandidate(s, appid, Date.now(), added));
    },
    removePurchase: (appids: number[]) => update((s) => removeCandidates(s, appids)),
    selectPurchase: (appid: number, on: boolean) => update((s) => setSelected(s, appid, on)),
    selectAllPurchase: (on: boolean) => update((s) => setAllSelected(s, on)),
    clearPurchase: () => update(clearCandidates),
    setPurchaseBudget: (cents: number | null) => update((s) => setBudget(s, country, cents)),
  };
}
