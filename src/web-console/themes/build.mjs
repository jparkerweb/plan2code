// build.mjs: a checked theme in, its stylesheet text and the app's values out.
//
// resolveHalf() turns one half's base colors into the full token map (derived
// shades, then the half's overrides, then the highlight); buildTheme() writes
// that map as custom properties under the same selectors tokens.css uses, so
// each theme rule beats the tokens.css rule it shadows by coming later. Only
// checked values reach the stylesheet: hex colors, shadows, "r, g, b" triplets
// and gradients that passed the checker's patterns, the corner and density
// steps' own table, font stacks from the checked slots and art through
// svgDataUrl(). Default writes no rules at all, so it is today's look by
// construction. Never imports a server-only module: a skill script loads this
// through consoleModule().

import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { ACCENTS, DEFAULT_ACCENT } from "../public/palette.js";
import { mix, ratio } from "./contrast.mjs";
import { ACCENT_NAMES, BUNDLED_FONTS, DEFAULTS, FIXED_NAMES, FONT_FILES, FONT_SLOTS, OVERRIDE_NAMES, SHADOW_NAMES, SVG_ANIMATION_ELEMENTS, isFixedHighlight } from "./names.mjs";
import { hotShape, isDefaultSky, resolveSky } from "./skies.mjs";
import { readSvg, writeSvg } from "./svg-read.mjs";

// The token each base color gives, as written.
export const BASE_TOKENS = Object.freeze({
  page: "bg",
  panel: "panel",
  ink: "ink",
  line: "rule",
  ok: "ok",
  warn: "warn",
  working: "stage",
});

// How every other token is derived, in order (a row may read an earlier one).
// ["mix", a, b, w] is mix(a, b, w): a moved toward b by w. ["same", a] copies a.
// ["onto", a] is whichever of the page and body text reads better on a.
// ["dim"] is the dialog dim: the darker of the page and body text, see-through.
// ["night", w] is the darker of the page and body text moved toward the lighter
// by w; ["day"] is the lighter. ["alpha", a, n] is a see-through by n.
// The welcome sky takes night and its text day, so it stays dark and readable
// whatever the theme. The weights keep the starter themes' text readable;
// Default's own file sets every token where these come out different from
// tokens.css.
export const DERIVED = Object.freeze([
  ["panel-2", ["mix", "panel", "ink", 0.03]],
  ["ink-2", ["mix", "ink", "bg", 0.3]],
  ["ink-3", ["mix", "ink", "bg", 0.38]],
  ["rule-2", ["mix", "rule", "ink", 0.1]],
  ["ok-soft", ["mix", "ok", "bg", 0.88]],
  ["stage-soft", ["mix", "stage", "bg", 0.88]],
  ["warn-soft", ["mix", "warn", "bg", 0.88]],
  ["warn-ink", ["onto", "warn"]],
  ["focus", ["same", "ink-2"]],
  ["lvl-0", ["same", "ink-3"]],
  ["lvl-0-soft", ["mix", "ink-3", "bg", 0.88]],
  ["lvl-1", ["same", "ok"]],
  ["lvl-1-soft", ["same", "ok-soft"]],
  ["lvl-2", ["same", "stage"]],
  ["lvl-2-soft", ["same", "stage-soft"]],
  ["lvl-3", ["same", "warn"]],
  ["lvl-3-soft", ["same", "warn-soft"]],
  ["field", ["mix", "panel", "bg", 0.5]],
  ["scrim", ["dim"]],
  ["art-sky", ["night", 0.04]],
  ["art-sky-2", ["day"]],
  ["art-star", ["same", "art-sky-2"]],
  ["art-shell", ["mix", "art-sky", "art-sky-2", 0.04]],
  ["art-ink", ["mix", "art-sky-2", "art-sky", 0.06]],
  ["art-on", ["same", "art-sky-2"]],
  ["art-on-muted", ["alpha", "art-on", 0.85]],
  ["art-on-faint", ["alpha", "art-on", 0.75]],
]);

// Default's own file, read once: every theme takes its shadows and its fixed
// values (FIXED_NAMES: the picture viewer, the figure shadow, the plain page)
// unless it overrides one, from the half of the same name.
let defaultTheme = null;
export function defaultThemeFile() {
  if (!defaultTheme) {
    const file = fileURLToPath(new URL("./builtin/default.json", import.meta.url));
    defaultTheme = JSON.parse(fs.readFileSync(file, "utf8"));
  }
  return defaultTheme;
}

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const darker = (a, b) => (ratio(a, "#000000") <= ratio(b, "#000000") ? a : b);

