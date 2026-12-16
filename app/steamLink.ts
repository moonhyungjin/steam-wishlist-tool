"use client";
import type { View } from "./types";
import { isSteamId64 } from "./constants";
import {
  isValidSyncToken,
  listSyncTokens,
  newSyncToken,
  peekSyncToken,
  setSyncToken,
} from "./syncToken";

// The page side of "Steam으로 로그인" (server side: app/api/auth/steam). Signing in is a full-page
// trip to steamcommunity.com and back, and the server always sends the browser back to "/" - the
// account and tab the user was on are kept here for the return, since neither is in the URL (and
// with "이 정보 저장" off, the account isn't saved anywhere else either).
const RETURN_KEY = "steamLinkReturn";

export type SteamLinkResult = "ok" | "mismatch" | "expired" | "fail";
const RESULTS = new Set<SteamLinkResult>(["ok", "mismatch", "expired", "fail"]);

export const STEAM_LINK_MESSAGES: Record<SteamLinkResult, string> = {
  ok: "Steam 로그인으로 이 브라우저를 연결했어요. 이제 바꾼 내용이 저장돼요.",
  mismatch: "로그인한 Steam 계정이 지금 보고 있는 계정과 달라요. 이 계정으로 다시 로그인해 주세요.",
  expired: "로그인 시간이 지났어요. 다시 시도해 주세요.",
  fail: "Steam 로그인을 확인하지 못했어요. 다시 시도해 주세요.",
};

export function rememberSteamLinkReturn(steamId: string, view: View) {
  try {
    sessionStorage.setItem(RETURN_KEY, JSON.stringify({ steamId, view }));
  } catch {}
}

// The other way in: "Steam으로 로그인" next to the ID field, for someone who doesn't know (or
// hasn't typed) their Steam ID. No account is named before the trip - Steam says which one it was.
// The browser offers the server the token it already holds for each account it has used (only
// their hashes), so whichever account comes back keeps its own token and never gets another
// account's; for an account it has no token for, a fresh one is minted here and kept until the
// return. Kept in localStorage rather than sessionStorage: on a phone the return can land in
// another tab. Also kept: the tab and the "이 정보 저장" choice, which a page reload would reset.
// One entry per attempt (the last few), since every tab shares the key, each under the id the
// server gave the attempt (attempt), which comes back with its return (?a=): a sign-in started in
// another tab meanwhile neither overwrites this one's entry nor gets taken by its return.
// Kept longer than the server keeps the attempt (10 minutes, PENDING_TTL_SECONDS), so a return that
// comes too late still finds its entry - and the tab and "이 정보 저장" it was started from - and
// says the time ran out; past this, an entry is only a token that was never authorized.
const SIGN_IN_KEY = "steamSignIn";
const SIGN_IN_MAX_AGE_MS = 30 * 60 * 1000;
const MAX_PENDING = 5;
// The server takes at most this many (MAX_CANDIDATES in app/api/auth/steam/shared.ts).
const MAX_CANDIDATES = 20;
type PendingSignIn = { token: string; view: View; remember: boolean; at: number; attempt?: string };
const ATTEMPT_RE = /^[0-9a-f]{16}$/;

