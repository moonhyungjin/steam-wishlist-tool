import { NextRequest, NextResponse } from "next/server";
import { linkVerified } from "../../../../syncAuth";
import { allowedOrigins, verifyAssertion } from "../../../../steamOpenId";
import { PRODUCTION_URL } from "../../../../siteMeta";
import {
  COOKIE_PATH,
  NONCE_COOKIE,
  NONCE_RE,
  envBlocked,
  getRedis,
  pendingKey,
  type PendingLink,
} from "../shared";

// Steam sends the browser back here after the sign-in. If Steam confirms that the signed-in
// account is the one /start was called for, the browser token remembered there gets authorized
// (as verified) for that account's synced record. Always ends on the home page with
// ?steamLink=ok|mismatch|expired|fail - the page reads it once and shows the result. A sign-in
// that didn't name an account links whichever one Steam confirmed and adds &sid= with its id; the
// page doesn't take that id's word for it, but asks /api/sync whether its token is now verified.
export async function GET(request: NextRequest) {
  const origin = request.nextUrl.origin;
  const home = new URL("/", allowedOrigins().has(origin) ? origin : PRODUCTION_URL);
  const finish = (result: "ok" | "mismatch" | "expired" | "fail", sid?: string) => {
    home.searchParams.set("steamLink", result);
    if (sid) home.searchParams.set("sid", sid);
    const res = NextResponse.redirect(home, 303);
    res.cookies.set(NONCE_COOKIE, "", { path: COOKIE_PATH, maxAge: 0 });
    return res;
  };
  if (!allowedOrigins().has(origin)) return finish("fail");

  const nonce = request.nextUrl.searchParams.get("n") ?? "";
  const cookieNonce = request.cookies.get(NONCE_COOKIE)?.value ?? "";
  if (!NONCE_RE.test(nonce) || nonce !== cookieNonce) return finish("expired");

  // Wrong environment: back home as a failed sign-in, before any Redis access.
  if (envBlocked(request)) return finish("fail");
  const client = getRedis();
  if (!client) return finish("fail");
  // A Redis error must still end on the home page (with the cookie cleared), not a raw 500.
  try {
    // Taken out before Steam is asked, so the same assertion can never be used twice - not even
    // when two requests with it arrive at once, or when the check below fails.
    const pending = await client.getdel<PendingLink>(pendingKey(nonce));
    if (!pending) return finish("expired");
    // The user cancelled on Steam's page.
    if (request.nextUrl.searchParams.get("openid.mode") === "cancel") return finish("fail");

    const result = await verifyAssertion(request.nextUrl.searchParams, { origin, nonce });
    if (!result.ok) return finish("fail");
    if (pending.steamId == null) {
      // The account's own token if this browser has one, never another account's.
      const hash = pending.candidates?.[result.steamId] ?? pending.tokenHash;
      await linkVerified(client, result.steamId, hash, Date.now());
      return finish("ok", result.steamId);
    }
    if (result.steamId !== pending.steamId) return finish("mismatch");

    await linkVerified(client, pending.steamId, pending.tokenHash, Date.now());
    return finish("ok");
  } catch {
    return finish("fail");
  }
}
