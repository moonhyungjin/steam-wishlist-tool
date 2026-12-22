import { describe, expect, it } from "vitest";
import { CACHE_VERSION } from "../app/constants";
import { blankGame } from "../app/gameLogic";
import { restoredLibrary, restoredWishlist, type ListCache } from "../app/listCache";

const ID = "76561198000000000";
const priced = { ...blankGame(1, "One"), price: "₩10,000", priceValue: 1000000 };
const cache = (over: Partial<ListCache> = {}): ListCache => ({
  version: CACHE_VERSION,
  country: "KR",
  steamId: ID,
  items: [{ appid: 1 }],
  games: { 1: priced },
  ...over,
});

describe("list cache restore", () => {
  it("restores only this build's cache of the account the page opens on", () => {
    expect(restoredWishlist(cache(), ID, "KR")?.games[1].price).toBe("₩10,000");
    expect(restoredWishlist(cache({ version: CACHE_VERSION - 1 }), ID, "KR")).toBeNull();
    expect(restoredWishlist(cache(), "76561198000000001", "KR")).toBeNull();
    expect(restoredWishlist(cache({ items: undefined }), ID, "KR")).toBeNull();
    expect(restoredLibrary(cache({ steamId: "76561198000000001" }), ID, "KR")).toBeNull();
  });
  it("a cache from before regions counts as KR", () => {
    expect(restoredWishlist(cache({ country: undefined }), ID, "KR")).not.toBeNull();
    expect(restoredWishlist(cache({ country: undefined }), ID, "US")).toBeNull();
  });
  it("another region: the wishlist is dropped, the library kept without prices", () => {
    expect(restoredWishlist(cache(), ID, "US")).toBeNull();
    const lib = restoredLibrary(cache(), ID, "US");
    expect(lib?.games[1].name).toBe("One");
    expect(lib?.games[1].price).toBeFalsy();
    expect(restoredLibrary(cache(), ID, "KR")?.games[1].price).toBe("₩10,000");
  });
});
