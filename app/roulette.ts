import type { Item, ManualPlatform, View } from "./types";

// 룰렛: the winner is drawn first, uniformly over the candidates, and the reel is then built
// around it - the animation only shows a result already decided, so how the reel looks can never
// change anyone's odds.

// Uniform integer in [0, n). Rejection sampling keeps every value equally likely (a plain
// `% n` over 2^32 would favour the low values slightly).
export function randomInt(n: number): number {
  if (n <= 1) return 0;
  const c = globalThis.crypto;
  if (c?.getRandomValues) {
    const limit = Math.floor(0x100000000 / n) * n;
    const buf = new Uint32Array(1);
    for (;;) {
      c.getRandomValues(buf);
      if (buf[0] < limit) return buf[0] % n;
    }
  }
  return Math.floor(Math.random() * n);
}

// The list as candidates, once each: the library list can hold the same appid twice (a synced
// game that was also added by hand), and a duplicate would double that game's odds.
export function candidatesFrom(items: Item[]): number[] {
  return [...new Set(items.map((i) => i.appid))];
}

export function drawWinner(
  pool: number[],
  excluded: ReadonlySet<number>,
  rand: (n: number) => number = randomInt,
): number | null {
  const left = pool.filter((id) => !excluded.has(id));
  return left.length ? left[rand(left.length)] : null;
}

export const REEL_LENGTH = 48;
export const REEL_WINNER_INDEX = 42;

// The tiles the reel scrolls through: the winner at REEL_WINNER_INDEX, every other tile a random
// candidate. Fillers prefer games that have a cover (more fun to watch), never repeat the tile
// before them, and the winner never sits right beside itself - all when the pool allows it.
// Only these REEL_LENGTH games' images are ever loaded, however big the pool is.
export function buildReel(
  pool: number[],
  winner: number,
  hasImage: (appid: number) => boolean,
  rand: (n: number) => number = randomInt,
): number[] {
  const withImage = pool.filter(hasImage);
  const fill = withImage.length >= 2 ? withImage : pool;
  const tiles: number[] = [];
  for (let i = 0; i < REEL_LENGTH; i++) {
    if (i === REEL_WINNER_INDEX) {
      tiles.push(winner);
      continue;
    }
    const nearWinner = Math.abs(i - REEL_WINNER_INDEX) === 1;
    // Keeping the winner off its own neighbours outranks avoiding a repeat: with two games the
    // two rules can't both hold, and a doubled filler beside the winner reads better.
    const notWinner = nearWinner ? fill.filter((p) => p !== winner) : fill;
    const base = notWinner.length ? notWinner : fill;
    const fresh = base.filter((p) => p !== tiles[i - 1]);
    const from = fresh.length ? fresh : base;
    tiles.push(from[rand(from.length)]);
  }
  return tiles;
}

// Which actions a result offers - the same rules as the list rows (GameRow): a negative appid is
// a hand-added game with no Steam match, so it has no store page; and only a game owned on Steam
// can be started from the Steam client.
export function hasStorePage(appid: number): boolean {
  return appid > 0;
}
export function canLaunch(view: View, appid: number, manual: ManualPlatform | undefined): boolean {
  return view === "library" && appid > 0 && (!manual || manual === "steam");
}
