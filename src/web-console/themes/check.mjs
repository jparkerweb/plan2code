// check.mjs: the one theme checker, shared by the server, the Themes skill's
// script and import.
//
// checkTheme(input, { bytes }) gives { broken, warnings, theme } (plus `clashes`
// for a theme that uses the person's highlight). `broken` is null or the reason
// the theme is never applied, naming the art place and the part for art;
// `theme` is the normalized theme (upgraded to FORMAT, defaults filled), or null
// when broken. Nothing is ever stripped: a part the allow list does not know
// breaks the whole theme.

import { ACCENTS, DEFAULT_ACCENT } from "../public/palette.js";
import { resolveHalf } from "./build.mjs";
import { checkHalf, clashingHighlights, shownRatio } from "./contrast.mjs";
import {
  ART_SLOTS, BASE_COLORS, BUNDLED_FONTS, CALM_MIN_SECONDS, CORNERS, DEFAULTS, DENSITIES, FONT_SLOTS, FORMAT,
  GENERIC_FAMILIES, OVERRIDE_NAMES, SEE_THROUGH_MAX, SHADOW_NAMES, SKY_IDLE, SKY_MOTIONS, SKY_RECIPES,
  SVG_ANIMATION_ELEMENTS, SVG_ATTRS, SVG_COLOR_NAMES, SVG_ELEMENTS, SVG_MAX_BYTES, THEME_MAX_BYTES,
  TRANSLUCENT_NAMES, TRIPLET_NAMES, BACKGROUND_NAMES, upgradeSteps,
} from "./names.mjs";
import { resolveSky } from "./skies.mjs";
import { readSvg } from "./svg-read.mjs";

class Broken extends Error {}
const fail = (reason) => { throw new Broken(reason); };

const HEX = /^#[0-9a-fA-F]{6}$/;
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const byteLength = (s) => new TextEncoder().encode(s).length;
const HALF_LABEL = { light: "Light", dark: "Dark" };

export const ART_PLACES = Object.freeze({
  background: "Page background",
  pattern: "Repeating pattern",
  column: "Planny's column",
  waiting: "Waiting screens",
  corner: "Corner figure",
});

function onlyKeys(obj, allowed, where) {
  for (const key of Object.keys(obj)) if (!allowed.includes(key)) fail(`Unknown setting ${key} in ${where}`);
}

// One color inside a shadow or the dialog dim: hex, rgb() or rgba() with plain
// numbers, transparent, var(--<published name>), or color-mix() of two of those.
const COLOR_REF = String.raw`(?:#[0-9a-fA-F]{6}|transparent|var\(--(?:[a-z0-9-]+)\)|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(?:,\s*(?:0|1|0?\.\d+)\s*)?\)|rgb\(\s*\d{1,3}\s+\d{1,3}\s+\d{1,3}\s*(?:\/\s*(?:0|1|0?\.\d+)\s*)?\))`;
const COLOR = `(?:${COLOR_REF}|color-mix\\(in srgb,\\s*${COLOR_REF}\\s+\\d{1,3}%,\\s*${COLOR_REF}\\s*\\))`;
const LENGTH = String.raw`-?(?:\d+|\d*\.\d+)(?:px|em|rem)?`;
const SHADOW_LAYER = new RegExp(`^(?:inset\\s+)?(?:${LENGTH}\\s+){1,3}${LENGTH}\\s+${COLOR}$`);
const ONE_COLOR = new RegExp(`^(?:#[0-9a-fA-F]{6}|rgba?\\(\\s*\\d{1,3}\\s*,\\s*\\d{1,3}\\s*,\\s*\\d{1,3}\\s*(?:,\\s*(?:0|1|0?\\.\\d+)\\s*)?\\))$`);
const VAR_NAMES = [...OVERRIDE_NAMES.filter((n) => !TRIPLET_NAMES.includes(n) && !BACKGROUND_NAMES.includes(n)), "accent", "accent-soft", "accent-ink", "accent-line"];

// "r, g, b": three whole numbers from 0 to 255.
export function isTriplet(value) {
  const m = typeof value === "string" && value.match(/^(\d{1,3}),\s?(\d{1,3}),\s?(\d{1,3})$/);
  return !!m && m.slice(1).every((n) => Number(n) <= 255);
}

