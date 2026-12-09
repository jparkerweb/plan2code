// Plan2Code Web Console - a theme's sky on the page: the particle builder every sky uses; defines only.
//
// Each sky (Planny's dock, the launch and confirm stages, the Welcome dialog)
// is a field of <i class="star"> particles, each given its place and pace as
// custom properties through the CSSOM (the CSP forbids style attributes in
// markup, and the stylesheet cannot roll dice). What a particle looks like and
// how it moves is the theme's (/theme.css, themes/build.mjs skyRules()): the
// page only scatters them, deals the shape classes s1 to s3 in turn and keeps a
// calm sky's cycle at 8 seconds or more.

import { activeThemeInfo } from "./looks.js";

// A calm sky's slowest allowed cycle, in seconds (themes/names.mjs CALM_MIN_SECONDS).
export const CALM_MIN_SECONDS = 8;

// The sky the theme in use describes, { shapes, calm, themed }, or null before
// the server has said (then the page draws Default's stars).
export function themeSky() {
  const sky = activeThemeInfo && activeThemeInfo.sky;
  return sky && typeof sky === "object" ? sky : null;
}

// `count` particles for one sky, every `hotEvery`th in the highlight, each
// with a cycle in `dur` seconds, a place down the sky in `y` percent and a dot
// size in `size` pixels. The random draws keep one order (cycle, place, track
// offset, size, delay) whatever the sky, so a pinned Math.random gives the
// same field. A calm sky's cycle starts at 8 seconds.
export function skyStars({ count, hotEvery, dur, y, size }, sky = themeSky()) {
  const r = (a, b) => a + Math.random() * (b - a);
  const shapes = sky && Number.isInteger(sky.shapes) ? Math.min(Math.max(sky.shapes, 0), 3) : 0;
  const calm = Boolean(sky && sky.calm);
  const lo = calm ? Math.max(dur[0], CALM_MIN_SECONDS) : dur[0];
  const hi = calm ? Math.max(dur[1], lo + 6) : dur[1];
  const stars = [];
  for (let i = 0; i < count; i++) {
    const star = document.createElement("i");
    star.className = "star" + (shapes ? ` s${(i % shapes) + 1}` : "") + (i % hotEvery === 0 ? " hot" : "");
    const d = r(lo, hi);
    star.style.setProperty("--y", r(y[0], y[1]).toFixed(1) + "%");
    star.style.setProperty("--p", r(0, 1).toFixed(3));
    star.style.setProperty("--s", r(size[0], size[1]).toFixed(2) + "px");
    star.style.setProperty("--dur", d.toFixed(2) + "s");
    // Negative, so the field starts full rather than every star at the edge.
    star.style.setProperty("--delay", (-r(0, d)).toFixed(2) + "s");
    stars.push(star);
  }
  return stars;
}
