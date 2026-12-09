// skies.mjs: the six starter sky recipes, and the one rule that turns a
// theme's `sky` field into a full sky.
//
// A sky is a particle recipe: one to three small SVG shapes, a list of theme
// color names and one motion from SKY_MOTIONS. The page scatters, sizes and
// moves the particles (fillSky() in public/screens/starting.js with the
// sky-<motion> keyframes in styles/planny.css), so a theme never brings its own
// movement code. `colors` names the particles' color first and the color of the
// few `hot` particles last: a shape is written in the first color, and its hot
// copy swaps that color for the last one. Stars has no shapes: the page's own
// dot, today's sky.
//
// Plain ESM importing only names.mjs, so the server, the checker, the builder
// and a skill script (through consoleModule()) can all load it.

import { SKY_RECIPES } from "./names.mjs";

const NS = 'xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"';
const shape = (inner) => `<svg ${NS}>${inner}</svg>`;

// The colors a sky uses when it names none: the faint text color, with the
// highlight for the hot particles, as Default's stars.
export const SKY_DEFAULT_COLORS = Object.freeze(["ink-3", "highlight"]);

export const SKIES = Object.freeze({
  stars: Object.freeze({
    motion: "stream",
    shapes: Object.freeze([]),
    colors: Object.freeze(["ink-2", "highlight"]),
    idle: "hidden",
    calm: false,
  }),
  bubbles: Object.freeze({
    motion: "rise",
    shapes: Object.freeze([
      shape('<circle cx="5" cy="5" r="4" fill="none" stroke="{{ink-3}}" stroke-width="1"/><circle cx="3.5" cy="3.5" r="0.9" fill="{{ink-3}}"/>'),
      shape('<circle cx="5" cy="5" r="2.6" fill="none" stroke="{{ink-3}}" stroke-width="1"/>'),
    ]),
    colors: Object.freeze(["ink-3", "highlight"]),
    idle: "hidden",
    calm: false,
  }),
  snow: Object.freeze({
    motion: "fall",
    shapes: Object.freeze([
      shape('<path d="M5 0.8V9.2M0.8 5H9.2M2 2L8 8M8 2L2 8" fill="none" stroke="{{ink-3}}" stroke-width="1" stroke-linecap="round"/>'),
      shape('<circle cx="5" cy="5" r="2.4" fill="{{ink-3}}"/>'),
    ]),
    colors: Object.freeze(["ink-3", "highlight"]),
    idle: "hidden",
    calm: false,
  }),
  leaves: Object.freeze({
    motion: "fall",
    shapes: Object.freeze([
      shape('<path d="M1.2 8.8C1.2 4.2 4.2 1.2 8.8 1.2C8.8 5.8 5.8 8.8 1.2 8.8Z" fill="{{working}}"/>'),
      shape('<path d="M5 0.8C7.9 3 7.9 7 5 9.2C2.1 7 2.1 3 5 0.8Z" fill="{{working}}"/>'),
      shape('<path d="M5 1L6.2 3.6L9 3.4L7.2 5.6L8.2 8.4L5 7.2L1.8 8.4L2.8 5.6L1 3.4L3.8 3.6Z" fill="{{working}}"/>'),
    ]),
    colors: Object.freeze(["working", "highlight"]),
    idle: "hidden",
    calm: false,
  }),
  fireflies: Object.freeze({
    motion: "twinkle",
    shapes: Object.freeze([
      shape('<circle cx="5" cy="5" r="4.5" fill="{{working}}" fill-opacity="0.25"/><circle cx="5" cy="5" r="1.8" fill="{{working}}"/>'),
    ]),
    colors: Object.freeze(["working", "highlight"]),
    idle: "moving",
    calm: true,
  }),
  dust: Object.freeze({
    motion: "drift",
    shapes: Object.freeze([
      shape('<circle cx="5" cy="5" r="2" fill="{{ink-3}}" fill-opacity="0.8"/>'),
      shape('<path d="M3 4L6.6 3L7.2 6.4L4 7.2Z" fill="{{ink-3}}" fill-opacity="0.8"/>'),
    ]),
    colors: Object.freeze(["ink-3", "highlight"]),
    idle: "hidden",
    calm: false,
  }),
});

if (Object.keys(SKIES).join() !== SKY_RECIPES.join()) throw new Error("skies.mjs and SKY_RECIPES list different recipes");

// A checked `sky` field (a recipe name, { recipe, idle, calm }, or a sky of
// its own) as one full sky: { recipe, shapes, colors, motion, idle, calm }.
// `recipe` is the starter's name, or null for a sky of the theme's own.
export function resolveSky(sky) {
  const name = typeof sky === "string" ? sky : sky && sky.recipe;
  if (name) {
    const base = SKIES[name];
    if (!base) throw new Error(`Unknown sky ${name}`);
    const own = typeof sky === "string" ? {} : sky;
    return {
      recipe: name,
      shapes: [...base.shapes],
      colors: [...base.colors],
      motion: base.motion,
      idle: own.idle ?? base.idle,
      calm: own.calm ?? base.calm,
    };
  }
  return {
    recipe: null,
    shapes: [...sky.shapes],
    colors: sky.colors ? [...sky.colors] : [...SKY_DEFAULT_COLORS],
    motion: sky.motion,
    idle: sky.idle ?? "hidden",
    calm: sky.calm === true,
  };
}

// Whether a full sky is Default's: the page's own stars, shown only while the
// agent works. Such a sky writes no rules.
export const isDefaultSky = (sky) => sky.recipe === "stars" && sky.idle === "hidden";

// A shape's hot copy: its particle color (colors' first) swapped for the hot
// color (colors' last). One color only: the same shape.
export function hotShape(svg, colors) {
  if (colors.length < 2) return svg;
  const from = `{{${colors[0]}}}`;
  return svg.split(from).join(`{{${colors[colors.length - 1]}}}`);
}
