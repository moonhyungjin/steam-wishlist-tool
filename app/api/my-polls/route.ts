import { NextRequest, NextResponse } from "next/server";
import type { Redis } from "@upstash/redis";
import { envBlocked, getRedis } from "../../serverUtil";
import { TOKEN_RE, linkState } from "../../syncAuth";
import { redisKeys } from "../../redisKeys";
import { isSteamId64 } from "../../constants";
import type { MyPoll } from "../../types";
import { MAX_LISTED_POLLS, type PollData } from "../poll/route";

// "My polls" - the polls a Steam ID has created, so a creator who closed the link bar without
// copying it can find the poll (and its results) again. Same trust model as /api/sync: anyone can
// read the list by the public Steam ID (poll links are meant to be shared anyway), but only a
// browser linked to that account's synced record changes it (here: removing; adding happens at
// creation, see /api/poll). linkState only reads - it never claims an unclaimed record.

// Whether this request's browser is linked to the account (x-sync-token).
async function linked(client: Redis, steamId: string, request: NextRequest) {
  const token = request.headers.get("x-sync-token") ?? "";
  return TOKEN_RE.test(token) && (await linkState(client, steamId, token)) === true;
}

type MyPollSummary = MyPoll;

export async function GET(request: NextRequest) {
  const steamId = request.nextUrl.searchParams.get("steamid") ?? "";
  if (!isSteamId64(steamId))
    return NextResponse.json({ error: "steamid가 필요합니다." }, { status: 400 });
  const blocked = envBlocked(request);
  if (blocked) return blocked;
  const client = getRedis();
  if (!client) return NextResponse.json({ polls: [] satisfies MyPollSummary[], configured: false });

  const canEdit = await linked(client, steamId, request);
  const listKey = redisKeys.myPolls(steamId);
  const ids = await client.zrange<string[]>(listKey, 0, MAX_LISTED_POLLS - 1, { rev: true });
  if (!ids.length) return NextResponse.json({ polls: [], configured: true, canEdit });

  const stored = await client.mget<(PollData | null)[]>(...ids.map(redisKeys.poll));
  const polls: MyPollSummary[] = [];
  const expired: string[] = [];
  ids.forEach((pollId, i) => {
    const data = stored[i];
    if (!data) {
      expired.push(pollId);
      return;
    }
    const totalVotes = Object.values(data.votes).reduce((a, b) => a + b, 0);
    let leader: MyPollSummary["leader"] = null;
    for (const c of data.candidates) {
      const votes = data.votes[c.appid] ?? 0;
      if (votes > 0 && (!leader || votes > leader.votes)) leader = { name: c.name, votes };
    }
    polls.push({
      pollId,
      question: data.question || "어떤 게임을 살까요?",
      createdAt: data.createdAt,
      candidateCount: data.candidates.length,
      totalVotes,
      leader,
    });
  });
  // The poll itself aged out (30-day TTL) - nothing useful left to show, so drop it from the list.
  if (expired.length) await client.zrem(listKey, ...expired).catch(() => {});
  return NextResponse.json({ polls, configured: true, canEdit });
}

// Removes a poll from this Steam ID's list only - the poll itself (and its shared link) keeps
// working until its own TTL runs out.
export async function DELETE(request: NextRequest) {
  const steamId = request.nextUrl.searchParams.get("steamid") ?? "";
  const pollId = request.nextUrl.searchParams.get("pollid") ?? "";
  if (!isSteamId64(steamId) || !pollId)
    return NextResponse.json({ error: "steamid와 pollid가 필요합니다." }, { status: 400 });
  const blocked = envBlocked(request);
  if (blocked) return blocked;
  const client = getRedis();
  if (!client) return NextResponse.json({ ok: false, configured: false });
  if (!(await linked(client, steamId, request)))
    return NextResponse.json(
      { error: "이 기기는 이 계정에 연결되어 있지 않아 목록을 바꿀 수 없어요." },
      { status: 403 },
    );
  await client.zrem(redisKeys.myPolls(steamId), pollId);
  return NextResponse.json({ ok: true });
}
