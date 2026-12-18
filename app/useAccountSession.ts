"use client";
import { useEffect, useState } from "react";
import type { Profile, View } from "./types";
import { useSyncedData } from "./useSyncedData";
import {
  STEAM_LINK_MESSAGES,
  confirmSteamSignIn,
  rememberSteamLinkReturn,
  startSteamSignIn,
  type SteamLinkResult,
  type takeSteamLinkReturn,
} from "./steamLink";

type LinkReturn = NonNullable<ReturnType<typeof takeSteamLinkReturn>>;

// Which Steam account this tab shows, and everything about that account that isn't one of its
// lists: the id box (steamId - may hold another, not yet loaded id), the account whose data is on
// screen (activeId, kept by useSyncedData with that account's synced maps), its profile card, the
// Steam sign-ins, and the switch from one account to another (accountEpoch counts those).
// The page clears its own per-account state - the lists, their caches, the achievement pass - in
// onSwitch. listLoaded/requestLoad: after a sign-in, whether the current tab's list is already the
// signed-in account's, and how to load it when not.
export function useAccountSession({
  view,
  onSwitch,
  listLoaded,
  requestLoad,
}: {
  view: View;
  onSwitch: (id: string) => void;
  listLoaded: boolean;
  requestLoad: () => void;
}) {
  // Shared across both tabs - one Steam account, viewed two ways.
  const [steamId, setSteamId] = useState("");
  const sync = useSyncedData(steamId);
  const { activeId, activeSyncIdRef, resetPerAccountStateIfIdChanged, syncFromServer } = sync;
  const [rememberMe, setRememberMe] = useState(true);
  // Reopens the credential form after data's already loaded for this tab (it auto-hides on
  // success) so the user can switch accounts or re-enter a key without a dedicated logout step.
  const [editingCreds, setEditingCreds] = useState(false);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [profileError, setProfileError] = useState("");
  const [profileLoading, setProfileLoading] = useState(false);
  // Bumped on every real account switch (not while an id is being typed): poll and 룰렛 state
  // from the previous account is dropped when it changes.
  const [accountEpoch, setAccountEpoch] = useState(0);
  // How the "Steam으로 로그인" round trip that brought the user back here went (see app/steamLink.ts).
  const [steamLinkResult, setSteamLinkResult] = useState<SteamLinkResult | null>(null);
  // "Steam으로 로그인" next to the ID field: signs in without naming an account, and on the way
  // back (once the server confirms the sign-in) opens the account Steam confirmed - see
  // app/steamLink.ts. signInNotice is how that went, shown under the account header.
  const [signingIn, setSigningIn] = useState(false);
  const [signInNotice, setSignInNotice] = useState<{ tone: "ok" | "warn"; text: string } | null>(
    null,
  );
  const [signedInId, setSignedInId] = useState<string | null>(null);

  // Makes `id` the account on screen. Only a real change clears the previous account's state:
  // the synced maps (resetPerAccountStateIfIdChanged, which keeps that account's unsent changes and
  // conflicts under it), its profile card and a sign-in notice about it, and - through onSwitch -
  // the page's lists and caches. Whichever way the account changes: an id typed in and loaded, or
  // a Steam sign-in (which then shows its own notice).
  function switchAccount(id: string) {
    resetPerAccountStateIfIdChanged(id, () => {
      setAccountEpoch((n) => n + 1);
      setProfile(null);
      setProfileError("");
      setSignInNotice(null);
      onSwitch(id);
    });
  }

  function openCredsForm() {
    // "이 정보 저장" being off at the last fetch means the id was a one-time thing, not something
    // to keep showing back - clear the field so reopening the form to switch accounts starts blank
    // instead of silently re-offering the id that was just told not to be remembered.
    if (!rememberMe) setSteamId("");
    setEditingCreds(true);
  }

  // The profile card is a nice-to-have: fire-and-forget, never something a load waits on.
  function fetchProfile(id: string, live: () => boolean, reportErrors: boolean) {
    if (reportErrors) {
      setProfileError("");
      setProfileLoading(true);
    }
    fetch(`/api/profile?steamid=${encodeURIComponent(id)}`)
      .then((r) => r.json().then((d) => ({ ok: r.ok, d })))
      .then(({ ok, d }) => {
        if (!live()) return;
        if (ok && d.profile) setProfile(d.profile);
        else if (reportErrors) {
          setProfile(null);
          setProfileError(d.error ?? "프로필을 가져오지 못했습니다. Steam ID64를 확인하세요.");
        }
      })
      .catch(() => {
        if (!live() || !reportErrors) return;
        setProfile(null);
        setProfileError("프로필을 가져오지 못했습니다. 네트워크 상태를 확인하세요.");
      })
      .finally(() => {
        if (reportErrors && live()) setProfileLoading(false);
      });
  }

  async function steamSignIn() {
    setSignInNotice(null);
    setSigningIn(true);
    const err = await startSteamSignIn(view, rememberMe);
    if (err) {
      setSignInNotice({ tone: "warn", text: err });
      setSigningIn(false);
    }
  }
  // Confirms the sync record of the account on screen (the sync panel and banner), not the id box.
  function steamLogin() {
    rememberSteamLinkReturn(activeId, view);
    return sync.startSteamLogin(activeId);
  }

  // Back from Steam's sign-in page (read once at mount by the page): what it says about the
  // account. The page restores the tab it was started from itself.
  function restoreLinkReturn(linkReturn: LinkReturn) {
    const signIn = linkReturn.signIn;
    if (!signIn) {
      setSteamLinkResult(linkReturn.result);
      return;
    }
    setRememberMe(signIn.remember);
    const sid = signIn.sid;
    if (!sid) {
      setSignInNotice({ tone: "warn", text: STEAM_LINK_MESSAGES[linkReturn.result] });
      return;
    }
    setSignInNotice({ tone: "ok", text: "Steam 로그인을 확인하고 있어요…" });
    void confirmSteamSignIn(sid, signIn.token).then((ok) =>
      ok ? setSignedInId(sid) : setSignInNotice({ tone: "warn", text: STEAM_LINK_MESSAGES.fail }),
    );
  }

  // Back from a sign-in that named no account, and the server confirmed it: open that account the
  // way typing its id and pressing 가져오기 would (the per-account reset, the profile, the list and,
  // on the library tab, the synced data), with the same reset as typing another id. Signing in as
  // the account already open only refreshes its sync state, unless its list still has to be loaded.
  useEffect(() => {
    if (!signedInId) return;
    const id = signedInId;
    const prev = activeSyncIdRef.current;
    /* eslint-disable react-hooks/set-state-in-effect */
    setSignedInId(null);
    setSigningIn(false);
    switchAccount(id);
    setSteamId(id);
    setEditingCreds(false);
    if (prev === id && listLoaded) syncFromServer(id);
    else requestLoad();
    setSignInNotice({
      tone: "ok",
      text:
        prev && prev !== id
          ? `Steam 로그인으로 확인한 계정(${id})으로 바꿨어요.`
          : "Steam 로그인을 확인했어요. 바꾼 내용이 이 계정의 기록에 저장돼요.",
    });
    /* eslint-enable react-hooks/set-state-in-effect */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signedInId]);

  return {
    steamId,
    setSteamId,
    activeId,
    accountEpoch,
    switchAccount,
    rememberMe,
    setRememberMe,
    editingCreds,
    setEditingCreds,
    openCredsForm,
    profile,
    profileError,
    profileLoading,
    fetchProfile,
    signingIn,
    signInNotice,
    dismissSignInNotice: () => setSignInNotice(null),
    steamSignIn,
    steamLogin,
    steamLinkResult,
    dismissSteamLinkResult: () => setSteamLinkResult(null),
    restoreLinkReturn,
    sync,
  };
}
