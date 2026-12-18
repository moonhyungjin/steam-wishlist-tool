"use client";
import { CloseButton } from "./CloseButton";

// Shown while games are being checked for the 룰렛 (the dialog's "직접 고르기"). Same look as the
// poll's bar; the picks are the roulette's own.
export function RouletteBar({
  count,
  onSpin,
  onClear,
  onClose,
}: {
  count: number;
  onSpin: () => void;
  onClear: () => void;
  onClose: () => void;
}) {
  return (
    <div className="pollBar rouletteBar">
      <span className="pollBarText">
        {count === 0 ? "룰렛에 넣을 게임을 체크해 주세요." : `룰렛 후보 ${count}개 선택됨`}
      </span>
      <button type="button" className="pollBarBtn" disabled={count === 0} onClick={onSpin}>
        돌리기
      </button>
      {count > 0 && (
        <button type="button" className="pollBarBtnGhost" onClick={onClear}>
          선택 해제
        </button>
      )}
      <CloseButton className="pollBarClose" label="룰렛 후보 고르기 닫기" onClick={onClose} />
    </div>
  );
}
