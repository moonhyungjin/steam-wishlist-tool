import { NextRequest, NextResponse } from "next/server";
import { NO_DB_ERROR, envBlocked, getRedis } from "../../serverUtil";
import { isSteamId64 } from "../../constants";
import { redisKeys } from "../../redisKeys";
import { TOKEN_RE, linkState } from "../../syncAuth";

// Shareable "which game should I buy?" polls - a public, login-free page separate from the rest
// of this app (which always requires a SteamID64). Candidates are a snapshot taken at creation
// time (name/image/price frozen then), not re-fetched live - voters are just picking among a few
// options, so a price changing mid-poll doesn't need to be reflected.

// No reason for these to live forever - a stale poll nobody's looking at anymore should just age
// out of Redis on its own instead of accumulating keys forever.
export const POLL_TTL_SECONDS = 30 * 24 * 60 * 60;
const MAX_CANDIDATES = 8;
const MIN_CANDIDATES = 2;
const MAX_QUESTION_LENGTH = 60;
// How many of a creator's most recent polls stay in their "my polls" list, and how long that list
// itself lives after their last created poll (longer than a poll's own TTL, so the list never
// disappears out from under a still-live poll).
export const MAX_LISTED_POLLS = 30;
export const MY_POLLS_TTL_SECONDS = 90 * 24 * 60 * 60;
const DEFAULT_QUESTION = "어떤 게임을 살까요?";

export type PollCandidate = {
  appid: number;
  name: string;
  headerImage: string | null;
  price: string;
  // Up to 3 store tags and the Steam review score, so a voter can tell what each game is. Polls
  // made before these existed have neither.
  genres?: string[];
  reviewPositive?: number | null;
};
export type PollData = {
  createdAt: number;
  question: string;
  candidates: PollCandidate[];
  votes: Record<number, number>;
};

// Short, URL-friendly, not globally unique-guaranteed but collision odds are negligible at this
// app's scale - no need for a real UUID in the link. Always holds a letter other than "e": an id
// that parses as a JSON number ("123", "1e5") would come back from Upstash's auto-parsing zrange
// (see /api/my-polls) as a number, losing leading zeros.
function makePollId(): string {
  for (;;) {
    const id = (
      Math.random().toString(36).slice(2, 7) + Math.random().toString(36).slice(2, 7)
    ).slice(0, 9);
    if (/[a-df-z]/.test(id)) return id;
  }
}

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null);
  const raw: Array<Record<string, unknown>> = Array.isArray(body?.candidates)
    ? body.candidates
    : [];
  const candidates: PollCandidate[] = raw
    .map((c) => ({
      appid: Number(c?.appid),
      name: String(c?.name ?? "").trim(),
      headerImage: typeof c?.headerImage === "string" ? c.headerImage : null,
      price: typeof c?.price === "string" ? c.price : "정보 없음",
      genres: (Array.isArray(c?.genres) ? c.genres : [])
        .filter((x): x is string => typeof x === "string" && x.trim() !== "")
        .map((x) => x.trim().slice(0, 24))
        .slice(0, 3),
      reviewPositive:
        Number.isInteger(c?.reviewPositive) &&
        (c.reviewPositive as number) >= 0 &&
        (c.reviewPositive as number) <= 100
          ? (c.reviewPositive as number)
          : null,
    }))
    .filter((c) => Number.isInteger(c.appid) && c.name)
    .slice(0, MAX_CANDIDATES);

  if (candidates.length < MIN_CANDIDATES)
    return NextResponse.json(
      { error: `후보 게임을 ${MIN_CANDIDATES}개 이상 선택해주세요.` },
      { status: 400 },
    );

  const rawQuestion = typeof body?.question === "string" ? body.question.trim() : "";
  const question = (rawQuestion || DEFAULT_QUESTION).slice(0, MAX_QUESTION_LENGTH);

  const blocked = envBlocked(request);
  if (blocked) return blocked;
  const client = getRedis();
  if (!client) return NextResponse.json({ error: NO_DB_ERROR }, { status: 503 });

  const votes: Record<number, number> = {};
  for (const c of candidates) votes[c.appid] = 0;
  const pollId = makePollId();
  const data: PollData = { createdAt: Date.now(), question, candidates, votes };
  await client.set(redisKeys.poll(pollId), data, { ex: POLL_TTL_SECONDS });

  // Record the poll under its creator's Steam ID so they can find the link again later (see
  // /api/my-polls) - only from a browser already linked to that account's synced record, the same
  // check a sync write makes. linkState only reads: creating a poll must never claim or take over
  // a record the way a sync write can (authorizeWrite), or anyone could make themselves an
  // account's owner by creating a poll under its id. Anyone can still create and share the poll
  // itself. Best effort: failing to list it must never fail the poll creation.
  const owner = typeof body?.ownerSteamId === "string" ? body.ownerSteamId : "";
  const token = request.headers.get("x-sync-token") ?? "";
  let listed = false;
  if (isSteamId64(owner) && TOKEN_RE.test(token)) {
    try {
      if ((await linkState(client, owner, token)) === true) {
        // One transaction: an add that lands without its trim or expiry would leave the list
        // over its cap or kept forever.
        const listKey = redisKeys.myPolls(owner);
        await client
          .multi()
          .zadd(listKey, { score: data.createdAt, member: pollId })
          .zremrangebyrank(listKey, 0, -(MAX_LISTED_POLLS + 1))
          .expire(listKey, MY_POLLS_TTL_SECONDS)
          .exec();
        listed = true;
      }
    } catch {}
  }
  return NextResponse.json({ pollId, listed });
}
