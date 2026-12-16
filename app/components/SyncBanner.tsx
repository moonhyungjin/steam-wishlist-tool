"use client";
import { useState } from "react";
import type { SyncLinkState } from "../useSyncedData";
import { STEAM_LINK_MESSAGES, type SteamLinkResult } from "../steamLink";
import { CloseButton } from "./CloseButton";

// The library tab's one line about sync, above the list - only when there's something to say:
// - how the Steam sign-in that just finished went;
// - changes the server refused because another device or tab changed the same game first,
//   waiting for "다시 적용 / 버리기" (shown on the wishlist tab too, since they come from both);
// - changes made before this browser was linked, waiting for "반영 / 버리기";
// - this browser isn't linked, so what's changed here stays here (with the way to fix it);
// - the sync server can't be used right now, so changes wait on this device.
export function SyncBanner({
  link,
  unavailable = false,
  heldChanges,
  conflicts,
  conflictsOnly = false,
  onApplyConflicts,
  onDiscardConflicts,
  result,
  onDismissResult,
  onSteamLogin,
  onApplyHeld,
  onDiscardHeld,
}: {
  link: SyncLinkState;
  unavailable?: boolean;
  heldChanges: number;
  conflicts: number;
  conflictsOnly?: boolean;
  onApplyConflicts: () => void;
  onDiscardConflicts: () => void;
  result: SteamLinkResult | null;
  onDismissResult: () => void;
  onSteamLogin: () => Promise<string | null>;
  onApplyHeld: () => void;
  onDiscardHeld: () => void;
}) {
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState("");
  const [notMine, setNotMine] = useState(false);

  async function login() {
    setStarting(true);
    setError("");
    const err = await onSteamLogin();
    // On success the page is already navigating to Steam.
    if (err) {
      setError(err);
      setStarting(false);
    }
  }

  if (result && !conflictsOnly)
    return (
      <div className={"syncBanner " + (result === "ok" ? "ok" : "warn")} role="status">
        <span className="syncBannerText">{STEAM_LINK_MESSAGES[result]}</span>
        <CloseButton onClick={onDismissResult} />
      </div>
    );

  if (conflicts > 0)
    return (
      <div className="syncBanner warn" role="status">
        <span className="syncBannerText">
          다른 기기나 탭에서 먼저 바뀐 항목 {conflicts}개는 그쪽 값으로 두었어요. 이 브라우저에서
          바꾼 값으로 다시 적용할까요?
        </span>
        <span className="syncBannerActions">
          <button type="button" className="pollBarBtn" onClick={onApplyConflicts}>
            다시 적용
          </button>
          <button type="button" className="pollBarBtnGhost" onClick={onDiscardConflicts}>
            버리기
          </button>
        </span>
      </div>
    );

  if (conflictsOnly) return null;

  if (unavailable)
    return (
      <div className="syncBanner warn" role="status">
        <span className="syncBannerText">
          지금은 동기화 서버를 쓸 수 없어서, 바꾼 내용은 이 브라우저에만 저장돼 있어요. 서버가
          돌아오면 자동으로 보내요.
        </span>
      </div>
    );

  if (heldChanges > 0)
    return (
      <div className="syncBanner warn" role="status">
        <span className="syncBannerText">
          연결되기 전에 이 브라우저에서 바꾼 내용이 {heldChanges}개 있어요. 서버에 반영할까요?
          그사이 다른 기기에서 같은 게임을 바꿨다면 이 내용으로 덮어써져요.
        </span>
        <span className="syncBannerActions">
          <button type="button" className="pollBarBtn" onClick={onApplyHeld}>
            반영
          </button>
          <button type="button" className="pollBarBtnGhost" onClick={onDiscardHeld}>
            버리기
          </button>
        </span>
      </div>
    );

  if (link === "locked" && !notMine)
    return (
      <div className="syncBanner warn" role="status">
        <span className="syncBannerText">
          이 브라우저는 이 기록에 연결되지 않아서, 바꾼 내용이 이 브라우저에만 남아요. 내 계정이라면
          Steam으로 로그인해 연결하세요.
          {error && <span className="syncBannerError"> {error}</span>}
        </span>
        <span className="syncBannerActions">
          <button type="button" className="pollBarBtn" onClick={login} disabled={starting}>
            {starting ? "이동 중…" : "Steam으로 로그인"}
          </button>
          <button
            type="button"
            className="pollBarBtnGhost"
            title="이 브라우저에서 바꾼 내용을 버리고 원래 기록을 보여 줘요"
            onClick={() => {
              setNotMine(true);
              onDiscardHeld();
            }}
          >
            내 계정이 아니에요
          </button>
        </span>
      </div>
    );

  return null;
}