// The attempts still pending, oldest first.
function pendingSignIns(): PendingSignIn[] {
  try {
    const raw = JSON.parse(localStorage.getItem(SIGN_IN_KEY) ?? "[]");
    return (Array.isArray(raw) ? raw : [raw])
      .filter(
        (p) => p && isValidSyncToken(p.token) && Date.now() - Number(p.at) < SIGN_IN_MAX_AGE_MS,
      )
      .map((p) => ({
        token: p.token,
        view: p.view === "library" ? "library" : "wishlist",
        remember: p.remember !== false,
        at: Number(p.at),
        ...(ATTEMPT_RE.test(p.attempt) ? { attempt: p.attempt as string } : {}),
      }));
  } catch {
    return [];
  }
}
function savePendingSignIns(list: PendingSignIn[]) {
  if (list.length) localStorage.setItem(SIGN_IN_KEY, JSON.stringify(list.slice(-MAX_PENDING)));
  else localStorage.removeItem(SIGN_IN_KEY);
}
function dropPendingSignIn(token: string) {
  try {
    savePendingSignIns(pendingSignIns().filter((p) => p.token !== token));
  } catch {}
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Sends the browser to Steam's sign-in page. Returns an error message, or null once navigation
// starts.
export async function startSteamSignIn(view: View, remember: boolean): Promise<string | null> {
  const token = newSyncToken();
  let candidates: { steamId: string; tokenHash: string }[] = [];
  try {
    candidates = await Promise.all(
      listSyncTokens()
        .slice(0, MAX_CANDIDATES)
        .map(async (t) => ({ steamId: t.steamId, tokenHash: await sha256Hex(t.token) })),
    );
  } catch {
    // No hashing here (not a secure context): the account signed in to gets the fresh token, and
    // the return still picks whichever of the two the server says is verified.
  }
  try {
    savePendingSignIns([...pendingSignIns(), { token, view, remember, at: Date.now() }]);
    sessionStorage.removeItem(RETURN_KEY);
  } catch {
    return "이 브라우저에서는 Steam 로그인을 쓸 수 없어요. 저장소 사용이 막혀 있는지 확인해 주세요.";
  }
  try {
    const r = await fetch("/api/auth/steam/start", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-sync-token": token },
      body: JSON.stringify({ signIn: true, candidates }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || typeof d.url !== "string" || !ATTEMPT_RE.test(d.attempt)) {
      dropPendingSignIn(token);
      return d.error ?? "Steam 로그인을 시작하지 못했어요.";
    }
    savePendingSignIns(
      pendingSignIns().map((p) => (p.token === token ? { ...p, attempt: d.attempt } : p)),
    );
    window.location.href = d.url;
    return null;
  } catch {
    dropPendingSignIn(token);
    return "Steam 로그인을 시작하지 못했어요. 네트워크 상태를 확인해 주세요.";
  }
}

// After a sign-in that named no account: the URL's sid says which account Steam confirmed, but a
// URL is easy to make up - so it only counts once /api/sync confirms that a token this browser
// holds is now verified for it: the one it already had for that account, else the attempt's
// fresh one, which then becomes this account's token. Either way the attempt is over (a later
// made-up link must not find it still pending). true = this browser is now Steam-verified for sid.
export async function confirmSteamSignIn(sid: string, fresh: string): Promise<boolean> {
  const own = peekSyncToken(sid);
  try {
    for (const token of [...new Set([...(own ? [own] : []), fresh])]) {
      try {
        const r = await fetch(`/api/sync?steamid=${encodeURIComponent(sid)}`, {
          headers: { "x-sync-token": token },
        });
        const d = await r.json().catch(() => null);
        if (!r.ok || d?.linked !== true || d?.verified !== true) continue;
        return token === own || setSyncToken(sid, token);
      } catch {}
    }
    return false;
  } finally {
    dropPendingSignIn(fresh);
  }
}

// Reads the result the server put in the URL (once: the param is removed right away, so a reload
// doesn't show it again) together with where the user was. null when this load isn't a return
// from Steam.
// A return from a sign-in that named no account comes with signIn: that attempt's fresh token, the
// tab and "이 정보 저장" from before the trip, and sid if Steam confirmed an account (still to be
// checked with confirmSteamSignIn). Told apart from the sync panel's sign-in by the attempt id
// (a) matching one of this browser's pending sign-ins. An sid with no such sign-in is ignored.
export function takeSteamLinkReturn(): {
  result: SteamLinkResult;
  steamId?: string;
  view?: View;
  signIn?: { token: string; view: View; remember: boolean; sid?: string };
} | null {
  const url = new URL(window.location.href);
  const raw = url.searchParams.get("steamLink");
  if (raw === null) return null;
  const sid = url.searchParams.get("sid");
  const attempt = url.searchParams.get("a");
  url.searchParams.delete("steamLink");
  url.searchParams.delete("sid");
  url.searchParams.delete("a");
  window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  const result = RESULTS.has(raw as SteamLinkResult) ? (raw as SteamLinkResult) : "fail";
  const pending = pendingSignIns();
  let entry = attempt ? pending.find((p) => p.attempt === attempt) : undefined;
  // An attempt started by the page code before attempt ids (a tab open across an update) has no
  // id: its return is told apart the way it was then - by sid, or by this tab not having started
  // a sync-panel sign-in.
  if (!entry) {
    const legacy = pending.filter((p) => !p.attempt).pop();
    let panelReturn: string | null = null;
    try {
      panelReturn = sessionStorage.getItem(RETURN_KEY);
    } catch {}
    if (legacy && (sid !== null || !panelReturn)) entry = legacy;
  }
  if (entry) {
    const { token, view, remember } = entry;
    if (sid !== null && result === "ok" && isSteamId64(sid))
      return { result, signIn: { token, view, remember, sid } };
    dropPendingSignIn(token);
    return { result: result === "ok" ? "fail" : result, signIn: { token, view, remember } };
  }
  if (sid !== null) return null;
  let saved: { steamId?: unknown; view?: unknown } = {};
  try {
    saved = JSON.parse(sessionStorage.getItem(RETURN_KEY) ?? "{}") ?? {};
    sessionStorage.removeItem(RETURN_KEY);
  } catch {}
  return {
    result,
    steamId: isSteamId64(saved.steamId) ? saved.steamId : undefined,
    view: saved.view === "library" || saved.view === "wishlist" ? saved.view : undefined,
  };
}
