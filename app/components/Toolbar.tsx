"use client";
import type { FilterState } from "../useFilterState";
import { type Item, type ToolbarPanel, type View } from "../types";
import { countryLabel } from "../countries";
import type { AchievementRunStatus } from "../achievementRunner";
export function Toolbar({
  achievementRun,
  canCheckAchievements,
  checkAllAchievements,
  filters,
  country,
  filteredItems,
  hasActiveFilter,
  items,
  layoutMode,
  loadActive,
  refreshDue,
  refreshLabel,
  loading,
  moreActionsOpen,
  moreActionsWrapRef,
  openPanel,
  pollActiveForView,
  rouletteActive,
  roulettePicking,
  openRoulette,
  syncLocked,
  setLayoutMode,
  setMoreActionsOpen,
  togglePanel,
  togglePollMode,
  view,
}: {
  // The background achievement pass, while one runs (library only).
  achievementRun: AchievementRunStatus | null;
  canCheckAchievements: boolean;
  checkAllAchievements: () => void;
  filters: FilterState;
  country: string;
  filteredItems: Item[];
  hasActiveFilter: boolean;
  items: Item[];
  layoutMode: "list" | "card";
  loadActive: () => Promise<void>;
  refreshDue: boolean;
  refreshLabel: string;
  loading: boolean;
  moreActionsOpen: boolean;
  moreActionsWrapRef: React.RefObject<HTMLDivElement | null>;
  pollActiveForView: boolean;
  // The 룰렛's dialog or pick mode is up; picking blocks starting a poll and vice versa, so
  // neither has to end the other (ending a poll drops its picks).
  rouletteActive: boolean;
  roulettePicking: boolean;
  openRoulette: () => void;
  openPanel: ToolbarPanel | null;
  togglePanel: (panel: ToolbarPanel) => void;
  syncLocked: boolean;
  setLayoutMode: React.Dispatch<React.SetStateAction<"list" | "card">>;
  setMoreActionsOpen: React.Dispatch<React.SetStateAction<boolean>>;
  togglePollMode: (kind: "buy" | "play") => void;
  view: View;
}) {
  const { nameQuery, setMobileFiltersOpen, setNameQuery } = filters;
  // Marks the menu entry whose panel (or poll) is open - picking it again closes it.
  const itemClass = (open: boolean) => "moreActionsItem" + (open ? " open" : "");
  // The "refresh daily" nudge only matters for the wishlist - library data (owned games, playtime)
  // isn't price-sensitive, so no dot or hint there.
  const showRefreshNudge = refreshDue && view === "wishlist";
  const refreshTitle =
    (view === "wishlist" ? "찜목록 새로고침" : "라이브러리 새로고침 (업적 포함)") +
    ` · ${refreshLabel}` +
    (showRefreshNudge ? " - 하루에 한 번은 새로고침해 주세요" : "");
  return (
    <div className="sectionHead">
      <h2>{view === "wishlist" ? "Wishlist" : "Library"}</h2>
      <div className="searchRow">
        <button
          type="button"
          className={"mobileFilterBtn " + (hasActiveFilter ? "active" : "")}
          onClick={() => setMobileFiltersOpen(true)}
          title="필터"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor">
            <line x1="4" y1="6" x2="20" y2="6" strokeWidth="2" strokeLinecap="round" />
            <line x1="7" y1="12" x2="17" y2="12" strokeWidth="2" strokeLinecap="round" />
            <line x1="10" y1="18" x2="14" y2="18" strokeWidth="2" strokeLinecap="round" />
          </svg>
        </button>
        <input
          className="searchInput"
          type="text"
          value={nameQuery}
          onChange={(e) => setNameQuery(e.target.value)}
          placeholder="게임 이름 검색"
        />
      </div>
      <div className="headRight">
        {view === "library" && achievementRun && achievementRun.total > 0 && (
          <span
            className="achievementProgress"
            role="status"
            title={
              achievementRun.waiting === "blocked"
                ? "Steam이 잠시 요청을 막았어요. 조금 뒤 자동으로 이어서 확인해요"
                : achievementRun.waiting === "offline"
                  ? "인터넷 연결이 돌아오면 이어서 확인해요"
                  : "보유 게임의 업적을 차례대로 확인하고 있어요"
            }
          >
            {achievementRun.waiting ? "업적 확인 대기" : "업적 확인 중"}{" "}
            {Math.min(achievementRun.done, achievementRun.total)} / {achievementRun.total}
          </span>
        )}
        <span className="itemCount">
          <span className="itemCountLabel">{view === "wishlist" ? "찜목록" : "보유 게임"} </span>
          {filteredItems.length} / {items.length}개
        </span>
        <button
          type="button"
          className="refreshBtn"
          onClick={loadActive}
          disabled={loading}
          title={refreshTitle}
          aria-label={refreshTitle}
        >
          <svg
            className={loading ? "spinning" : ""}
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M21 12a9 9 0 1 1-3-6.7" />
            <polyline points="21 3 21 9 15 9" />
          </svg>
          {showRefreshNudge && !loading && <i className="refreshDot" aria-hidden="true" />}
        </button>
        <div className="layoutToggle">
          <button
            type="button"
            className={"layoutToggleBtn " + (layoutMode === "list" ? "active" : "")}
            onClick={() => setLayoutMode("list")}
            title="리스트형"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
              <rect x="4" y="5" width="4" height="4" />
              <rect x="10" y="5" width="10" height="4" />
              <rect x="4" y="15" width="4" height="4" />
              <rect x="10" y="15" width="10" height="4" />
            </svg>
          </button>
          <button
            type="button"
            className={"layoutToggleBtn " + (layoutMode === "card" ? "active" : "")}
            onClick={() => setLayoutMode("card")}
            title="카드형"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
              <rect x="3" y="3" width="8" height="8" />
              <rect x="13" y="3" width="8" height="8" />
              <rect x="3" y="13" width="8" height="8" />
              <rect x="13" y="13" width="8" height="8" />
            </svg>
          </button>
        </div>
        <div className="moreActionsWrap" ref={moreActionsWrapRef}>
          <button
            type="button"
            className={"refreshBtn" + (pollActiveForView || roulettePicking ? " active" : "")}
            onClick={() => setMoreActionsOpen((v) => !v)}
            title="더보기"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
              <circle cx="5" cy="12" r="2" />
              <circle cx="12" cy="12" r="2" />
              <circle cx="19" cy="12" r="2" />
            </svg>
          </button>
          {moreActionsOpen && (
            <div className="moreActionsMenu">
              <button
                type="button"
                className={itemClass(rouletteActive)}
                disabled={pollActiveForView}
                title={pollActiveForView ? "투표 후보를 고르는 중이에요" : undefined}
                onClick={() => {
                  openRoulette();
                  setMoreActionsOpen(false);
                }}
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <rect x="3" y="5" width="18" height="14" rx="2" />
                  <line x1="9" y1="5" x2="9" y2="19" />
                  <line x1="15" y1="5" x2="15" y2="19" />
                  <polyline points="1 12 3 12" />
                  <polyline points="21 12 23 12" />
                </svg>
                {view === "wishlist" ? "룰렛: 뭐 살까?" : "룰렛: 뭐 할까?"}
              </button>
              <button
                type="button"
                className={itemClass(pollActiveForView)}
                disabled={roulettePicking}
                title={roulettePicking ? "룰렛 후보를 고르는 중이에요" : undefined}
                onClick={() => {
                  togglePollMode(view === "wishlist" ? "buy" : "play");
                  setMoreActionsOpen(false);
                }}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                  <rect x="3" y="11" width="4.5" height="9" rx="1" />
                  <rect x="9.75" y="6" width="4.5" height="14" rx="1" />
                  <rect x="16.5" y="3" width="4.5" height="17" rx="1" />
                </svg>
                {view === "wishlist" ? "구매 투표 만들기" : "플레이 투표 만들기"}
              </button>
              <button
                type="button"
                className={itemClass(openPanel === "myPolls")}
                onClick={() => {
                  togglePanel("myPolls");
                  setMoreActionsOpen(false);
                }}
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                >
                  <line x1="8" y1="6" x2="20" y2="6" />
                  <line x1="8" y1="12" x2="20" y2="12" />
                  <line x1="8" y1="18" x2="20" y2="18" />
                  <circle cx="4" cy="6" r="0.8" fill="currentColor" />
                  <circle cx="4" cy="12" r="0.8" fill="currentColor" />
                  <circle cx="4" cy="18" r="0.8" fill="currentColor" />
                </svg>
                내가 만든 투표
              </button>
              {view === "library" && (
                <button
                  type="button"
                  className={itemClass(openPanel === "manual")}
                  title="Epic/STOVE 등 다른 곳에서 산 게임을 직접 추가"
                  onClick={() => {
                    togglePanel("manual");
                    setMoreActionsOpen(false);
                  }}
                >
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                  >
                    <line x1="12" y1="5" x2="12" y2="19" />
                    <line x1="5" y1="12" x2="19" y2="12" />
                  </svg>
                  게임 추가하기
                </button>
              )}
              {view === "library" && (
                <button
                  type="button"
                  className={itemClass(false)}
                  disabled={!canCheckAchievements}
                  title="아직 확인하지 않은 게임(플레이 기록이 없는 게임 포함)의 업적을 차례대로 불러와요"
                  onClick={() => {
                    checkAllAchievements();
                    setMoreActionsOpen(false);
                  }}
                >
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0V4z" />
                    <path d="M17 5h3v2a3 3 0 0 1-3 3M7 5H4v2a3 3 0 0 0 3 3" />
                  </svg>
                  미확인 업적 불러오기
                </button>
              )}
              <div className="moreActionsDivider" />
              {/* 국가 설정 changes the Steam store region (price currency + ITAD low), not the
                  UI language, which stays Korean. About goes to the Korean landing page. */}
              <a href="/about/ko" className="moreActionsItem">
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                >
                  <circle cx="12" cy="12" r="9" />
                  <line x1="12" y1="11" x2="12" y2="16" />
                  <circle cx="12" cy="8" r="0.6" fill="currentColor" />
                </svg>
                About
              </a>
              <button
                type="button"
                className={itemClass(openPanel === "country")}
                onClick={() => {
                  togglePanel("country");
                  setMoreActionsOpen(false);
                }}
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                >
                  <circle cx="12" cy="12" r="9" />
                  <path d="M3 12h18" />
                  <path d="M12 3a14 14 0 0 1 0 18a14 14 0 0 1 0-18z" />
                </svg>
                국가 설정
                <span className="moreActionsTag">{countryLabel(country)}</span>
              </button>
              {view === "library" && (
                <button
                  type="button"
                  className={itemClass(openPanel === "sync")}
                  onClick={() => {
                    togglePanel("sync");
                    setMoreActionsOpen(false);
                  }}
                >
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <rect x="4" y="11" width="16" height="10" rx="2" />
                    <path d="M8 11V8a4 4 0 0 1 8 0v3" />
                  </svg>
                  기기 동기화
                  {syncLocked && <span className="moreActionsTag warn">연결 필요</span>}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
