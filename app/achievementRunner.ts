import type { AchievementBatch } from "./achievements";
import type { AchievementInfo } from "./types";

// Games per request to /api/achievements - small enough that progress moves every second or two
// and a stopped run loses little; the route still paces the per-game Steam calls itself.
export const ACHIEVEMENT_BATCH = 20;
// Waits after Steam refuses more requests (the key is shared by every visitor, so backing off is
// everyone's business): its own Retry-After when given, else growing steps. There's no fixed
// budget assumed - a run just goes until Steam says stop.
const BLOCKED_WAIT_MS = [60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000];
// A request that failed outright (network, platform error) - a short pause, and after a few in a
// row the run ends; the next load or the browser coming back online starts another.
const NET_RETRY_MS = 5_000;
const MAX_NET_FAILS = 3;

export type AchievementRunStatus = {
  done: number;
  total: number;
  waiting?: "blocked" | "offline";
};
export type AchievementRun = {
  steamId: string;
  // False once a later load, an account switch or a refresh has replaced this run.
  live: () => boolean;
  // What's due now, most wanted first, minus what this run already asked about.
  plan: (attempted: Set<number>) => number[];
  record: (batch: AchievementBatch) => void;
  onStatus: (status: AchievementRunStatus | null) => void;
  onChecking: (appids: number[]) => void;
};

export type AchievementAnswer = {
  achievements?: Record<string, AchievementInfo | null>;
  private?: number[];
  blocked?: boolean;
  retryAfter?: number;
};

// One /api/achievements answer for the games asked, as results. Left unanswered: after a refusal,
// simply not reached yet (not a failure); otherwise Steam had trouble with that one game.
export function answerToBatch(asked: number[], d: AchievementAnswer): AchievementBatch {
  const privateIds = (Array.isArray(d.private) ? d.private : []).filter((id) => asked.includes(id));
  const ok: Record<number, AchievementInfo> = {};
  const none: number[] = [];
  for (const [key, v] of Object.entries(d.achievements ?? {})) {
    const id = Number(key);
    if (!asked.includes(id) || privateIds.includes(id)) continue;
    if (v === null) none.push(id);
    else ok[id] = v;
  }
  const answered = new Set([...Object.keys(ok).map(Number), ...none, ...privateIds]);
  const failed = d.blocked ? [] : asked.filter((id) => !answered.has(id));
  return { ok, none, private: privateIds, failed };
}
export const batchSize = (b: AchievementBatch) =>
  Object.keys(b.ok).length + b.none.length + b.private.length + b.failed.length;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const online = () => typeof navigator === "undefined" || navigator.onLine !== false;
// Waits up to ms, a second at a time, giving up early once the run is replaced (or, if given,
// once `until` holds - the browser came back online).
async function waitWhile(live: () => boolean, ms: number, until?: () => boolean) {
  for (let left = ms; left > 0 && live() && !until?.(); left -= 1000)
    await sleep(Math.min(left, 1000));
}

// One browser runs one pass per account at a time - its own lock, apart from the sync-conflict
// lock, so a long pass never holds up saving a rating or resolving a conflict. Another tab (or a
// refresh in this one) waits its turn and then only finds what's still due, so nothing is asked
// twice; a tab closing mid-pass lets the next one pick up where it stopped.
async function withRunLock(steamId: string, fn: () => Promise<void>) {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks) return fn();
  await locks.request(`achievementChecks:${steamId}`, fn);
}

export async function runAchievementChecks(run: AchievementRun): Promise<void> {
  await withRunLock(run.steamId, async () => {
    if (!run.live()) return;
    const attempted = new Set<number>();
    let done = 0;
    let blockedStep = 0;
    let netFails = 0;
    try {
      while (run.live()) {
        const targets = run.plan(attempted);
        if (!targets.length) break;
        const total = done + targets.length;
        if (!online()) {
          run.onStatus({ done, total, waiting: "offline" });
          await waitWhile(run.live, 60 * 60_000, online);
          continue;
        }
        run.onStatus({ done, total });
        const batch = targets.slice(0, ACHIEVEMENT_BATCH);
        run.onChecking(batch);
        let d: AchievementAnswer | null = null;
        try {
          const r = await fetch(
            `/api/achievements?steamid=${encodeURIComponent(run.steamId)}&appids=${batch.join(",")}`,
          );
          d = r.ok ? await r.json() : null;
        } catch {
          d = null;
        }
        run.onChecking([]);
        if (!run.live()) return;
        if (!d) {
          if (!online()) continue;
          // The same batch is asked again after a pause. Only once the retries are spent is it
          // written down as failed - a request cut off by a reload or a closing tab marks nothing.
          netFails++;
          if (netFails >= MAX_NET_FAILS) {
            run.record({ ok: {}, none: [], private: [], failed: batch });
            break;
          }
          await waitWhile(run.live, NET_RETRY_MS * netFails);
          continue;
        }
        netFails = 0;
        const result = answerToBatch(batch, d);
        run.record(result);
        for (const id of [
          ...Object.keys(result.ok).map(Number),
          ...result.none,
          ...result.private,
          ...result.failed,
        ])
          attempted.add(id);
        done += batchSize(result);
        if (d.blocked) {
          const wait = Math.max(
            (d.retryAfter ?? 0) * 1000,
            BLOCKED_WAIT_MS[Math.min(blockedStep, BLOCKED_WAIT_MS.length - 1)],
          );
          blockedStep++;
          run.onStatus({ done, total: done + run.plan(attempted).length, waiting: "blocked" });
          await waitWhile(run.live, wait);
        } else blockedStep = 0;
      }
    } finally {
      run.onChecking([]);
      run.onStatus(null);
    }
  });
}
