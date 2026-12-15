// Server-only: "Sign in through Steam" (OpenID 2.0). Steam only ever tells us which Steam ID signed
// in - the password and Steam Guard code are entered on steamcommunity.com, never here - and that is
// all this app uses it for: proving a browser belongs to the account whose ID64 it is viewing, so
// that browser may write the synced record (see app/syncAuth.ts).

import { PRODUCTION_URL } from "./siteMeta";

export const STEAM_OPENID = "https://steamcommunity.com/openid/login";
const NS = "http://specs.openid.net/auth/2.0";
const IDENTIFIER_SELECT = "http://specs.openid.net/auth/2.0/identifier_select";
const CLAIMED_ID_RE = /^https:\/\/steamcommunity\.com\/openid\/id\/(\d{17})$/;
export const CALLBACK_PATH = "/api/auth/steam/callback";
// The assertion fields that must be covered by Steam's signature for the checks below to mean
// anything.
const MUST_BE_SIGNED = [
  "op_endpoint",
  "claimed_id",
  "identity",
  "return_to",
  "response_nonce",
  "assoc_handle",
];

// The origins this app may run the sign-in on. Taken from Vercel's own system env vars (or the
// dev server), never from the request's Host header alone - a forged Host would otherwise make
// Steam send the assertion back to an origin of the attacker's choosing.
export function allowedOrigins(): Set<string> {
  const out = new Set<string>([PRODUCTION_URL]);
  for (const host of [
    process.env.VERCEL_PROJECT_PRODUCTION_URL,
    process.env.VERCEL_BRANCH_URL,
    process.env.VERCEL_URL,
  ])
    if (host) out.add(`https://${host}`);
  if (process.env.NODE_ENV !== "production") {
    out.add("http://localhost:3000");
    out.add("http://127.0.0.1:3000");
  }
  return out;
}

export function loginUrl(origin: string, nonce: string): string {
  const u = new URL(STEAM_OPENID);
  u.search = new URLSearchParams({
    "openid.ns": NS,
    "openid.mode": "checkid_setup",
    "openid.return_to": `${origin}${CALLBACK_PATH}?n=${nonce}`,
    "openid.realm": `${origin}/`,
    "openid.identity": IDENTIFIER_SELECT,
    "openid.claimed_id": IDENTIFIER_SELECT,
  }).toString();
  return u.toString();
}

export type VerifyResult = { ok: true; steamId: string } | { ok: false; reason: string };

// Checks Steam's answer on our callback URL. `params` is the callback's query string. Everything
// is checked locally first, then Steam itself confirms the signature (check_authentication) - the
// local checks alone prove nothing, since anyone can craft these parameters.
export async function verifyAssertion(
  params: URLSearchParams,
  expected: { origin: string; nonce: string },
  fetchImpl: typeof fetch = fetch,
): Promise<VerifyResult> {
  const p = (k: string) => params.get(`openid.${k}`);
  if (p("ns") !== NS) return { ok: false, reason: "ns" };
  if (p("mode") !== "id_res") return { ok: false, reason: "mode" };
  if (p("op_endpoint") !== STEAM_OPENID) return { ok: false, reason: "op_endpoint" };

  let returnTo: URL;
  try {
    returnTo = new URL(p("return_to") ?? "");
  } catch {
    return { ok: false, reason: "return_to" };
  }
  if (
    returnTo.origin !== expected.origin ||
    returnTo.pathname !== CALLBACK_PATH ||
    [...returnTo.searchParams.keys()].join() !== "n" ||
    returnTo.searchParams.get("n") !== expected.nonce ||
    params.get("n") !== expected.nonce
  )
    return { ok: false, reason: "return_to" };

  const claimed = p("claimed_id") ?? "";
  const match = CLAIMED_ID_RE.exec(claimed);
  if (!match || p("identity") !== claimed) return { ok: false, reason: "claimed_id" };

  const signed = new Set((p("signed") ?? "").split(","));
  if (!MUST_BE_SIGNED.every((f) => signed.has(f))) return { ok: false, reason: "signed" };

  const body = new URLSearchParams();
  for (const [k, v] of params) if (k.startsWith("openid.")) body.set(k, v);
  body.set("openid.mode", "check_authentication");
  let text: string;
  try {
    const r = await fetchImpl(STEAM_OPENID, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) return { ok: false, reason: "steam_http" };
    text = await r.text();
  } catch {
    return { ok: false, reason: "steam_unreachable" };
  }
  // Key-value form: one "key:value" per line. Only an exact is_valid:true line counts.
  const valid = text.split(/\r?\n/).some((line) => line.trim() === "is_valid:true");
  if (!valid) return { ok: false, reason: "invalid" };
  return { ok: true, steamId: match[1] };
}
