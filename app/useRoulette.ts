"use client";
import { useEffect, useState } from "react";
import type { Game, View } from "./types";
import { REEL_WINNER_INDEX, buildReel, drawWinner } from "./roulette";

export type RouletteSource = "list" | "picked";
export type RoulettePhase = "setup" | "spinning" | "result";

// 룰렛 state for the current tab: the dialog, its own pick mode (checking games in the list, like
// a poll's), and one session of draws. Nothing here touches the poll's state - the two pick modes
// never run at once (the toolbar disables each while the other is on), so neither ever has to
// close the other and drop its picks.
export function useRoulette(view: View, games: Record<number, Game>, accountEpoch: number) {
  const [open, setOpen] = useState(false);
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<Set<number>>(() => new Set());
  const [source, setSource] = useState<RouletteSource>("list");
  const [phase, setPhase] = useState<RoulettePhase>("setup");
  // Frozen when a session's first spin starts: the list keeps changing while the dialog is open
  // (loading, refresh, re-sorting), and a respin has to draw from the same candidates.
  const [pool, setPool] = useState<number[]>([]);
  const [excluded, setExcluded] = useState<Set<number>>(() => new Set());
  const [winner, setWinner] = useState<number | null>(null);
  const [reel, setReel] = useState<number[]>([]);

  function resetSession() {
    setPhase("setup");
    setPool([]);
    setExcluded(new Set());
    setWinner(null);
    setReel([]);
  }
  // Like a poll, a roulette belongs to the tab and the account it was started on.
  useEffect(() => {
    /* eslint-disable react-hooks/set-state-in-effect */
    setOpen(false);
    setPicking(false);
    setPicked(new Set());
    resetSession();
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [view, accountEpoch]);

  function openRoulette() {
    resetSession();
    setSource(picked.size > 0 ? "picked" : "list");
    setOpen(true);
  }
  function closeRoulette() {
    setOpen(false);
    resetSession();
  }
  function chooseSource(next: RouletteSource) {
    setSource(next);
    resetSession();
  }
  function startPicking() {
    setOpen(false);
    resetSession();
    setPicking(true);
  }
  function stopPicking() {
    setPicking(false);
  }
  function togglePick(appid: number) {
    setPicked((cur) => {
      const next = new Set(cur);
      if (next.has(appid)) next.delete(appid);
      else next.add(appid);
      return next;
    });
  }
  function clearPicks() {
    setPicked(new Set());
  }

  const hasImage = (appid: number) => !!games[appid]?.headerImage;
  // One draw from `candidates` minus `skip`: straight to the result when one game is left.
  function draw(candidates: number[], skip: Set<number>) {
    const won = drawWinner(candidates, skip);
    if (won == null) return;
    const left = candidates.filter((id) => !skip.has(id));
    setWinner(won);
    if (left.length === 1) {
      setReel([]);
      setPhase("result");
      return;
    }
    setReel(buildReel(left, won, hasImage));
    setPhase("spinning");
  }
  // `listCandidates` is the current list (filters applied), used when the source is "list".
  function spin(listCandidates: number[]) {
    const candidates =
      phase === "setup" ? (source === "list" ? listCandidates : [...picked]) : pool;
    if (phase === "setup") setPool(candidates);
    draw(candidates, excluded);
  }
  // The pick bar's "돌리기": opens the dialog straight into a spin over the checked games.
  function spinPicked() {
    const candidates = [...picked];
    if (!candidates.length) return;
    setSource("picked");
    setOpen(true);
    setPool(candidates);
    setExcluded(new Set());
    draw(candidates, new Set());
  }
  function spinWithoutWinner() {
    if (winner == null) return;
    const skip = new Set(excluded).add(winner);
    setExcluded(skip);
    draw(pool, skip);
  }
  function finishSpin() {
    setPhase((p) => (p === "spinning" ? "result" : p));
  }
  const remaining = pool.filter((id) => !excluded.has(id)).length;

  return {
    rouletteOpen: open,
    roulettePicking: picking,
    roulettePicked: picked,
    rouletteSource: source,
    roulettePhase: phase,
    rouletteWinner: winner,
    rouletteReel: reel,
    rouletteWinnerIndex: REEL_WINNER_INDEX,
    rouletteRemaining: remaining,
    openRoulette,
    closeRoulette,
    chooseSource,
    startPicking,
    stopPicking,
    togglePick,
    clearPicks,
    spin,
    spinPicked,
    spinWithoutWinner,
    finishSpin,
  };
}
