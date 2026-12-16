import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { createHash } from "node:crypto";
import { store, ttls } from "./redisMock";
import { redisKeys } from "../app/redisKeys";

vi.mock("@upstash/redis", () => import("./redisMock"));
process.env.UPSTASH_REDIS_REST_URL = "http://fake";
process.env.UPSTASH_REDIS_REST_TOKEN = "fake";

const { verifyAssertion, loginUrl, STEAM_OPENID } = await import("../app/steamOpenId");
const { POST: start } = await import("../app/api/auth/steam/start/route");
const { GET: callback } = await import("../app/api/auth/steam/callback/route");
const { GET: syncGet, POST: syncPost } = await import("../app/api/sync/route");

const ORIGIN = "http://localhost:3000";
const ID = "76561198000000000";
const OTHER_ID = "76561198000000001";
const A = "a".repeat(64);
const B = "b".repeat(64);
const NONCE = "1".repeat(64);
const SIGNED = "signed,op_endpoint,claimed_id,identity,return_to,response_nonce,assoc_handle";

// What Steam appends to return_to after a successful sign-in.
function assertion(overrides: Record<string, string> = {}, steamId = ID, nonce = NONCE) {
  const claimed = `https://steamcommunity.com/openid/id/${steamId}`;
  const p = new URLSearchParams({
    n: nonce,
    "openid.ns": "http://specs.openid.net/auth/2.0",
    "openid.mode": "id_res",
    "openid.op_endpoint": STEAM_OPENID,
    "openid.claimed_id": claimed,
    "openid.identity": claimed,
    "openid.return_to": `${ORIGIN}/api/auth/steam/callback?n=${nonce}`,
    "openid.response_nonce": "2026-12-15T00:00:00Zabc",
    "openid.assoc_handle": "1234567890",
    "openid.signed": SIGNED,
    "openid.sig": "c2ln",
  });
  for (const [k, v] of Object.entries(overrides)) p.set(k, v);
  return p;
}
const steamSays = (text: string, status = 200) =>
  vi.fn(async () => new Response(text, { status })) as unknown as typeof fetch;
const VALID = "ns:http://specs.openid.net/auth/2.0\nis_valid:true\n";

