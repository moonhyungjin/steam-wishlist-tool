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
// One entry per attempt (the last few), since every tab shares the key: a sign-in started in
// another tab meanwhile neither overwrites this one's fresh token nor gets taken by its return.
const SIGN_IN_KEY = "steamSignIn";
const SIGN_IN_MAX_AGE_MS = 30 * 60 * 1000;
const MAX_PENDING = 3;
// The server takes at most this many (MAX_CANDIDATES in app/api/auth/steam/shared.ts).
const MAX_CANDIDATES = 20;
type PendingSignIn = { token: string; view: View; remember: boolean; at: number };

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
    if (!r.ok || typeof d.url !== "string") return d.error ?? "Steam 로그인을 시작하지 못했어요.";
    window.location.href = d.url;
    return null;
  } catch {
    return "Steam 로그인을 시작하지 못했어요. 네트워크 상태를 확인해 주세요.";
  }
}

// After a sign-in that named no account: the URL's sid says which account Steam confirmed, but a
// URL is easy to make up - so it only counts once /api/sync confirms that a token this browser
// holds is now verified for it: the one it already had for that account, else one of the fresh
// ones pending, which then becomes this account's token (and its attempt is done). true = this
// browser is now Steam-verified for sid.
export async function confirmSteamSignIn(sid: string, fresh: string[]): Promise<boolean> {
  const own = peekSyncToken(sid);
  const tokens = [...new Set([...(own ? [own] : []), ...[...fresh].reverse()])];
  for (const token of tokens) {
    try {
      const r = await fetch(`/api/sync?steamid=${encodeURIComponent(sid)}`, {
        headers: { "x-sync-token": token },
      });
      const d = await r.json().catch(() => null);
      if (!r.ok || d?.linked !== true || d?.verified !== true) continue;
      if (token !== own && !setSyncToken(sid, token)) return false;
      // The attempt that linked it: its fresh token, or (own token reused) the latest one.
      dropPendingSignIn(token === own ? fresh[fresh.length - 1] : token);
      return true;
    } catch {}
  }
  // Not confirmed: this attempt is over (a later made-up link must not find it still pending).
  if (fresh.length) dropPendingSignIn(fresh[fresh.length - 1]);
  return false;
}

// Reads the result the server put in the URL (once: the param is removed right away, so a reload
// doesn't show it again) together with where the user was. null when this load isn't a return
// from Steam.
// A return from a sign-in that named no account comes with signIn: the fresh tokens pending, the
// tab and "이 정보 저장" from before the trip, and sid if Steam confirmed an account (still to be
// checked with confirmSteamSignIn). Told apart from the sync panel's sign-in by sid, or - for a
// failed one, which has none - by this tab not having started a panel sign-in. An sid with no
// sign-in pending is ignored.
export function takeSteamLinkReturn(): {
  result: SteamLinkResult;
  steamId?: string;
  view?: View;
  signIn?: { tokens: string[]; view: View; remember: boolean; sid?: string };
} | null {
  const url = new URL(window.location.href);
  const raw = url.searchParams.get("steamLink");
  if (raw === null) return null;
  const sid = url.searchParams.get("sid");
  url.searchParams.delete("steamLink");
  url.searchParams.delete("sid");
  window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  const result = RESULTS.has(raw as SteamLinkResult) ? (raw as SteamLinkResult) : "fail";
  let panelReturn: string | null = null;
  try {
    panelReturn = sessionStorage.getItem(RETURN_KEY);
  } catch {}
  const pending = pendingSignIns();
  const latest = pending[pending.length - 1];
  if (sid !== null) {
    if (!latest || result !== "ok" || !isSteamId64(sid)) return null;
    const tokens = pending.map((p) => p.token);
    return { result, signIn: { tokens, view: latest.view, remember: latest.remember, sid } };
  }
  if (!panelReturn && latest) {
    dropPendingSignIn(latest.token);
    const failed = result === "ok" ? "fail" : result;
    return { result: failed, signIn: { tokens: [], view: latest.view, remember: latest.remember } };
  }
  let saved: { steamId?: unknown; view?: unknown } = {};
  try {
    saved = JSON.parse(panelReturn ?? "{}") ?? {};
    sessionStorage.removeItem(RETURN_KEY);
  } catch {}
  return {
    result,
    steamId: isSteamId64(saved.steamId) ? saved.steamId : undefined,
    view: saved.view === "library" || saved.view === "wishlist" ? saved.view : undefined,
  };
}
