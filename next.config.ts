import type { NextConfig } from "next";
import { PHASE_PRODUCTION_BUILD } from "next/constants";

// Build-time half of the environment check (the run-time half is redisEnvProblem in
// app/redisKeys.ts). The Redis key prefix - which data a deployment reads and writes - comes from
// VERCEL_ENV, so a Vercel build without a valid one fails here: the deployment never goes live and
// the previous one keeps serving. A local `next build`, `next dev` or a CI run elsewhere isn't on
// Vercel and is never affected.
//
// The environment the build was made for is also inlined into the server code (SWT_BUILT_FOR), so
// at run time a deployment refuses user data if its prefix doesn't match what it was built for.
const ENVIRONMENTS = ["production", "preview", "development"];
const PRODUCTION_BRANCH = "main";

export default function config(phase: string): NextConfig {
  // VERCEL=1 comes with Vercel's system variables; if they aren't exposed at all it's missing too,
  // so the build directory Vercel uses (/vercel/path0, not a documented contract) is checked as
  // well. When neither shows, the run-time domain check is what catches a production deployment.
  const onVercel =
    process.env.VERCEL === "1" || process.cwd().replace(/\\/g, "/").startsWith("/vercel/");
  const vercelEnv = process.env.VERCEL_ENV ?? "";
  if (phase === PHASE_PRODUCTION_BUILD && onVercel) {
    if (!ENVIRONMENTS.includes(vercelEnv))
      throw new Error(
        `VERCEL_ENV is "${vercelEnv}" on a Vercel build - expected one of ${ENVIRONMENTS.join(", ")}. ` +
          `Enable "Automatically expose System Environment Variables" in the project settings.`,
      );
    // Production data written by a build of any other branch would be unreviewed code.
    const ref = process.env.VERCEL_GIT_COMMIT_REF;
    if (vercelEnv === "production" && ref && ref !== PRODUCTION_BRANCH)
      throw new Error(
        `A production build of branch "${ref}" - production builds only come from ${PRODUCTION_BRANCH}.`,
      );
    // Shows in Vercel's build log: proof the check ran, and for which environment.
    console.log(`[env check] Vercel build for ${vercelEnv}${ref ? ` (branch ${ref})` : ""}`);
  } else if (phase === PHASE_PRODUCTION_BUILD)
    console.log("[env check] not a Vercel build - no environment inlined");
  return {
    env: { SWT_BUILT_FOR: onVercel && ENVIRONMENTS.includes(vercelEnv) ? vercelEnv : "" },
  };
}
