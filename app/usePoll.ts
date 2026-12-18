"use client";
import { useEffect, useRef, useState } from "react";
import type { Game, View } from "./types";
import { isSteamId64 } from "./constants";
import { getSyncToken } from "./syncToken";

export function usePoll(
  view: View,
  games: Record<number, Game>,
  // The account whose list is on screen (not the id box) - the poll is made under it.
  ownerId: string,
  accountEpoch: number,
) {
  // Poll creation - pick a few games and get a login-free, shareable /poll/[pollId] link.
  // Two separate polls live behind this one piece of state: "buy" (wishlist - which to buy) and
  // "play" (library - which to play next). They're mutually exclusive and each only makes sense
  // on its own tab, so pollKind carries which one is active (or null) instead of a plain boolean -
  // that's what lets the UI show the right button/question per tab instead of one poll leaking
  // into the other view. Candidates are a creation-time snapshot (name/image/price), so price
  // changes during voting don't affect an already-created poll.
  const [pollKind, setPollKind] = useState<"buy" | "play" | null>(null);
  const [pollSelected, setPollSelected] = useState<Set<number>>(new Set());
  const [pollShowSelectedOnly, setPollShowSelectedOnly] = useState(false);
  const [pollCreating, setPollCreating] = useState(false);
  const [pollError, setPollError] = useState<string | null>(null);
  const [pollLink, setPollLink] = useState<string | null>(null);
  // Whether the server put the poll in this account's "내가 만든 투표" list - only a browser linked
  // to the account's synced record may (see /api/poll); otherwise the link bar says to copy it.
  const [pollListed, setPollListed] = useState(true);
  // True only when a poll is active AND it's the one that belongs to the tab currently showing -
  // e.g. a "buy" poll started on the wishlist tab stays "active" in state but isn't rendered once
  // the user switches to the library tab, rather than its bar/checkboxes leaking into that view.
  const pollActiveForView =
    (pollKind === "buy" && view === "wishlist") || (pollKind === "play" && view === "library");
  function resetPollState() {
    setPollSelected(new Set());
    setPollShowSelectedOnly(false);
    setPollError(null);
    setPollLink(null);
    setPollListed(true);
  }
  function togglePollMode(kind: "buy" | "play") {
    setPollKind((cur) => (cur === kind ? null : kind));
    resetPollState();
  }
  function closePollMode() {
    setPollKind(null);
    resetPollState();
  }
  // Switching tabs away from the one a poll belongs to closes it outright (not just hides the UI) -
  // the user has to start over on whichever tab's poll they actually want, rather than stale
  // selections from one tab's poll silently carrying over if they switch back.
  useEffect(() => {
    if ((pollKind === "buy" && view !== "wishlist") || (pollKind === "play" && view !== "library"))
      // eslint-disable-next-line react-hooks/set-state-in-effect
      closePollMode();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view]);
  // Another account loaded: its picks, link and error belong to the previous one. A poll still
  // being created for it is let go - its answer is dropped when it comes back (see createPoll).
  const epochRef = useRef(accountEpoch);
  useEffect(() => {
    if (epochRef.current === accountEpoch) return;
    epochRef.current = accountEpoch;
    closePollMode();
    setPollCreating(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountEpoch]);
  function togglePollSelect(appid: number) {
    setPollSelected((cur) => {
      const next = new Set(cur);
      if (next.has(appid)) next.delete(appid);
      else if (next.size < 8) next.add(appid);
      return next;
    });
  }
  async function createPoll() {
    // A "play" poll is about games already owned, so it carries no price: what the library holds
    // isn't a current price anyway (a manually added game keeps whatever it was entered with,
    // possibly in another region's currency). The poll page shows nothing for an empty price.
    const candidates = [...pollSelected].map((appid) => {
      const g = games[appid];
      return {
        appid,
        name: g?.name ?? String(appid),
        headerImage: g?.headerImage ?? null,
        price: pollKind === "play" ? "" : g?.price || "정보 없음",
        genres: (g?.genres ?? []).slice(0, 3),
        reviewPositive: g?.reviewPositive ?? null,
      };
    });
    const question = pollKind === "play" ? "어떤 게임을 먼저 할까요?" : "어떤 게임을 살까요?";
    setPollCreating(true);
    setPollError(null);
    const startedFor = epochRef.current;
    const stale = () => epochRef.current !== startedFor;
    try {
      const owner = ownerId;
      const token = isSteamId64(owner) ? getSyncToken(owner) : null;
      const res = await fetch("/api/poll", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { "x-sync-token": token } : {}),
        },
        body: JSON.stringify({ candidates, question, ownerSteamId: owner }),
      });
      const body = await res.json();
      if (stale()) return;
      if (!res.ok) throw new Error(body?.error || "투표를 만들지 못했어요.");
      setPollLink(`${location.origin}/poll/${body.pollId}`);
      setPollListed(body.listed === true);
    } catch (err) {
      if (stale()) return;
      setPollError(err instanceof Error ? err.message : "투표를 만들지 못했어요.");
    } finally {
      if (!stale()) setPollCreating(false);
    }
  }
  return {
    pollSelected,
    pollShowSelectedOnly,
    setPollShowSelectedOnly,
    pollCreating,
    pollError,
    pollLink,
    pollListed,
    pollActiveForView,
    togglePollMode,
    closePollMode,
    togglePollSelect,
    createPoll,
  };
}