// The full token map for one half: every OVERRIDE_NAMES token plus the four
// highlight shades. accentQuad is the person's pick ([fill, soft, ink, line]),
// used when the theme's highlight is theirs ("yours" or an accent name); it
// falls back to Default's ocean.
export function resolveHalf(theme, half, accentQuad) {
  const source = theme[half];
  if (!source) throw new Error(`The theme has no ${half} half`);
  const out = {};
  for (const [base, token] of Object.entries(BASE_TOKENS)) out[token] = source.colors[base].toLowerCase();
  for (const [token, how] of DERIVED) {
    if (how[0] === "mix") out[token] = mix(out[how[1]], out[how[2]], how[3]);
    else if (how[0] === "same") out[token] = out[how[1]];
    else if (how[0] === "onto") out[token] = ratio(out.bg, out[how[1]]) >= ratio(out.ink, out[how[1]]) ? out.bg : out.ink;
    else if (how[0] === "dim") {
      const inkDarker = ratio(out.ink, "#000000") < ratio(out.bg, "#000000");
      out[token] = `rgba(${rgb(inkDarker ? out.ink : out.bg).join(", ")}, ${inkDarker ? 0.45 : 0.6})`;
    } else if (how[0] === "night") {
      const dark = darker(out.bg, out.ink);
      out[token] = mix(dark, dark === out.bg ? out.ink : out.bg, how[1]);
    } else if (how[0] === "day") out[token] = darker(out.bg, out.ink) === out.bg ? out.ink : out.bg;
    else if (how[0] === "alpha") out[token] = `rgba(${rgb(out[how[1]]).join(", ")}, ${how[2]})`;
  }
  const inherited = defaultThemeFile()[half]?.overrides || {};
  for (const name of [...SHADOW_NAMES, ...FIXED_NAMES]) if (inherited[name]) out[name] = inherited[name];
  for (const [name, value] of Object.entries(source.overrides || {})) {
    out[name] = /^#[0-9a-fA-F]{6}$/.test(value) ? value.toLowerCase() : value;
  }
  const quad = isFixedHighlight(theme.highlight) ? theme.highlight[half] : accentQuad || ACCENTS[DEFAULT_ACCENT][half];
  ACCENT_NAMES.forEach((name, i) => { out[name] = quad[i].toLowerCase(); });
  return out;
}

// What each SVG color name stands for in a resolved half.
const SVG_COLOR_TOKENS = Object.freeze({
  page: "bg",
  panel: "panel",
  ink: "ink",
  "ink-2": "ink-2",
  "ink-3": "ink-3",
  line: "rule",
  ok: "ok",
  warn: "warn",
  working: "stage",
  highlight: "accent",
  "highlight-soft": "accent-soft",
});

function svgTree(svgText) {
  const read = readSvg(svgText);
  if (!read.ok) throw new Error(`The art did not read: ${read.reason}`);
  return read.root;
}

// The SVG with every {{name}} in its attribute values replaced by the half's color.
export function svgWithColors(svgText, resolved) {
  const swap = (node) => {
    node.attrs = node.attrs.map(([n, v]) => [n, v.replace(/\{\{([^}]*)\}\}/g, (_, name) => {
      const token = SVG_COLOR_TOKENS[name.trim()];
      if (!token) throw new Error(`The art names an unknown color {{${name}}}`);
      return resolved[token];
    })]);
    node.children.forEach(swap);
  };
  const root = svgTree(svgText);
  swap(root);
  return writeSvg(root);
}

// The SVG with every animation element (and what it holds) removed.
export function stillCopy(svgText) {
  const strip = (node) => {
    node.children = node.children.filter((c) => !SVG_ANIMATION_ELEMENTS.includes(c.name));
    node.children.forEach(strip);
    node.text = node.children.filter((c) => c.name === "#text").map((c) => c.text).join("");
  };
  const root = svgTree(svgText);
  strip(root);
  return writeSvg(root);
}

