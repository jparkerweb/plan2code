// names.mjs: the published names a theme file may use, and the format number.
//
// A theme is one JSON file. Its shape (format 1):
//
//   {
//     "format": 1,                       required, an integer; FORMAT below is the newest
//     "name": "Campfire",                required, 1 to 40 characters
//     "author": "Plan2Code",             optional, at most 80 characters
//     "description": "Warm and soft.",   optional, at most 300 characters
//     "light": {                         optional half (at least one of light and dark)
//       "colors": { page, panel, ink, line, ok, warn, working },   every BASE_COLORS key, "#rrggbb"
//       "overrides": { "ink-3": "#6e5a4c" }                         optional, keys from OVERRIDE_NAMES:
//                                        "#rrggbb" for most; a shadow for SHADOW_NAMES; "#rrggbb" or
//                                        rgba() for TRANSLUCENT_NAMES ("art-on-muted": "rgba(255, 255, 255, 0.85)");
//                                        "r, g, b" for TRIPLET_NAMES ("shadow-ink": "0, 0, 0"); "none" or one
//                                        gradient of plain colors for BACKGROUND_NAMES
//                                        ("bg-image": "linear-gradient(180deg, #fbf3e6, #f1e2cc)")
//     },
//     "dark": { ... },                   optional half, the same shape
//     "highlight": "yours",              "yours" (the person's pick, the global default when they
//                                        have not made one), an accent name like "aqua" (the same,
//                                        but the theme starts the pick at that color), or
//                                        { "light": [fill, soft, ink, line], "dark": [...] } for the
//                                        halves present (locked: no pick at all)
//     "fonts": { "text", "headings", "code" },   each a BUNDLED_FONTS name or a stack ending in a generic family
//     "corners": "soft",                 one of CORNERS
//     "density": "normal",               one of DENSITIES
//     "seeThrough": 0,                   an integer from 0 to SEE_THROUGH_MAX (percent)
//     "art": { "<slot>": { "svg": "<svg ...>...</svg>", "calm": false } },   slots from ART_SLOTS
//     "sky": "stars"                     a SKY_RECIPES name, { "recipe", "idle", "calm" }, or
//                                        { "shapes": [1 to 3 SVGs], "colors": [SVG_COLOR_NAMES], "motion", "idle", "calm" }
//   }
//
// Art color placeholders are written {{name}} inside SVG attribute values
// (fill="{{highlight}}"), the names from SVG_COLOR_NAMES.
//
// The rule that keeps old themes working: renaming or removing a name in
// OVERRIDE_NAMES or SVG_COLOR_NAMES requires a new FORMAT and an upgrade step in
// upgradeSteps; adding a name does not. A test pins both lists.
//
// Plain ESM with no imports, so the server, the page and a skill script (through
// consoleModule()) can all load it.

export const FORMAT = 1;

// Every color, shadow and background custom property in today's light :root
// block of public/styles/tokens.css, without the leading "--". Never a layout,
// size or highlight name (card-width, aside-h, fs-*, sp-*, z-*, radius-*, accent*).
export const OVERRIDE_NAMES = Object.freeze([
  "bg", "panel", "panel-2",
  "ink", "ink-2", "ink-3",
  "rule", "rule-2",
  "ok", "ok-soft", "stage", "stage-soft", "warn", "warn-soft", "warn-ink",
  "focus",
  "lvl-0", "lvl-0-soft", "lvl-1", "lvl-1-soft", "lvl-2", "lvl-2-soft", "lvl-3", "lvl-3-soft",
  "shadow-1", "shadow-2", "shadow-3",
  "glow", "shadow-up", "scrim", "field",
  "bg-image",
  "art-sky", "art-sky-2", "art-star", "art-shell", "art-ink", "art-on", "art-on-muted", "art-on-faint",
  "overlay-bg", "overlay-ink", "overlay-line", "overlay-fill", "overlay-glass",
  "shadow-ink",
]);

