"use client";
import { useEffect, useLayoutEffect, useRef } from "react";
import type { Game } from "../types";

const SPIN_MS = 6800;
const REDUCED_MS = 300;

// A game's cover, or - for a game with none (hand-added, not loaded yet) - its name on a colour
// picked from its appid, so the same game always looks the same.
export function RouletteCover({
  appid,
  game,
  className,
}: {
  appid: number;
  game: Game | undefined;
  className: string;
}) {
  const name = game?.name ?? `Steam App ${appid}`;
  if (game?.headerImage)
    return (
      <div className={className}>
        <img src={game.headerImage} alt="" draggable={false} decoding="async" />
      </div>
    );
  const hue = Math.abs(appid * 47) % 360;
  return (
    <div
      className={className + " rouletteNoImage"}
      style={{
        background: `linear-gradient(135deg, hsl(${hue} 45% 32%), hsl(${(hue + 40) % 360} 45% 22%))`,
      }}
    >
      <span>{name}</span>
    </div>
  );
}

// The slot reel: a row of covers that slides left fast and eases out with the winner under the
// centre marker. One transform animation with explicit start and end (no per-frame React state);
// the winner was decided before this mounts. Not a CSS transition: on a reel that was just mounted
// (the first spin of a session) the browser can miss its start position and jump straight
// to the end, leaving the reel still until the timer ends the spin. A timer backs up the
// animation's end, which a hidden tab may hold back.
export function RouletteReel({
  tiles,
  winnerIndex,
  games,
  spinning,
  onDone,
}: {
  tiles: number[];
  winnerIndex: number;
  games: Record<number, Game>;
  spinning: boolean;
  onDone: () => void;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const onDoneRef = useRef(onDone);
  const stopAtRef = useRef(0);
  useEffect(() => {
    onDoneRef.current = onDone;
  });
  useLayoutEffect(() => {
    const strip = stripRef.current;
    const viewport = viewportRef.current;
    const target = strip?.children[winnerIndex] as HTMLElement | undefined;
    if (!strip || !viewport || !target) return;
    // The spin stops somewhere inside the winner's tile, not dead centre, so the last tiles crawl
    // past the marker and the stop could still look like it might tip over. Visual only.
    // Kept so the result screen rests exactly where the spin stopped instead of snapping to centre.
    // Measured when used, not here: the pick bar's 돌리기 opens the dialog and spins at once, and
    // the dialog only opens (showModal, in its effect) after this runs - until then every size is 0.
    const end = () =>
      -(target.offsetLeft + target.offsetWidth / 2 - viewport.clientWidth / 2) +
      stopAtRef.current * target.offsetWidth;
    if (spinning) stopAtRef.current = (Math.random() - 0.5) * 0.7;
    strip.style.transition = "none";
    if (!spinning) {
      // Skipped or finished: rest on the winner.
      strip.style.transform = `translateX(${end()}px)`;
      return;
    }
    strip.style.transform = "translateX(0px)";
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const ms = reduce ? REDUCED_MS : SPIN_MS;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let anim: Animation | undefined;
    const finish = () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      onDoneRef.current();
    };
    const go = () => {
      if (stopped) return;
      // Rests at the end once the animation is over (or cancelled by 건너뛰기).
      const to = `translateX(${end()}px)`;
      strip.style.transform = to;
      anim = strip.animate(
        [{ transform: "translateX(0px)" }, { transform: to }],
        { duration: ms, easing: "cubic-bezier(0.1, 0.7, 0.08, 1)" },
      );
      anim.finished.then(finish, () => {});
      timer = setTimeout(finish, ms + 400);
    };
    // Wait (briefly) for the covers seen first and the winner's, so the reel doesn't start on
    // empty frames - the rest load while it moves.
    const urls = [tiles[winnerIndex], ...tiles.slice(0, 6)]
      .map((id) => games[id]?.headerImage)
      .filter((u): u is string => !!u);
    const loads = urls.map((u) => {
      const img = new Image();
      img.src = u;
      return img.decode().catch(() => {});
    });
    Promise.race([Promise.all(loads), new Promise((r) => setTimeout(r, 800))]).then(() =>
      requestAnimationFrame(go),
    );
    return () => {
      stopped = true;
      clearTimeout(timer);
      anim?.cancel();
    };
    // games only supplies image urls; a reload mid-spin mustn't restart the reel.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tiles, winnerIndex, spinning]);

  return (
    <div className="rouletteViewport" ref={viewportRef} aria-hidden="true">
      <div className="rouletteStrip" ref={stripRef}>
        {tiles.map((id, i) => (
          <RouletteCover
            key={i}
            appid={id}
            game={games[id]}
            className={"rouletteTile" + (!spinning && i === winnerIndex ? " won" : "")}
          />
        ))}
      </div>
      <i className="rouletteMarker" />
    </div>
  );
}
