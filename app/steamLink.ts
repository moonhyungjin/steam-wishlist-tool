"use client";
import type { View } from "./types";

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

// Reads the result the server put in the URL (once: the param is removed right away, so a reload
// doesn't show it again) together with where the user was. null when this load isn't a return
// from Steam.
export function takeSteamLinkReturn(): {
  result: SteamLinkResult;
  steamId?: string;
  view?: View;
} | null {
  const url = new URL(window.location.href);
  const raw = url.searchParams.get("steamLink");
  if (raw === null) return null;
  url.searchParams.delete("steamLink");
  window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  let saved: { steamId?: unknown; view?: unknown } = {};
  try {
    saved = JSON.parse(sessionStorage.getItem(RETURN_KEY) ?? "{}") ?? {};
    sessionStorage.removeItem(RETURN_KEY);
  } catch {}
  return {
    result: RESULTS.has(raw as SteamLinkResult) ? (raw as SteamLinkResult) : "fail",
    steamId:
      typeof saved.steamId === "string" && /^\d{17}$/.test(saved.steamId)
        ? saved.steamId
        : undefined,
    view: saved.view === "library" || saved.view === "wishlist" ? saved.view : undefined,
  };
}
