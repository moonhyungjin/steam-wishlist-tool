"use client";
import { useEffect, useRef } from "react";
import type { Game, ManualPlatform, View } from "../types";
import { MANUAL_PLATFORM_LABELS } from "../constants";
import { launchGameOrStore } from "../gameLogic";
import { canLaunch, hasStorePage } from "../roulette";
import type { useRoulette } from "../useRoulette";
import { CloseButton } from "./CloseButton";
import { RouletteCover, RouletteReel } from "./RouletteReel";

// The 룰렛 dialog: pick where the candidates come from, spin, and act on the result. A native
// <dialog> opened with showModal() gives the focus trap, Escape and the inert page behind it.
// listCandidates: the games the list shows now (the "지금 목록" source).
export function RouletteDialog({
  roulette,
  listCandidates,
  view,
  games,
  manualPlatform,
  detailFor,
  touch,
}: {
  roulette: ReturnType<typeof useRoulette>;
  listCandidates: number[];
  view: View;
  games: Record<number, Game>;
  manualPlatform: Record<number, ManualPlatform>;
  detailFor: (appid: number) => string;
  // No Steam client on a phone: a launch would fail, and its store fallback opens outside the
  // click, where pop-up blockers stop it - so phones get the store link instead.
  touch: boolean;
}) {
  const {
    rouletteOpen: open,
    roulettePhase: phase,
    rouletteSource: source,
    rouletteRemaining: remaining,
    rouletteWinner: winner,
    rouletteReel: reel,
    rouletteWinnerIndex: winnerIndex,
    chooseSource: onChooseSource,
    spinWithoutWinner: onSpinWithoutWinner,
    startPicking: onStartPicking,
    finishSpin: onFinish,
    closeRoulette: onClose,
  } = roulette;
  const listCount = listCandidates.length;
  const pickedCount = roulette.roulettePicked.size;
  const onSpin = () => roulette.spin(listCandidates);
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);

  const title = view === "wishlist" ? "뭐 살까?" : "뭐 할까?";
  const count = source === "list" ? listCount : pickedCount;
  const hint =
    count === 0
      ? source === "list"
        ? "지금 목록에 게임이 없어요. 필터나 검색어를 바꿔 보세요."
        : "목록에서 룰렛에 넣을 게임을 체크해 주세요."
      : source === "list"
        ? "지금 목록에 보이는 게임 중에서 하나를 골라요."
        : "체크한 게임 중에서 하나를 골라요.";

  return (
    <dialog
      ref={ref}
      className="rouletteDialog"
      aria-labelledby="rouletteTitle"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      // A click on the backdrop lands on the <dialog> itself, not on its body.
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="rouletteBody">
        <div className="rouletteHead">
          <h3 id="rouletteTitle">{title}</h3>
          <CloseButton label="룰렛 닫기" onClick={onClose} />
        </div>

        {phase === "setup" && (
          <>
            <div className="rouletteSources" role="radiogroup" aria-label="후보">
              {(
                [
                  ["list", "지금 목록", listCount],
                  ["picked", "직접 고르기", pickedCount],
                ] as const
              ).map(([key, label, n]) => (
                <button
                  key={key}
                  type="button"
                  role="radio"
                  aria-checked={source === key}
                  className={"rouletteSource" + (source === key ? " active" : "")}
                  onClick={() => onChooseSource(key)}
                >
                  {label}
                  <span className="rouletteSourceCount">{n}개</span>
                </button>
              ))}
            </div>
            <p className="rouletteHint">{hint}</p>
            <div className="rouletteActions">
              {source === "picked" && (
                <button type="button" className="pollBarBtnGhost" onClick={onStartPicking}>
                  {pickedCount ? "후보 다시 고르기" : "목록에서 고르기"}
                </button>
              )}
              <button
                type="button"
                className="rouletteSpinBtn"
                disabled={count === 0}
                onClick={onSpin}
              >
                돌리기
              </button>
            </div>
          </>
        )}

        {phase !== "setup" && reel.length > 0 && (
          <RouletteReel
            tiles={reel}
            winnerIndex={winnerIndex}
            games={games}
            spinning={phase === "spinning"}
            onDone={onFinish}
          />
        )}
        {phase === "spinning" && (
          <div className="rouletteActions">
            <button type="button" className="pollBarBtnGhost" onClick={onFinish}>
              건너뛰기
            </button>
          </div>
        )}

        {phase === "result" && winner != null && (
          <RouletteResult
            appid={winner}
            view={view}
            game={games[winner]}
            manual={view === "library" ? manualPlatform[winner] : undefined}
            detail={detailFor(winner)}
            single={reel.length === 0}
            remaining={remaining}
            touch={touch}
            onSpin={onSpin}
            onSpinWithoutWinner={onSpinWithoutWinner}
          />
        )}
      </div>
    </dialog>
  );
}

function RouletteResult({
  appid,
  view,
  game,
  manual,
  detail,
  single,
  remaining,
  touch,
  onSpin,
  onSpinWithoutWinner,
}: {
  appid: number;
  view: View;
  game: Game | undefined;
  manual: ManualPlatform | undefined;
  detail: string;
  single: boolean;
  remaining: number;
  touch: boolean;
  onSpin: () => void;
  onSpinWithoutWinner: () => void;
}) {
  const name = game?.name ?? `Steam App ${appid}`;
  const storeUrl = `https://store.steampowered.com/app/${appid}`;
  const launch = canLaunch(view, appid, manual) && !touch;
  const store = hasStorePage(appid);
  const otherPlatform = manual && manual !== "steam" ? MANUAL_PLATFORM_LABELS[manual] : null;
  return (
    <div className="rouletteResult" role="status">
      <div className="rouletteResultCard">
        <RouletteCover appid={appid} game={game} className="rouletteResultCover" />
        <div className="rouletteResultInfo">
          <div className="rouletteResultLabel">
            {view === "wishlist" ? "이 게임 어때요?" : "오늘은 이 게임!"}
          </div>
          <div className="rouletteResultName">{name}</div>
          {detail && <div className="rouletteResultMeta">{detail}</div>}
          {otherPlatform && (
            <div className="rouletteResultMeta">{otherPlatform}에서 산 게임이에요</div>
          )}
          {single && <div className="rouletteResultMeta">후보가 하나뿐이에요</div>}
          {!single && remaining > 1 && (
            <div className="rouletteResultMeta">남은 후보 {remaining}개</div>
          )}
        </div>
      </div>
      <div className="rouletteActions">
        <button
          type="button"
          className="pollBarBtnGhost"
          disabled={remaining < 2}
          onClick={onSpinWithoutWinner}
        >
          이 게임 빼고 다시
        </button>
        <button type="button" className="pollBarBtnGhost" disabled={remaining < 2} onClick={onSpin}>
          다시 돌리기
        </button>
        {launch ? (
          <button
            type="button"
            className="rouletteSpinBtn"
            onClick={() => launchGameOrStore(appid)}
          >
            게임 실행
          </button>
        ) : store ? (
          <a className="rouletteSpinBtn" href={storeUrl} target="_blank" rel="noopener noreferrer">
            Steam 상점에서 보기
          </a>
        ) : null}
      </div>
    </div>
  );
}
