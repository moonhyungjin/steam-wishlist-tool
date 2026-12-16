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
// this cookie, so a sign-in finished in another browser (or replayed by someone else) does nothing.
export const NONCE_COOKIE = "steam_link_nonce";
export const COOKIE_PATH = "/api/auth/steam";
export const NONCE_RE = TOKEN_RE;
