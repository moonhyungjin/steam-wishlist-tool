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
  entryKey,
  missingEntriesAsOps,
  type SendResult,
  type SyncMapName,
  type SyncMaps,
  type SyncOp,
} from "./syncOps";
import { tabQueues } from "./syncTabs";
import { achievementOps } from "./achievements";
import {
  dropConflictEntries,
  dropUnchanged,
  isConflictKey,
  keepConflicts,
  listConflicts,
  withConflictLock,
  type KeptConflict,
} from "./syncConflicts";

const STORAGE_KEYS: Record<SyncMapName, string> = {
  statusMap: STATUS_STORAGE_KEY,
  ratingMap: RATING_STORAGE_KEY,
  starMap: STAR_STORAGE_KEY,
  achievementMap: ACHIEVEMENT_STORAGE_KEY,
  manualPlatform: MANUAL_PLATFORM_STORAGE_KEY,
  manualGames: MANUAL_GAMES_STORAGE_KEY,
  manualPlaytime: MANUAL_PLAYTIME_STORAGE_KEY,
};
// Adoption of closed tabs' queues also runs on this beat while the tab is in front.
const ADOPT_INTERVAL_MS = 60_000;
let groupSeq = 0;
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
  // This account's changes the server refused as conflicts (see app/syncConflicts.ts), as the
  // banner shows them: 다시 적용 / 버리기 act on exactly this list, as rendered - a conflict another
  // tab adds while the user is deciding isn't swept up unseen.
  const [conflicts, setConflicts] = useState<KeptConflict[]>([]);
  // The server refused user data because its deployment runs in the wrong environment (a 503 with
  // unavailable: true). Nothing is lost meanwhile: the pull is skipped and unsent changes stay
  // queued; the next answer from a healthy server clears it.
  const [syncUnavailable, setSyncUnavailable] = useState(false);
  // The token this browser holds for the account was authorized by a Steam sign-in (only ever
  // true while linked). As of the last pull; cleared whenever the link may have changed.
  const [syncVerified, setSyncVerified] = useState(false);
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
  // The same account as state, for rendering: features that act for the account whose data is on
  // screen (poll owner, 내 투표, the sync code, achievement links) read this, never the id box -
  // 계정 변경 can leave another, not yet loaded id typed there.
  const [activeId, setActiveIdState] = useState("");
  function setActiveId(id: string) {
    activeSyncIdRef.current = id;
    setActiveIdState(id);
  }
  // One queue per account this tab has used: a switch away leaves the previous account's queue
  // sending its own ops in the background instead of stranding them.
  const queuesRef = useRef(new Map<string, SyncQueue>());
  const lastPullAtRef = useRef(0);
  const isActive = (id: string) => (activeSyncIdRef.current ?? steamId.trim()) === id;

  async function sendOps(id: string, ops: SyncOp[]): Promise<SendResult> {
    const token = getSyncToken(id);
    if (!token) return "ok"; // no storage, so no token - nothing this device can ever send
    const r = await fetch("/api/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-sync-token": token },
      body: JSON.stringify({ steamId: id, ops }),
    });
    if (r.status === 403) return "locked";
    if (r.status === 413) return "tooLarge";
    if (r.status === 503) {
      const d = await r.json().catch(() => null);
      if (d?.unavailable && isActive(id)) setSyncUnavailable(true);
      return "retry";
    }
    if (r.ok) {
      if (isActive(id)) {
        setSyncUnavailable(false);
        setSyncLink((prev) => (prev === "locked" ? prev : "linked"));
      }
      const d = await r.json().catch(() => null);
      return Array.isArray(d?.conflicts) && d.conflicts.length ? { conflicts: d.conflicts } : "ok";
    }
    // Server/network trouble is worth retrying; a refused request (400/409) would be refused again,
    // and keeping it would block every op queued behind it. (A 413 is handled above: the queue
    // splits the batch instead of losing it.)
    return r.status >= 500 || r.status === 429 ? "retry" : "ok";
  }
  // This tab's queue for the account (see app/syncTabs.ts for how tabs share the work).
  function queueFor(id: string): SyncQueue {
    const existing = queuesRef.current.get(id);
    if (existing) return existing;
    const tabs = tabQueues();
    const queue = new SyncQueue(
      (ops) => sendOps(id, ops),
      (state) => tabs.save(id, state),
      () => {
        if (!isActive(id)) return;
        setSyncLink("locked");
        setSyncVerified(false);
      },
      tabs.load(id),
      (ops) => onConflict(id, ops),
    );
    queuesRef.current.set(id, queue);
    void adoptClosedTabs(id);
    return queue;
  }
  // Takes over what closed tabs of this account left unsent, then pulls so it shows (and a held
  // queue gets its prompt).
  const pullAfterConflictRef = useRef(false);
  async function adoptClosedTabs(id: string) {
    const taken = await tabQueues().adopt(id, (state) => queueFor(id).absorb(state));
    if (taken && isActive(id)) syncFromServerRef.current(id);
  }
  // Conflicted changes are kept for the user to decide on (auto-collected data isn't - the server's
  // copy of it is just as good), and the server's values are pulled to replace them on screen.
  function refreshConflicts(id: string) {
    if (!isActive(id)) return;
    const kept = listConflicts(id);
    setConflicts(kept);
  }
  // Returns whether the user's ops were stored (the queue drops them only then).
  async function onConflict(id: string, ops: SyncOp[]): Promise<boolean> {
    const mine = ops.filter((o) => !o.auto);
    const kept = !mine.length || (await withConflictLock(id, () => keepConflicts(id, mine)));
    if (!isActive(id)) return kept;
    refreshConflicts(id);
    if (pullAfterConflictRef.current) return kept;
    pullAfterConflictRef.current = true;
    queueMicrotask(() => {
      pullAfterConflictRef.current = false;
      syncFromServerRef.current(id);
    });
    return kept;
  }
  // Each op says what this tab believes the entry was (had/prev), so the server can tell an edit
  // of the current value from one made on top of something stale. Achievement results are Steam's
  // data, written unconditionally as before. Several user ops made at once (a manual game spans
  // several maps) form a group the server applies all or nothing.
  function withBases(ops: SyncOp[]): SyncOp[] {
    const maps = currentMaps();
    const seen = new Map<string, { had: boolean; prev?: unknown }>();
    const user = ops.filter((o) => o.map !== "achievementMap");
    const grp = user.length > 1 ? Date.now() * 100 + (groupSeq++ % 100) : undefined;
    return ops.map((o): SyncOp => {
      if (o.map === "achievementMap") return { ...o, auto: true };
      const k = entryKey(o);
      const base =
        seen.get(k) ??
        (o.appid in maps[o.map] ? { had: true, prev: maps[o.map][o.appid] } : { had: false });
      seen.set(k, o.op === "set" ? { had: true, prev: o.value } : { had: false });
      return { ...o, ...base, ...(grp !== undefined ? { grp } : {}) };
    });
  }
  // Applies ops locally (state + localStorage, right away) and queues them for the server.
  // Returns whether they're safely stored for sending (false: storage refused the queue - they
  // still go up from memory, but wouldn't survive the tab closing first).
  function change(ops: SyncOp[]): boolean {
    const id = activeSyncIdRef.current ?? steamId.trim();
    const based = withBases(ops);
    const next = applyOps(currentMaps(), ops);
    for (const map of new Set(ops.map((o) => o.map))) commit(map, next[map]);
    if (!isSteamId64(id)) return true;
    const stored = queueFor(id).enqueue(based);
    // A fresh edit of an entry supersedes a conflicted one still waiting for a decision - once the
    // edit itself is stored, so the user's change always exists in at least one place.
    if (stored && dropConflictEntries(id, based.filter((o) => !o.auto).map(entryKey)))
      refreshConflicts(id);
    return stored;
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
  // background pass never puts back a map from before a pull or another update. Results equal to
  // what's stored make no op, so they cost no write here or on the server.
  // A game Steam answered as private loses what was stored for it, here and on the server.
  function updateAchievements(
    updates: Record<number, AchievementInfo | null>,
    privateIds: number[] = [],
  ) {
    const ops = achievementOps(achievementMapRef.current, updates, privateIds);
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
      // The previous account's queue keeps its unsent ops and goes on sending them; held ones stay
      // saved under that account and are replayed over its server copy when it's opened again.
      setHeldChanges(0);
      setSyncUnavailable(false);
      setSyncVerified(false);
    }
    setActiveId(id);
    // This account's own conflicts - each account's are stored apart.
    refreshConflicts(id);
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
  // Resolves once the pull has landed (or failed) - callers that only want it started ignore it.
  function syncFromServer(id: string): Promise<void> {
    const queue = queueFor(id);
    const mark = queue.mark();
    const token = getSyncToken(id);
    lastPullAtRef.current = Date.now();
    return fetch(`/api/sync?steamid=${encodeURIComponent(id)}`, {
      headers: token ? { "x-sync-token": token } : undefined,
    })
      .then(async (r) => {
        const d = await r.json();
        // Not an empty record: keep everything shown and queued here, and say why it isn't saved.
        if (r.status === 503 && d?.unavailable) {
          if (isActive(id)) setSyncUnavailable(true);
          return null;
        }
        return d;
      })
      .then((d) => {
        if (!d?.configured) return;
        // Switched accounts while this was in flight - it's the previous account's record.
        if (activeSyncIdRef.current !== null && activeSyncIdRef.current !== id) return;
        setSyncUnavailable(false);
        refreshConflicts(id);
        setSyncLink(d.linked === true ? "linked" : d.linked === false ? "locked" : "unclaimed");
        setSyncVerified(d.linked === true && d.verified === true);
        const canWrite = d.linked !== false;
        if (!canWrite) queue.pause();
        let merged = false;
        try {
          merged = localStorage.getItem(mergedKey(id)) === "1";
          localStorage.setItem(mergedKey(id), "1");
        } catch {}
        const local = withoutTombstoned(currentMaps());
        // Achievement results never go up from a local copy: one this device saved long ago may be
        // for a game made private since, and Steam is where they come from anyway (the checks
        // write fresh ones). Only the user's own data is caught up.
        const upload = { ...local, achievementMap: {} };
        if (d.exists === false) {
          if (canWrite) queue.enqueue(allEntriesAsOps(upload));
        } else {
          const server = emptyMaps();
          for (const map of SYNC_MAPS)
            if (d[map] && typeof d[map] === "object") server[map] = d[map];
          const catchUp = !merged && canWrite ? missingEntriesAsOps(upload, server) : [];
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
  // Results another tab of this browser already got from Steam (and queued for the server itself),
  // shown here too without sending them again - see adoptFromChecks.
  function adoptAchievements(set: Record<number, AchievementInfo | null>, remove: number[]) {
    if (!Object.keys(set).length && !remove.length) return;
    const next = { ...achievementMapRef.current, ...set };
    for (const appid of remove) delete next[appid];
    commit("achievementMap", next);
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
  // Conflicted changes: re-applied on top of what the server has now (each change, or each group
  // of changes made together, as a new edit), or dropped.
  // A conflict leaves the store only through change(), i.e. once its re-applied edit is stored
  // in this tab's queue; one whose edit couldn't be stored stays for another try. Runs under the
  // account's conflict lock, so another tab adding a conflict meanwhile waits for it; and only on
  // the conflicts the banner showed, still as they were (another tab may have replaced one).
  async function applyConflicts() {
    const id = activeSyncIdRef.current;
    if (!id) return;
    const shown = conflicts;
    await withConflictLock(id, () => {
      const now = new Map(listConflicts(id).map((c) => [c.key, c.raw]));
      const groups = new Map<string, SyncOp[]>();
      shown
        .filter((c) => now.get(c.key) === c.raw)
        .forEach(({ op }, i) => {
          const k = op.grp !== undefined ? `g${op.grp}` : `o${i}`;
          const plain = { ...op };
          delete plain.had;
          delete plain.prev;
          delete plain.grp;
          delete plain.auto;
          groups.set(k, [...(groups.get(k) ?? []), plain]);
        });
      for (const group of groups.values()) change(group);
    });
    refreshConflicts(id);
  }
  // Drops only the conflicts the banner was showing, and only as they were then: one another tab
  // added or replaced since is new to the user, so it stays.
  async function discardConflicts() {
    const id = activeSyncIdRef.current;
    if (!id) return;
    const shown = conflicts;
    await withConflictLock(id, () => dropUnchanged(shown));
    refreshConflicts(id);
    syncFromServer(id);
  }
  // Adopts another device's sync code for the current account, then re-pulls its record. Changes
  // made here while locked out were never this record's, so neither they nor a catch-up upload of
  // this device's local data get written into it.
  function linkSyncCode(code: string): boolean {
    const id = activeSyncIdRef.current ?? "";
    if (!isSteamId64(id) || !setSyncToken(id, code)) return false;
    queueFor(id).clear();
    setHeldChanges(0);
    try {
      localStorage.setItem(mergedKey(id), "1");
    } catch {}
    setSyncLink("unknown");
    setSyncVerified(false);
    syncFromServer(id);
    return true;
  }

  // Another device (or tab) may have changed things while this tab sat in the background.
  const syncFromServerRef = useRef(syncFromServer);
  const adoptClosedTabsRef = useRef(adoptClosedTabs);
  const refreshConflictsRef = useRef(refreshConflicts);
  useEffect(() => {
    syncFromServerRef.current = syncFromServer;
    adoptClosedTabsRef.current = adoptClosedTabs;
    refreshConflictsRef.current = refreshConflicts;
  });
  useEffect(() => {
    // A tab closed since the last look may have left ops unsent.
    function adoptNow() {
      const id = activeSyncIdRef.current;
      if (id && queuesRef.current.has(id)) void adoptClosedTabsRef.current(id);
    }
    function onVisible() {
      if (document.visibilityState !== "visible") return;
      adoptNow();
      const id = activeSyncIdRef.current;
      if (!id || Date.now() - lastPullAtRef.current < REFOCUS_PULL_MS) return;
      syncFromServerRef.current(id);
    }
    // Another tab added or resolved a conflict: keep this tab's banner in step.
    function onStorage(e: StorageEvent) {
      const id = activeSyncIdRef.current;
      if (id && isConflictKey(e.key)) refreshConflictsRef.current(id);
    }
    // Ops a dropped connection left unsent go up as soon as it's back, not at the next edit/pull.
    function onOnline() {
      for (const queue of queuesRef.current.values()) void queue.flush();
      adoptNow();
    }
    // Restored from the back/forward cache: this page's tab lock may have been let go meanwhile,
    // and its queue taken over by another tab - start over as a new tab instead of sending twice.
    function onPageShow(e: PageTransitionEvent) {
      if (e.persisted && tabQueues().perTab) location.reload();
    }
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") adoptNow();
    }, ADOPT_INTERVAL_MS);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    window.addEventListener("online", onOnline);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("storage", onStorage);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  return {
    syncLink,
    linkSyncCode,
    heldChanges,
    applyHeldChanges,
    discardHeldChanges,
    conflictCount: conflicts.length,
    syncUnavailable,
    syncVerified,
    applyConflicts,
    discardConflicts,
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
    adoptAchievements,
    // The map as of right now (refs are committed inline), for async passes started from a stale
    // render - e.g. a load kicked off right after an account switch or a server pull.
    currentAchievements: () => achievementMapRef.current,
    activeSyncIdRef,
    activeId,
    setActiveId,
  };
}
