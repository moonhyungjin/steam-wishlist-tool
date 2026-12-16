import { TOKEN_RE } from "../../../syncAuth";
import { redisKeys } from "../../../redisKeys";

export { envBlocked, getRedis, incrInWindow } from "../../../serverUtil";

// One sign-in attempt, between /start and /callback: which account it is for and which browser
// token gets authorized if Steam confirms it. Single use, gone after 10 minutes.
// steamId null: a sign-in to find out which account it is (the button next to the ID field). The
// browser sends, as hashes, the token it already holds for each account it has used (candidates);
// whichever account Steam confirms gets that account's own token, or tokenHash - a fresh one - if
// the browser has none for it. An entry stored by the code before this has no candidates and a
// steamId, and is read as it always was.
export type PendingLink = {
  steamId: string | null;
  tokenHash: string;
  candidates?: Record<string, string>;
};
// At most this many accounts' tokens per sign-in.
export const MAX_CANDIDATES = 20;
export const PENDING_TTL_SECONDS = 10 * 60;
export const pendingKey = redisKeys.steamLink;

// Ties the attempt to the browser that started it: /callback only accepts a nonce that matches
// its cookie, so a sign-in finished in another browser (or replayed by someone else) does nothing.
// One cookie per attempt, named after it, so attempts started in several tabs of one browser don't
// overwrite each other's. NONCE_COOKIE alone is the one name the code before this used; a cookie
// under it is still accepted (never set again), for an attempt started just before an update.
export const NONCE_COOKIE = "steam_link_nonce";
export const COOKIE_PATH = "/api/auth/steam";
export const NONCE_RE = TOKEN_RE;
// The attempt's id: the start of its nonce. Not enough to finish the attempt with (that takes the
// whole nonce, in the cookie), only to tell attempts apart - in the cookie's name, and on the
// way back for the page (?a=), which keeps each attempt's own state under it.
export const attemptId = (nonce: string) => nonce.slice(0, 16);
export const nonceCookie = (nonce: string) => `${NONCE_COOKIE}_${attemptId(nonce)}`;