// "none", or one linear, radial or conic gradient (repeating or not) made only
// of plain colors, numbers with deg, turn, % or px, and direction and shape
// words. Never a url(), a var() or anything else a stylesheet could load.
const GRADIENT_COLOR = String.raw`(?:#[0-9a-fA-F]{6}|transparent|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(?:,\s*(?:0|1|0?\.\d+)\s*)?\))`;
const GRADIENT_WORD = String.raw`(?:-?(?:\d+|\d*\.\d+)(?:deg|turn|%|px)?|to|top|bottom|left|right|center|at|from|circle|ellipse|closest-side|closest-corner|farthest-side|farthest-corner)`;
const GRADIENT_PART = `(?:${GRADIENT_COLOR}|${GRADIENT_WORD})`;
const GRADIENT = new RegExp(String.raw`^(?:repeating-)?(?:linear|radial|conic)-gradient\(\s*${GRADIENT_PART}(?:(?:\s*,\s*|\s+)${GRADIENT_PART})*\s*\)$`);
export function isBackground(value) {
  return typeof value === "string" && value.length <= 500 && (value === "none" || GRADIENT.test(value));
}

// A CSS shadow made only of lengths and colors, one or more layers.
export function isShadow(value) {
  if (typeof value !== "string" || value.length > 300) return false;
  const layers = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === "(") depth += 1;
    else if (value[i] === ")") depth -= 1;
    else if (value[i] === "," && depth === 0) {
      layers.push(value.slice(start, i));
      start = i + 1;
    }
  }
  layers.push(value.slice(start));
  for (const v of value.matchAll(/var\(--([a-z0-9-]+)\)/g)) if (!VAR_NAMES.includes(v[1])) return false;
  return layers.every((l) => SHADOW_LAYER.test(l.trim()));
}

function checkHalfShape(half, value) {
  const where = HALF_LABEL[half].toLowerCase();
  if (!isObject(value)) fail(`The ${where} half is not a group of settings`);
  onlyKeys(value, ["colors", "overrides"], `the ${where} half`);
  if (!isObject(value.colors)) fail(`The ${where} half has no colors`);
  for (const key of Object.keys(value.colors)) if (!BASE_COLORS.includes(key)) fail(`Unknown color ${key} in ${where} colors`);
  for (const key of BASE_COLORS) {
    if (!(key in value.colors)) fail(`The ${where} half is missing the ${key} color`);
    if (typeof value.colors[key] !== "string" || !HEX.test(value.colors[key])) fail(`The ${where} ${key} color is not a #rrggbb color`);
  }
  if (value.overrides === undefined) return;
  if (!isObject(value.overrides)) fail(`The ${where} overrides are not a group of settings`);
  for (const [name, v] of Object.entries(value.overrides)) {
    if (!OVERRIDE_NAMES.includes(name)) fail(`Unknown setting ${name} in ${where} overrides`);
    if (SHADOW_NAMES.includes(name)) {
      if (!isShadow(v)) fail(`The ${where} override ${name} is not a shadow made of lengths and colors`);
    } else if (TRANSLUCENT_NAMES.includes(name)) {
      if (typeof v !== "string" || !ONE_COLOR.test(v)) fail(`The ${where} override ${name} is not a #rrggbb or rgba() color`);
    } else if (TRIPLET_NAMES.includes(name)) {
      if (!isTriplet(v)) fail(`The ${where} override ${name} is not three numbers from 0 to 255, like 0, 0, 0`);
    } else if (BACKGROUND_NAMES.includes(name)) {
      if (!isBackground(v)) fail(`The ${where} override ${name} is not none or a gradient of plain colors`);
    } else if (typeof v !== "string" || !HEX.test(v)) {
      fail(`The ${where} override ${name} is not a #rrggbb color`);
    }
  }
}

function checkFont(slot, value) {
  if (typeof value !== "string" || !value.trim()) fail(`The ${slot} font is not a font name`);
  if (BUNDLED_FONTS.includes(value)) return;
  const items = value.split(",").map((s) => s.trim());
  const family = /^(?:"[A-Za-z0-9 -]+"|'[A-Za-z0-9 -]+'|[A-Za-z0-9-][A-Za-z0-9 -]*)$/;
  if (items.length === 1 && !GENERIC_FAMILIES.includes(items[0])) fail(`Unknown font ${value} in ${slot}: name a bundled font or a stack ending in a generic family`);
  if (value.length > 200 || !items.every((i) => family.test(i))) fail(`The ${slot} font stack holds something that is not a font name`);
  if (!GENERIC_FAMILIES.includes(items[items.length - 1])) fail(`The ${slot} font stack must end in a generic family such as sans-serif`);
}

