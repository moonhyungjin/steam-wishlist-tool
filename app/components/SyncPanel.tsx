"use client";
import { useState } from "react";
import type { SyncLinkState } from "../useSyncedData";
import { getSyncToken } from "../syncToken";
import { isSteamId64 } from "../constants";
import { CloseButton } from "./CloseButton";

// Cross-device sync needs no account: the first browser to save claims the record with a secret
// code. Another device joins by signing in through Steam, or - folded away below, for when that
// isn't an option - by entering that code. See app/api/sync/route.ts.
export function SyncPanel({
  steamId,
  link,
  verified,
  onLink,
  onSteamLogin,
  heldChanges,
  onClose,
}: {
  steamId: string;
  link: SyncLinkState;
  verified: boolean;
  onLink: (code: string) => boolean;
  onSteamLogin: () => Promise<string | null>;
  heldChanges: number;
  onClose: () => void;
}) {
  const [starting, setStarting] = useState(false);
  const [loginError, setLoginError] = useState("");
  const [shown, setShown] = useState(false);
  const [copied, setCopied] = useState(false);
  const [input, setInput] = useState("");
  const [error, setError] = useState("");
  const ready = isSteamId64(steamId);
  const code = ready ? getSyncToken(steamId) : null;
  return (
    <div className="myPollsPanel">
      <div className="myPollsHead">
        <span className="myPollsTitle">기기 동기화</span>
        <CloseButton onClick={onClose} />
      </div>
      {!ready ? (
        <p className="myPollsEmpty">먼저 Steam ID를 입력하고 목록을 불러와 주세요.</p>
      ) : (
        <>
          <p className="myPollsEmpty">
            가입 없이도 진행 상태·평점·직접 추가한 게임이 서버에 저장돼요. 다른 기기에서 이어 쓰려면
            그 기기에서 Steam으로 로그인하세요.
          </p>
          {link === "locked" && (
            <p className="syncNotice warn">
              이 기기는 이 기록에 연결되지 않아 변경 내용이 서버에 저장되지 않아요. 내 계정이라면
              Steam으로 로그인해 주세요.
            </p>
          )}
          {link === "linked" && verified && (
            <p className="syncNotice ok">
              Steam 로그인으로 확인된 연결이에요. 여기서 바꾼 내용이 서버에 저장돼요.
            </p>
          )}
          {link === "linked" && !verified && (
            <p className="syncNotice ok">이 기기가 이 기록에 연결돼 있어요.</p>
          )}
          {!(link === "linked" && verified) && (
            <>
              <div className="syncRow">
                <span className="syncLabel">Steam 로그인</span>
                <button
                  type="button"
                  className={link === "locked" ? "pollBarBtn" : "pollBarBtnGhost"}
                  disabled={starting}
                  onClick={async () => {
                    setStarting(true);
                    setLoginError("");
                    const err = await onSteamLogin();
                    if (err) {
                      setLoginError(err);
                      setStarting(false);
                    }
                  }}
                >
                  {starting ? "이동 중…" : "Steam으로 로그인해서 연결"}
                </button>
              </div>
              <p className="myPollsEmpty">
                비밀번호는 Steam 사이트에만 입력하고, 이 사이트는 로그인한 Steam ID만 전달받아요. 이
                계정으로 로그인하면 이 브라우저가 연결되고, 로그인으로 확인되지 않은 다른 연결은
                해제돼요.
              </p>
              {loginError && <p className="syncNotice warn">{loginError}</p>}
            </>
          )}
          <details className="syncMore">
            <summary className="fieldToggle">
              Steam 로그인 없이 코드로 연결
              <span className="fieldChevron" aria-hidden="true" />
            </summary>
            <p className="myPollsEmpty">
              연결된 기기의 코드를 다른 기기에 입력하면 같은 기록을 이어 쓸 수 있어요.
            </p>
            <div className="syncRow">
              <span className="syncLabel">이 기기의 코드</span>
              <code className="syncCode">
                {code ? (shown ? code : "•".repeat(24)) : "사용할 수 없어요"}
              </code>
              <button type="button" className="pollBarBtnGhost" onClick={() => setShown((v) => !v)}>
                {shown ? "숨기기" : "보기"}
              </button>
              <button
                type="button"
                className="pollBarBtnGhost"
                disabled={!code}
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(code ?? "");
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                  } catch {}
                }}
              >
                {copied ? "복사됨!" : "복사"}
              </button>
            </div>
            <p className="myPollsEmpty">
              코드를 아는 사람은 내 기록을 수정할 수 있으니 다른 사람과 공유하지 마세요.
            </p>
            <form
              className="syncRow"
              onSubmit={(e) => {
                e.preventDefault();
                if (onLink(input)) {
                  setInput("");
                  setError("");
                } else setError("코드 형식이 올바르지 않아요. (영문 소문자·숫자 64자)");
              }}
            >
              <span className="syncLabel">다른 기기의 코드</span>
              <input
                className="syncInput"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="코드를 붙여 넣으세요"
                spellCheck={false}
                autoComplete="off"
              />
              <button type="submit" className="pollBarBtnGhost" disabled={!input.trim()}>
                연결
              </button>
            </form>
            {heldChanges > 0 || link === "locked" ? (
              <p className="myPollsEmpty">
                코드로 연결하면 연결 전에 이 브라우저에서 바꾼 내용은 버려지고, 연결된 기록을 보여
                줘요.
              </p>
            ) : null}
            {error && <p className="syncNotice warn">{error}</p>}
          </details>
        </>
      )}
    </div>
  );
}
