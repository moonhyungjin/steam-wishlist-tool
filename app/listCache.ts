import { DEFAULT_COUNTRY } from "./countries";
import { CACHE_VERSION } from "./constants";
import { stripRegionPrices } from "./gameLogic";
import type { Game, Item } from "./types";

// The wishlist's and the library's localStorage copy (WISHLIST_CACHE_KEY / LIBRARY_CACHE_KEY):
// what was last loaded, for which account and region, so a reload shows it without asking Steam.
// Whether to keep one at all ("이 정보 저장") and when to drop it is the page's call.
export type ListCache = {
  version?: unknown;
  country?: unknown;
  steamId?: string;
  items?: unknown;
  games?: Record<number, Game>;
};
export type RestoredList = { steamId: string; items: Item[]; games: Record<number, Game> };

export function readListCache(key: string): ListCache | null {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "null");
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

export function writeListCache(
  key: string,
  country: string,
  steamId: string,
  items: Item[],
  games: Record<number, Game>,
) {
  try {
    localStorage.setItem(
      key,
      JSON.stringify({ version: CACHE_VERSION, country, steamId, items, games }),
    );
  } catch {}
}

// A cache is only shown for the account the page opens on, and only if this build wrote it.
// One written before regions existed has no `country` and was necessarily KR.
function usable(cache: ListCache | null, ownerId: string): cache is ListCache & { items: Item[] } {
  return (
    !!cache &&
    cache.version === CACHE_VERSION &&
    Array.isArray(cache.items) &&
    !!ownerId &&
    cache.steamId === ownerId
  );
}
const cacheCountry = (cache: ListCache) => cache.country ?? DEFAULT_COUNTRY;

// Wishlist prices are only usable for the region they were fetched in: another region's cache
// isn't restored at all.
export function restoredWishlist(
  cache: ListCache | null,
  ownerId: string,
  country: string,
): RestoredList | null {
  if (!usable(cache, ownerId) || cacheCountry(cache) !== country) return null;
  return { steamId: ownerId, items: cache.items, games: cache.games ?? {} };
}

// The library's names, images and playtime don't depend on the region, so another region's cache
// is kept with its prices blanked (a poll made from it copies the price text).
export function restoredLibrary(
  cache: ListCache | null,
  ownerId: string,
  country: string,
): RestoredList | null {
  if (!usable(cache, ownerId)) return null;
  const games = cache.games ?? {};
  return {
    steamId: ownerId,
    items: cache.items,
    games: cacheCountry(cache) === country ? games : stripRegionPrices(games),
  };
}