describe("verifyAssertion", () => {
  const expected = { origin: ORIGIN, nonce: NONCE };

  it("accepts a well-formed assertion that Steam confirms, and asks Steam with every openid field", async () => {
    const f = steamSays(VALID);
    expect(await verifyAssertion(assertion(), expected, f)).toEqual({ ok: true, steamId: ID });
    const [url, init] = (f as unknown as { mock: { calls: [string, RequestInit][] } }).mock
      .calls[0];
    expect(url).toBe(STEAM_OPENID);
    const body = new URLSearchParams(init.body as string);
    expect(body.get("openid.mode")).toBe("check_authentication");
    expect(body.get("openid.sig")).toBe("c2ln");
    expect(body.has("n")).toBe(false);
    expect(init.redirect).toBe("error");
  });

  it("rejects when Steam doesn't confirm, or answers ambiguously", async () => {
    for (const text of ["is_valid:false\n", "", "x is_valid:true", "<html>is_valid:true</html>"])
      expect((await verifyAssertion(assertion(), expected, steamSays(text))).ok).toBe(false);
    expect((await verifyAssertion(assertion(), expected, steamSays(VALID, 500))).ok).toBe(false);
    const unreachable = vi.fn(async () => {
      throw new Error("timeout");
    }) as unknown as typeof fetch;
    expect((await verifyAssertion(assertion(), expected, unreachable)).ok).toBe(false);
  });

  it.each([
    ["another provider", { "openid.op_endpoint": "https://evil.example/openid/login" }],
    ["not a positive assertion", { "openid.mode": "cancel" }],
    [
      "return_to on another origin",
      { "openid.return_to": `https://evil.example/api/auth/steam/callback?n=${NONCE}` },
    ],
    ["return_to on another path", { "openid.return_to": `${ORIGIN}/elsewhere?n=${NONCE}` }],
    [
      "return_to with another nonce",
      { "openid.return_to": `${ORIGIN}/api/auth/steam/callback?n=${"2".repeat(64)}` },
    ],
    [
      "return_to with extra params",
      { "openid.return_to": `${ORIGIN}/api/auth/steam/callback?n=${NONCE}&x=1` },
    ],
    [
      "a claimed_id that isn't a Steam id",
      { "openid.claimed_id": "https://evil.example/id/76561198000000000" },
    ],
    [
      "identity different from claimed_id",
      { "openid.identity": `https://steamcommunity.com/openid/id/${OTHER_ID}` },
    ],
    [
      "return_to not covered by the signature",
      { "openid.signed": "op_endpoint,claimed_id,identity,response_nonce,assoc_handle" },
    ],
  ])("rejects %s without asking Steam", async (_, overrides) => {
    const f = steamSays(VALID);
    expect((await verifyAssertion(assertion(overrides), expected, f)).ok).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  it("builds a sign-in URL that returns to this origin's callback with the nonce", () => {
    const u = new URL(loginUrl(ORIGIN, NONCE));
    expect(u.origin + u.pathname).toBe(STEAM_OPENID);
    expect(u.searchParams.get("openid.return_to")).toBe(
      `${ORIGIN}/api/auth/steam/callback?n=${NONCE}`,
    );
    expect(u.searchParams.get("openid.realm")).toBe(`${ORIGIN}/`);
  });
});

describe("/api/auth/steam start + callback", () => {
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    store.clear();
    ttls.clear();
    globalThis.fetch = realFetch;
  });

  const startReq = (token: string | null, steamId = ID, headers: Record<string, string> = {}) =>
    start(
      new NextRequest(`${ORIGIN}/api/auth/steam/start`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          "sec-fetch-site": "same-origin",
          ...(token ? { "x-sync-token": token } : {}),
          ...headers,
        },
        body: JSON.stringify({ steamId }),
      }),
    );
  async function begin(token = A, steamId = ID) {
    const res = await startReq(token, steamId);
    expect(res.status).toBe(200);
    const body = await res.json();
    const url = new URL(body.url);
    const nonce = new URL(url.searchParams.get("openid.return_to")!).searchParams.get("n")!;
    expect(body.attempt).toBe(nonce.slice(0, 16));
    expect(res.headers.get("set-cookie")).toMatch(
      new RegExp(`^${cookieOf(nonce)}=${nonce};.*HttpOnly`, "i"),
    );
    return nonce;
  }
  // Each attempt's cookie is named after it, so several can be pending in one browser.
  const cookieOf = (nonce: string) => `steam_link_nonce_${nonce.slice(0, 16)}`;
  const finish = (nonce: string, params: URLSearchParams, cookie = `${cookieOf(nonce)}=${nonce}`) =>
    callback(
      new NextRequest(`${ORIGIN}/api/auth/steam/callback?${params}`, {
        headers: { cookie },
      }),
    );
  const resultOf = (res: Response) =>
    new URL(res.headers.get("location")!).searchParams.get("steamLink");
  const linked = async (token: string) =>
    (
      await (
        await syncGet(
          new NextRequest(`${ORIGIN}/api/sync?steamid=${ID}`, {
            headers: { "x-sync-token": token },
          }),
        )
      ).json()
    ).linked;
  const write = (token: string) =>
    syncPost(
      new NextRequest(`${ORIGIN}/api/sync`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-sync-token": token },
        body: JSON.stringify({
          steamId: ID,
          ops: [{ map: "statusMap", appid: 1, op: "set", value: "playing" }],
        }),
      }),
    );

  it("a confirmed sign-in authorizes the browser's token and drops the stray owner", async () => {
    expect((await write(B)).status).toBe(200); // a stray browser claimed the record first
    expect((await write(A)).status).toBe(403);
    const nonce = await begin(A);
    globalThis.fetch = steamSays(VALID);
    const res = await finish(nonce, assertion({}, ID, nonce));
    expect(res.status).toBe(303);
    expect(resultOf(res)).toBe("ok");
    expect(new URL(res.headers.get("location")!).pathname).toBe("/");
    expect(new URL(res.headers.get("location")!).searchParams.get("a")).toBe(nonce.slice(0, 16));
    expect(res.headers.get("set-cookie")).toMatch(new RegExp(`^${cookieOf(nonce)}=;`));
    expect(await linked(A)).toBe(true);
    expect((await write(A)).status).toBe(200);
    expect((await write(B)).status).toBe(403);
  });

  it("signing in as another account links nothing", async () => {
    const nonce = await begin(A);
    globalThis.fetch = steamSays(VALID);
    expect(resultOf(await finish(nonce, assertion({}, OTHER_ID, nonce)))).toBe("mismatch");
    expect(await linked(A)).toBeNull();
  });

  it("an assertion Steam doesn't confirm links nothing", async () => {
    const nonce = await begin(A);
    globalThis.fetch = steamSays("is_valid:false\n");
    expect(resultOf(await finish(nonce, assertion({}, ID, nonce)))).toBe("fail");
    expect(await linked(A)).toBeNull();
  });

  it("is single use: replaying the same assertion does nothing the second time", async () => {
    const nonce = await begin(A);
    globalThis.fetch = steamSays(VALID);
    expect(resultOf(await finish(nonce, assertion({}, ID, nonce)))).toBe("ok");
    expect(resultOf(await finish(nonce, assertion({}, ID, nonce)))).toBe("expired");
  });

  it("only finishes in the browser that started it (nonce cookie must match)", async () => {
    const nonce = await begin(A);
    globalThis.fetch = steamSays(VALID);
    expect(resultOf(await finish(nonce, assertion({}, ID, nonce), "x=1"))).toBe("expired");
    const wrong = `${cookieOf(nonce)}=${"f".repeat(64)}`;
    expect(resultOf(await finish(nonce, assertion({}, ID, nonce), wrong))).toBe("expired");
    // another attempt's cookie, from this browser, doesn't finish this one either
    const other = await begin(B);
    const theirs = `${cookieOf(other)}=${other}`;
    expect(resultOf(await finish(nonce, assertion({}, ID, nonce), theirs))).toBe("expired");
    expect(await linked(A)).toBeNull();
  });

  it("attempts started in several tabs at once each finish, in any order, with their own cookie", async () => {
    const first = await begin(A);
    const second = await begin(B);
    expect(first).not.toBe(second);
    // the browser sends every attempt's cookie (they share the path)
    const jar = `${cookieOf(first)}=${first}; ${cookieOf(second)}=${second}`;
    globalThis.fetch = steamSays(VALID);
    const res = await finish(second, assertion({}, ID, second), jar);
    expect(resultOf(res)).toBe("ok");
    expect(new URL(res.headers.get("location")!).searchParams.get("a")).toBe(second.slice(0, 16));
    // only its own cookie is cleared
    expect(res.headers.get("set-cookie")).toMatch(new RegExp(`^${cookieOf(second)}=;`));
    expect(res.headers.get("set-cookie")).not.toContain(cookieOf(first));
    expect(await linked(B)).toBe(true);
    expect(
      resultOf(await finish(first, assertion({}, ID, first), `${cookieOf(first)}=${first}`)),
    ).toBe("ok");
    expect(await linked(A)).toBe(true);
  });

  it("an attempt started before per-attempt cookies (one shared cookie) still finishes", async () => {
    const nonce = await begin(A);
    globalThis.fetch = steamSays(VALID);
    const res = await finish(nonce, assertion({}, ID, nonce), `steam_link_nonce=${nonce}`);
    expect(resultOf(res)).toBe("ok");
    expect(res.headers.get("set-cookie")).toMatch(/^steam_link_nonce=;/);
    expect(await linked(A)).toBe(true);
  });

  it("a failed attempt still burns the nonce", async () => {
    const nonce = await begin(A);
    globalThis.fetch = steamSays("is_valid:false\n");
    await finish(nonce, assertion({}, ID, nonce));
    globalThis.fetch = steamSays(VALID);
    expect(resultOf(await finish(nonce, assertion({}, ID, nonce)))).toBe("expired");
  });

  it("start refuses a missing token, a bad id, a cross-site caller, and an unknown origin", async () => {
    expect((await startReq(null)).status).toBe(401);
    expect((await startReq(A, "123")).status).toBe(400);
    expect((await startReq(A, ID, { origin: "https://evil.example" })).status).toBe(403);
    expect((await startReq(A, ID, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    const forged = await start(
      new NextRequest("https://evil.example/api/auth/steam/start", {
        method: "POST",
        headers: { "content-type": "application/json", "x-sync-token": A },
        body: JSON.stringify({ steamId: ID }),
      }),
    );
    expect(forged.status).toBe(400);
  });

  it("start is rate limited per IP, and the counter always gets its window", async () => {
    let last = 0;
    for (let i = 0; i < 21; i++)
      last = (await startReq(A, ID, { "x-forwarded-for": "9.9.9.9" })).status;
    expect(last).toBe(429);
    expect(ttls.get(redisKeys.steamLoginRate("9.9.9.9"))).toBe(600);
  });

  it("a counter left without an expiry by the old two-call version gets one on its next hit", async () => {
    store.set(redisKeys.steamLoginRate("8.8.8.8"), 500); // stuck: over the limit, no TTL
    expect((await startReq(A, ID, { "x-forwarded-for": "8.8.8.8" })).status).toBe(429);
    expect(ttls.get(redisKeys.steamLoginRate("8.8.8.8"))).toBe(600);
  });

  describe("signing in without naming an account (the button next to the ID field)", () => {
    const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");
    const E = "e".repeat(64); // the token this browser already holds for ID
    const O = "c".repeat(64); // ...and for OTHER_ID
    const F = "f".repeat(64); // the fresh token minted for this sign-in
    const signInReq = (body: object, token = F) =>
      start(
        new NextRequest(`${ORIGIN}/api/auth/steam/start`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: ORIGIN,
            "sec-fetch-site": "same-origin",
            "x-sync-token": token,
          },
          body: JSON.stringify(body),
        }),
      );
    const cand = (steamId: string, token: string) => ({ steamId, tokenHash: hashToken(token) });
    async function signIn(candidates: object[] | undefined, as: string) {
      const res = await signInReq({ signIn: true, ...(candidates ? { candidates } : {}) });
      expect(res.status).toBe(200);
      const url = new URL((await res.json()).url);
      const nonce = new URL(url.searchParams.get("openid.return_to")!).searchParams.get("n")!;
      globalThis.fetch = steamSays(VALID);
      return new URL((await finish(nonce, assertion({}, as, nonce))).headers.get("location")!);
    }
    const statusOf = async (id: string, token: string) =>
      (
        await syncGet(
          new NextRequest(`${ORIGIN}/api/sync?steamid=${id}`, {
            headers: { "x-sync-token": token },
          }),
        )
      ).json();

    it("a first visit: the fresh token is verified for the account Steam confirmed, named in sid", async () => {
      const back = await signIn(undefined, ID);
      expect(back.searchParams.get("steamLink")).toBe("ok");
      expect(back.searchParams.get("sid")).toBe(ID);
      expect(await statusOf(ID, F)).toMatchObject({ linked: true, verified: true });
    });

    it("an account this browser already used keeps its own token; the fresh one isn't linked", async () => {
      expect((await write(E)).status).toBe(200); // claimed by this browser earlier
      const back = await signIn([cand(OTHER_ID, O), cand(ID, E)], ID);
      expect(back.searchParams.get("sid")).toBe(ID);
      expect(await statusOf(ID, E)).toMatchObject({ linked: true, verified: true });
      expect((await statusOf(ID, F)).linked).toBe(false);
    });

    it("another account's token is never used for the account signed in to", async () => {
      // the page shows OTHER_ID (this browser holds O for it), but the Steam sign-in is ID's
      const back = await signIn([cand(OTHER_ID, O)], ID);
      expect(back.searchParams.get("sid")).toBe(ID);
      expect(await statusOf(ID, F)).toMatchObject({ linked: true, verified: true });
      expect((await statusOf(ID, O)).linked).toBe(false);
      expect((await statusOf(OTHER_ID, O)).linked).toBeNull(); // OTHER_ID untouched
    });

    it("with several accounts in the browser, each sign-in picks that account's token", async () => {
      const both = [cand(ID, E), cand(OTHER_ID, O)];
      await signIn(both, OTHER_ID);
      await signIn(both, ID);
      expect(await statusOf(OTHER_ID, O)).toMatchObject({ linked: true, verified: true });
      expect(await statusOf(ID, E)).toMatchObject({ linked: true, verified: true });
      expect((await statusOf(ID, O)).linked).toBe(false);
    });

    it("a cancelled or unconfirmed sign-in links nothing and names no account", async () => {
      let res = await signInReq({ signIn: true });
      let nonce = new URL(
        new URL((await res.json()).url).searchParams.get("openid.return_to")!,
      ).searchParams.get("n")!;
      const cancelled = await finish(
        nonce,
        new URLSearchParams({ n: nonce, "openid.mode": "cancel" }),
      );
      expect(new URL(cancelled.headers.get("location")!).searchParams.get("steamLink")).toBe(
        "fail",
      );
      expect(new URL(cancelled.headers.get("location")!).searchParams.has("sid")).toBe(false);
      res = await signInReq({ signIn: true });
      nonce = new URL(
        new URL((await res.json()).url).searchParams.get("openid.return_to")!,
      ).searchParams.get("n")!;
      globalThis.fetch = steamSays("is_valid:false\n");
      const refused = await finish(nonce, assertion({}, ID, nonce));
      expect(new URL(refused.headers.get("location")!).searchParams.has("sid")).toBe(false);
      expect((await statusOf(ID, F)).linked).toBeNull();
    });

    it("refuses malformed or too many candidates; the panel's form still needs its steamId", async () => {
      expect((await signInReq({ signIn: true, candidates: "x" })).status).toBe(400);
      expect(
        (await signInReq({ signIn: true, candidates: [{ steamId: "1", tokenHash: "x" }] })).status,
      ).toBe(400);
      const many = Array.from({ length: 21 }, (_, i) =>
        cand(`7656119800000${String(1000 + i)}`, F),
      );
      expect((await signInReq({ signIn: true, candidates: many })).status).toBe(400);
      expect((await signInReq({})).status).toBe(400);
      expect((await signInReq({ signIn: "yes" })).status).toBe(400);
    });
  });
});
