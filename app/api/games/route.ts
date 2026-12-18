import { NextRequest, NextResponse } from "next/server";
import { STEAM_TAG_NAMES } from "../../steamTags";
import { parseCountry } from "../../countries";
import { fetchUpstream, parseAppids } from "../../serverUtil";

// Seeded from the static snapshot so the common case never needs a network round-trip; only
// grows at runtime if a request hits a tagid the snapshot doesn't have (Valve added it since).
let tagMapCache: Record<number, string> = { ...STEAM_TAG_NAMES };
async function resolveTagNames(ids: number[]): Promise<Record<number, string>> {
  if (ids.every((id) => id in tagMapCache)) return tagMapCache;
  try {
    const r = await fetchUpstream(
      "https://api.steampowered.com/IStoreService/GetTagList/v1/?language=koreana",
    );
    if (!r.ok) return tagMapCache;
    const data = await r.json();
    for (const t of data.response?.tags ?? []) tagMapCache[t.tagid] = t.name;
  } catch {
    // Keep going with whatever the snapshot already covers - a handful of unnamed tags just
    // won't show up in genres/genreIds below, not worth failing the whole request over.
  }
  return tagMapCache;
}

export async function GET(request: NextRequest) {
  const raw = request.nextUrl.searchParams.get("appids");
  if (!raw) return NextResponse.json({ error: "appids가 필요합니다." }, { status: 400 });
  // A GET request with ~250 ids in the input_json query string starts hitting URL-length limits
  // on this endpoint; 200 leaves comfortable margin.
  const appids = parseAppids(raw, 200);
  if (!Array.isArray(appids)) return appids;

  // Store region (price currency/availability) comes from the client's 국가 설정; language stays
  // Korean regardless, since that's the app's UI language, not something the region implies.
  const country = parseCountry(request.nextUrl.searchParams.get("cc"));

  const inputJson = JSON.stringify({
    ids: appids.map((appid) => ({ appid })),
    context: { language: "koreana", country_code: country },
    data_request: {
      include_release: true,
      include_assets: true,
      include_pricing: true,
      include_reviews: true,
      // Requesting more tags than we'll ever show per-game (still only 3 shown in the row text)
      // gives the sidebar genre filter a real shot at surfacing an actual genre even when a
      // game's top few community tags are all flavor/aesthetic ones instead.
      include_tag_count: 15,
      include_supported_languages: true,
      include_categories: true,
    },
  });
  const url = `https://api.steampowered.com/IStoreBrowseService/GetItems/v1/?input_json=${encodeURIComponent(inputJson)}`;
  let storeItems;
  try {
    const response = await fetchUpstream(url);
    if (!response.ok)
      return NextResponse.json({ error: `Steam 요청 실패 (${response.status})` }, { status: 502 });
    const data = await response.json();
    storeItems = data.response?.store_items ?? [];
  } catch {
    return NextResponse.json({ error: "Steam에 연결하지 못했습니다." }, { status: 502 });
  }
  const allTagIds = [...new Set(storeItems.flatMap((item: any) => item.tagids ?? []))] as number[];
  const tagMap = await resolveTagNames(allTagIds);

  const result: Record<string, unknown> = {};
  for (const item of storeItems) {
    if (!item?.success) continue;
    const appid = item.appid;
    const opt = item.best_purchase_option;
    const releaseTimestamp = item.release?.steam_release_date
      ? item.release.steam_release_date * 1000
      : null;
    // "coming soon" has to come from Steam's own flag, not just "no timestamp yet" - games with
    // an estimated future date (coming_soon_display: date_year/date_quarter/date_full) still get
    // a steam_release_date, but they haven't released either. "text_tba" specifically means no
    // date has been announced at all yet (vs. "text_comingsoon", which has none but is confirmed).
    const comingSoon: boolean = !!item.release?.is_coming_soon;
    const releaseUnannounced = item.release?.coming_soon_display === "text_tba";
    const earlyAccess: boolean = !!item.is_early_access;
    const headerFile = item.assets?.header;
    const headerImage =
      item.assets?.asset_url_format && headerFile
        ? "https://shared.akamai.steamstatic.com/store_item_assets/" +
          item.assets.asset_url_format.replace("${FILENAME}", headerFile)
        : null;
    // Parallel arrays, same order/length - genres is names (display), genreIds is the raw tagids
    // (what the client matches GENRE_ALLOWLIST_IDS/GENRE_LEVEL_ALLOWLIST_IDS against - a tag name
    // is one Valve rename away from silently breaking a name-based match).
    const tagIds: number[] = (item.tagids ?? []).filter((id: number) => tagMap[id]).slice(0, 15);
    const genres = tagIds.map((id: number) => tagMap[id]);
    const finalPrice = opt ? Number(opt.final_price_in_cents) : null;
    // Falls back to the current price if Steam leaves the regular one out (never NaN).
    const originalRaw = Number(opt?.original_price_in_cents);
    const originalPrice =
      finalPrice == null ? null : Number.isFinite(originalRaw) ? originalRaw : finalPrice;
    // Steam's own flag, not inferred from price - a fully free-to-play game (CS2, Dota 2, ...)
    // has no best_purchase_option at all (nothing to buy), so finalPrice === 0 never even fires
    // for them; only a paid game temporarily priced at ₩0 would hit that path.
    const isFree = !!item.is_free;
    const discountEndTimestamp = opt?.active_discounts?.[0]?.discount_end_date
      ? opt.active_discounts[0].discount_end_date * 1000
      : null;
    // elanguage 4 is Korean in Valve's language enum (verified empirically: Cyberpunk 2077,
    // which has an official Korean dub, reports elanguage 4 with full_audio true).
    // supported_languages only lists languages Steam actually supports (unsupported ones are
    // simply absent, not present with supported:false) - so just finding the entry is enough;
    // interface-only support (no dub, no subtitles) still counts as "Korean supported".
    const koreanSupported = (item.supported_languages ?? []).some((l: any) => l.elanguage === 4);
    // Valve's content descriptor ids (Steamworks docs): 1/3/4 are nudity-or-sexual-content
    // variants, 2 is violence/gore, 5 is "general mature content" (drugs, language, etc.) - only
    // 1/3/4 are what "선정적 콘텐츠" (sexual content) means here.
    const adultContent = (item.content_descriptorids ?? []).some((id: number) =>
      [1, 3, 4].includes(id),
    );
    // type 1 is Steam's "Demo" item type (verified against the user's own library: every entry
    // named "... Demo" came back as type 1).
    const isDemo = item.type === 1;
    result[String(appid)] = {
      appid,
      name: item.name ?? `Steam App ${appid}`,
      headerImage,
      genres,
      genreIds: tagIds,
      releaseDate: releaseTimestamp
        ? new Date(releaseTimestamp).toLocaleDateString("ko-KR", {
            year: "numeric",
            month: "long",
            day: "numeric",
            timeZone: "UTC",
          })
        : null,
      releaseTimestamp,
      comingSoon,
      releaseUnannounced,
      earlyAccess,
      isFree,
      price: opt
        ? finalPrice === 0
          ? "무료 플레이"
          : opt.formatted_final_price
        : isFree
          ? "무료 플레이"
          : "가격 정보 없음",
      initialPrice: opt?.formatted_original_price ?? null,
      priceValue: finalPrice,
      originalPriceValue: originalPrice,
      discountPercent: opt?.discount_pct ?? 0,
      discountEndDate: discountEndTimestamp
        ? new Date(discountEndTimestamp).toLocaleDateString("ko-KR", {
            year: "numeric",
            month: "long",
            day: "numeric",
            timeZone: "Asia/Seoul",
          })
        : null,
      discountEndTimestamp,
      reviewPositive: item.reviews?.summary_filtered?.percent_positive ?? null,
      koreanSupported,
      adultContent,
      isDemo,
      // This store-page lookup has no reliable DLC signal (unlike the manual-add search route,
      // which gets an explicit "dlc" type straight from Steam's public search) - always false
      // here; real detection only happens at the point a DLC search result gets added.
      isDlc: false,
      // Feature category 22 is "Steam 도전 과제" (Steam Achievements).
      achievementsCategory: item.categories
        ? (item.categories.feature_categoryids ?? []).includes(22)
        : undefined,
    };
  }
  return NextResponse.json({ games: result });
}
