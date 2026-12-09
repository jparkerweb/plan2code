// contrast.mjs: the shared readability check, by WCAG 2 contrast ratio.
//
// checkHalf() runs the pairs over one half's resolved token map (from
// resolveHalf() in build.mjs): body text under 3:1 on the page (its color or
// any color of its gradient) or the panel makes the theme broken, any other
// miss is a warning. clashingHighlights() lists the highlight colors that read
// poorly in a half, for a theme that uses the person's pick. Pure functions over "#rrggbb" colors; the only import is the
// highlight list in palette.js, which the page and the server already share.

import { ACCENTS } from "../public/palette.js";

const channels = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

// WCAG 2 relative luminance.
function luminance(hex) {
  const [r, g, b] = channels(hex)
    .map((v) => v / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// The contrast ratio of two "#rrggbb" colors, from 1 to 21.
export function ratio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// a moved toward b by weight (0 gives a, 1 gives b), per sRGB channel, rounded.
export function mix(a, b, weight) {
  const ca = channels(a);
  const cb = channels(b);
  return `#${ca.map((v, i) => Math.round(v + (cb[i] - v) * weight).toString(16).padStart(2, "0")).join("")}`;
}

// A ratio as people read it, never rounded up into a pass: 4.46 shows as 4.4.
export const shownRatio = (r) => (Math.floor(r * 10) / 10).toFixed(1);

const TEXT = { ink: "body text", "ink-2": "secondary text", "ink-3": "faint text", ok: "the ok color as text", warn: "the warning color as text", stage: "the working color as text" };
const SURFACE = { bg: "the page", panel: "the panel", "panel-2": "the raised panel" };

// The pairs FR-33 names, for one half. Each is [fg, bg, need, label]; the
// see-through ones are worked out from the panel color.
function pairs(resolved, seeThrough, highlight) {
  const out = [];
  for (const fg of ["ink", "ink-2"]) {
    for (const bg of ["bg", "panel", "panel-2"]) out.push([fg, bg, 4.5, `${TEXT[fg]} on ${SURFACE[bg]}`]);
  }
  for (const fg of ["ink-3", "ok", "warn", "stage"]) {
    for (const bg of ["bg", "panel"]) out.push([fg, bg, 4.5, `${TEXT[fg]} on ${SURFACE[bg]}`]);
  }
  const colors = { ...resolved };
  if (highlight) {
    const [fill, soft, ink, line] = highlight;
    Object.assign(colors, { "hl-fill": fill, "hl-soft": soft, "hl-ink": ink, "hl-line": line });
    out.push(["hl-ink", "hl-fill", 4.5, "the highlight label on its fill"]);
    out.push(["hl-fill", "hl-soft", 4.5, "the highlight on its tint"]);
    out.push(["hl-fill", "bg", 4.5, "the highlight as text on the page"]);
    out.push(["hl-line", "panel", 1.8, "the highlight border on the panel"]);
  }
  if (seeThrough > 0) {
    colors["see-dark"] = mix(resolved.panel, "#000000", seeThrough / 100);
    colors["see-light"] = mix(resolved.panel, "#ffffff", seeThrough / 100);
    for (const fg of ["ink", "ink-2"]) {
      out.push([fg, "see-dark", 4.5, `${TEXT[fg]} on a see-through panel over black`]);
      out.push([fg, "see-light", 4.5, `${TEXT[fg]} on a see-through panel over white`]);
    }
  }
  return { colors, list: out };
}

// The colors a page gradient (the `bg-image` override) shows, as "#rrggbb",
// each see-through stop composited over the page color under it. Body text
// sits on these as much as on `bg`, since tokens.css paints the gradient over
// it. "none" (or anything that is not a string) shows none.
const STOP = /#[0-9a-fA-F]{6}|rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*(0|1|0?\.\d+)\s*)?\)/g;
export function gradientColors(value, bg) {
  if (typeof value !== "string" || value === "none") return [];
  const out = [];
  for (const m of value.matchAll(STOP)) {
    if (m[0].startsWith("#")) {
      out.push(m[0].toLowerCase());
      continue;
    }
    const hex = `#${[m[1], m[2], m[3]].map((v) => Math.min(255, Number(v)).toString(16).padStart(2, "0")).join("")}`;
    const alpha = m[4] === undefined ? 1 : Number(m[4]);
    out.push(alpha >= 1 ? hex : mix(bg, hex, alpha));
  }
  return [...new Set(out)];
}

// One half's check. `highlight` is the [fill, soft, ink, line] quad to check
// (a fixed highlight), or null for a theme that uses the person's pick, whose
// colors clashingHighlights() covers instead.
export function checkHalf(resolved, { seeThrough = 0, highlight = null } = {}) {
  let broken = null;
  for (const [bg, where] of [["bg", "on the page"], ["panel", "on the panel"]]) {
    const r = ratio(resolved.ink, resolved[bg]);
    if (!broken && r < 3) broken = `Body text is unreadable: ${shownRatio(r)}:1 ${where}`;
  }
  const stops = gradientColors(resolved["bg-image"], resolved.bg);
  for (const stop of stops) {
    const r = ratio(resolved.ink, stop);
    if (!broken && r < 3) broken = `Body text is unreadable: ${shownRatio(r)}:1 on the page background`;
  }
  const misses = [];
  const { colors, list } = pairs(resolved, seeThrough, highlight);
  for (const [fg, bg, need, label] of list) {
    const r = ratio(colors[fg], colors[bg]);
    if (r < need) misses.push({ pair: `${fg}/${bg}`, ratio: r, need, label });
  }
  for (const stop of stops) {
    for (const fg of ["ink", "ink-2", "ink-3"]) {
      const r = ratio(resolved[fg], stop);
      if (r < 4.5) misses.push({ pair: `${fg}/bg-image`, ratio: r, need: 4.5, label: `${TEXT[fg]} on the page background's ${stop}` });
    }
  }
  return { broken, misses };
}

// The ids of every highlight color (ACCENTS by default) whose label on its fill,
// fill on its tint, fill on the page (4.5:1) or border on the panel (1.8:1)
// fails in this half. Still choosable: the page only marks them.
// `half` ("light" or "dark") is required: it picks which shades of each color
// are judged, and a wrong guess would judge a dark page with light shades.
export function clashingHighlights(resolved, accents = ACCENTS, half) {
  if (half !== "light" && half !== "dark") throw new Error(`clashingHighlights needs the half, "light" or "dark", not ${half}`);
  const out = [];
  for (const [id, a] of Object.entries(accents)) {
    const [fill, soft, ink, line] = a[half];
    const ok = ratio(ink, fill) >= 4.5 && ratio(fill, soft) >= 4.5 && ratio(fill, resolved.bg) >= 4.5 && ratio(line, resolved.panel) >= 1.8;
    if (!ok) out.push(id);
  }
  return out;
}