// A clock value in seconds (8s, 12.5s, 9000ms, 0:00:09, 01:30), or NaN.
export function clockSeconds(value) {
  const v = String(value).trim();
  let m = /^(\d+(?:\.\d+)?)(h|min|s|ms)?$/.exec(v);
  if (m) return Number(m[1]) * { h: 3600, min: 60, s: 1, ms: 0.001 }[m[2] || "s"];
  m = /^(\d+):([0-5]\d):([0-5]\d(?:\.\d+)?)$/.exec(v);
  if (m) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  m = /^([0-5]\d):([0-5]\d(?:\.\d+)?)$/.exec(v);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  return NaN;
}

// Never rounded up past the rule: 7.999 seconds shows as 7.9.
const shownSeconds = (s) => (Number.isInteger(s) ? String(s) : (Math.floor(s * 10) / 10).toFixed(1));

// One SVG piece: the size cap, the strict read, the allow list, the color names
// and, for a calm piece, the 8-second rule. `still` refuses every animation
// element (a sky shape: the page moves the particles, and a shape's own SMIL
// could not be held still). `sized` asks for a width and a height in plain
// numbers or px on the root (the repeating pattern: a tile repeats at its own
// size, and an SVG with only a viewBox would stretch over the whole window).
function checkSvg(place, svg, calm, { still = false, sized = false } = {}) {
  if (typeof svg !== "string") fail(`${place}: the art is not SVG text`);
  if (byteLength(svg) > SVG_MAX_BYTES) fail(`${place}: larger than ${SVG_MAX_BYTES / 1024} KB`);
  const read = readSvg(svg);
  if (!read.ok) fail(`${place}: ${read.reason}`);
  const walk = (node) => {
    if (node.name === "#text") return;
    if (!SVG_ELEMENTS.includes(node.name)) fail(`${place}: <${node.name}> is not allowed`);
    for (const [name, value] of node.attrs) {
      if (/^on/i.test(name) || name === "style" || !SVG_ATTRS.includes(name)) fail(`${place}: the attribute ${name} is not allowed`);
      // A CSS escape can spell url( (or anything else) past the textual checks
      // below, and no allowed attribute needs a backslash.
      if (value.includes("\\")) fail(`${place}: the attribute ${name} may not hold a backslash`);
      if ((name === "href" || name === "xlink:href") && !value.startsWith("#")) fail(`${place}: the link ${value} points outside the file`);
      if (name === "attributeName" && (/^on/i.test(value) || ["style", "href", "xlink:href"].includes(value))) {
        fail(`${place}: animating ${value} is not allowed`);
      }
      if (/url\(/i.test(value) && !/^url\(#[A-Za-z_][A-Za-z0-9_.-]*\)$/.test(value)) fail(`${place}: ${value} must be exactly url(#id), pointing inside the file`);
      for (const m of value.matchAll(/\{\{([^}]*)\}\}/g)) {
        if (!SVG_COLOR_NAMES.includes(m[1])) fail(`${place}: the color name {{${m[1]}}} is not one a theme may use`);
      }
    }
    if (still && SVG_ANIMATION_ELEMENTS.includes(node.name)) fail(`${place}: <${node.name}> is not allowed; the sky moves its shapes itself`);
    if (calm && SVG_ANIMATION_ELEMENTS.includes(node.name)) {
      const dur = node.attrs.find(([n]) => n === "dur");
      if (dur) {
        const seconds = clockSeconds(dur[1]);
        if (Number.isNaN(seconds)) fail(`${place}: marked calm but one animation's length, ${dur[1]}, is not a number of seconds; calm pieces need ${CALM_MIN_SECONDS} seconds or more`);
        if (seconds < CALM_MIN_SECONDS) fail(`${place}: marked calm but one animation runs every ${shownSeconds(seconds)} seconds; calm pieces need ${CALM_MIN_SECONDS} seconds or more`);
      }
    }
    node.children.forEach(walk);
  };
  walk(read.root);
  if (sized) {
    const size = (name) => {
      const attr = read.root.attrs.find(([n]) => n === name);
      const m = attr && /^(\d+(?:\.\d+)?)(?:px)?$/.exec(attr[1].trim());
      return m ? Number(m[1]) : 0;
    };
    if (!(size("width") > 0 && size("height") > 0)) fail(`${place}: needs a width and a height on <svg> (plain numbers or px), so the tile repeats at its own size`);
  }
}

function checkArt(art) {
  if (!isObject(art)) fail("The art is not a group of art places");
  const out = {};
  for (const [slot, piece] of Object.entries(art)) {
    if (!ART_SLOTS.includes(slot)) fail(`Unknown art place ${slot}`);
    const place = ART_PLACES[slot];
    if (!isObject(piece)) fail(`${place}: not a group with svg`);
    onlyKeys(piece, ["svg", "calm"], place);
    if (piece.calm !== undefined && typeof piece.calm !== "boolean") fail(`${place}: calm must be true or false`);
    checkSvg(place, piece.svg, piece.calm === true, { sized: slot === "pattern" });
    out[slot] = { svg: piece.svg, calm: piece.calm === true };
  }
  return out;
}

// The sky: a recipe name or { recipe } takes the recipe's shapes and motion; a
// sky of its own brings one to three shapes checked like all art, with no
// animation element of their own (the page moves them). Returned as
// one full sky (skies.mjs resolveSky()). A sky that keeps moving while the
// person reads must be calm; a calm sky's pace is the page's particle cycle,
// which fillSky() keeps at CALM_MIN_SECONDS or more, so no SVG dur is needed.
function checkSky(sky) {
  if (typeof sky === "string") {
    if (!SKY_RECIPES.includes(sky)) fail(`Unknown sky ${sky}`);
    return resolveSky(sky);
  }
  if (!isObject(sky)) fail("The sky is not a sky name or a group of sky settings");
  if (sky.idle !== undefined && !SKY_IDLE.includes(sky.idle)) fail(`Unknown sky idle ${sky.idle}`);
  if (sky.calm !== undefined && typeof sky.calm !== "boolean") fail("The sky's calm must be true or false");
  let full;
  if ("recipe" in sky) {
    onlyKeys(sky, ["recipe", "idle", "calm"], "the sky");
    if (!SKY_RECIPES.includes(sky.recipe)) fail(`Unknown sky ${sky.recipe}`);
    full = resolveSky(sky);
  } else {
    onlyKeys(sky, ["shapes", "colors", "motion", "idle", "calm"], "the sky");
    if (!Array.isArray(sky.shapes) || sky.shapes.length < 1 || sky.shapes.length > 3) fail("The sky needs one to three shapes");
    if (!SKY_MOTIONS.includes(sky.motion)) fail(`Unknown sky motion ${sky.motion}`);
    if (sky.colors !== undefined) {
      if (!Array.isArray(sky.colors) || !sky.colors.length || sky.colors.length > 3) fail("The sky needs one to three colors");
      for (const c of sky.colors) if (!SVG_COLOR_NAMES.includes(c)) fail(`Unknown sky color ${c}`);
    }
    sky.shapes.forEach((svg, i) => checkSvg(`Sky shape ${i + 1}`, svg, false, { still: true }));
    full = resolveSky(sky);
  }
  if (full.idle === "moving" && !full.calm) fail("The sky can keep moving while you read only when it is marked calm");
  return full;
}

// The structure: everything but readability. Returns the normalized theme.
function checkStructure(input) {
  if (!isObject(input)) fail("Not a theme file: the file is not a JSON object");
  if (!("format" in input) || !Number.isInteger(input.format) || input.format < 1) fail("Not a theme file: format must be a whole number");
  if (input.format > FORMAT) fail("Made for a newer Plan2Code");
  let theme = input;
  for (let n = input.format; n < FORMAT; n += 1) {
    if (!upgradeSteps[n]) fail(`Format ${n} cannot be read by this Plan2Code`);
    theme = upgradeSteps[n](theme);
  }
  onlyKeys(theme, ["format", "name", "author", "description", "light", "dark", "highlight", "fonts", "corners", "density", "seeThrough", "art", "sky"], "the theme");
  if (typeof theme.name !== "string" || !theme.name.trim() || theme.name.length > 40) fail("The theme's name must be 1 to 40 characters");
  if (theme.author !== undefined && (typeof theme.author !== "string" || theme.author.length > 80)) fail("The author must be text of at most 80 characters");
  if (theme.description !== undefined && (typeof theme.description !== "string" || theme.description.length > 300)) fail("The description must be text of at most 300 characters");
  const halves = ["light", "dark"].filter((h) => theme[h] !== undefined);
  if (!halves.length) fail("The theme needs a light half, a dark half or both");
  for (const h of halves) checkHalfShape(h, theme[h]);

  const highlight = theme.highlight === undefined ? DEFAULTS.highlight : theme.highlight;
  if (typeof highlight === "string") {
    if (highlight !== "yours" && !Object.hasOwn(ACCENTS, highlight)) {
      fail(`The highlight names ${highlight}, which is not a highlight color the picker offers`);
    }
  } else {
    if (!isObject(highlight)) fail('The highlight must be "yours", an accent name or fixed light and dark shades');
    onlyKeys(highlight, halves, "the highlight");
    for (const h of halves) {
      const quad = highlight[h];
      if (!Array.isArray(quad) || quad.length !== 4 || !quad.every((c) => typeof c === "string" && HEX.test(c))) {
        fail(`The ${h} highlight must be four #rrggbb colors: fill, tint, label and border`);
      }
    }
  }
  const fonts = { ...DEFAULTS.fonts };
  if (theme.fonts !== undefined) {
    if (!isObject(theme.fonts)) fail("The fonts are not a group of text, headings and code");
    onlyKeys(theme.fonts, FONT_SLOTS, "the fonts");
    for (const slot of FONT_SLOTS) {
      if (theme.fonts[slot] === undefined) continue;
      checkFont(slot, theme.fonts[slot]);
      fonts[slot] = theme.fonts[slot];
    }
  }
  const corners = theme.corners === undefined ? DEFAULTS.corners : theme.corners;
  if (!CORNERS.includes(corners)) fail(`Unknown corners ${corners}`);
  const density = theme.density === undefined ? DEFAULTS.density : theme.density;
  if (!DENSITIES.includes(density)) fail(`Unknown density ${density}`);
  const seeThrough = theme.seeThrough === undefined ? DEFAULTS.seeThrough : theme.seeThrough;
  if (!Number.isInteger(seeThrough) || seeThrough < 0 || seeThrough > SEE_THROUGH_MAX) fail(`See-through must be a whole number from 0 to ${SEE_THROUGH_MAX}`);
  const art = theme.art === undefined ? {} : checkArt(theme.art);
  const sky = checkSky(theme.sky === undefined ? DEFAULTS.sky : theme.sky);

  const out = { format: FORMAT, name: theme.name };
  if (theme.author !== undefined) out.author = theme.author;
  if (theme.description !== undefined) out.description = theme.description;
  for (const h of halves) {
    out[h] = { colors: { ...theme[h].colors } };
    if (theme[h].overrides) out[h].overrides = { ...theme[h].overrides };
  }
  return Object.assign(out, { highlight, fonts, corners, density, seeThrough, art, sky });
}

export function checkTheme(input, { bytes } = {}) {
  try {
    let parsed = input;
    let size = bytes;
    if (typeof input === "string") {
      if (size === undefined) size = byteLength(input);
      if (size > THEME_MAX_BYTES) fail(`Larger than ${THEME_MAX_BYTES / 1024} KB`);
      try {
        parsed = JSON.parse(input);
      } catch (err) {
        fail(`Not a theme file: ${err.message}`);
      }
    } else if (size !== undefined && size > THEME_MAX_BYTES) {
      fail(`Larger than ${THEME_MAX_BYTES / 1024} KB`);
    }
    const theme = checkStructure(parsed);
    const warnings = [];
    const yours = typeof theme.highlight === "string";
    const clashes = {};
    for (const half of ["light", "dark"]) {
      if (!theme[half]) continue;
      const resolved = resolveHalf(theme, half, ACCENTS[DEFAULT_ACCENT][half]);
      const result = checkHalf(resolved, { seeThrough: theme.seeThrough, highlight: yours ? null : theme.highlight[half] });
      if (result.broken) fail(`${HALF_LABEL[half]}: ${result.broken[0].toLowerCase()}${result.broken.slice(1)}`);
      for (const miss of result.misses) warnings.push(`${HALF_LABEL[half]}: ${miss.label} reads at ${shownRatio(miss.ratio)}:1`);
      if (yours) clashes[half] = clashingHighlights(resolved, ACCENTS, half);
    }
    return yours ? { broken: null, warnings, theme, clashes } : { broken: null, warnings, theme };
  } catch (err) {
    if (err instanceof Broken) return { broken: err.message, warnings: [], theme: null };
    throw err;
  }
}
