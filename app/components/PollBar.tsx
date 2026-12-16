"use client";
import { CloseButton } from "./CloseButton";

export function PollBar({
  closePollMode,
  createPoll,
  pollCreating,
  pollError,
  pollLink,
  pollListed,
  pollSelected,
  pollShowSelectedOnly,
  setPollShowSelectedOnly,
}: {
  closePollMode: () => void;
  createPoll: () => Promise<void>;
  pollCreating: boolean;
  pollError: string | null;
  pollLink: string | null;
  pollListed: boolean;
  pollSelected: Set<number>;
  pollShowSelectedOnly: boolean;
  setPollShowSelectedOnly: React.Dispatch<React.SetStateAction<boolean>>;
}) {
  return (
    <div className="pollBar">
      {pollLink ? (
        <>
          <span className="pollBarText">투표 링크가 만들어졌어요!</span>
          <input
            className="pollLinkInput"
            readOnly
            value={pollLink}
            onFocus={(e) => e.currentTarget.select()}
          />
          <button
            type="button"
            className="pollBarBtn"
            onClick={() => {
              navigator.clipboard?.writeText(pollLink).catch(() => {});
            }}
          >
            복사
          </button>
          <CloseButton className="pollBarClose" onClick={closePollMode} />
          {!pollListed && (
            <span className="pollBarNote">
              이 기기는 계정에 연결되어 있지 않아 &apos;내가 만든 투표&apos;에 저장되지 않아요.
              링크를 복사해 두세요.
            </span>
          )}
        </>
      ) : (
        <>
          <span className="pollBarText">
            {pollSelected.size === 0
              ? "투표에 올릴 게임을 2~8개 체크해주세요."
              : `${pollSelected.size}개 선택됨`}
          </span>
          {pollError && <span className="pollBarError">{pollError}</span>}
          <button
            type="button"
            className="pollBarBtn"
            disabled={pollSelected.size < 2 || pollCreating}
            onClick={createPoll}
          >
            {pollCreating ? "만드는 중..." : "투표 링크 만들기"}
          </button>
          <label className="pollBarCheck">
            <input
              type="checkbox"
              checked={pollShowSelectedOnly}
              onChange={(e) => setPollShowSelectedOnly(e.target.checked)}
            />
            체크한 게임만 보기
          </label>
          <CloseButton className="pollBarClose" label="투표 만들기 닫기" onClick={closePollMode} />
        </>
      )}
    </div>
  );
}