// The overrides whose value is a CSS shadow rather than one "#rrggbb" color.
export const SHADOW_NAMES = Object.freeze(["shadow-1", "shadow-2", "shadow-3", "shadow-up", "glow"]);

// The overrides whose value is one see-through color: "#rrggbb" or rgba().
export const TRANSLUCENT_NAMES = Object.freeze([
  "scrim", "art-on-muted", "art-on-faint", "overlay-bg", "overlay-line", "overlay-fill",
]);

// The overrides whose value is a bare "r, g, b" triplet, read as rgb(var(--x))
// or rgba(var(--x), alpha).
export const TRIPLET_NAMES = Object.freeze(["overlay-glass", "shadow-ink"]);

// The overrides whose value is "none" or one CSS gradient of plain colors.
export const BACKGROUND_NAMES = Object.freeze(["bg-image"]);

// The overrides every theme takes from Default's file unless it sets them: the
// picture viewer stays dark, the figure shadow black, the page plain.
export const FIXED_NAMES = Object.freeze([
  "bg-image", "overlay-bg", "overlay-ink", "overlay-line", "overlay-fill", "overlay-glass", "shadow-ink",
]);

// The four highlight shades, in the order a fixed highlight lists them.
export const ACCENT_NAMES = Object.freeze(["accent", "accent-soft", "accent-ink", "accent-line"]);

// The highlight's three forms: "yours" and an accent name are both the person's
// pick (the name is the theme's default for it); only fixed shades lock it.
export const isFixedHighlight = (highlight) => highlight !== null && typeof highlight === "object";

// The accent a theme starts the pick at, or null when it has none ("yours", or
// fixed shades). checkTheme() guarantees the name is an ACCENTS key.
export const highlightDefault = (theme) =>
  typeof theme.highlight === "string" && theme.highlight !== "yours" ? theme.highlight : null;

// The color names an SVG may use in a {{name}} placeholder.
export const SVG_COLOR_NAMES = Object.freeze([
  "page", "panel", "ink", "ink-2", "ink-3", "line", "ok", "warn", "working", "highlight", "highlight-soft",
]);

// The base colors every half sets; the builder derives the rest from them.
export const BASE_COLORS = Object.freeze(["page", "panel", "ink", "line", "ok", "warn", "working"]);

export const BUNDLED_FONTS = Object.freeze([
  "Atkinson Hyperlegible Next", "Nunito", "Fraunces", "JetBrains Mono", "Archivo", "Martian Mono",
]);

// Each bundled font's served file (under public/, reached at "/<file>") and the
// wght range its fvar table holds (the @font-face font-weight). The files, their
// licenses and how they were trimmed: public/fonts/README.md.
export const FONT_FILES = Object.freeze({
  "Atkinson Hyperlegible Next": Object.freeze({ file: "fonts/atkinson-hyperlegible-next.woff2", weight: "200 800" }),
  "Nunito": Object.freeze({ file: "fonts/nunito.woff2", weight: "200 1000" }),
  "Fraunces": Object.freeze({ file: "fonts/fraunces.woff2", weight: "100 900" }),
  "JetBrains Mono": Object.freeze({ file: "fonts/jetbrains-mono.woff2", weight: "100 800" }),
  "Archivo": Object.freeze({ file: "fonts/archivo.woff2", weight: "100 900" }),
  "Martian Mono": Object.freeze({ file: "fonts/martian-mono.woff2", weight: "100 800" }),
});

export const FONT_SLOTS = Object.freeze(["text", "headings", "code"]);

// The generic families a font stack must end with.
export const GENERIC_FAMILIES = Object.freeze([
  "serif", "sans-serif", "monospace", "system-ui", "ui-sans-serif", "ui-serif", "ui-monospace", "ui-rounded",
]);

