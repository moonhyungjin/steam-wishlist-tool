"use client";
import { useEffect, useRef, useState } from "react";
import { getSyncToken, setSyncToken } from "./syncToken";
import type {
  Game,
  PlayStatus,
  Rating,
  StarRating,
  AchievementInfo,
  ManualPlatform,
} from "./types";
import {
  STATUS_STORAGE_KEY,
  RATING_STORAGE_KEY,
  STAR_STORAGE_KEY,
  ACHIEVEMENT_STORAGE_KEY,
  MANUAL_PLATFORM_STORAGE_KEY,
  MANUAL_GAMES_STORAGE_KEY,
  MANUAL_PLAYTIME_STORAGE_KEY,
  MANUAL_REMOVED_STORAGE_KEY,
  isSteamId64,
} from "./constants";
import {
  SYNC_MAPS,
  SyncQueue,
  allEntriesAsOps,
  applyOps,
  emptyMaps,
  missingEntriesAsOps,
  type QueueState,
  type SendResult,
  type SyncMapName,
  type SyncMaps,
  type SyncOp,
} from "./syncOps";

const STORAGE_KEYS: Record<SyncMapName, string> = {
  statusMap: STATUS_STORAGE_KEY,
  ratingMap: RATING_STORAGE_KEY,
  starMap: STAR_STORAGE_KEY,
  achievementMap: ACHIEVEMENT_STORAGE_KEY,
  manualPlatform: MANUAL_PLATFORM_STORAGE_KEY,
  manualGames: MANUAL_GAMES_STORAGE_KEY,
  manualPlaytime: MANUAL_PLAYTIME_STORAGE_KEY,
};
// This device's not-yet-confirmed ops (see SyncQueue), so a reload doesn't lose them.
const queueKey = (steamId: string) => `syncQueue:${steamId}`;
// Set once this device has done its one-time catch-up upload for an account (see syncFromServer).
const mergedKey = (steamId: string) => `syncMerged:${steamId}`;
// A tab left open gets refreshed from the server when it's looked at again, but not more often.
const REFOCUS_PULL_MS = 30_000;

