import { NextRequest, NextResponse } from "next/server";
import { isSteamId64, sleep } from "../../constants";
import {
  NO_KEY_ERROR,
  STEAM_ID_ERROR,
  fetchUpstream,
  jsonError,
  parseAppids,
} from "../../serverUtil";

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

  const achievements: Record<string, { achieved: number; total: number; percent: number } | null> =
    {};
  let blocked = false;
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
          const response = await fetchUpstream(url);
          if (response.status === 429) {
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
          };
        } catch {
          // Timeout or network error - same as a 5xx: unknown, not "none". Left out.
        }
      }),
    );
    if (i + 5 < appids.length && !blocked) await sleep(150);
  }
  return NextResponse.json({ achievements, blocked });
}
