import { NextRequest, NextResponse } from "next/server";
import { isSteamId64 } from "../../constants";
import { NO_KEY_ERROR, STEAM_ID_ERROR, fetchUpstream, jsonError } from "../../serverUtil";

export async function GET(request: NextRequest) {
  const steamId = request.nextUrl.searchParams.get("steamid");
  // GetPlayerSummaries just needs *a* valid key for Valve's own rate limiting - it doesn't have to
  // belong to the profile being looked up, so the server's own key serves every visitor.
  const key = process.env.STEAM_API_KEY;
  if (!steamId) return jsonError("steamid가 필요합니다.", 400);
  if (!isSteamId64(steamId)) return jsonError(STEAM_ID_ERROR, 400);
  if (!key) return jsonError(NO_KEY_ERROR, 503);

  const url = new URL("https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/");
  url.searchParams.set("key", key);
  url.searchParams.set("steamids", steamId);
  let player;
  try {
    const response = await fetchUpstream(url);
    if (!response.ok) return jsonError("프로필을 가져오지 못했습니다.", 502);
    const data = await response.json();
    player = data.response?.players?.[0];
  } catch {
    return jsonError("프로필을 가져오지 못했습니다.", 502);
  }
  if (!player) return NextResponse.json({ profile: null });

  return NextResponse.json({
    profile: {
      personaName: player.personaname ?? null,
      avatarUrl: player.avatarfull ?? player.avatarmedium ?? player.avatar ?? null,
      profileUrl: player.profileurl ?? null,
    },
  });
}