export const CORNERS = Object.freeze(["sharp", "soft", "round"]);
export const DENSITIES = Object.freeze(["compact", "normal", "roomy"]);
export const ART_SLOTS = Object.freeze(["background", "pattern", "column", "waiting", "corner"]);
export const SKY_MOTIONS = Object.freeze(["stream", "rise", "fall", "twinkle", "drift"]);
export const SKY_RECIPES = Object.freeze(["stars", "bubbles", "snow", "leaves", "fireflies", "dust"]);
export const SKY_IDLE = Object.freeze(["hidden", "still", "moving"]);

export const SEE_THROUGH_MAX = 15;
export const SVG_MAX_BYTES = 100 * 1024;
export const THEME_MAX_BYTES = 300 * 1024;
export const CALM_MIN_SECONDS = 8;

// The SVG elements a theme's art may hold. Everything else is refused.
export const SVG_ELEMENTS = Object.freeze([
  "svg", "g", "defs", "title", "desc",
  "path", "rect", "circle", "ellipse", "line", "polyline", "polygon",
  "text", "tspan",
  "linearGradient", "radialGradient", "stop", "pattern", "mask", "clipPath", "symbol", "use",
  "animate", "animateTransform", "animateMotion", "set", "mpath",
]);

// The animation elements: the calm rule reads their dur, a still copy drops them.
export const SVG_ANIMATION_ELEMENTS = Object.freeze(["animate", "animateTransform", "animateMotion", "set"]);

// The geometry, paint and animation attributes an SVG element may carry. Any
// on* attribute and style are refused even if added here; href and xlink:href
// pass only as "#id".
export const SVG_ATTRS = Object.freeze([
  // the document
  "xmlns", "xmlns:xlink", "version", "viewBox", "preserveAspectRatio", "id",
  // geometry
  "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "fx", "fy", "fr",
  "width", "height", "d", "points", "pathLength", "transform",
  // paint
  "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-opacity",
  "stroke-linecap", "stroke-linejoin", "stroke-dasharray", "stroke-dashoffset", "stroke-miterlimit",
  "opacity", "visibility", "display", "paint-order", "vector-effect", "shape-rendering",
  "clip-path", "clip-rule", "mask",
  // gradients, patterns, masks and clips
  "offset", "stop-color", "stop-opacity", "gradientUnits", "gradientTransform", "spreadMethod",
  "patternUnits", "patternContentUnits", "patternTransform",
  "maskUnits", "maskContentUnits", "clipPathUnits",
  // references inside the file
  "href", "xlink:href",
  // text
  "font-family", "font-size", "font-weight", "text-anchor", "dominant-baseline",
  "letter-spacing", "dx", "dy", "rotate", "textLength", "lengthAdjust",
  // animation
  "attributeName", "attributeType", "from", "to", "by", "values", "keyTimes", "keySplines", "keyPoints",
  "calcMode", "dur", "begin", "end", "repeatCount", "repeatDur", "restart", "min", "max",
  "additive", "accumulate", "type", "path",
]);

// Every optional field's value when a theme leaves it out.
export const DEFAULTS = Object.freeze({
  highlight: "yours",
  // Default's three stacks, as tokens.css writes --sans, --serif and --mono.
  fonts: Object.freeze({
    text: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
    headings: '"Iowan Old Style", Charter, Cambria, Georgia, serif',
    code: 'ui-monospace, SFMono-Regular, "Cascadia Mono", Menlo, Consolas, monospace',
  }),
  corners: "soft",
  density: "normal",
  seeThrough: 0,
  art: Object.freeze({}),
  sky: "stars",
});

// Upgrade steps, keyed by the format they read: upgradeSteps[n](theme) returns
// the theme in format n + 1, filling any new field with its default. Empty while
// 1 is the only format. Renaming or removing a published name (OVERRIDE_NAMES,
// SVG_COLOR_NAMES) needs a new FORMAT and a step here; adding a name does not.
export const upgradeSteps = Object.freeze({});
