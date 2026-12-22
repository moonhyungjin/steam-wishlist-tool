"use client";
import { useState } from "react";
import type { Game, Item } from "./types";

// One list's state - the wishlist's or the library's, each with its own copy: what Steam returned,
// the details loaded for it so far and how its last load went. Loading it stays with the page,
// where the account, sync and achievements it touches are.
export function useListState() {
  const [items, setItems] = useState<Item[]>([]);
  const [games, setGames] = useState<Record<number, Game>>({});
  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [error, setError] = useState("");
  // Distinguishes "never fetched" from "fetched, got zero back" - the latter almost always means
  // the target account's wishlist/library visibility is private, since Steam returns an empty
  // result rather than an explicit permission error either way.
  const [fetchedOnce, setFetchedOnce] = useState(false);
  // An account switch: nothing of the previous account's list stays on screen.
  function reset() {
    setItems([]);
    setGames({});
    setLoading(false);
    setProgress({ done: 0, total: 0 });
    setError("");
    setFetchedOnce(false);
  }
  return {
    items,
    setItems,
    games,
    setGames,
    loading,
    setLoading,
    progress,
    setProgress,
    error,
    setError,
    fetchedOnce,
    setFetchedOnce,
    reset,
  };
}