// A data: address for an SVG, safe inside a double-quoted CSS url().
// The reader already refuses lone surrogates; toWellFormed() (Node 20 and up) is
// a second guard so encodeURIComponent can never throw here.
export function svgDataUrl(text) {
  const safe = typeof text.toWellFormed === "function" ? text.toWellFormed() : text;
  const encoded = safe
    .replace(/[%#<>"'{}\\]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`)
    .replace(/\s+/g, "%20")
    .replace(/[^\x21-\x7e]/gu, (c) => encodeURIComponent(c));
  return `data:image/svg+xml;charset=utf-8,${encoded}`;
}

// A font slot's CSS stack: a bundled font leads Default's stack for that slot.
export function fontStack(value, slot) {
  return BUNDLED_FONTS.includes(value) ? `"${value}", ${DEFAULTS.fonts[slot]}` : value;
}

const SELECTORS = Object.freeze({
  light: [[":root", ""]],
  dark: [[':root:not([data-theme="light"])', "@media (prefers-color-scheme: dark)"], [':root[data-theme="dark"]', ""]],
});

function rule(selector, media, decls) {
  const body = `${selector}{${decls}}`;
  return media ? `${media}{${body}}\n` : `${body}\n`;
}

// The color tokens for each half the theme has, under the half's selectors:
// every OVERRIDE_NAMES token, so the art, overlay and shadow tokens too (derived
// or inherited from Default, then the half's own overrides). The highlight
// shades are written only for a fixed highlight: a theme using the person's
// pick leaves them to it.
export function colorRules(theme, resolvedByHalf) {
  const fixed = isFixedHighlight(theme.highlight);
  let css = "";
  for (const half of ["light", "dark"]) {
    const resolved = resolvedByHalf[half];
    if (!resolved) continue;
    const names = fixed ? [...OVERRIDE_NAMES, ...ACCENT_NAMES] : OVERRIDE_NAMES;
    const decls = names.map((n) => `--${n}:${resolved[n]}`).join(";");
    for (const [selector, media] of SELECTORS[half]) css += rule(selector, media, decls);
  }
  return css;
}

// Each corner and density step's values, written once (each is a tested value).
// "soft" and "normal" are today's tokens.css, so they write nothing. Sharp
// squares every radius but the pill; round is each soft radius times 1.75,
// rounded to whole px.
export const CORNER_STEPS = Object.freeze({
  sharp: Object.freeze({ "radius-2xs": "0", "radius-xs": "0", "radius-sm": "2px", "radius-md": "2px", radius: "2px", "radius-lg": "2px" }),
  round: Object.freeze({ "radius-2xs": "4px", "radius-xs": "7px", "radius-sm": "11px", "radius-md": "14px", radius: "18px", "radius-lg": "28px" }),
});
export const DENSITY_STEPS = Object.freeze({ compact: "0.85", roomy: "1.15" });

// Corners and density, under :root so both halves take them.
export function shapeRules(theme) {
  const decls = [];
  const density = DENSITY_STEPS[theme.density];
  if (density) decls.push(`--density:${density}`);
  for (const [name, value] of Object.entries(CORNER_STEPS[theme.corners] || {})) decls.push(`--${name}:${value}`);
  return decls.length ? rule(":root", "", decls.join(";")) : "";
}

// The theme's three font stacks, by slot: a bundled font leads Default's stack
// for that slot, a checked system stack is kept as written, a missing slot is
// Default's.
export function fontStacks(theme) {
  const fonts = theme.fonts || DEFAULTS.fonts;
  return Object.fromEntries(FONT_SLOTS.map((slot) => [slot, fontStack(fonts[slot] || DEFAULTS.fonts[slot], slot)]));
}

// The token each font slot sets: headings already read var(--serif).
export const FONT_TOKENS = Object.freeze({ text: "sans", headings: "serif", code: "mono" });

// One @font-face per distinct bundled font the theme names, served from the
// console's own /fonts/ (font-src 'self'), then the --sans, --serif and --mono
// stacks under :root so both halves take them. A slot left at Default's stack
// writes nothing (tokens.css already holds it), as soft corners and normal
// density write nothing. Default never reaches here.
export function fontRules(theme) {
  let css = "";
  for (const { family, file, weight } of fontFaces(theme)) {
    css += `@font-face{font-family:"${family}";src:url("${file}") format("woff2");font-weight:${weight};font-style:normal;font-display:swap}\n`;
  }
  const stacks = fontStacks(theme);
  const decls = FONT_SLOTS.filter((slot) => stacks[slot] !== DEFAULTS.fonts[slot]).map((slot) => `--${FONT_TOKENS[slot]}:${stacks[slot]}`);
  return decls.length ? css + rule(":root", "", decls.join(";")) : css;
}

// Whether an SVG holds an animation element anywhere (it then gets a still copy).
export function hasAnimation(svgText) {
  const walk = (node) => SVG_ANIMATION_ELEMENTS.includes(node.name) || node.children.some(walk);
  return walk(svgTree(svgText));
}

const url = (svgText) => `url("${svgDataUrl(svgText)}")`;

// The art slots the theme fills, in ART_SLOTS order, each with whether it moves.
function artPieces(theme) {
  const art = theme.art || {};
  return Object.entries(art).map(([slot, piece]) => ({ slot, svg: piece.svg, calm: piece.calm === true, animated: hasAnimation(piece.svg) }));
}

// An art slot's image as the place rules read it: a moving piece through its
// -on property, which the motion rules point at the still copy.
const shown = (p) => (p.animated ? `var(--art-${p.slot}-on,var(--art-${p.slot}))` : `var(--art-${p.slot})`);

// Where the page background sits in the window, from the edge its own SVG
// names in preserveAspectRatio (xMidYMax is "center bottom"). The image is
// sized to cover the window at its own shape, so on a window wider than the
// picture the overflow is cut from the far edge: a scene drawn along the
// bottom keeps its bottom instead of sliding under the footer. An SVG that
// names no edge stays centered.
const ANCHOR_X = Object.freeze({ xMin: "left", xMid: "center", xMax: "right" });
const ANCHOR_Y = Object.freeze({ YMin: "top", YMid: "center", YMax: "bottom" });
export function backgroundPosition(svgText) {
  const attr = svgTree(svgText).attrs.find(([name]) => name === "preserveAspectRatio");
  const m = attr && /^\s*(xMin|xMid|xMax)(YMin|YMid|YMax)\b/.exec(attr[1]);
  return m ? `${ANCHOR_X[m[1]]} ${ANCHOR_Y[m[2]]}` : "center";
}

// Every art layer: no text (so screen readers skip it) and no clicks.
const ART_LAYER = 'content:"";pointer-events:none;z-index:var(--z-art)';

// The text that sits straight on the page rather than in a card: the
// dashboard's kicker, title, note, toggle, extras line and approval tip, the
// launch confirm and loop setup panes' words, and the starting and waiting
// screens' words. Over page art each gets a solid plate the size of its text;
// the halo is a box-shadow, so the plate grows past the text without moving
// it, and the two scrolling panes whose text starts at their edge get a
// halo-wide inline padding (PLATE_ROOM) so the scroller does not clip it.
// Full-width lines (the Learning row and the dashboard's section titles) get
// a solid fill instead (the Learning row's paused tint, a more specific rule,
// still wins). The session outline under Planny gets no fill, so the art
// shows through it.
export const LOOSE_TEXT = Object.freeze([
  ".dash > .card-kicker",
  ".dash-title",
  ".dash-note",
  ".dash-extras",
  ".dash-toggle",
  ".approval-tip",
  ".dash-confirm > .card-kicker",
  ".confirm-about",
  ".confirm-detail",
  ".confirm-spec",
  ".confirm-review",
  ".confirm-loop-off",
  ".launching .card-kicker",
  ".launching .launch-title",
  ".launching .launch-quip",
  ".launching .launch-hint",
  ".waiting-pane > h2",
  ".waiting-pane > p",
]);
const PLATE_HALO = "calc(6px * var(--density))";
const LOOSE_PLATE = "width:fit-content;background:var(--panel);border-radius:var(--radius-sm);" +
  `box-shadow:0 0 0 ${PLATE_HALO} var(--panel)`;
// A scroller clips box-shadows at its padding box, and .dash starts its text
// at its left edge (loop setup's lines too), so both make room for the halo.
const PLATE_ROOM = `padding-inline:${PLATE_HALO}`;

// The art places (FR-13): per half the colored images as custom properties
// (--art-<slot>, and --art-<slot>-still for a piece with an animation element),
// then each present place's rule once. Background and pattern share a
// body::before fixed to the window (the pattern on top); the column fills
// Planny's rail under the sky and Planny, whose dock lets it show through; the
// waiting picture sits centered behind the wake-up, and on a skill's starting
// screen it takes Planny's place (his stage shows the picture and hides his
// drawing and sky, so the words sit under it, not over it); the corner figure
// is a body::after fixed bottom-right, hidden on a narrow window. Nothing goes
// behind the top bar or in the side panel; the question list under Planny stays
// clear, so the page art shows through it. With art on the page, the loose
// text that sits on it (the question counter's pill, LOOSE_TEXT's plates and
// the Learning row's fill) gets a solid backing so it stays readable. Then the
// motion rules. A theme with no art writes nothing.
export function artRules(theme, resolvedByHalf) {
  const pieces = artPieces(theme);
  if (!pieces.length) return "";
  let css = "";
  for (const half of ["light", "dark"]) {
    const resolved = resolvedByHalf[half];
    if (!resolved) continue;
    const decls = [];
    for (const p of pieces) {
      decls.push(`--art-${p.slot}:${url(svgWithColors(p.svg, resolved))}`);
      if (p.animated) decls.push(`--art-${p.slot}-still:${url(svgWithColors(stillCopy(p.svg), resolved))}`);
    }
    for (const [selector, media] of SELECTORS[half]) css += rule(selector, media, decls.join(";"));
  }
  const at = Object.fromEntries(pieces.map((p) => [p.slot, p]));
  const page = [at.pattern, at.background].filter(Boolean);
  if (page.length) {
    const both = page.length === 2;
    const anchor = at.background ? backgroundPosition(at.background.svg) : "center";
    css += rule("body::before", "", `${ART_LAYER};position:fixed;inset:0 var(--aside-w,0px) var(--footer-h,0px) 0;background-image:${page.map(shown).join(",")};` +
      `background-size:${both ? "auto,cover" : at.pattern ? "auto" : "cover"};` +
      `background-repeat:${both ? "repeat,no-repeat" : at.pattern ? "repeat" : "no-repeat"};` +
      `background-position:${both ? `0 0,${anchor}` : at.pattern ? "0 0" : anchor}`);
    css += rule(".pager .pager-count", "", "flex:0 1 auto;margin-inline:auto;padding:calc(2px * var(--density)) calc(10px * var(--density));" +
      "border:1px solid var(--rule);border-radius:999px;background:var(--panel);color:var(--ink-2)");
    css += rule(LOOSE_TEXT.join(","), "", LOOSE_PLATE);
    css += rule(".main > .dash,.main > .dash-confirm", "", PLATE_ROOM);
    css += rule(".learn-line", "", "background:var(--panel)");
    css += rule(".dash-group-title", "", `background:var(--panel);box-shadow:0 0 0 ${PLATE_HALO} var(--panel)`);
  }
  if (at.column) {
    css += rule(".rail", "", "position:relative;isolation:isolate");
    css += rule(".rail::before", "", `${ART_LAYER};position:absolute;inset:0;background:${shown(at.column)} center/cover no-repeat`);
    css += rule(".rail .dock", "", "background-color:transparent");
  }
  if (at.waiting) {
    css += rule(".wake::before", "", `background-image:${shown(at.waiting)};background-position:center;background-size:auto min(320px,60vh);background-repeat:no-repeat`);
    css += rule(".launching.starting .launch-stage", "", `height:min(320px,40vh);-webkit-mask-image:none;mask-image:none;background:${shown(at.waiting)} center/contain no-repeat`);
    css += rule(".launching.starting .launch-stage > *", "", "display:none");
  }
  if (at.corner) {
    css += rule("body::after", "", `${ART_LAYER};position:fixed;right:var(--aside-w,0px);bottom:var(--footer-h,0px);width:240px;height:160px;background:${shown(at.corner)} right bottom/contain no-repeat`);
    css += rule("body::after", "@media (max-width: 999px)", "display:none");
  }
  return css + motionRules(pieces);
}

// Which copy each moving piece shows (FR-16, FR-17): the still one under reduce
// motion and with Moving art off (html.art-still), and on the person's turn
// (html.art-turn) unless the piece is calm. One declaration per moving piece
// under each rule, so a theme with no animated art writes none.
export function motionRules(pieces) {
  const moving = pieces.filter((p) => p.animated);
  if (!moving.length) return "";
  const still = (list) => list.map((p) => `--art-${p.slot}-on:var(--art-${p.slot}-still)`).join(";");
  let css = rule(":root", "@media (prefers-reduced-motion: reduce)", still(moving));
  css += rule(":root.art-still", "", still(moving));
  const lively = moving.filter((p) => !p.calm);
  if (lively.length) css += rule(":root.art-turn", "", still(lively));
  return css;
}

// See-through cards and side panel (FR-14): their own solid color mixed toward
// transparent by the theme's percent, with one fixed frosted blur. The pieces
// inside them that must stay solid already are: text boxes take the opaque
// --field, code blocks and the Changes diff their own backgrounds (checked in
// the browser, Task 6.2), so nothing else is written. Written only when
// seeThrough is above 0, so Default writes nothing.
export const SEE_THROUGH_BLUR = "blur(12px)";
export function seeThroughRules(theme) {
  const n = theme.seeThrough || 0;
  if (n <= 0) return "";
  const frost = (token) => `background-color:color-mix(in srgb,var(--${token}) ${100 - n}%,transparent);-webkit-backdrop-filter:${SEE_THROUGH_BLUR};backdrop-filter:${SEE_THROUGH_BLUR}`;
  let css = rule(".card", "", frost("panel"));
  css += rule(".aside", "", frost("panel-2"));
  return css;
}

// How each motion lays a particle out, beyond the stream track the page draws:
// rise and fall need a full-height track with the particle at --p across and
// --y down (the keyframes move it by the sky's height); twinkle scales about
// the particle itself.
export const SKY_GEOMETRY = Object.freeze({
  stream: "",
  drift: "",
  rise: ".sky .star{top:0;height:100%;transform:none}\n.sky .star::before{left:calc(var(--p) * 100%);top:var(--y)}\n",
  fall: ".sky .star{top:0;height:100%;transform:none}\n.sky .star::before{left:calc(var(--p) * 100%);top:var(--y)}\n",
  twinkle: ".sky .star{transform-origin:100% 0}\n",
});

// Each motion's timing: stream, rise and fall cross at a steady pace; twinkle
// and drift ease.
const SKY_EASE = Object.freeze({ stream: "linear", rise: "linear", fall: "linear", twinkle: "ease-in-out", drift: "ease-in-out" });

// The theme's sky (FR-19, FR-20): nothing for Default's (stars, hidden when
// idle). Otherwise per half the colored shapes (--sky-shape-1 to -3, and a
// -hot copy of each in the hot color), the keyframes every sky uses
// (--sky-motion on every .sky, read by planny.css and dashboard.css), each particle drawn
// with its shape, and the idle rule for Planny's dock: hidden (shown only while
// the agent works, as today), still (shown always, paused on the person's turn)
// or moving (always, calm skies only). Every other sky pauses on the person's
// turn unless calm, and every particle holds still under reduce motion and
// with Moving art off.
export function skyRules(theme, resolvedByHalf) {
  const sky = theme.sky && typeof theme.sky === "object" && "motion" in theme.sky ? theme.sky : resolveSky(theme.sky || DEFAULTS.sky);
  if (isDefaultSky(sky)) return "";
  let css = "";
  const shapes = sky.shapes.slice(0, 3);
  if (shapes.length) {
    for (const half of ["light", "dark"]) {
      const resolved = resolvedByHalf[half];
      if (!resolved) continue;
      const decls = [];
      shapes.forEach((svg, i) => {
        decls.push(`--sky-shape-${i + 1}:${url(svgWithColors(svg, resolved))}`);
        decls.push(`--sky-shape-${i + 1}-hot:${url(svgWithColors(hotShape(svg, sky.colors), resolved))}`);
      });
      for (const [selector, media] of SELECTORS[half]) css += rule(selector, media, decls.join(";"));
    }
  }
  css += rule(".sky", "", `--sky-motion:sky-${sky.motion};--sky-ease:${SKY_EASE[sky.motion]}`);
  css += SKY_GEOMETRY[sky.motion];
  if (shapes.length) {
    css += rule(".sky .star::before", "", "width:calc(var(--s) * 5);height:calc(var(--s) * 5);border-radius:0;background:center/contain no-repeat var(--sky-shape-1)");
    for (let i = 2; i <= shapes.length; i += 1) css += rule(`.sky .star.s${i}::before`, "", `background-image:var(--sky-shape-${i})`);
    css += rule(".sky .star.hot::before", "", "background:center/contain no-repeat var(--sky-shape-1-hot)");
    for (let i = 2; i <= shapes.length; i += 1) css += rule(`.sky .star.s${i}.hot::before`, "", `background-image:var(--sky-shape-${i}-hot)`);
  }
  const run = "animation:var(--sky-motion) var(--dur) var(--sky-ease) var(--delay) infinite";
  if (sky.idle === "still") css += rule(".dock .sky", "", "opacity:0.85") + rule(".dock .sky .star", "", `${run};animation-play-state:paused`);
  else if (sky.idle === "moving") css += rule(".dock .sky", "", "opacity:0.85") + rule(".dock .sky .star", "", run);
  // The Welcome dialog's sky, built by the page as particles when the theme has a sky.
  css += rule(".welcome-sky .sky", "", "opacity:0.8") + rule(".welcome-sky .star", "", run);
  if (!sky.calm) css += rule(":root.art-turn .launch-stage .sky .star,:root.art-turn .welcome-sky .star", "", "animation-play-state:paused");
  css += rule(".sky .star", "@media (prefers-reduced-motion: reduce)", "animation:none !important");
  css += rule(":root.art-still .sky .star", "", "animation:none");
  return css;
}

// The colors the app shell paints from, per half: what its bar, menus, loop
// banner and terminal read, and nothing more. plan2code-app/ui/meter.js
// (THEME_VALUE_NAMES) accepts exactly these keys.
export const APP_VALUE_NAMES = Object.freeze(["bg", "panel", "panel-2", "ink", "ink-2", "ink-3", "rule", "rule-2", "ok", "warn", "stage", "focus", "scrim", ...ACCENT_NAMES]);

// The bundled fonts the theme names, once each, as the app shell loads them
// from its own vendor/ copy: { family, file, weight }.
export function fontFaces(theme) {
  const fonts = theme.fonts || DEFAULTS.fonts;
  const named = [...new Set(FONT_SLOTS.map((slot) => fonts[slot]).filter((v) => BUNDLED_FONTS.includes(v)))];
  return named.map((family) => ({ family, file: FONT_FILES[family].file, weight: FONT_FILES[family].weight }));
}

// A see-through color in the one shape the app shell takes: "#rrggbb" kept,
// any rgb() or rgba() the checker passed rewritten as "rgba(r, g, b, a)" with
// each channel held to 0 to 255 and the alpha to three decimals.
export function shellColor(value) {
  if (/^#[0-9a-f]{6}$/i.test(value)) return value.toLowerCase();
  const n = String(value).match(/-?\d*\.?\d+/g) || [];
  const [r, g, b] = n.slice(0, 3).map((v) => Math.min(255, Math.max(0, Math.round(Number(v)))));
  const a = n.length > 3 ? Math.min(1, Math.max(0, Math.round(Number(n[3]) * 1000) / 1000)) : 1;
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

// The app shell's values for a checked theme: { halves, fonts, fontFaces,
// corners }, or null for Default (the shell paints its own tokens.css copy).
function appValues(theme, resolvedByHalf) {
  if (theme.builtin === "default") return null;
  const halves = {};
  for (const [half, resolved] of Object.entries(resolvedByHalf)) {
    halves[half] = Object.fromEntries(APP_VALUE_NAMES.map((n) => [n, resolved[n]]));
    halves[half].scrim = shellColor(halves[half].scrim);
  }
  const stacks = fontStacks(theme);
  return {
    halves,
    fonts: { text: stacks.text, headings: stacks.headings, code: stacks.code },
    fontFaces: fontFaces(theme),
    corners: theme.corners || DEFAULTS.corners,
  };
}

// { css, values } for a checked theme. accentQuads is { light, dark }, the
// person's pick per half, used when the theme's highlight is "yours".
export function buildTheme(theme, { accentQuads = {} } = {}) {
  const resolvedByHalf = {};
  for (const half of ["light", "dark"]) {
    if (theme[half]) resolvedByHalf[half] = resolveHalf(theme, half, accentQuads[half]);
  }
  const values = appValues(theme, resolvedByHalf);
  if (theme.builtin === "default") return { css: "", values };
  const css = fontRules(theme) + colorRules(theme, resolvedByHalf) + shapeRules(theme) + artRules(theme, resolvedByHalf) + seeThroughRules(theme) + skyRules(theme, resolvedByHalf);
  return { css, values };
}
