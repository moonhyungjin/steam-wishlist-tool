"use client";
import { useLayoutEffect, useState } from "react";
import { LIBRARY_SORT_OPTIONS, WISHLIST_SORT_OPTIONS } from "./constants";
import { PRICE_CEILINGS, type PriceCeiling } from "./gameLogic";
import type { ManualPlatform, PlayStatus, Rating, SortKey, StarRating } from "./types";

// Every piece of "what the user has narrowed/sorted the list by" UI state, plus its toggles - kept
// out of Wishlist so the component only has to combine it with the data (games, maps, counts).
export function useFilterState() {
  const [sortKey, setSortKey] = useState<SortKey | null>(null);
  function selectSortKey(key: SortKey) {
    setSortKey((prev) => (prev === key ? null : key));
  }
  const [nameQuery, setNameQuery] = useState("");
  // 0 = no filter; otherwise the minimum discount percent to show (1 = any discount, 50, 75).
  const [minDiscount, setMinDiscount] = useState(0);
  function selectMinDiscount(v: number) {
    setMinDiscount((prev) => (prev === v ? 0 : v));
  }
  // null = no filter; otherwise only games at or under this ceiling (see PRICE_CEILINGS).
  const [maxPrice, setMaxPrice] = useState<PriceCeiling | null>(null);
  function selectMaxPrice(v: PriceCeiling) {
    setMaxPrice((prev) => (prev === v ? null : v));
  }
  const [excludeEarlyAccess, setExcludeEarlyAccess] = useState(false);
  const [excludeComingSoon, setExcludeComingSoon] = useState(false);
  // Only excludes the "확인했는데 최저가 아님" state (❌, a real lowestPrice object with atLow
  // false) - games ITAD has no data for (❔, "애매한" - ambiguous, not a confirmed negative) and
  // games not even checked yet are deliberately left alone, per an explicit request to keep those
  // visible rather than filtering out anything that isn't a confirmed "yes, this is the low".
  const [excludeNotLowest, setExcludeNotLowest] = useState(false);
  const [koreanFilter, setKoreanFilter] = useState<"supported" | "unsupported" | null>(null);
  function selectKoreanFilter(v: "supported" | "unsupported") {
    setKoreanFilter((prev) => (prev === v ? null : v));
  }
  const [excludeDemo, setExcludeDemo] = useState(false);
  const [excludeFree, setExcludeFree] = useState(false);
  // Only 할인/정렬/제외/장르 start open - the rest (한국어/플랫폼/진행 상태/별점/추천) default collapsed
  // so the sidebar doesn't open on a wall of expanded checkbox lists.
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(
    () => new Set(["korean", "platform", "status", "star", "rating"]),
  );
  // Mirrors the 900px CSS breakpoint so JS-driven layout decisions (row height, the filter
  // drawer) stay in sync with it, including live orientation/resize changes.
  const [isMobile, setIsMobile] = useState(false);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  // On mobile the sidebar stacks above the game list instead of sitting beside it, so every
  // filter group expanded by default (especially the ~40-entry genre list) buries the list under
  // a wall of checkboxes - collapse those on first mount there. 할인/정렬/제외 stay open though,
  // same baseline as desktop (see the collapsedGroups comment above) - they're short lists and the
  // whole point of opening the drawer is usually one of those three.
  useLayoutEffect(() => {
    const mq = window.matchMedia("(max-width: 900px)");
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setIsMobile(mq.matches);
    if (mq.matches) {
      setCollapsedGroups(
        new Set(["price", "korean", "status", "star", "rating", "platform", "genre"]),
      );
    }
    const handleChange = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    mq.addEventListener("change", handleChange);
    return () => mq.removeEventListener("change", handleChange);
  }, []);
  function toggleGroup(key: string) {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }
  const [genreFilter, setGenreFilter] = useState<number[]>([]);
  function toggleGenre(genreId: number) {
    setGenreFilter((prev) =>
      prev.includes(genreId) ? prev.filter((id) => id !== genreId) : [...prev, genreId],
    );
  }
  const [statusFilter, setStatusFilter] = useState<(PlayStatus | "none")[]>([]);
  function toggleStatusFilter(s: PlayStatus | "none") {
    setStatusFilter((prev) => (prev.includes(s) ? prev.filter((x) => x !== s) : [...prev, s]));
  }
  // Kept as an array (rather than a single value), the same shape as the other filters -
  // toggleRatingFilter just never lets it hold more than
  // one entry, since "추천" and "비추천" are mutually exclusive states on any one game, not
  // independently combinable checkboxes like status/star/platform are.
  const [ratingFilter, setRatingFilter] = useState<(Rating | "none")[]>([]);
  function toggleRatingFilter(r: Rating | "none") {
    setRatingFilter((prev) => (prev.includes(r) ? [] : [r]));
  }
  const [starFilter, setStarFilter] = useState<(StarRating | "none")[]>([]);
  function toggleStarFilter(s: StarRating | "none") {
    setStarFilter((prev) => (prev.includes(s) ? prev.filter((x) => x !== s) : [...prev, s]));
  }
  const [platformFilter, setPlatformFilter] = useState<("steam" | ManualPlatform)[]>([]);
  function togglePlatformFilter(p: "steam" | ManualPlatform) {
    setPlatformFilter((prev) => (prev.includes(p) ? prev.filter((x) => x !== p) : [...prev, p]));
  }
  // What a reload of this tab restores (see VIEW_STATE_KEY in wishlist.tsx): the narrowing and
  // sorting, not which groups are open.
  const snapshot = {
    sortKey,
    nameQuery,
    minDiscount,
    maxPrice,
    excludeEarlyAccess,
    excludeComingSoon,
    excludeNotLowest,
    koreanFilter,
    excludeDemo,
    excludeFree,
    genreFilter,
    statusFilter,
    ratingFilter,
    starFilter,
    platformFilter,
  };
  function restore(saved: unknown) {
    if (!saved || typeof saved !== "object") return;
    const s = saved as Partial<Record<keyof typeof snapshot, unknown>>;
    const bool = (v: unknown) => v === true;
    const list = <T>(v: unknown) => (Array.isArray(v) ? (v as T[]) : []);
    if ([...WISHLIST_SORT_OPTIONS, ...LIBRARY_SORT_OPTIONS].some((o) => o.value === s.sortKey))
      setSortKey(s.sortKey as SortKey);
    if (typeof s.nameQuery === "string") setNameQuery(s.nameQuery);
    if (typeof s.minDiscount === "number") setMinDiscount(s.minDiscount);
    if (PRICE_CEILINGS.some((c) => c === s.maxPrice)) setMaxPrice(s.maxPrice as PriceCeiling);
    setExcludeEarlyAccess(bool(s.excludeEarlyAccess));
    setExcludeComingSoon(bool(s.excludeComingSoon));
    setExcludeNotLowest(bool(s.excludeNotLowest));
    if (s.koreanFilter === "supported" || s.koreanFilter === "unsupported")
      setKoreanFilter(s.koreanFilter);
    setExcludeDemo(bool(s.excludeDemo));
    setExcludeFree(bool(s.excludeFree));
    setGenreFilter(list<number>(s.genreFilter));
    setStatusFilter(list<PlayStatus | "none">(s.statusFilter));
    setRatingFilter(list<Rating | "none">(s.ratingFilter));
    setStarFilter(list<StarRating | "none">(s.starFilter));
    setPlatformFilter(list<"steam" | ManualPlatform>(s.platformFilter));
  }
  return {
    snapshot,
    restore,
    sortKey,
    setSortKey,
    nameQuery,
    setNameQuery,
    minDiscount,
    maxPrice,
    excludeEarlyAccess,
    setExcludeEarlyAccess,
    excludeComingSoon,
    setExcludeComingSoon,
    excludeNotLowest,
    setExcludeNotLowest,
    koreanFilter,
    excludeDemo,
    setExcludeDemo,
    excludeFree,
    setExcludeFree,
    collapsedGroups,
    isMobile,
    mobileFiltersOpen,
    setMobileFiltersOpen,
    genreFilter,
    statusFilter,
    ratingFilter,
    starFilter,
    platformFilter,
    selectSortKey,
    selectMinDiscount,
    selectMaxPrice,
    selectKoreanFilter,
    toggleGroup,
    toggleGenre,
    toggleStatusFilter,
    toggleRatingFilter,
    toggleStarFilter,
    togglePlatformFilter,
  };
}
export type FilterState = ReturnType<typeof useFilterState>;
