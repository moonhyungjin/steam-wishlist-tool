import { NextRequest, NextResponse } from "next/server";
import { isSteamId64, sleep } from "../../constants";
import {
  NO_KEY_ERROR,
  STEAM_ID_ERROR,
  envBlocked,
  fetchUpstream,
  getRawRedis,
  jsonError,
  parseAppids,
} from "../../serverUtil";
import { redisKeys } from "../../redisKeys";
import { dayNumber } from "../../achievements";

// Answer shape: achievements[appid] is the result ({achieved,total,percent,checkedOn}) or null for
// "no achievements"; an appid left out is unknown for now (Steam trouble). A game Steam answered
// as private is in `private` - and, for pages loaded before that field existed, also null in
// achievements, the only way they ever represented it (they show nothing for null). `blocked`:
// Steam refused further requests; retryAfter (seconds) is its own hint, when it sent one.
//
// Only the official per-game API is used. Steam's answer is the only thing deciding what a game
// shows: a private game's numbers never leave this route, and whatever the shared record still held
// for it is deleted here - checked against Steam, not taken from the caller, so any visitor can
// trigger that cleanup but nobody can choose what it removes.
//
// The private mark: a game Steam answered as private gets its stored value deleted and a mark in
// redisKeys.achievementPrivate, in one script. While marked, /api/sync neither serves nor accepts
// an achievement value for it - whatever an old tab, an offline queue or an older version sends.
// Only this route lifts the mark, on a successful (200) answer from Steam for that game; a 429,
// 5xx, 401, timeout or other 4xx says nothing about privacy and leaves it. Each mark and each lift
// carries the time its Steam request was sent, so a public answer to an older request that
// arrives late can't lift a mark set by a newer one. The mark has no expiry: it only goes away
// when Steam itself says the game is public again, so no queued value can slip in after it lapses.
const PRIVATE_SCRIPT = `
local n = tonumber(ARGV[1])
local i = 2
for k = 1, n do
  local id, t = ARGV[i], tonumber(ARGV[i + 1])
  redis.call('HDEL', KEYS[1], id)
  local cur = tonumber(redis.call('HGET', KEYS[2], id) or '0')
  if t > cur then redis.call('HSET', KEYS[2], id, ARGV[i + 1]) end
  i = i + 2
end
if i <= #ARGV and redis.call('EXISTS', KEYS[2]) == 1 then
  while i <= #ARGV do
    local id, t = ARGV[i], tonumber(ARGV[i + 1])
    local cur = redis.call('HGET', KEYS[2], id)
    if cur and tonumber(cur) < t then redis.call('HDEL', KEYS[2], id) end
    i = i + 2
  end
end
return 1
`;

export async function GET(request: NextRequest) {
  const steamId = request.nextUrl.searchParams.get("steamid");
  // GetPlayerAchievements just needs *a* valid key, not one belonging to the profile looked up.
  const key = process.env.STEAM_API_KEY;
  const raw = request.nextUrl.searchParams.get("appids");
  if (!steamId || !raw) return jsonError("steamid, appids가 필요합니다.", 400);
  if (!isSteamId64(steamId)) return jsonError(STEAM_ID_ERROR, 400);
  if (!key) return jsonError(NO_KEY_ERROR, 503);
  const appids = parseAppids(raw, 100);
  if (!Array.isArray(appids)) return appids;

  const achievements: Record<
    string,
    { achieved: number; total: number; percent: number; checkedOn: number } | null
  > = {};
  const privateIds: number[] = [];
  // When each game's Steam request was sent, and which got a successful answer (see PRIVATE_SCRIPT).
  const sentAt: Record<number, number> = {};
  const publicIds: number[] = [];
  const checkedOn = dayNumber(Date.now());
  let blocked = false;
  let retryAfter: number | undefined;
  const noteRetryAfter = (response: Response) => {
    const s = Number(response.headers.get("retry-after"));
    if (Number.isFinite(s) && s > 0) retryAfter = Math.max(retryAfter ?? 0, Math.min(s, 3600));
  };
  for (let i = 0; i < appids.length && !blocked; i += 5) {
    const batch = appids.slice(i, i + 5);
    await Promise.all(
      batch.map(async (appid) => {
        try {
          const url = new URL(
            "https://api.steampowered.com/ISteamUserStats/GetPlayerAchievements/v1/",
          );
          url.searchParams.set("appid", String(appid));
          url.searchParams.set("key", key);
          url.searchParams.set("steamid", steamId);
          url.searchParams.set("l", "koreana");
          sentAt[appid] = Date.now();
          const response = await fetchUpstream(url);
          // 429 is Steam slowing us down; 401 means the key itself was refused. Neither says
          // anything about this game, so nothing is recorded and the client waits before more.
          if (response.status === 429 || response.status === 401) {
            noteRetryAfter(response);
            blocked = true;
            return;
          }
          if (response.status === 403) {
            // A per-game "Profile is not public" 403 happens when the account owner has hidden
            // just *this* game's details (Steam lets you toggle that per-title, separately from
            // the account-wide privacy that already had to be public to reach this game's appid
            // at all) - it's a permanent fact about this one game, not Steam rate-limiting us, and
            // treating it the same as 429 was wrongly aborting every other game still left in the
            // batch/chunk whenever one of these showed up anywhere in the list.
            try {
              const body = await response.json();
              if (body?.playerstats?.error === "Profile is not public") {
                achievements[String(appid)] = null;
                privateIds.push(appid);
                return;
              }
            } catch {}
            blocked = true;
            return;
          }
          // A 4xx here means "this game has no achievements/stats" - the common case (most games
          // have none), a permanent fact worth recording. A 5xx is Steam having trouble: leave the
          // game out, so the client keeps it unchecked (or keeps the % it already has) and asks
          // again later instead of storing "no achievements" for good.
          if (response.status >= 500) return;
          if (!response.ok) {
            achievements[String(appid)] = null;
            return;
          }
          const data = await response.json();
          const list = data.playerstats?.achievements;
          if (data.playerstats?.success === true) publicIds.push(appid);
          if (!data.playerstats?.success || !Array.isArray(list) || !list.length) {
            achievements[String(appid)] = null;
            return;
          }
          const achieved = list.filter((a: { achieved: number }) => a.achieved === 1).length;
          const total = list.length;
          achievements[String(appid)] = {
            achieved,
            total,
            percent: Math.round((achieved / total) * 100),
            checkedOn,
          };
        } catch {
          // Timeout or network error - same as a 5xx: unknown, not "none". Left out.
        }
      }),
    );
    if (i + 5 < appids.length && !blocked) await sleep(150);
  }
  if ((privateIds.length || publicIds.length) && !envBlocked(request)) {
    try {
      const pairs = (ids: number[]) => ids.flatMap((id) => [String(id), String(sentAt[id])]);
      await getRawRedis()?.eval(
        PRIVATE_SCRIPT,
        [redisKeys.syncMap(steamId, "achievementMap"), redisKeys.achievementPrivate(steamId)],
        [String(privateIds.length), ...pairs(privateIds), ...pairs(publicIds)],
      );
    } catch {
      // Nothing changed: a private game keeps its old value (and no mark) until the next check
      // that sees it private tries again - /api/sync stops serving it once it's
      // ACHIEVEMENT_SERVE_DAYS old regardless. A public answer leaves an existing mark in place.
    }
  }
  return NextResponse.json({
    achievements,
    private: privateIds,
    blocked,
    ...(retryAfter ? { retryAfter } : {}),
  });
}
