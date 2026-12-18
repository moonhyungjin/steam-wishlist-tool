"use client";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Grid, List } from "react-window";
import { COUNTRIES, DEFAULT_COUNTRY, isSupportedCountry } from "./countries";
import {
  type Item,
  type View,
  type Profile,
  type Game,
  type ToolbarPanel,
  type GameSelection,
  type RowPurchase,
} from "./types";
import {
  lowestPriceStatus,
  priceCeilingOptions,
  withinPriceCeiling,
  genreLevelInfo,
  sortItems,
  mergeGamesInto,
  stripRegionPrices,
  countBy,
  computeGenreXp,
  computeGenreBreakdown,
  computeGenreTaste,
  computeRecommendFit,
} from "./gameLogic";
import {
  STAR_VALUES,
  STATUS_LABELS,
  WISHLIST_CACHE_KEY,
  LIBRARY_CACHE_KEY,
  STEAM_ID_STORAGE_KEY,
  COUNTRY_STORAGE_KEY,
  VIEW_STATE_KEY,
  CACHE_VERSION,
  ROW_HEIGHT,
  MOBILE_ROW_HEIGHT,
  CARD_MIN_WIDTH,
  CARD_NARROW_BREAKPOINT,
  sleep,
  CARD_ROW_HEIGHT,
  isSteamId64,
} from "./constants";
import {
  GENRE_LEVELS_ENABLED,
  GENRE_TASTE_ENABLED,
  GENRE_LEVELS_MIN_GAMES,
  GENRE_LEVELS_MIN_HOURS,
  GENRE_FILTER_LIMIT,
  GENRE_ALLOWLIST_IDS,
} from "./genres";
import { useElementSize } from "./hooks";
import { useFilterState } from "./useFilterState";
import { useSyncedData } from "./useSyncedData";
import { usePoll } from "./usePoll";
import { useRoulette } from "./useRoulette";
import { candidatesFrom } from "./roulette";
import { useRefreshStamp } from "./useRefreshStamp";
import { Sidebar } from "./components/Sidebar";
import { Toolbar } from "./components/Toolbar";
import { PollBar } from "./components/PollBar";
import { RouletteBar } from "./components/RouletteBar";
import { RouletteDialog } from "./components/RouletteDialog";
import { PurchaseBar } from "./components/Purchase";
import { PurchaseDialog } from "./components/PurchaseDialog";
import { usePurchase } from "./usePurchase";
import { summarize } from "./purchase";
import { GameRow } from "./components/GameRow";
import { CardCell } from "./components/CardCell";
import { CountryPanel } from "./components/CountryPanel";
import { SyncPanel } from "./components/SyncPanel";
import { SyncBanner } from "./components/SyncBanner";
import {
  STEAM_LINK_MESSAGES,
  confirmSteamSignIn,
  rememberSteamLinkReturn,
  startSteamSignIn,
  takeSteamLinkReturn,
  type SteamLinkResult,
} from "./steamLink";
import { MyPollsPanel } from "./components/MyPollsPanel";
import { ManualAddPanel } from "./components/ManualAddPanel";
import { enrichGames, enrichMetacritic, enrichLowestPrice } from "./enrich";
import {
  ACHIEVEMENT_CHECKS_KEY,
  adoptFromChecks,
  checksAfter,
  loadAchievementChecks,
  planAchievementChecks,
  saveAchievementChecks,
  type AchievementBatch,
  type AchievementChecks,
} from "./achievements";
import {
  answerToBatch,
  runAchievementChecks,
  type AchievementRunStatus,
} from "./achievementRunner";
// How long an achievement pass waits for the first pull of synced data before starting anyway -
// another device's results it brings in don't need asking again, but a slow server mustn't hold
// the checks up for long.
const SYNC_WAIT_MS = 3000;
export default function Wishlist() {
  const [view, setView] = useState<View>("wishlist");
  // Shared across both tabs - one Steam account, viewed two ways.
  const [steamId, setSteamId] = useState("");
  const {
    syncLink,
    linkSyncCode,
    heldChanges,
    applyHeldChanges,
    discardHeldChanges,
    conflictCount,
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
    currentAchievements,
    activeSyncIdRef,
    activeId,
    setActiveId,
  } = useSyncedData(steamId);
  // How the "Steam으로 로그인" round trip that brought the user back here went (see app/steamLink.ts).
  const [steamLinkResult, setSteamLinkResult] = useState<SteamLinkResult | null>(null);
  // Confirms the sync record of the account on screen (the sync panel and banner), not the id box.
  function steamLogin() {
    const id = activeId;
    rememberSteamLinkReturn(id, view);
    return startSteamLogin(id);
  }
  // "Steam으로 로그인" next to the ID field: signs in without naming an account, and on the way
  // back (once the server confirms the sign-in) opens the account Steam confirmed - see
  // app/steamLink.ts. signInNotice is how that went, shown under the account header.
  const [signingIn, setSigningIn] = useState(false);
  const [signInNotice, setSignInNotice] = useState<{ tone: "ok" | "warn"; text: string } | null>(
    null,
  );
  const [signedInId, setSignedInId] = useState<string | null>(null);
  async function steamSignIn() {
    setSignInNotice(null);
    setSigningIn(true);
    const err = await startSteamSignIn(view, rememberMe);
    if (err) {
      setSignInNotice({ tone: "warn", text: err });
      setSigningIn(false);
    }
  }
  // Everything tied to the previous account besides the synced maps (which
  // resetPerAccountStateIfIdChanged clears itself, keeping each account's unsent changes and
  // conflicts under that account): its profile card, both tabs' lists - the one not being loaded
  // would otherwise keep showing the old account - and their caches, so a reload can't bring them
  // back either - and a sign-in notice about the previous account. Whichever way the account
  // changes: an id typed in, or a Steam sign-in (which then shows its own notice).
  function clearForAccountChange(id: string) {
    setAccountEpoch((n) => n + 1);
    setProfile(null);
    setProfileError("");
    setSignInNotice(null);
    setWlItems([]);
    setWlOwnerId("");
    setWlGames({});
    setWlProgress({ done: 0, total: 0 });
    setWlFetchedOnce(false);
    setWlLoading(false);
    setWlError("");
    setLibItems([]);
    setLibGames({});
    setLibProgress({ done: 0, total: 0 });
    setLibFetchedOnce(false);
    setLibLoading(false);
    setLibError("");
    setUnresolvedGames(new Set());
    setCheckingAchievements(new Set());
    setQueuedAchievements(new Set());
    setAchievementChecks({});
    setAchievementRun(null);
    includeUnplayedRef.current = false;
    for (const key of [WISHLIST_CACHE_KEY, LIBRARY_CACHE_KEY, ACHIEVEMENT_CHECKS_KEY])
      try {
        if (JSON.parse(localStorage.getItem(key) ?? "null")?.steamId !== id)
          localStorage.removeItem(key);
      } catch {}
  }
  // Bumped on every real account switch (not while an id is being typed): poll and 룰렛 state
  // from the previous account is dropped when it changes.
  const [accountEpoch, setAccountEpoch] = useState(0);
  const resetForAccount = (id: string) =>
    resetPerAccountStateIfIdChanged(id, () => clearForAccountChange(id));
  const [profile, setProfile] = useState<Profile | null>(null);
  const [profileError, setProfileError] = useState("");
  const [profileLoading, setProfileLoading] = useState(false);
  const [rememberMe, setRememberMe] = useState(true);
  // Reopens the credential form after data's already loaded for this tab (it auto-hides on
  // success) so the user can switch accounts or re-enter a key without a dedicated logout step.
  const [editingCreds, setEditingCreds] = useState(false);
  function openCredsForm() {
    // "이 정보 저장" being off at the last fetch means the id was a one-time thing, not something
    // to keep showing back - clear the field so reopening the form to switch accounts starts blank
    // instead of silently re-offering the id that was just told not to be remembered.
    if (!rememberMe) setSteamId("");
    setEditingCreds(true);
  }

  const [wlItems, setWlItems] = useState<Item[]>([]);
  // The account whose wishlist wlItems is - not the id box, which can hold a half-typed other id.
  // 구매 후보 is kept under this one.
  const [wlOwnerId, setWlOwnerId] = useState("");
  const [wlGames, setWlGames] = useState<Record<number, Game>>({});
  const [wlLoading, setWlLoading] = useState(false);
  const [wlProgress, setWlProgress] = useState({ done: 0, total: 0 });
  const [wlError, setWlError] = useState("");
  // Distinguishes "never fetched" from "fetched, got zero back" - the latter almost always means
  // the target account's wishlist/library visibility is private, since Steam returns an empty
  // result rather than an explicit permission error either way.
  const [wlFetchedOnce, setWlFetchedOnce] = useState(false);

  const [libItems, setLibItems] = useState<Item[]>([]);
  const [libGames, setLibGames] = useState<Record<number, Game>>({});
  const [libLoading, setLibLoading] = useState(false);
  const [libProgress, setLibProgress] = useState({ done: 0, total: 0 });
  const [libError, setLibError] = useState("");
  const [libFetchedOnce, setLibFetchedOnce] = useState(false);
  // Games Steam was asked about and had no details for (delisted, tools, ...), so their rows say
  // so instead of "loading" for good.
  const [unresolvedGames, setUnresolvedGames] = useState<Set<number>>(() => new Set());
  function noteUnresolved(list: Item[], loaded: Record<number, Game>) {
    setUnresolvedGames((prev) => {
      const next = new Set(prev);
      for (const { appid } of list) {
        if (loaded[appid]) next.delete(appid);
        else next.add(appid);
      }
      return next;
    });
  }

  const [moreActionsOpen, setMoreActionsOpen] = useState(false);
  // One panel at a time: opening another replaces it, and picking the open one again from the menu
  // closes it - several stacked panels left no room for the list on a phone.
  const [openPanel, setOpenPanel] = useState<ToolbarPanel | null>(null);
  function togglePanel(panel: ToolbarPanel) {
    setOpenPanel((cur) => (cur === panel ? null : panel));
  }
  // Steam store region. The ref mirrors the state so loaders that run right after a change (in the
  // same handler, before the next render) and async continuations still read the current value.
  const [country, setCountry] = useState<string>(DEFAULT_COUNTRY);
  const countryRef = useRef<string>(DEFAULT_COUNTRY);
  function changeCountry(code: string) {
    if (!isSupportedCountry(code) || code === countryRef.current) return;
    countryRef.current = code;
    setCountry(code);
    try {
      localStorage.setItem(COUNTRY_STORAGE_KEY, code);
      // The cached wishlist holds old-region price strings - drop it so a reload can't resurrect
      // them (the hydration check would reject it by its country stamp anyway; this just avoids
      // keeping dead data around).
      localStorage.removeItem(WISHLIST_CACHE_KEY);
    } catch {}
    // Every price field is in the OLD region's currency. Keeping them until the reload replaces
    // them isn't enough: a chunk that fails or a game the new region doesn't sell would keep the
    // old currency, and the next cache write would stamp it with the new region. The library
    // shows no prices, but a poll made from it copies the price text, so it's blanked too.
    const stripped = stripRegionPrices(wlGames);
    setWlGames(stripped);
    const strippedLib = stripRegionPrices(libGames);
    setLibGames(strippedLib);
    setOpenPanel(null);
    // Restarting a load also retires one still running under the old region, so its late
    // old-currency results can't land in the list or its cache. A finished library load isn't
    // restarted: the library shows no prices, and its next load fetches the new region's.
    if (wlItems.length > 0 || wlLoading) loadWishlistWith(stripped);
    if (libLoading) loadLibraryWith(strippedLib);
  }
  const moreActionsWrapRef = useRef<HTMLDivElement>(null);
  // Plain controlled dropdown instead of the native popover API used elsewhere (statusPopover/
  // starPopover) - the native one renders in the top layer with no anchoring, so it centers
  // itself on screen instead of appearing right under its trigger button, which read as an
  // unrelated modal rather than a "more actions" menu for this specific button.
  useEffect(() => {
    if (!moreActionsOpen) return;
    function handlePointerDown(e: PointerEvent) {
      if (!moreActionsWrapRef.current?.contains(e.target as Node)) setMoreActionsOpen(false);
    }
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") setMoreActionsOpen(false);
    }
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [moreActionsOpen]);
  // A library refresh only ever touches libItems/libGames (the Steam-fetched half), so merging
  // manual entries in here - rather than mixing them into libItems itself - means they survive
  // every "라이브러리 가져오기" click instead of being wiped by it.
  // Manual entries (library:manualGames etc.) aren't scoped to any particular steamId - they're
  // one global browser-wide list, unlike everything else here which is keyed by whichever account
  // is actually active. Gating on the Steam-sourced library actually having data (or having been
  // fetched at least once, even to zero) - rather than just steamId being non-empty - matters now
  // that identity is shared with the wishlist tab: typing/loading a wishlist id alone would
  // otherwise make manual entries appear on the library tab before it's ever been loaded, looking
  // like "게임 3개" when it's actually "no library yet, plus 3 manually-added games".
  const hasLibIdentity = libItems.length > 0 || libFetchedOnce;
  const combinedLibItems: Item[] = useMemo(
    () => [
      ...libItems,
      ...(hasLibIdentity
        ? Object.keys(manualPlatform).map((id) => ({
            appid: Number(id),
            playtimeMinutes: manualPlaytime[Number(id)],
          }))
        : []),
    ],
    [libItems, manualPlatform, manualPlaytime, hasLibIdentity],
  );
  const combinedLibGames = useMemo(
    () => ({ ...libGames, ...(hasLibIdentity ? manualGames : {}) }),
    [libGames, manualGames, hasLibIdentity],
  );

  const items = view === "wishlist" ? wlItems : combinedLibItems;
  const games = view === "wishlist" ? wlGames : combinedLibGames;
  const {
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
  } = usePoll(view, games, activeId, accountEpoch);
  const roulette = useRoulette(view, games, accountEpoch);
  const { roulettePicking, roulettePicked } = roulette;
  // The list's pick checkboxes belong to whichever pick mode is on - never both at once (the
  // toolbar disables each while the other is on). Picks themselves stay in each feature's hook.
  const rouletteTogglePick = roulette.togglePick;
  const selection = useMemo<GameSelection | null>(
    () =>
      roulettePicking
        ? { mode: "roulette", selected: roulettePicked, toggle: rouletteTogglePick, title: "룰렛 후보로 추가" }
        : pollActiveForView
          ? { mode: "poll", selected: pollSelected, toggle: togglePollSelect, title: "투표 후보로 추가" }
          : null,
    [roulettePicking, roulettePicked, rouletteTogglePick, pollActiveForView, pollSelected, togglePollSelect],
  );
  const loading = view === "wishlist" ? wlLoading : libLoading;
  const progress = view === "wishlist" ? wlProgress : libProgress;
  const error = view === "wishlist" ? wlError : libError;
  const fetchedOnce = view === "wishlist" ? wlFetchedOnce : libFetchedOnce;
  const dataLoadedForView = view === "wishlist" ? wlItems.length > 0 : libItems.length > 0;
  const formVisible = editingCreds || !dataLoadedForView;

  function switchView(next: View) {
    setView(next);
    setSortKey(null);
    // 게임 추가 and 기기 동기화 only exist on the library tab - close them rather than leave a hidden
    // panel that pops back up later (게임 추가's form would be reset by then anyway).
    if (next !== "library") setOpenPanel((p) => (p === "manual" || p === "sync" ? null : p));
  }
  // Starting a poll closes whatever panel is open - games are picked in the list, which needs the
  // room. Opening a panel during a poll leaves the poll alone, since ending it drops the picks.
  function togglePollFromMenu(kind: "buy" | "play") {
    if (!pollActiveForView) setOpenPanel(null);
    togglePollMode(kind);
  }
  const { markRefreshed, statusFor } = useRefreshStamp();
  const filters = useFilterState();
  const {
    sortKey,
    setSortKey,
    nameQuery,
    minDiscount,
    maxPrice,
    excludeEarlyAccess,
    excludeComingSoon,
    excludeNotLowest,
    koreanFilter,
    excludeDemo,
    excludeFree,
    isMobile,
    genreFilter,
    statusFilter,
    ratingFilter,
    starFilter,
    platformFilter,
  } = filters;
  // This tab's view and filters, kept across a reload (pull-to-refresh on a phone reloads the
  // page). sessionStorage: per tab and gone with it, so a new tab still opens on the defaults.
  const viewStateReady = useRef(false);
  const filterSnapshot = JSON.stringify(filters.snapshot);
  useEffect(() => {
    if (!viewStateReady.current) return;
    try {
      sessionStorage.setItem(
        VIEW_STATE_KEY,
        JSON.stringify({ view, filters: JSON.parse(filterSnapshot) }),
      );
    } catch {}
  }, [view, filterSnapshot]);

  const statusCounts = useMemo(
    () =>
      countBy(
        combinedLibItems,
        ["playing", "completed", "incomplete", "dropped", "excluded", "none"],
        statusMap,
      ),
    [combinedLibItems, statusMap],
  );
  const ratingCounts = useMemo(
    () => countBy(combinedLibItems, ["like", "dislike", "none"], ratingMap),
    [combinedLibItems, ratingMap],
  );
  const starCounts = useMemo(
    () => countBy(combinedLibItems, [...STAR_VALUES, "none"], starMap),
    [combinedLibItems, starMap],
  );
  const platformCounts = useMemo(
    () => countBy(combinedLibItems, ["steam", "epic", "stove", "other"], manualPlatform, "steam"),
    [combinedLibItems, manualPlatform],
  );
  const koreanCounts = useMemo(() => {
    const counts = { supported: 0, unsupported: 0 };
    for (const item of wlItems) {
      if (wlGames[item.appid]?.koreanSupported) counts.supported++;
      else counts.unsupported++;
    }
    return counts;
  }, [wlItems, wlGames]);
  // Steam's own store filter groups discounts into these same tiers (any/50%+/75%+) - each count
  // is "how many wishlist items clear this threshold", not an exclusive bucket, since minDiscount
  // is a minimum, not a range.
  const discountTierCounts = useMemo(() => {
    const counts = { any: 0, p50: 0, p75: 0 };
    for (const item of wlItems) {
      const pct = wlGames[item.appid]?.discountPercent ?? 0;
      if (pct > 0) counts.any++;
      if (pct >= 50) counts.p50++;
      if (pct >= 75) counts.p75++;
    }
    return counts;
  }, [wlItems, wlGames]);
  // Cumulative like discountTierCounts: a game under 1만원 also counts toward 3만원 and 5만원.
  const currency = COUNTRIES.find((c) => c.code === country)?.currency ?? "KRW";
  // 구매 후보: kept per wishlist owner, in memory only when "이 정보 저장" is off.
  const purchaseState = usePurchase(wlOwnerId, rememberMe, country, currency);
  const { purchase, inPurchase, purchaseBudget, purchaseUnsaved } = purchaseState;
  const [purchaseOpen, setPurchaseOpen] = useState(false);
  const purchaseEnabled = !!wlOwnerId;
  // Only a settled, loaded wishlist can say a candidate left it (an account switch or a reload
  // empties or reshuffles the list for a moment).
  const purchaseWishlist = useMemo(
    () =>
      wlOwnerId && !wlLoading && wlItems.length ? new Set(wlItems.map((i) => i.appid)) : null,
    [wlOwnerId, wlLoading, wlItems],
  );
  const purchaseSummary = useMemo(
    () => summarize(purchase, wlGames, purchaseWishlist),
    [purchase, wlGames, purchaseWishlist],
  );
  // What a wishlist row/card needs of 구매 후보.
  const togglePurchaseFor = purchaseState.togglePurchase;
  const rowPurchase = useMemo<RowPurchase | null>(
    () =>
      view === "wishlist" && purchaseEnabled
        ? { added: inPurchase, toggle: (appid) => togglePurchaseFor(appid, wlGames[appid]) }
        : null,
    [view, purchaseEnabled, inPurchase, togglePurchaseFor, wlGames],
  );
  const priceCeilingCounts = useMemo(
    () =>
      priceCeilingOptions(currency).map((o) => ({
        ...o,
        count: wlItems.filter((item) => withinPriceCeiling(wlGames[item.appid], o.id, currency))
          .length,
      })),
    [wlItems, wlGames, currency],
  );
  // Achievements are checked by a background pass over the library (app/achievementRunner.ts):
  // the games being asked right now, the rest of what's due, this device's record of past checks
  // (for rows Steam answered private or that failed) and the pass's progress, for the toolbar.
  const [checkingAchievements, setCheckingAchievements] = useState<Set<number>>(() => new Set());
  const [queuedAchievements, setQueuedAchievements] = useState<Set<number>>(() => new Set());
  const [achievementChecks, setAchievementChecks] = useState<AchievementChecks>({});
  const [achievementRun, setAchievementRun] = useState<AchievementRunStatus | null>(null);
  // "미확인 업적 불러오기": never-played games join the pass too, until the account changes.
  const includeUnplayedRef = useRef(false);
  // The pass reads these between requests, long after the render that started it.
  const libItemsRef = useRef(libItems);
  const libGamesRef = useRef(libGames);
  const visibleLibRef = useRef<Set<number>>(new Set());
  useEffect(() => {
    libItemsRef.current = libItems;
    libGamesRef.current = libGames;
  });
  function recordAchievementBatch(id: string, batch: AchievementBatch) {
    // The account whose maps are on screen - not the id field, which may hold an unloaded edit.
    if (activeSyncIdRef.current !== id) return;
    const items = new Map(libItemsRef.current.map((x) => [x.appid, x]));
    const next = checksAfter(loadAchievementChecks(id), batch, items, Date.now());
    saveAchievementChecks(id, next);
    setAchievementChecks(next);
    const updates = { ...batch.ok, ...Object.fromEntries(batch.none.map((a) => [a, null])) };
    updateAchievements(updates, batch.private);
  }
  function planAchievements(id: string, attempted: Set<number>): number[] {
    const categories = Object.fromEntries(
      Object.entries(libGamesRef.current).map(([a, g]) => [a, g.achievementsCategory]),
    );
    const targets = planAchievementChecks({
      steamId: id,
      items: libItemsRef.current,
      map: currentAchievements(),
      checks: loadAchievementChecks(id),
      categories,
      visible: visibleLibRef.current,
      now: Date.now(),
      includeUnplayed: includeUnplayedRef.current,
    }).filter((a) => !attempted.has(a));
    setQueuedAchievements(new Set(targets));
    return targets;
  }
  // Shows what another tab of this browser already found (see adoptFromChecks).
  function adoptOtherTabsAchievements(id: string) {
    if (activeSyncIdRef.current !== id) return;
    const checks = loadAchievementChecks(id);
    setAchievementChecks(checks);
    const { set, remove } = adoptFromChecks(currentAchievements(), checks, Date.now());
    adoptAchievements(set, remove);
  }
  // Starts a pass over what's due for this account's library - or, if one is already running
  // (here or in another tab), queues behind it and then finds only what's still left.
  function startAchievementChecks(id: string, live: () => boolean) {
    adoptOtherTabsAchievements(id);
    void runAchievementChecks({
      steamId: id,
      live,
      plan: (attempted) => (live() ? planAchievements(id, attempted) : []),
      record: (batch) => {
        if (live()) recordAchievementBatch(id, batch);
      },
      onStatus: (status) => {
        if (!live()) return;
        setAchievementRun(status);
        if (!status) setQueuedAchievements(new Set());
      },
      onChecking: (appids) => {
        if (live()) setCheckingAchievements(new Set(appids));
      },
    }).catch(() => {});
  }
  // "미확인 업적 불러오기" in the ⋯ menu.
  function checkAllUncheckedAchievements() {
    const id = activeSyncIdRef.current;
    if (!id || !libItems.length) return;
    includeUnplayedRef.current = true;
    startAchievementChecks(id, libraryLive(id));
  }
  // A row's own retry (one that failed): that game alone, right away, outside the pass.
  async function checkOneAchievement(appid: number) {
    const id = activeSyncIdRef.current;
    if (checkingAchievements.has(appid) || !id) return;
    setCheckingAchievements((prev) => new Set(prev).add(appid));
    try {
      const r = await fetch(`/api/achievements?steamid=${encodeURIComponent(id)}&appids=${appid}`);
      const d = r.ok ? await r.json() : null;
      recordAchievementBatch(
        id,
        d ? answerToBatch([appid], d) : { ok: {}, none: [], private: [], failed: [appid] },
      );
    } catch {
      recordAchievementBatch(id, { ok: {}, none: [], private: [], failed: [appid] });
    } finally {
      setCheckingAchievements((prev) => {
        const next = new Set(prev);
        next.delete(appid);
        return next;
      });
    }
  }
  // Counts are over games actually in the active list, so the filter list reflects what's really
  // there rather than every tag Steam knows about.
  const genreCounts = useMemo(() => {
    const counts: Record<number, number> = {};
    const nameById: Record<number, string> = {};
    for (const item of items) {
      const g = games[item.appid];
      (g?.genreIds ?? []).forEach((id, i) => {
        if (!GENRE_ALLOWLIST_IDS.has(id)) return;
        nameById[id] = g.genres[i];
        counts[id] = (counts[id] ?? 0) + 1;
      });
    }
    return Object.entries(counts)
      .map(([id, count]) => ({ id: Number(id), name: nameById[Number(id)], count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, GENRE_FILTER_LIMIT);
  }, [items, games]);
  // Uses GENRE_LEVEL_ALLOWLIST_IDS, not the filter's broader GENRE_ALLOWLIST_IDS - see the comment
  // on that constant. Manual entries have no playtimeMinutes (never actually tracked by Steam), and
  // '제외' (excluded) games don't count either - both silently contribute nothing, so only real
  // owned-and-played, non-excluded games level up a genre.
  const genreXp = useMemo(
    () => computeGenreXp(combinedLibItems, combinedLibGames, statusMap),
    [combinedLibItems, combinedLibGames, statusMap],
  );
  const genreBreakdown = useMemo(
    () => computeGenreBreakdown(combinedLibItems, combinedLibGames, statusMap),
    [combinedLibItems, combinedLibGames, statusMap],
  );
  const genreLevels = useMemo(
    () =>
      Object.entries(genreXp.xp)
        .map(([id, hours]) => ({
          genreId: Number(id),
          genre: genreXp.nameById[Number(id)],
          hours,
          ...genreLevelInfo(hours),
        }))
        .sort((a, b) => b.hours - a.hours),
    [genreXp],
  );
  // Genre levels are always computed from the library, regardless of which tab is open - so show
  // them on the wishlist tab too (both tabs share one identity now, so it's always the same
  // account's library).
  const showGenreLevels =
    GENRE_LEVELS_ENABLED &&
    genreLevels.length > 0 &&
    genreXp.gameCount >= GENRE_LEVELS_MIN_GAMES &&
    genreXp.totalHours >= GENRE_LEVELS_MIN_HOURS;
  // Fine-grained GENRE_ALLOWLIST, not the coarse GENRE_LEVEL_ALLOWLIST - subgenre distinctions
  // like JRPG vs CRPG vs 액션 RPG matter here, unlike for the level badge where they'd just dilute
  // one bucket. A genre only surfaces once it's crossed TASTE_MIN_GAMES games, so a couple of
  // flukes (one dropped game, one over-generous 5-star) can't swing a tiny-sample average.
  // Empty while GENRE_TASTE_ENABLED is off, which hides every taste surface downstream at once.
  const genreTaste = useMemo(
    () =>
      GENRE_TASTE_ENABLED
        ? computeGenreTaste(
            combinedLibItems,
            combinedLibGames,
            statusMap,
            ratingMap,
            starMap,
            achievementMap,
          )
        : [],
    [combinedLibItems, combinedLibGames, statusMap, ratingMap, starMap, achievementMap],
  );
  // Keyed by genreId for O(1) lookup from recommendScore, rather than re-scanning the array per
  // wishlist game on every sort comparison.
  const genreTasteMap = useMemo(() => {
    const map: Record<number, { affinity: number; games: number }> = {};
    for (const { genreId, affinity, games } of genreTaste) map[genreId] = { affinity, games };
    return map;
  }, [genreTaste]);
  // Wishlist-wide (not just what's currently filtered/visible), so a game shows the same label
  // regardless of which filters happen to be active - see computeRecommendFit.
  const recommendFit = useMemo(
    () => (GENRE_TASTE_ENABLED ? computeRecommendFit(wlItems, wlGames, genreTasteMap) : {}),
    [wlItems, wlGames, genreTasteMap],
  );
  const [genreTab, setGenreTab] = useState<"level" | "taste">("level");
  const filteredItems = useMemo(() => {
    const q = nameQuery.trim().toLowerCase();
    return items.filter((item) => {
      const g = games[item.appid];
      if (q && !(g?.name ?? "").toLowerCase().includes(q)) return false;
      if (pollActiveForView && pollShowSelectedOnly && !pollSelected.has(item.appid)) return false;
      if (view === "wishlist" && minDiscount > 0 && !(g && g.discountPercent >= minDiscount))
        return false;
      if (view === "wishlist" && maxPrice && !withinPriceCeiling(g, maxPrice, currency))
        return false;
      if (view === "wishlist" && excludeEarlyAccess && g?.earlyAccess) return false;
      if (view === "wishlist" && excludeComingSoon && g?.comingSoon) return false;
      if (view === "wishlist" && excludeNotLowest && lowestPriceStatus(g) === "not-at-low")
        return false;
      if (view === "wishlist" && koreanFilter) {
        const k = g?.koreanSupported ? "supported" : "unsupported";
        if (koreanFilter !== k) return false;
      }
      if (view === "library" && excludeDemo && g?.isDemo) return false;
      if (view === "library" && excludeFree && g?.isFree) return false;
      if (genreFilter.length && !genreFilter.some((id) => (g?.genreIds ?? []).includes(id)))
        return false;
      if (view === "library") {
        const s = statusMap[item.appid] ?? "none";
        // '제외' hides by default regardless of other filters - it's an opt-in view, not just
        // one more option in the whitelist below (which only kicks in once something's checked).
        if (s === "excluded" && !statusFilter.includes("excluded")) return false;
        if (statusFilter.length && !statusFilter.includes(s)) return false;
      }
      if (view === "library" && ratingFilter.length) {
        const r = ratingMap[item.appid] ?? "none";
        if (!ratingFilter.includes(r)) return false;
      }
      if (view === "library" && starFilter.length) {
        const s = starMap[item.appid] ?? "none";
        if (!starFilter.includes(s)) return false;
      }
      if (view === "library" && platformFilter.length) {
        const p = manualPlatform[item.appid] ?? "steam";
        if (!platformFilter.includes(p)) return false;
      }
      return true;
    });
  }, [
    items,
    games,
    nameQuery,
    pollActiveForView,
    pollShowSelectedOnly,
    pollSelected,
    minDiscount,
    maxPrice,
    currency,
    excludeEarlyAccess,
    excludeComingSoon,
    excludeNotLowest,
    koreanFilter,
    excludeDemo,
    excludeFree,
    genreFilter,
    view,
    statusFilter,
    statusMap,
    ratingFilter,
    ratingMap,
    starFilter,
    starMap,
    platformFilter,
    manualPlatform,
  ]);
  useEffect(() => {
    visibleLibRef.current =
      view === "library" ? new Set(filteredItems.map((x) => x.appid)) : new Set();
  }, [view, filteredItems]);
  // Another tab's results show here as they come (it sends them to the server itself), and a pass
  // that gave up while offline starts again when the connection is back.
  const adoptRef = useRef(adoptOtherTabsAchievements);
  const resumeRef = useRef((id: string) => startAchievementChecks(id, libraryLive(id)));
  useEffect(() => {
    adoptRef.current = adoptOtherTabsAchievements;
    resumeRef.current = (id: string) => startAchievementChecks(id, libraryLive(id));
  });
  useEffect(() => {
    function onStorage(e: StorageEvent) {
      const id = activeSyncIdRef.current;
      if (id && e.key === ACHIEVEMENT_CHECKS_KEY) adoptRef.current(id);
    }
    function onOnline() {
      const id = activeSyncIdRef.current;
      if (id && libItemsRef.current.length) resumeRef.current(id);
    }
    window.addEventListener("storage", onStorage);
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("online", onOnline);
    };
  }, [activeSyncIdRef]);
  const sortedItems = useMemo(
    () => sortItems(filteredItems, games, sortKey, achievementMap, genreTasteMap),
    [filteredItems, games, sortKey, achievementMap, genreTasteMap],
  );
  // Drives the mobile filter button's active state - the drawer hides the checkboxes themselves,
  // so this is the only visible sign a filter (or sort, which lives in the same drawer) is
  // narrowing/reordering the list.
  const hasActiveFilter =
    genreFilter.length > 0 ||
    sortKey !== null ||
    (view === "wishlist"
      ? minDiscount > 0 ||
        maxPrice !== null ||
        excludeEarlyAccess ||
        excludeComingSoon ||
        excludeNotLowest ||
        koreanFilter !== null
      : excludeDemo ||
        excludeFree ||
        statusFilter.length > 0 ||
        ratingFilter.length > 0 ||
        starFilter.length > 0 ||
        platformFilter.length > 0);
  // The 룰렛's "지금 목록": what the list shows now, each game once (frozen at the first spin).
  const rouletteListCandidates = useMemo(() => candidatesFrom(sortedItems), [sortedItems]);
  function rouletteDetail(appid: number): string {
    const g = games[appid];
    if (view === "wishlist") {
      if (!g) return "";
      return [g.price, g.discountPercent > 0 ? `-${g.discountPercent}%` : ""]
        .filter(Boolean)
        .join(" · ");
    }
    const item = items.find((i) => i.appid === appid);
    const minutes = item?.playtimeMinutes ?? 0;
    const status = statusMap[appid];
    return [
      minutes > 0 ? `${Math.round(minutes / 6) / 10}시간 플레이` : "아직 안 해본 게임",
      status ? STATUS_LABELS[status] : "",
    ]
      .filter(Boolean)
      .join(" · ");
  }
  const [listWrapRef, listSize] = useElementSize();
  const [layoutMode, setLayoutMode] = useState<"list" | "card">("list");
  // Set within the mount-hydration effect below when a remembered account exists but the current
  // view's item cache got invalidated by a CACHE_VERSION bump (see that constant's comment) -
  // without this, a returning user with a remembered id would land on an unexpectedly empty
  // list and have to notice and click 가져오기/새로고침 themselves. loadWishlist/loadLibrary read
  // the `steamId` state directly, which is still "" inside that same effect (its setSteamId call
  // hasn't committed yet) - so the actual fetch happens in a separate effect below instead, once
  // steamId has actually flushed to a real value.
  const [needsAutoLoad, setNeedsAutoLoad] = useState(false);
  // One-time hydration from localStorage on mount; SSR has no localStorage, so this must run in an
  // effect. Uses useLayoutEffect (not useEffect) so it commits before the browser paints - closes
  // the tiny window where a value typed immediately on load could get stomped by this hydration.
  /* eslint-disable react-hooks/set-state-in-effect */
  useLayoutEffect(() => {
    try {
      // Back from Steam's sign-in page: reopen the account and tab it was started from.
      const linkReturn = takeSteamLinkReturn();
      const signIn = linkReturn?.signIn;
      if (signIn) {
        setView(signIn.view);
        setRememberMe(signIn.remember);
        const sid = signIn.sid;
        if (sid) {
          setSignInNotice({ tone: "ok", text: "Steam 로그인을 확인하고 있어요…" });
          void confirmSteamSignIn(sid, signIn.token).then((ok) =>
            ok
              ? setSignedInId(sid)
              : setSignInNotice({ tone: "warn", text: STEAM_LINK_MESSAGES.fail }),
          );
        } else setSignInNotice({ tone: "warn", text: STEAM_LINK_MESSAGES[linkReturn.result] });
      } else if (linkReturn) {
        setSteamLinkResult(linkReturn.result);
        if (linkReturn.view) setView(linkReturn.view);
      }
      let savedViewState: { view?: unknown; filters?: unknown } | null = null;
      try {
        savedViewState = JSON.parse(sessionStorage.getItem(VIEW_STATE_KEY) ?? "null");
      } catch {}
      const savedView =
        savedViewState?.view === "library" || savedViewState?.view === "wishlist"
          ? savedViewState.view
          : null;
      if (savedView && !signIn && !linkReturn?.view) setView(savedView);
      filters.restore(savedViewState?.filters);
      viewStateReady.current = true;
      const startView = signIn?.view ?? linkReturn?.view ?? savedView ?? view;
      const savedId = localStorage.getItem(STEAM_ID_STORAGE_KEY);
      if (savedId) setSteamId(savedId);
      const savedCountryRaw = localStorage.getItem(COUNTRY_STORAGE_KEY);
      const savedCountry = isSupportedCountry(savedCountryRaw) ? savedCountryRaw : DEFAULT_COUNTRY;
      countryRef.current = savedCountry;
      if (savedCountry !== DEFAULT_COUNTRY) setCountry(savedCountry);
      const wl = JSON.parse(localStorage.getItem(WISHLIST_CACHE_KEY) ?? "null");
      const lib = JSON.parse(localStorage.getItem(LIBRARY_CACHE_KEY) ?? "null");
      if (!savedId && wl?.steamId) setSteamId(wl.steamId);
      // The account this page opens on; a cache of any other account isn't shown under it (left
      // from before an account switch cleared such caches).
      const restoredId = linkReturn?.steamId || savedId || wl?.steamId || lib?.steamId;
      // A cache written before regions existed has no `country` and was necessarily KR. Prices in
      // it are only usable for the same region. The library cache is kept across a region change
      // (its names, images and playtime don't depend on it) with its prices blanked instead.
      const wlCacheValid =
        wl?.version === CACHE_VERSION &&
        Array.isArray(wl?.items) &&
        wl?.steamId === restoredId &&
        (wl?.country ?? DEFAULT_COUNTRY) === savedCountry;
      if (wlCacheValid) {
        setWlItems(wl.items);
        setWlOwnerId(wl.steamId);
        setWlGames(wl.games ?? {});
        resumeMissingGames("wishlist", wl.steamId, wl.items, wl.games ?? {});
      }
      if (!savedId && !wl?.steamId && lib?.steamId) setSteamId(lib.steamId);
      const libCacheValid =
        lib?.version === CACHE_VERSION && Array.isArray(lib?.items) && lib?.steamId === restoredId;
      if (libCacheValid) {
        setLibItems(lib.items);
        const libGamesCached: Record<number, Game> = lib.games
          ? (lib.country ?? DEFAULT_COUNTRY) === savedCountry
            ? lib.games
            : stripRegionPrices(lib.games)
          : {};
        setLibGames(libGamesCached);
        resumeMissingGames("library", lib.steamId, lib.items, libGamesCached);
      }
      hydrateFromStorage();
      // Item/game caches are already restored above; only the profile still needs a fresh fetch to
      // show the profile card again. Falls back to the server's own STEAM_API_KEY env var, no
      // client key involved.
      if (linkReturn?.steamId) setSteamId(linkReturn.steamId);
      // Has a remembered account, but the item cache for whichever view is currently showing
      // ("wishlist" at a first mount, unless returning from a Steam sign-in started on the library tab) wasn't restored above - without an explicit
      // reload, this account would just look empty instead of actually loading their data.
      if (restoredId && !(startView === "wishlist" ? wlCacheValid : libCacheValid)) {
        setNeedsAutoLoad(true);
      }
      // Marks these seven maps as already belonging to this id, so if the very first explicit
      // load this session is a *different* id (switched accounts without ever fetching the
      // restored one first), resetPerAccountStateIfIdChanged still recognizes it as a change
      // instead of treating the cached account's leftover data as unowned.
      if (restoredId) setActiveId(restoredId);
      if (restoredId) {
        fetchProfile(restoredId, () => activeSyncIdRef.current === restoredId, false);
        // Pulls in whatever another device already synced, on top of the localStorage restore
        // above - lets status/rating/achievements show up here without re-fetching the library.
        const pulled = syncFromServer(restoredId);
        // A restored library picks up its achievement checks where the last visit left them.
        if (libCacheValid) {
          const live = libraryLive(restoredId);
          void Promise.race([pulled, sleep(SYNC_WAIT_MS)]).then(() => {
            if (live()) startAchievementChecks(restoredId, live);
          });
        }
      }
    } catch {}
    // Intentionally mount-only (see comment above the effect) - syncFromServer itself is
    // recreated every render, but the maps it merges into come from refs (see their comment)
    // rather than this closure, so it's safe for only the version captured here, at mount, to
    // ever run.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  /* eslint-enable react-hooks/set-state-in-effect */
  // Back from a sign-in that named no account, and the server confirmed it: open that account the
  // way typing its id and pressing 가져오기 would (the per-account reset, the profile, the list and,
  // on the library tab, the synced data), with the same reset as typing another id. Signing in as
  // the account already open only refreshes its sync state, unless its list still has to be loaded.
  useEffect(() => {
    if (!signedInId) return;
    const id = signedInId;
    const prev = activeSyncIdRef.current;
    /* eslint-disable react-hooks/set-state-in-effect */
    setSignedInId(null);
    setSigningIn(false);
    resetForAccount(id);
    setSteamId(id);
    setEditingCreds(false);
    if (prev === id && dataLoadedForView) syncFromServer(id);
    else setNeedsAutoLoad(true);
    setSignInNotice({
      tone: "ok",
      text:
        prev && prev !== id
          ? `Steam 로그인으로 확인한 계정(${id})으로 바꿨어요.`
          : "Steam 로그인을 확인했어요. 바꾼 내용이 이 계정의 기록에 저장돼요.",
    });
    /* eslint-enable react-hooks/set-state-in-effect */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signedInId]);
  // Fires the actual reload the mount effect above flagged as needed (steamId is still "" inside
  // that effect itself, since its own setSteamId call hasn't committed yet - this runs on the
  // render after, once steamId has a real value to load with). One-shot: clears the flag
  // immediately so this never fires again outside of that specific post-cache-invalidation case.
  useEffect(() => {
    if (!needsAutoLoad || !steamId) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setNeedsAutoLoad(false);
    if (view === "wishlist") loadWishlist();
    else loadLibrary();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsAutoLoad, steamId]);
  function persistTo(
    cacheKey: string,
    steamIdValue: string,
    itemsValue: Item[],
    gamesValue: Record<number, Game>,
  ) {
    // Unchecking "이 정보 저장" removes STEAM_ID_STORAGE_KEY (see loadWishlist/loadLibrary), but
    // this cache blob was a second, unguarded way for both the id and the actual list contents to
    // survive a reload regardless - the mount hydration effect reads it unconditionally, silently
    // undoing the opt-out (you'd see your library again next time with a blank id field, which
    // defeats the point). Skip writing it at all when not remembering, rather than trying to
    // persist a partially-scrubbed version - "don't remember me" should leave nothing behind, not
    // just hide the id digits specifically.
    if (!rememberMe) return;
    try {
      localStorage.setItem(
        cacheKey,
        JSON.stringify({
          version: CACHE_VERSION,
          country: countryRef.current,
          steamId: steamIdValue,
          items: itemsValue,
          games: gamesValue,
        }),
      );
    } catch {}
  }
  // Progress callbacks fire per chunk; writing the whole cache blob that often is wasted work.
  const lastPersistAt = useRef<Record<string, number>>({});
  function persistThrottled(
    cacheKey: string,
    id: string,
    itemsValue: Item[],
    gamesValue: Record<number, Game>,
  ) {
    // Event-handler-only helper, never called during render - the compiler's reachability
    // analysis has previously mis-flagged this once enough other code is added to this component
    // (not reproducible in isolation, and reactCompiler isn't even enabled in next.config, so no
    // build/runtime effect either way) - re-add an eslint-disable-next-line react-hooks/purity
    // here if it resurfaces.
    const now = Date.now();
    if (now - (lastPersistAt.current[cacheKey] ?? 0) < 1500) return;
    lastPersistAt.current[cacheKey] = now;
    persistTo(cacheKey, id, itemsValue, gamesValue);
  }
  // Each load gets a generation; a later load of the same list, or any load for a different
  // account, makes it stale, and a stale load's background passes stop writing state (otherwise
  // account A's slow enrichment would keep landing in account B's list).
  const loadGen = useRef({ id: "", wishlist: 0, library: 0 });
  function beginLoad(kind: "wishlist" | "library", id: string): () => boolean {
    const g = loadGen.current;
    if (g.id !== id) {
      g.id = id;
      g.wishlist++;
      g.library++;
    } else g[kind]++;
    const mine = g[kind];
    return () => loadGen.current[kind] === mine && loadGen.current.id === id;
  }
  // The library's current generation for this account, without starting a new one - for work that
  // joins whatever load is current (a pass started from the menu, the browser coming back online)
  // rather than replacing it. Begins one if this account has none yet (a cache restored at mount).
  function libraryLive(id: string): () => boolean {
    if (loadGen.current.id !== id) return beginLoad("library", id);
    const mine = loadGen.current.library;
    return () => loadGen.current.library === mine && loadGen.current.id === id;
  }
  // The profile card is a nice-to-have: fire-and-forget, never something a load waits on.
  function fetchProfile(id: string, live: () => boolean, reportErrors: boolean) {
    if (reportErrors) {
      setProfileError("");
      setProfileLoading(true);
    }
    fetch(`/api/profile?steamid=${encodeURIComponent(id)}`)
      .then((r) => r.json().then((d) => ({ ok: r.ok, d })))
      .then(({ ok, d }) => {
        if (!live()) return;
        if (ok && d.profile) setProfile(d.profile);
        else if (reportErrors) {
          setProfile(null);
          setProfileError(d.error ?? "프로필을 가져오지 못했습니다. Steam ID64를 확인하세요.");
        }
      })
      .catch(() => {
        if (!live() || !reportErrors) return;
        setProfile(null);
        setProfileError("프로필을 가져오지 못했습니다. 네트워크 상태를 확인하세요.");
      })
      .finally(() => {
        if (reportErrors && live()) setProfileLoading(false);
      });
  }
  // A list restored from the cache whose game details were still coming in when it was saved (the
  // page was closed mid-load) fetches just the missing ones, under its own load generation so an
  // explicit load, an account switch or a region change retires it like any other load. Shows the
  // real count meanwhile instead of claiming the list is complete.
  async function resumeMissingGames(
    kind: "wishlist" | "library",
    id: string,
    list: Item[],
    cached: Record<number, Game>,
  ) {
    const setGames = kind === "wishlist" ? setWlGames : setLibGames;
    const setProgress = kind === "wishlist" ? setWlProgress : setLibProgress;
    const setLoading = kind === "wishlist" ? setWlLoading : setLibLoading;
    const cacheKey = kind === "wishlist" ? WISHLIST_CACHE_KEY : LIBRARY_CACHE_KEY;
    const present = (games: Record<number, Game>) => list.filter((x) => games[x.appid]).length;
    setProgress({ done: present(cached), total: list.length });
    if (present(cached) === list.length) return;
    const live = beginLoad(kind, id);
    setLoading(true);
    try {
      const loaded = await enrichGames(
        list.map((x) => x.appid),
        cached,
        (cur) => {
          if (!live()) return;
          setGames(cur);
          setProgress({ done: present(cur), total: list.length });
          persistThrottled(cacheKey, id, list, cur);
        },
        false,
        countryRef.current,
      );
      if (!live()) return;
      persistTo(cacheKey, id, list, loaded);
      noteUnresolved(list, loaded);
    } finally {
      if (live()) setLoading(false);
    }
  }
  // Zero-arg on purpose: this is passed straight to onClick handlers, which would otherwise hand
  // the click event in as `gamesOverride`. Region changes call loadWishlistWith directly instead.
  function loadWishlist() {
    return loadWishlistWith();
  }
  async function loadWishlistWith(gamesOverride?: Record<number, Game>) {
    const id = steamId.trim();
    if (!isSteamId64(id)) {
      setWlError("17자리 Steam ID64를 입력하세요.");
      return;
    }
    resetForAccount(id);
    try {
      if (rememberMe) localStorage.setItem(STEAM_ID_STORAGE_KEY, id);
      else {
        localStorage.removeItem(STEAM_ID_STORAGE_KEY);
        // Also drop any cache blob left over from a previous session where remember-me was on -
        // persistTo skips writing a new one while off, but doesn't retroactively clear an old one.
        localStorage.removeItem(WISHLIST_CACHE_KEY);
      }
    } catch {}
    const live = beginLoad("wishlist", id);
    fetchProfile(id, live, false);
    setWlLoading(true);
    setWlError("");
    try {
      const r = await fetch(`/api/wishlist?steamid=${encodeURIComponent(id)}`);
      const d = await r.json();
      if (!r.ok) throw new Error(d.error);
      if (!live()) return;
      const list: Item[] = (d.items ?? []).map((x: { appid: number }) => ({ appid: x.appid }));
      setWlItems(list);
      setWlOwnerId(id);
      setWlFetchedOnce(true);
      setEditingCreds(false);
      const listAppids = new Set(list.map((x) => x.appid));
      const existing: Record<number, Game> = {};
      for (const [id, g] of Object.entries(gamesOverride ?? wlGames)) {
        if (listAppids.has(Number(id))) existing[Number(id)] = g;
      }
      setWlGames(existing);
      setWlProgress({ done: Object.keys(existing).length, total: list.length });
      persistTo(WISHLIST_CACHE_KEY, id, list, existing);
      const appids = list.map((x) => x.appid);
      const loaded = await enrichGames(
        appids,
        existing,
        (cur) => {
          if (!live()) return;
          setWlGames(cur);
          setWlProgress({ done: Object.keys(cur).length, total: list.length });
          persistThrottled(WISHLIST_CACHE_KEY, id, list, cur);
        },
        true,
        countryRef.current,
      );
      if (!live()) return;
      persistTo(WISHLIST_CACHE_KEY, id, list, loaded);
      noteUnresolved(list, loaded);
      markRefreshed("wishlist");
      // What wlGames holds from here on (only these merges change it during this load) - kept
      // here so the cache write happens outside the state updater, which React may run in render.
      let merged = loaded;
      const mergeLater = (cur: Record<number, Game>) => {
        if (!live()) return;
        merged = mergeGamesInto(merged, cur);
        setWlGames((prev) => mergeGamesInto(prev, cur));
        persistThrottled(WISHLIST_CACHE_KEY, id, list, merged);
      };
      enrichMetacritic(appids, loaded, mergeLater).catch(() => {});
      // Scoped to currently-discounted games only - a full-price game's historical low isn't
      // "is this worth buying now" information the way it is for one that's actually on sale, and
      // checking every wishlist item (not just the ones a discount makes worth checking) was the
      // main thing driving unnecessary ITAD lookups through the shared cache.
      const discountedAppids = appids.filter((appid) => (loaded[appid]?.discountPercent ?? 0) > 0);
      enrichLowestPrice(discountedAppids, loaded, mergeLater, countryRef.current).catch(() => {});
    } catch (e) {
      if (live()) setWlError(e instanceof Error ? e.message : "알 수 없는 오류");
    } finally {
      if (live()) setWlLoading(false);
    }
  }
  // Zero-arg for onClick, like loadWishlist.
  function loadLibrary() {
    return loadLibraryWith();
  }
  async function loadLibraryWith(gamesOverride?: Record<number, Game>) {
    const id = steamId.trim();
    if (!isSteamId64(id)) {
      setLibError("17자리 Steam ID64를 입력하세요.");
      return;
    }
    resetForAccount(id);
    try {
      if (rememberMe) {
        localStorage.setItem(STEAM_ID_STORAGE_KEY, id);
      } else {
        localStorage.removeItem(STEAM_ID_STORAGE_KEY);
        // Also drop any cache blob left over from a previous session where remember-me was on -
        // persistTo skips writing a new one while off, but doesn't retroactively clear an old one.
        localStorage.removeItem(LIBRARY_CACHE_KEY);
      }
    } catch {}
    const live = beginLoad("library", id);
    fetchProfile(id, live, true);
    const pulled = syncFromServer(id);
    setLibLoading(true);
    setLibError("");
    try {
      const r = await fetch(`/api/library?steamid=${encodeURIComponent(id)}`);
      const d = await r.json();
      if (!r.ok) throw new Error(d.error);
      if (d.error) throw new Error(d.error);
      if (!live()) return;
      const list: Item[] = (d.items ?? []).map(
        (x: {
          appid: number;
          playtimeMinutes: number;
          lastPlayedTimestamp: number | null;
          achievementStats?: boolean;
        }) => ({
          appid: x.appid,
          playtimeMinutes: x.playtimeMinutes,
          lastPlayedTimestamp: x.lastPlayedTimestamp,
          ...(typeof x.achievementStats === "boolean"
            ? { achievementStats: x.achievementStats }
            : {}),
        }),
      );
      setLibItems(list);
      setLibFetchedOnce(true);
      setEditingCreds(false);
      const listAppids = new Set(list.map((x) => x.appid));
      const existing: Record<number, Game> = {};
      for (const [gid, g] of Object.entries(gamesOverride ?? libGames)) {
        if (listAppids.has(Number(gid))) existing[Number(gid)] = g;
      }
      setLibGames(existing);
      setLibProgress({ done: Object.keys(existing).length, total: list.length });
      persistTo(LIBRARY_CACHE_KEY, id, list, existing);
      // Achievements start now, alongside the game details below - after the first pull (or a few
      // seconds of waiting for it), so results another device already has aren't asked again.
      void Promise.race([pulled, sleep(SYNC_WAIT_MS)]).then(() => {
        if (live()) startAchievementChecks(id, live);
      });
      const appids = list.map((x) => x.appid);
      const loaded = await enrichGames(
        appids,
        existing,
        (cur) => {
          if (!live()) return;
          setLibGames(cur);
          setLibProgress({ done: Object.keys(cur).length, total: list.length });
          persistThrottled(LIBRARY_CACHE_KEY, id, list, cur);
        },
        true,
        countryRef.current,
      );
      if (!live()) return;
      persistTo(LIBRARY_CACHE_KEY, id, list, loaded);
      noteUnresolved(list, loaded);
      markRefreshed("library");
    } catch (e) {
      if (live()) setLibError(e instanceof Error ? e.message : "알 수 없는 오류");
    } finally {
      if (live()) setLibLoading(false);
    }
  }
  const loadActive = view === "wishlist" ? loadWishlist : loadLibrary;
  return (
    <div className="page">
      {loading && progress.total > 0 && (
        <div
          className="topProgressBar"
          title={`게임 정보 불러오는 중 ${progress.done} / ${progress.total}`}
        >
          <i style={{ width: `${(progress.done / progress.total) * 100}%` }} />
        </div>
      )}
      <Sidebar
        filters={filters}
        discountTierCounts={discountTierCounts}
        priceCeilingCounts={priceCeilingCounts}
        error={error}
        formVisible={formVisible}
        genreCounts={genreCounts}
        genreLevels={genreLevels}
        genreBreakdown={genreBreakdown}
        genreTab={genreTab}
        genreTaste={genreTaste}
        koreanCounts={koreanCounts}
        loadActive={loadActive}
        loading={loading}
        openCredsForm={openCredsForm}
        platformCounts={platformCounts}
        profile={profile}
        profileError={profileError}
        profileLoading={profileLoading}
        ratingCounts={ratingCounts}
        rememberMe={rememberMe}
        onSteamSignIn={steamSignIn}
        signingIn={signingIn}
        signInNotice={signInNotice}
        onDismissSignInNotice={() => setSignInNotice(null)}
        setGenreTab={setGenreTab}
        setRememberMe={setRememberMe}
        setSteamId={setSteamId}
        showGenreLevels={showGenreLevels}
        starCounts={starCounts}
        statusCounts={statusCounts}
        steamId={steamId}
        switchView={switchView}
        view={view}
      />
      <main className="mainArea">
        <Toolbar
          achievementRun={achievementRun}
          canCheckAchievements={libItems.length > 0}
          checkAllAchievements={checkAllUncheckedAchievements}
          filters={filters}
          country={country}
          filteredItems={filteredItems}
          hasActiveFilter={hasActiveFilter}
          items={items}
          layoutMode={layoutMode}
          loadActive={loadActive}
          refreshDue={dataLoadedForView && statusFor(view).stale}
          refreshLabel={statusFor(view).label}
          loading={loading}
          moreActionsOpen={moreActionsOpen}
          moreActionsWrapRef={moreActionsWrapRef}
          pollActiveForView={pollActiveForView}
          rouletteActive={roulette.rouletteOpen || roulettePicking}
          roulettePicking={roulettePicking}
          openRoulette={roulette.openRoulette}
          openPanel={openPanel}
          togglePanel={togglePanel}
          syncLocked={syncLink === "locked"}
          setLayoutMode={setLayoutMode}
          setMoreActionsOpen={setMoreActionsOpen}
          togglePollMode={togglePollFromMenu}
          view={view}
        />
        {view === "library" && openPanel === "manual" && (
          <ManualAddPanel
            country={country}
            onAdd={addManualGame}
            onClose={() => setOpenPanel(null)}
          />
        )}
        {openPanel === "country" && (
          <CountryPanel
            current={country}
            onSelect={changeCountry}
            onClose={() => setOpenPanel(null)}
          />
        )}
        {view === "library" && openPanel === "sync" && (
          <SyncPanel
            steamId={activeId}
            link={syncLink}
            verified={syncVerified}
            onLink={linkSyncCode}
            onSteamLogin={steamLogin}
            heldChanges={heldChanges}
            onClose={() => setOpenPanel(null)}
          />
        )}
        {openPanel === "myPolls" && (
          <MyPollsPanel steamId={activeId} onClose={() => setOpenPanel(null)} />
        )}
        {pollActiveForView && (
          <PollBar
            closePollMode={closePollMode}
            createPoll={createPoll}
            pollCreating={pollCreating}
            pollError={pollError}
            pollLink={pollLink}
            pollListed={pollListed}
            pollSelected={pollSelected}
            pollShowSelectedOnly={pollShowSelectedOnly}
            setPollShowSelectedOnly={setPollShowSelectedOnly}
          />
        )}
        {roulettePicking && (
          <RouletteBar
            count={roulettePicked.size}
            onSpin={roulette.spinPicked}
            onClear={roulette.clearPicks}
            onClose={roulette.stopPicking}
          />
        )}
        <RouletteDialog
          open={roulette.rouletteOpen}
          view={view}
          phase={roulette.roulettePhase}
          source={roulette.rouletteSource}
          listCount={rouletteListCandidates.length}
          pickedCount={roulettePicked.size}
          remaining={roulette.rouletteRemaining}
          winner={roulette.rouletteWinner}
          reel={roulette.rouletteReel}
          winnerIndex={roulette.rouletteWinnerIndex}
          games={games}
          manualPlatform={manualPlatform}
          detailFor={rouletteDetail}
          touch={isMobile}
          onChooseSource={roulette.chooseSource}
          onSpin={() => roulette.spin(rouletteListCandidates)}
          onSpinWithoutWinner={roulette.spinWithoutWinner}
          onStartPicking={roulette.startPicking}
          onFinish={roulette.finishSpin}
          onClose={roulette.closeRoulette}
        />
        {(view === "library" || conflictCount > 0) && (
          <SyncBanner
            link={syncLink}
            unavailable={syncUnavailable}
            heldChanges={heldChanges}
            conflicts={conflictCount}
            conflictsOnly={view !== "library"}
            onApplyConflicts={applyConflicts}
            onDiscardConflicts={discardConflicts}
            result={steamLinkResult}
            onDismissResult={() => setSteamLinkResult(null)}
            onSteamLogin={steamLogin}
            onApplyHeld={applyHeldChanges}
            onDiscardHeld={discardHeldChanges}
          />
        )}
        <div className="listWrap" ref={listWrapRef}>
          {!items.length ? (
            <div className="empty">
              {fetchedOnce
                ? "가져온 항목이 없어요. 이 계정의 " +
                  (view === "wishlist" ? "찜목록" : "라이브러리") +
                  "이 비공개이거나 실제로 비어있을 수 있어요 (Steam은 둘을 구분해서 알려주지 않아요)."
                : view === "wishlist"
                  ? "Steam ID64를 입력하면 실제 찜목록을 가져옵니다."
                  : "Steam ID64를 입력하면 보유 게임 목록을 가져옵니다."}
            </div>
          ) : !sortedItems.length ? (
            <div className="empty">조건에 맞는 게임이 없습니다.</div>
          ) : listSize.height > 0 && layoutMode === "list" ? (
            <List
              className="gameList"
              rowComponent={GameRow}
              rowCount={sortedItems.length}
              rowHeight={isMobile ? MOBILE_ROW_HEIGHT : ROW_HEIGHT}
              rowProps={{
                items: sortedItems,
                games,
                view,
                statusMap,
                onSetStatus: setGameStatus,
                ratingMap,
                onSetRating: setGameRating,
                starMap,
                onSetStar: setGameStar,
                achievementMap,
                checkingAchievements,
                queuedAchievements,
                achievementChecks,
                onCheckAchievement: checkOneAchievement,
                unresolvedGames,
                rowHeight: isMobile ? MOBILE_ROW_HEIGHT : ROW_HEIGHT,
                manualPlatform,
                onRemoveManual: removeManualGame,
                onSetManualPlaytime: setManualPlaytimeHours,
                recommendFit,
                sortKey,
                steamId: activeId,
                selection,
                purchase: rowPurchase,
              }}
              style={{ height: listSize.height, width: "100%" }}
            />
          ) : listSize.height > 0 && listSize.width > 0 ? (
            (() => {
              // Below CARD_NARROW_BREAKPOINT the min-width rule gives 1 column (e.g. 340px / 190),
              // which stretches each card to full width and crops the cover art badly - phones get
              // a fixed 2-column grid instead.
              const columnCount =
                listSize.width < CARD_NARROW_BREAKPOINT
                  ? 2
                  : Math.max(1, Math.floor(listSize.width / CARD_MIN_WIDTH));
              return (
                <Grid
                  className="gameGrid"
                  cellComponent={CardCell}
                  columnCount={columnCount}
                  columnWidth={`${100 / columnCount}%`}
                  rowCount={Math.ceil(sortedItems.length / columnCount)}
                  rowHeight={CARD_ROW_HEIGHT}
                  cellProps={{
                    items: sortedItems,
                    games,
                    view,
                    columnCount,
                    statusMap,
                    ratingMap,
                    starMap,
                    selection,
                    purchase: rowPurchase,
                  }}
                  style={{ height: listSize.height, width: "100%" }}
                />
              );
            })()
          ) : null}
        </div>
        {/* Hidden while a pick mode is on: the rows are toggles then, and phones need the room. */}
        {rowPurchase && purchaseSummary.total > 0 && !selection && (
          <PurchaseBar
            summary={purchaseSummary}
            budget={purchaseBudget}
            currency={currency}
            unsaved={purchaseUnsaved}
            onOpen={() => setPurchaseOpen(true)}
          />
        )}
        <PurchaseDialog
          open={purchaseOpen && view === "wishlist" && purchaseEnabled}
          onClose={() => setPurchaseOpen(false)}
          store={purchase}
          summary={purchaseSummary}
          games={wlGames}
          wishlist={purchaseWishlist}
          ownerId={wlOwnerId}
          country={country}
          currency={currency}
          budget={purchaseBudget}
          unsaved={purchaseUnsaved}
          actions={purchaseState}
        />
      </main>
    </div>
  );
}
