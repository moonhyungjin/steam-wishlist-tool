import { DEFAULT_COUNTRY } from "./countries";
import { PRODUCTION_URL } from "./siteMeta";
import type { SyncMapName } from "./syncOps";

// Every Redis key the app reads or writes, in one place, so a new access path can't forget the
// environment prefix. Server-only in practice (reads Vercel's env), but has no server imports.
//
// Previews and local runs share production's Upstash database, so anything users create lives
// under a per-environment prefix. Production keeps the bare keys it has always used, so existing
// records and every poll link already shared keep working.
//   production (VERCEL_ENV)            ""          unchanged
//   preview    (VERCEL_ENV)            "preview:"  unchanged for sync/auth; now polls too
//   next dev / vercel dev              "dev:"      unchanged for sync/auth; now polls too
//   anything else (a local `next start`, a test run - no VERCEL_ENV at all)   "local:"
// The last one used to be "", i.e. production's own keys, whenever .env.local held the real
// database's credentials.
export function envPrefix(): string {
  const vercelEnv = process.env.VERCEL_ENV;
  if (vercelEnv === "production") return "";
  if (vercelEnv === "preview") return "preview:";
  if (vercelEnv === "development" || process.env.NODE_ENV === "development") return "dev:";
  return "local:";
}

const scoped = (key: string) => `${envPrefix()}${key}`;

// Domains that only ever serve the production deployment: the public one, plus the Vercel aliases
// of the project and of its main branch (behind Vercel's login, but production all the same).
const PRODUCTION_HOSTS = new Set([
  new URL(PRODUCTION_URL).hostname,
  "steam-wishlist-tool-hawawa1.vercel.app",
  "steam-wishlist-tool-git-main-hawawa1.vercel.app",
]);
const PREFIX_FOR: Record<string, string> = {
  production: "",
  preview: "preview:",
  development: "dev:",
};

// Why this deployment must not touch user data right now, or null if it may. Both checks can only
// refuse - neither ever picks production's keys, so a missing variable never means "production":
// - built for: VERCEL_ENV as it was when this build ran on Vercel, inlined by next.config.ts (""
//   for a build that didn't run on Vercel). The prefix at run time must be that environment's.
// - host: a production domain must run with production's prefix. Covers a deployment whose
//   Vercel variables weren't exposed at all - neither the build nor the server can tell it's on
//   Vercel then. The host is only ever a reason to refuse, never to use production's data.
export function redisEnvProblem(host: string | null | undefined): string | null {
  const prefix = envPrefix();
  const builtFor = process.env.SWT_BUILT_FOR ?? "";
  if (builtFor && prefix !== (PREFIX_FOR[builtFor] ?? "?"))
    return `built for ${builtFor}, running with prefix "${prefix}"`;
  const name = (host ?? "").toLowerCase().replace(/:\d+$/, "");
  const productionUrl = process.env.VERCEL_PROJECT_PRODUCTION_URL?.toLowerCase();
  if ((PRODUCTION_HOSTS.has(name) || name === productionUrl) && prefix !== "")
    return `production host ${name}, running with prefix "${prefix}"`;
  return null;
}

export const redisKeys = {
  // Synced record (app/api/sync): `sync2:{id}` marks that it exists, one hash per map. `sync:{id}`
  // is the whole-record JSON from before per-entry ops, read once to seed the hashes.
  syncMeta: (steamId: string) => scoped(`sync2:${steamId}`),
  syncMap: (steamId: string, map: SyncMapName) => scoped(`sync2:${steamId}:${map}`),
  syncLegacy: (steamId: string) => scoped(`sync:${steamId}`),
  // Games Steam answered as private (appid -> when that check was sent, ms). Written only by
  // /api/achievements; never served. See PRIVATE_SCRIPT there.
  achievementPrivate: (steamId: string) => scoped(`achpriv:${steamId}`),
  // Write authorization (app/syncAuth.ts).
  authLegacy: (steamId: string) => scoped(`syncauth:${steamId}`),
  authTokens: (steamId: string) => scoped(`syncauth2:${steamId}`),
  authVerified: (steamId: string) => scoped(`syncauth2v:${steamId}`),
  // Steam sign-in (app/api/auth/steam).
  steamLink: (nonce: string) => scoped(`steamlink:${nonce}`),
  steamLoginRate: (ip: string) => scoped(`ratelimit:steamlogin:${ip}`),
  // Polls and each creator's list of them.
  poll: (pollId: string) => scoped(`poll:${pollId}`),
  myPolls: (steamId: string) => scoped(`mypolls:${steamId}`),

  // Shared by every environment on purpose: public store data that is the same for everyone, so a
  // preview filling it helps production and nothing about it can leak between users.
  // KR keeps the original bare `price:{appid}` (everything cached before regions existed was KR).
  lowestPrice: (country: string, appid: number) =>
    country === DEFAULT_COUNTRY ? `price:${appid}` : `price:${country}:${appid}`,
  metacritic: (appid: number) => `metacritic:${appid}`,
};
