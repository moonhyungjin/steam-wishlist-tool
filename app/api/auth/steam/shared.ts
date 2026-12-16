import { TOKEN_RE } from "../../../syncAuth";
import { redisKeys } from "../../../redisKeys";

export { envBlocked, getRedis, incrInWindow } from "../../../serverUtil";

// One sign-in attempt, between /start and /callback: which account it is for and which browser
// token gets authorized if Steam confirms it. Single use, gone after 10 minutes.
export type PendingLink = { steamId: string; tokenHash: string };
export const PENDING_TTL_SECONDS = 10 * 60;
export const pendingKey = redisKeys.steamLink;

// Ties the attempt to the browser that started it: /callback only accepts a nonce that matches
// this cookie, so a sign-in finished in another browser (or replayed by someone else) does nothing.
export const NONCE_COOKIE = "steam_link_nonce";
export const COOKIE_PATH = "/api/auth/steam";
export const NONCE_RE = TOKEN_RE;
