"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Game } from "./types";
import {
  EMPTY_PURCHASE,
  addCandidate,
  clearCandidates,
  commitPurchase,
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
// other; the storage event brings the other tab's changes in. When a write fails, memory stays the
// truth until a write succeeds (see commitPurchase) and `purchaseUnsaved` tells the UI.
export function usePurchase(ownerId: string, persist: boolean, country: string, currency: string) {
  const key = ownerId ? purchaseStorageKey(ownerId) : "";
  const [store, setStore] = useState<PurchaseStore>(EMPTY_PURCHASE);
  const [unsaved, setUnsaved] = useState(false);
  // Read by update() between renders: two edits in one tick must see each other.
  const storeRef = useRef(store);
  const unsavedRef = useRef(false);

  useEffect(() => {
    let next = EMPTY_PURCHASE;
    if (key && persist)
      try {
        next = parsePurchaseStore(localStorage.getItem(key));
      } catch {}
    storeRef.current = next;
    unsavedRef.current = false;
    // Loading another account's list (or none) is exactly a sync from an external store.
    /* eslint-disable react-hooks/set-state-in-effect */
    setStore(next);
    setUnsaved(false);
    /* eslint-enable react-hooks/set-state-in-effect */
    if (!key || !persist) return;
    const onStorage = (e: StorageEvent) => {
      if (e.key !== key) return;
      // Our unsaved edits would be lost by taking the other tab's copy; our next successful
      // write publishes the whole list instead.
      if (unsavedRef.current) return;
      const incoming = parsePurchaseStore(e.newValue);
      storeRef.current = incoming;
      setStore(incoming);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [key, persist]);

  function update(op: (s: PurchaseStore) => PurchaseStore) {
    if (!key) return;
    let storage: Storage | null = null;
    if (persist)
      try {
        storage = localStorage;
      } catch {}
    const r = commitPurchase(storage, key, storeRef.current, unsavedRef.current, op);
    storeRef.current = r.store;
    unsavedRef.current = !r.saved;
    setStore(r.store);
    setUnsaved(!r.saved);
  }

  const inPurchase = useMemo(() => new Set(store.items.map((e) => e.appid)), [store]);

  return {
    purchase: store,
    inPurchase,
    purchaseUnsaved: unsaved,
    purchaseBudget: store.budgets[country] as number | undefined,
    // Decided on the newest copy, not on what the last render showed.
    togglePurchase(appid: number, g: Game | undefined) {
      const price = g && g.price !== "" ? g.priceValue : null;
      const added = price != null ? { price, currency, country } : undefined;
      const now = Date.now();
      update((s) =>
        s.items.some((e) => e.appid === appid)
          ? removeCandidates(s, [appid])
          : addCandidate(s, appid, now, added),
      );
    },
    removePurchase: (appids: number[]) => update((s) => removeCandidates(s, appids)),
    selectPurchase: (appid: number, on: boolean) => update((s) => setSelected(s, appid, on)),
    selectAllPurchase: (on: boolean) => update((s) => setAllSelected(s, on)),
    clearPurchase: () => update(clearCandidates),
    setPurchaseBudget: (cents: number | null) => update((s) => setBudget(s, country, cents)),
    // Writes the memory copy again, after a failed save.
    retryPurchaseSave: () => update((s) => s),
  };
}
