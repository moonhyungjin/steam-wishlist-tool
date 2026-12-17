import { NextRequest, NextResponse } from "next/server";
import { isSteamId64 } from "../../constants";
import { NO_KEY_ERROR, STEAM_ID_ERROR, fetchUpstream, jsonError } from "../../serverUtil";

export async function GET(request: NextRequest) {
  const steamId = request.nextUrl.searchParams.get("steamid");
  // GetOwnedGames just needs *a* valid key for Valve's own rate limiting - it doesn't have to
  // belong to the profile being looked up, so the server's own key serves every visitor.
  const key = process.env.STEAM_API_KEY;
  if (!steamId) return jsonError("steamid가 필요합니다.", 400);
  if (!isSteamId64(steamId)) return jsonError(STEAM_ID_ERROR, 400);
  if (!key) return jsonError(NO_KEY_ERROR, 503);

  const url = new URL("https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/");
  url.searchParams.set("key", key);
  url.searchParams.set("steamid", steamId);
  // appinfo is what carries has_community_visible_stats (it also adds names and icons, which are
  // dropped below - the store lookup supplies those).
  url.searchParams.set("include_appinfo", "true");
  url.searchParams.set("include_played_free_games", "true");
  try {
    const response = await fetchUpstream(url, { headers: { Accept: "application/json" } });
    if (response.status === 401 || response.status === 403) {
      return jsonError("서버의 Steam API 키가 거부되었습니다.", 502);
    }
    if (!response.ok) {
      return NextResponse.json(
        { error: `Steam API 요청 실패 (${response.status})` },
        { status: 502 },
      );
    }
    const data = await response.json();
    const games = data.response?.games;
    if (!Array.isArray(games)) {
      return NextResponse.json({
        error: "게임 목록이 비어있습니다. 프로필의 '게임 세부정보'가 비공개일 수 있습니다.",
      });
    }
    const items = games
      .filter((g: any) => typeof g.appid === "number")
      .map((g: any) => ({
        appid: g.appid,
        playtimeMinutes: g.playtime_forever ?? 0,
        // Unix seconds of the last play session's end - Valve doesn't expose purchase/acquisition
        // date via any public API, but this comes back on every GetOwnedGames item for free, so it
        // stands in as the closest thing to a "recency" sort library data actually supports.
        lastPlayedTimestamp: g.rtime_last_played ? g.rtime_last_played * 1000 : null,
        achievementStats: g.has_community_visible_stats === true,
      }));
    return NextResponse.json({ count: items.length, items });
  } catch (error) {
    return NextResponse.json(
      {
        error: "Steam API에 연결하지 못했습니다.",
        detail: error instanceof Error ? error.message : String(error),
      },
      { status: 502 },
    );
  }
}
