import { NextRequest, NextResponse } from "next/server";
import { randomBytes } from "node:crypto";
import { TOKEN_RE, hashToken } from "../../../../syncAuth";
import { redisKeys } from "../../../../redisKeys";
import { allowedOrigins, loginUrl } from "../../../../steamOpenId";
import { isSteamId64 } from "../../../../constants";
import {
  COOKIE_PATH,
  MAX_CANDIDATES,
  PENDING_TTL_SECONDS,
  attemptId,
  envBlocked,
  getRedis,
  incrInWindow,
  nonceCookie,
  pendingKey,
  type PendingLink,
} from "../shared";

// Starts "Steam으로 로그인", either for one account ({ steamId }, the sync panel) or to find out
// which account it is ({ signIn: true, candidates }, next to the ID field): remembers which browser
// token to authorize, and returns the steamcommunity.com URL the page navigates to. See ../callback
// for the other half.
const RATE_LIMIT = 20; // attempts per IP per window
const RATE_WINDOW_SECONDS = 10 * 60;

export async function POST(request: NextRequest) {
  const origin = request.nextUrl.origin;
  if (!allowedOrigins().has(origin))
    return NextResponse.json(
      { error: "이 주소에서는 Steam 로그인을 쓸 수 없어요." },
      { status: 400 },
    );
  // Only this app's own pages may start a sign-in. The required custom header below already forces
  // a CORS preflight for cross-site callers; these headers are checked as well when present.
  const reqOrigin = request.headers.get("origin");
  const fetchSite = request.headers.get("sec-fetch-site");
  if ((reqOrigin && reqOrigin !== origin) || (fetchSite && fetchSite !== "same-origin"))
    return NextResponse.json({ error: "잘못된 요청이에요." }, { status: 403 });

  const token = request.headers.get("x-sync-token") ?? "";
  if (!TOKEN_RE.test(token))
    return NextResponse.json({ error: "동기화 토큰이 필요합니다." }, { status: 401 });
  const body = await request.json().catch(() => null);
  const signIn = body?.signIn === true;
  const steamId = signIn ? null : body?.steamId;
  if (!signIn && !isSteamId64(steamId))
    return NextResponse.json({ error: "steamId가 필요합니다." }, { status: 400 });
  const candidates = signIn ? parseCandidates(body?.candidates) : undefined;
  if (signIn && !candidates)
    return NextResponse.json({ error: "잘못된 요청이에요." }, { status: 400 });

  const blocked = envBlocked(request);
  if (blocked) return blocked;
  const client = getRedis();
  if (!client)
    return NextResponse.json({ error: "동기화 서버가 설정되지 않았어요." }, { status: 503 });

  const ip = request.headers.get("x-forwarded-for")?.split(",")[0].trim() || "unknown";
  const rateKey = redisKeys.steamLoginRate(ip);
  const attempts = await incrInWindow(client, rateKey, RATE_WINDOW_SECONDS);
  if (attempts > RATE_LIMIT)
    return NextResponse.json({ error: "잠시 후 다시 시도해 주세요." }, { status: 429 });

  const nonce = randomBytes(32).toString("hex");
  const pending: PendingLink = {
    steamId,
    tokenHash: hashToken(token),
    ...(candidates ? { candidates } : {}),
  };
  await client.set(pendingKey(nonce), pending, { ex: PENDING_TTL_SECONDS });

  const res = NextResponse.json({ url: loginUrl(origin, nonce), attempt: attemptId(nonce) });
  res.cookies.set(nonceCookie(nonce), nonce, {
    httpOnly: true,
    secure: origin.startsWith("https://"),
    // Lax, not Strict: the callback is a top-level navigation coming back from steamcommunity.com.
    sameSite: "lax",
    path: COOKIE_PATH,
    maxAge: PENDING_TTL_SECONDS,
  });
  return res;
}

// [{ steamId, tokenHash }] -> { steamId: tokenHash }, or null if anything in it is malformed.
function parseCandidates(raw: unknown): Record<string, string> | null {
  if (raw === undefined) return {};
  if (!Array.isArray(raw) || raw.length > MAX_CANDIDATES) return null;
  const out: Record<string, string> = {};
  for (const c of raw) {
    if (!isSteamId64(c?.steamId) || typeof c?.tokenHash !== "string" || !TOKEN_RE.test(c.tokenHash))
      return null;
    out[c.steamId] = c.tokenHash;
  }
  return out;
}