// The per-account data that can't be re-fetched from Steam (play status, ratings, stars,
// achievements, manually-added games), plus everything that keeps it in sync: the localStorage
// writes, the refs that always hold the latest values, the per-account reset, and the cross-device
// push/pull against /api/sync. steamId is whichever account is currently entered.
export type SyncLinkState = "unknown" | "unclaimed" | "linked" | "locked";
export function useSyncedData(steamId: string) {
  // Whether this browser may write the account's synced record - see app/api/sync/route.ts.
  const [syncLink, setSyncLinkState] = useState<SyncLinkState>("unknown");
  // Read inside fetch callbacks, whose closures hold stale state.
  const syncLinkRef = useRef<SyncLinkState>("unknown");
  function setSyncLink(next: SyncLinkState | ((prev: SyncLinkState) => SyncLinkState)) {
    const value = typeof next === "function" ? next(syncLinkRef.current) : next;
    syncLinkRef.current = value;
    setSyncLinkState(value);
  }
  // Changes this browser made while it wasn't linked, now that it is: how many are waiting for the
  // owner to decide whether they go up to the server (see applyHeldChanges / discardHeldChanges).
  const [heldChanges, setHeldChanges] = useState(0);
  const [manualPlatform, setManualPlatform] = useState<Record<number, ManualPlatform>>({});
  const [manualGames, setManualGames] = useState<Record<number, Game>>({});
  const [manualPlaytime, setManualPlaytime] = useState<Record<number, number>>({});
  const [statusMap, setStatusMap] = useState<Record<number, PlayStatus>>({});
  const [ratingMap, setRatingMap] = useState<Record<number, Rating>>({});
  const [starMap, setStarMap] = useState<Record<number, StarRating>>({});
  const [achievementMap, setAchievementMap] = useState<Record<number, AchievementInfo | null>>({});
  // Every change and every pull builds on these, not on the state variables: syncFromServer runs
  // from the mount-only hydration effect and from fetch callbacks, whose closures hold whatever
  // state existed when they were created - often the empty initial one. The refs always hold the
  // latest value; commit() updates them inline so a second change in the same handler (e.g.
  // removing a manual game touches six maps) sees the first.
  const statusMapRef = useRef(statusMap);
  const ratingMapRef = useRef(ratingMap);
  const starMapRef = useRef(starMap);
  const achievementMapRef = useRef(achievementMap);
  const manualPlatformRef = useRef(manualPlatform);
  const manualGamesRef = useRef(manualGames);
  const manualPlaytimeRef = useRef(manualPlaytime);
  useEffect(() => {
    statusMapRef.current = statusMap;
    ratingMapRef.current = ratingMap;
    starMapRef.current = starMap;
    achievementMapRef.current = achievementMap;
    manualPlatformRef.current = manualPlatform;
    manualGamesRef.current = manualGames;
    manualPlaytimeRef.current = manualPlaytime;
  });
  const slots = {
    statusMap: [statusMapRef, setStatusMap],
    ratingMap: [ratingMapRef, setRatingMap],
    starMap: [starMapRef, setStarMap],
    achievementMap: [achievementMapRef, setAchievementMap],
    manualPlatform: [manualPlatformRef, setManualPlatform],
    manualGames: [manualGamesRef, setManualGames],
    manualPlaytime: [manualPlaytimeRef, setManualPlaytime],
  } as unknown as Record<
    SyncMapName,
    [{ current: Record<number, unknown> }, (v: Record<number, unknown>) => void]
  >;
  function currentMaps(): SyncMaps {
    return Object.fromEntries(SYNC_MAPS.map((m) => [m, slots[m][0].current])) as SyncMaps;
  }
  // One-time restore of every map from localStorage, on mount (before the first pull).
  function hydrateFromStorage() {
    for (const map of SYNC_MAPS) {
      try {
        const saved = JSON.parse(localStorage.getItem(STORAGE_KEYS[map]) ?? "null");
        if (saved && typeof saved === "object") {
          slots[map][0].current = saved;
          slots[map][1](saved);
        }
      } catch {}
    }
  }
  function commit(map: SyncMapName, next: Record<number, unknown>) {
    slots[map][0].current = next;
    slots[map][1](next);
    try {
      localStorage.setItem(STORAGE_KEYS[map], JSON.stringify(next));
    } catch {}
  }

  // Tracks which steamId these maps currently belong to. They used to implicitly belong to
  // "whichever account is active" back when there was only ever one per session - now that
  // 계정 변경 lets the same browser tab switch to a different steamId, without this the previous
  // account's status/rating/stars/achievements/manual games would still be sitting in state and
  // localStorage when the new account loads, and the first-sync upload (see syncFromServer) would
  // push them straight into the new account's own server record.
  const activeSyncIdRef = useRef<string | null>(null);
  const queueRef = useRef<{ id: string; queue: SyncQueue } | null>(null);
  const lastPullAtRef = useRef(0);

  async function sendOps(id: string, ops: SyncOp[]): Promise<SendResult> {
    const token = getSyncToken(id);
    if (!token) return "ok"; // no storage, so no token - nothing this device can ever send
    const r = await fetch("/api/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-sync-token": token },
      body: JSON.stringify({ steamId: id, ops }),
    });
    if (r.status === 403) return "locked";
    if (r.ok) {
      setSyncLink((prev) => (prev === "locked" ? prev : "linked"));
      return "ok";
    }
    // Server/network trouble is worth retrying; a refused request (400/409) would be refused again,
    // and keeping it would block every op queued behind it.
    return r.status >= 500 || r.status === 429 ? "retry" : "ok";
  }
  function queueFor(id: string): SyncQueue {
    if (queueRef.current?.id === id) return queueRef.current.queue;
    let saved: QueueState = { ops: [], paused: false };
    try {
      const parsed = JSON.parse(localStorage.getItem(queueKey(id)) ?? "null");
      // A plain array is what this was stored as before the queue could pause.
      if (Array.isArray(parsed)) saved = { ops: parsed, paused: false };
      else if (parsed && Array.isArray(parsed.ops))
        saved = { ops: parsed.ops, paused: parsed.paused === true };
    } catch {}
    const queue = new SyncQueue(
      (ops) => sendOps(id, ops),
      (state) => {
        try {
          if (state.ops.length || state.paused)
            localStorage.setItem(queueKey(id), JSON.stringify(state));
          else localStorage.removeItem(queueKey(id));
        } catch {}
      },
      () => setSyncLink("locked"),
      saved,
    );
    queueRef.current = { id, queue };
    return queue;
  }
  // Applies ops locally (state + localStorage, right away) and queues them for the server.
  function change(ops: SyncOp[]) {
    const next = applyOps(currentMaps(), ops);
    for (const map of new Set(ops.map((o) => o.map))) commit(map, next[map]);
    const id = activeSyncIdRef.current ?? steamId.trim();
    if (isSteamId64(id)) queueFor(id).enqueue(ops);
  }
  const setOrDel = (map: SyncMapName, appid: number, value: unknown): SyncOp =>
    value == null ? { map, appid, op: "del" } : { map, appid, op: "set", value };

  function setGameStatus(appid: number, status: PlayStatus | null) {
    change([setOrDel("statusMap", appid, status)]);
  }
  function setGameRating(appid: number, rating: Rating | null) {
    change([setOrDel("ratingMap", appid, rating)]);
  }
  function setGameStar(appid: number, star: StarRating | null) {
    change([setOrDel("starMap", appid, star)]);
  }
  function setManualPlaytimeHours(appid: number, hours: number | null) {
    const minutes = hours == null || !(hours > 0) ? null : Math.round(hours * 60);
    change([setOrDel("manualPlaytime", appid, minutes)]);
  }
  function addManualGame(appid: number, platform: ManualPlatform, game: Game) {
    change([
      { map: "manualPlatform", appid, op: "set", value: platform },
      { map: "manualGames", appid, op: "set", value: game },
    ]);
  }
  // Takes everything personal about the game with it, star included.
  function removeManualGame(appid: number) {
    change(
      (
        [
          "manualPlatform",
          "manualGames",
          "manualPlaytime",
          "statusMap",
          "ratingMap",
          "starMap",
        ] as const
      ).map((map) => ({ map, appid, op: "del" as const })),
    );
  }
  // Only the entries that were just checked - merged into whatever is current, so a slow
  // background pass never puts back a map from before a pull or another update.
  function updateAchievements(updates: Record<number, AchievementInfo | null>) {
    const ops: SyncOp[] = Object.entries(updates).map(([id, value]) => ({
      map: "achievementMap",
      appid: Number(id),
      op: "set",
      value,
    }));
    if (ops.length) change(ops);
  }

  function resetPerAccountStateIfIdChanged(id: string, onAccountChanged?: () => void) {
    if (activeSyncIdRef.current !== null && activeSyncIdRef.current !== id) {
      // Lets the caller clear anything else tied to the previous account (the profile card, so its
      // avatar/name doesn't linger while the new account's own profile is still being fetched).
      onAccountChanged?.();
      // commit() updates the refs inline because syncFromServer runs synchronously right after
      // this, in the same call - it needs to see the reset immediately, not after the next render.
      for (const map of SYNC_MAPS) commit(map, {});
      try {
        localStorage.removeItem(MANUAL_REMOVED_STORAGE_KEY);
      } catch {}
      // The previous account's unsent (or held) ops stay saved under its id - a pull replays them
      // over that account's server copy, so they're picked up again when it's opened next.
      queueRef.current = null;
      setHeldChanges(0);
    }
    activeSyncIdRef.current = id;
  }

  // Before per-entry sync, manual-game deletions were remembered in a local tombstone list so a
  // stale server copy couldn't bring them back. Deletions are real ops now; the list only still
  // matters for keeping deleted games out of the one-time catch-up upload.
  function withoutTombstoned(maps: SyncMaps): SyncMaps {
    let removed: number[] = [];
    try {
      const parsed = JSON.parse(localStorage.getItem(MANUAL_REMOVED_STORAGE_KEY) ?? "null");
      if (Array.isArray(parsed)) removed = parsed;
    } catch {}
    if (!removed.length) return maps;
    return applyOps(
      maps,
      removed.flatMap((appid) =>
        (["manualPlatform", "manualGames", "manualPlaytime"] as const).map((map) => ({
          map,
          appid,
          op: "del" as const,
        })),
      ),
    );
  }

  // The server's copy wins, with this device's own unconfirmed changes replayed on top (see
  // SyncQueue.opsSince). Two exceptions keep data that never reached the server:
  // - no record yet: everything local is uploaded as the first write;
  // - the first pull after the switch to per-entry sync: entries the server has no value for at
  //   all are uploaded once (the old whole-map writes could drop another device's changes, so a
  //   device may hold the only copy). This can bring back something deleted on another device
  //   under the old code - visible, and fixable by deleting it again, unlike silent loss.
  // A device another browser owns (linked: false) uploads neither; it just shows the owner's data.
  function syncFromServer(id: string) {
    const queue = queueFor(id);
    const mark = queue.mark();
    const token = getSyncToken(id);
    lastPullAtRef.current = Date.now();
    fetch(`/api/sync?steamid=${encodeURIComponent(id)}`, {
      headers: token ? { "x-sync-token": token } : undefined,
    })
      .then((r) => r.json())
      .then((d) => {
        if (!d.configured) return;
        // Switched accounts while this was in flight - it's the previous account's record.
        if (activeSyncIdRef.current !== null && activeSyncIdRef.current !== id) return;
        setSyncLink(d.linked === true ? "linked" : d.linked === false ? "locked" : "unclaimed");
        const canWrite = d.linked !== false;
        if (!canWrite) queue.pause();
        let merged = false;
        try {
          merged = localStorage.getItem(mergedKey(id)) === "1";
          localStorage.setItem(mergedKey(id), "1");
        } catch {}
        const local = withoutTombstoned(currentMaps());
        if (d.exists === false) {
          if (canWrite) queue.enqueue(allEntriesAsOps(local));
        } else {
          const server = emptyMaps();
          for (const map of SYNC_MAPS)
            if (d[map] && typeof d[map] === "object") server[map] = d[map];
          const catchUp = !merged && canWrite ? missingEntriesAsOps(local, server) : [];
          const next = applyOps(server, [...catchUp, ...queue.opsSince(mark)]);
          for (const map of SYNC_MAPS) commit(map, next[map]);
          queue.enqueue(catchUp);
        }
        try {
          localStorage.removeItem(MANUAL_REMOVED_STORAGE_KEY);
        } catch {}
        if (canWrite && queue.paused) {
          // Held from before this browser was linked. Achievement results are just a copy of
          // Steam's data, so they go up on their own; the user's own edits may be old enough to
          // overwrite something changed on another device since, so they ask first.
          const edits = queue.opsSince(queue.mark()).filter((o) => o.map !== "achievementMap");
          if (edits.length) setHeldChanges(edits.length);
          else queue.resume();
        }
        void queue.flush();
      })
      .catch(() => {});
  }
  function applyHeldChanges() {
    const id = activeSyncIdRef.current;
    setHeldChanges(0);
    if (id) queueFor(id).resume();
  }
  // Drops the held changes and shows the server copy again. Also how a browser viewing someone
  // else's account stops replaying its own edits over theirs.
  function discardHeldChanges() {
    const id = activeSyncIdRef.current;
    setHeldChanges(0);
    if (!id) return;
    const queue = queueFor(id);
    const wasLocked = syncLinkRef.current === "locked";
    queue.clear();
    if (wasLocked) queue.pause();
    syncFromServer(id);
  }
  // Sends the browser to Steam's sign-in page. On the way back the server has authorized this
  // browser's token for `id` (if the signed-in account is `id`), and the page picks up where it
  // left off - see app/steamLink.ts. Returns an error message, or null once navigation starts.
  async function startSteamLogin(id: string): Promise<string | null> {
    const token = getSyncToken(id);
    if (!isSteamId64(id) || !token) return "먼저 Steam ID를 입력하고 목록을 불러와 주세요.";
    try {
      const r = await fetch("/api/auth/steam/start", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-sync-token": token },
        body: JSON.stringify({ steamId: id }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || typeof d.url !== "string") return d.error ?? "Steam 로그인을 시작하지 못했어요.";
      window.location.href = d.url;
      return null;
    } catch {
      return "Steam 로그인을 시작하지 못했어요. 네트워크 상태를 확인해 주세요.";
    }
  }
  // Adopts another device's sync code for the current account, then re-pulls its record. Changes
  // made here while locked out were never this record's, so neither they nor a catch-up upload of
  // this device's local data get written into it.
  function linkSyncCode(code: string): boolean {
    const id = steamId.trim();
    if (!isSteamId64(id) || !setSyncToken(id, code)) return false;
    queueFor(id).clear();
    setHeldChanges(0);
    try {
      localStorage.setItem(mergedKey(id), "1");
    } catch {}
    setSyncLink("unknown");
    syncFromServer(id);
    return true;
  }

  // Another device (or tab) may have changed things while this tab sat in the background.
  const syncFromServerRef = useRef(syncFromServer);
  useEffect(() => {
    syncFromServerRef.current = syncFromServer;
  });
  useEffect(() => {
    function onVisible() {
      if (document.visibilityState !== "visible") return;
      const id = activeSyncIdRef.current;
      if (!id || Date.now() - lastPullAtRef.current < REFOCUS_PULL_MS) return;
      syncFromServerRef.current(id);
    }
    // Ops a dropped connection left unsent go up as soon as it's back, not at the next edit/pull.
    function onOnline() {
      void queueRef.current?.queue.flush();
    }
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    window.addEventListener("online", onOnline);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
      window.removeEventListener("online", onOnline);
    };
  }, []);

  return {
    syncLink,
    linkSyncCode,
    heldChanges,
    applyHeldChanges,
    discardHeldChanges,
    startSteamLogin,
    manualPlatform,
    manualGames,
    manualPlaytime,
    statusMap,
    ratingMap,
    starMap,
    achievementMap,
    hydrateFromStorage,
    setManualPlaytimeHours,
    setGameStatus,
    setGameRating,
    setGameStar,
    addManualGame,
    removeManualGame,
    resetPerAccountStateIfIdChanged,
    syncFromServer,
    updateAchievements,
    // The map as of right now (refs are committed inline), for async passes started from a stale
    // render - e.g. a load kicked off right after an account switch or a server pull.
    currentAchievements: () => achievementMapRef.current,
    activeSyncIdRef,
  };
}
