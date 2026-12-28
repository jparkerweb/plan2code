// Web console tests, the theme core: the strict SVG reader, the one checker
// (format, names, fonts, the SVG allow list, the calm rule, size caps,
// readability), the contrast check and the builder, on good and hostile theme
// files. Default must resolve to exactly tokens.css and pass with no warnings.
// No server, no browser.
// Run with: node --test scripts/test-web-console-themes.mjs

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ACCENTS } from "../src/web-console/public/palette.js";
import { readSvg, writeSvg } from "../src/web-console/themes/svg-read.mjs";
import { checkTheme } from "../src/web-console/themes/check.mjs";
import { ratio, mix, checkHalf, clashingHighlights, gradientColors } from "../src/web-console/themes/contrast.mjs";
import { resolveHalf, buildTheme, svgWithColors, stillCopy, svgDataUrl, LOOSE_TEXT } from "../src/web-console/themes/build.mjs";
import { SKIES, resolveSky } from "../src/web-console/themes/skies.mjs";
import { OVERRIDE_NAMES, SVG_COLOR_NAMES, FORMAT, DEFAULTS, BUNDLED_FONTS, FONT_FILES, SKY_RECIPES, CALM_MIN_SECONDS, highlightDefault, isFixedHighlight } from "../src/web-console/themes/names.mjs";
import { SERVABLE } from "../src/web-console/static.mjs";
import { BUILTIN_ORDER, themeCard } from "../src/web-console/themes/store.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONSOLE_DIR = path.join(HERE, "..", "src", "web-console");
const DEFAULT_TEXT = fs.readFileSync(path.join(CONSOLE_DIR, "themes", "builtin", "default.json"), "utf8");
const DEFAULT = JSON.parse(DEFAULT_TEXT);

const SVG_NS = 'xmlns="http://www.w3.org/2000/svg"';
const svg = (inner, attrs = 'viewBox="0 0 10 10"') => `<svg ${SVG_NS} ${attrs}>${inner}</svg>`;

// A small good theme: Default's base colors, nothing else, so every optional
// field takes its default.
function theme(extra = {}) {
  return { format: 1, name: "Test", light: { colors: { ...DEFAULT.light.colors } }, dark: { colors: { ...DEFAULT.dark.colors } }, ...extra };
}

// The colors tokens.css holds, read the way the old shape test read them:
// every `--name: #rrggbb;` in the light :root block and in the dark media block.
// A token the dark block leaves out keeps its light value there.
function tokensColors() {
  const css = fs.readFileSync(path.join(CONSOLE_DIR, "public", "styles", "tokens.css"), "utf8");
  const light = css.match(/^:root \{([^}]*)\}/m);
  const dark = css.match(/@media \(prefers-color-scheme: dark\) \{\s*:root:not\(\[data-theme="light"\]\) \{([^}]*)\}/);
  assert.ok(light && dark, "tokens.css holds the light :root block and the dark media block");
  const colors = (block) => Object.fromEntries([...block.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)].map((m) => [m[1], m[2].toLowerCase()]));
  return { light: colors(light[1]), dark: { ...colors(light[1]), ...colors(dark[1]) } };
}

// The values tokens.css gives the named tokens (shadows, glow, scrim, font
// stacks), as written, from the light :root block and the dark media block
// (where a token it leaves out keeps its light value).
function tokensValues(names) {
  const css = fs.readFileSync(path.join(CONSOLE_DIR, "public", "styles", "tokens.css"), "utf8");
  const light = css.match(/^:root \{([^}]*)\}/m)[1];
  const dark = css.match(/@media \(prefers-color-scheme: dark\) \{\s*:root:not\(\[data-theme="light"\]\) \{([^}]*)\}/)[1];
  const pick = (block) => Object.fromEntries(names.flatMap((n) => {
    const m = block.match(new RegExp(`--${n}:\\s*([^;]+);`));
    return m ? [[n, m[1].trim()]] : [];
  }));
  return { light: pick(light), dark: { ...pick(light), ...pick(dark) } };
}

/* ------------------------------------------------------------ published names */

test("themes: the published override and SVG color names are pinned (a change needs a new format)", () => {
  assert.equal(FORMAT, 1);
  assert.deepEqual([...OVERRIDE_NAMES], [
    "bg", "panel", "panel-2", "ink", "ink-2", "ink-3", "rule", "rule-2",
    "ok", "ok-soft", "stage", "stage-soft", "warn", "warn-soft", "warn-ink", "focus",
    "lvl-0", "lvl-0-soft", "lvl-1", "lvl-1-soft", "lvl-2", "lvl-2-soft", "lvl-3", "lvl-3-soft",
    "shadow-1", "shadow-2", "shadow-3", "glow", "shadow-up", "scrim", "field",
    "bg-image",
    "art-sky", "art-sky-2", "art-star", "art-shell", "art-ink", "art-on", "art-on-muted", "art-on-faint",
    "overlay-bg", "overlay-ink", "overlay-line", "overlay-fill", "overlay-glass",
    "shadow-ink",
  ]);
  assert.deepEqual([...SVG_COLOR_NAMES], ["page", "panel", "ink", "ink-2", "ink-3", "line", "ok", "warn", "working", "highlight", "highlight-soft"]);
});

/* ------------------------------------------------------------------ the reader */

test("themes: the SVG reader reads elements, attributes and text, and writes them back well formed", () => {
  const read = readSvg(svg('<text x="1">A &amp; <tspan>b</tspan> &#67;&#x44;</text><rect fill=\'{{ink}}\'/>'));
  assert.equal(read.ok, true);
  assert.equal(read.root.name, "svg");
  const text = read.root.children[0];
  assert.equal(text.text, "A &  CD");
  assert.equal(writeSvg(read.root), svg('<text x="1">A &amp; <tspan>b</tspan> CD</text><rect fill="{{ink}}"/>'));
  const odd = { name: "svg", attrs: [["id", 'a"<&>']], children: [{ name: "#text", attrs: [], children: [], text: "<b>&" }], text: "<b>&" };
  assert.equal(writeSvg(odd), '<svg id="a&quot;&lt;&amp;&gt;">&lt;b&gt;&amp;</svg>');
  assert.equal(readSvg(writeSvg(odd)).ok, true);
});

test("themes: the SVG reader refuses everything but elements, attributes and text", () => {
  const refused = {
    '<?xml version="1.0"?><svg/>': "<?xml?>",
    "<svg><!-- a note --></svg>": "<!-- -->",
    "<svg><g></svg>": "</svg>",
    '<svg a="1" a="2"/>': "a",
    "<svg/><svg/>": "<svg>",
    "<g/>": "<g>",
    "<svg>&nbsp;</svg>": "&nbsp;",
    "<svg a=1/>": "a",
    "<svg><g>": "<g>",
  };
  for (const [text, part] of Object.entries(refused)) {
    const r = readSvg(text);
    assert.equal(r.ok, false, text);
    assert.equal(r.part, part, text);
  }
  const deep = `<svg>${"<g>".repeat(70)}${"</g>".repeat(70)}</svg>`;
  assert.match(readSvg(deep).reason, /nested more than 64 deep/);
  for (const [text, part] of [["<svg>a\u0000b</svg>", "U+0000"], ["<svg>\ud800</svg>", "U+D800"], ["<svg id=\"\u0007\"/>", "U+0007"], ["<svg>&#1;</svg>", "U+0001"]]) {
    assert.equal(readSvg(text).part, part, `a character XML forbids is refused: ${part}`);
  }
  assert.equal(readSvg("<svg>\t\n\r \ud83d\ude00</svg>").ok, true, "tab, line breaks and a whole surrogate pair are fine");
  const many = `<svg>${"<g/>".repeat(5001)}</svg>`;
  assert.match(readSvg(many).reason, /more than 5000 parts/);
});

/* ----------------------------------------------------------------- good files */

const CALM_ART = svg('<circle cx="5" cy="5" r="2" fill="{{highlight}}"><animate attributeName="r" values="2;3;2" dur="9s" repeatCount="indefinite"/></circle><rect width="10" height="10" fill="url(#g)"/><defs><linearGradient id="g"><stop offset="0" stop-color="{{page}}"/></linearGradient></defs><use href="#g"/>');

const GOOD = {
  "Default": DEFAULT_TEXT,
  "a one-half dark theme": { format: 1, name: "Night", dark: { colors: { ...DEFAULT.dark.colors } }, sky: { recipe: "fireflies", idle: "still" } },
  "a fixed-highlight theme": theme({ name: "Fixed", highlight: { light: [...ACCENTS.ocean.light], dark: [...ACCENTS.ocean.dark] }, corners: "sharp", density: "compact", fonts: { text: "Atkinson Hyperlegible Next", code: "ui-monospace, Menlo, monospace" } }),
  "a theme with a named default highlight": theme({ name: "Defaulted", highlight: "aqua" }),
  "a theme with calm art": theme({ name: "Calm", art: { waiting: { svg: CALM_ART, calm: true }, corner: { svg: svg('<path d="M0 0L10 10" stroke="{{line}}"/>') } }, seeThrough: 10, sky: { shapes: [svg('<circle r="1" fill="{{ink-3}}"/>')], colors: ["ink-3", "highlight"], motion: "rise", idle: "moving", calm: true } }),
};

test("themes: every good file passes the checker, normalized to the newest format", () => {
  for (const [label, input] of Object.entries(GOOD)) {
    const r = checkTheme(input);
    assert.equal(r.broken, null, `${label}: ${r.broken}`);
    assert.equal(r.theme.format, FORMAT, label);
    assert.ok(r.theme.fonts.text && r.theme.fonts.headings && r.theme.fonts.code, `${label}: every font slot is filled`);
  }
  const night = checkTheme(GOOD["a one-half dark theme"]);
  assert.equal(night.theme.light, undefined, "a one-half theme stays one half");
  assert.deepEqual(night.clashes.light, undefined);
  assert.ok(Array.isArray(night.clashes.dark), "a yours theme lists its clashing highlight colors");
  assert.equal(checkTheme(GOOD["a fixed-highlight theme"]).clashes, undefined, "a fixed highlight has no clash list");
  const defaulted = checkTheme(GOOD["a theme with a named default highlight"]);
  assert.equal(defaulted.theme.highlight, "aqua", "a named default stays a string");
  assert.equal(highlightDefault(defaulted.theme), "aqua");
  assert.equal(isFixedHighlight(defaulted.theme.highlight), false, "a named default is still the person's pick");
  assert.ok(Array.isArray(defaulted.clashes.light), "a named default still lists its clashing highlight colors");
});

/* -------------------------------------------------------------- hostile files */

const big = (bytes) => svg(`<path d="M0 0${" L1 1".repeat(Math.ceil(bytes / 5))}"/>`);

const HOSTILE = [
  ["<script>", theme({ art: { corner: { svg: svg("<script>alert(1)</script>") } } }), "Corner figure: <script> is not allowed"],
  ["<foreignObject>", theme({ art: { corner: { svg: svg("<foreignObject/>") } } }), "Corner figure: <foreignObject> is not allowed"],
  ["onload=", theme({ sky: { shapes: [svg("<circle/>"), svg('<circle onload="x()"/>')], motion: "drift" } }), "Sky shape 2: the attribute onload is not allowed"],
  ['href="https://..."', theme({ art: { background: { svg: svg('<use href="https://x.test/a.svg#b"/>') } } }), "Page background: the link https://x.test/a.svg#b points outside the file"],
  ["url(https://...)", theme({ art: { pattern: { svg: svg('<rect fill="url(https://x.test/a.svg)"/>') } } }), "Repeating pattern: url(https://x.test/a.svg) must be exactly url(#id), pointing inside the file"],
  ["<style>", theme({ art: { waiting: { svg: svg("<style>@import url(https://x.test/a.css);</style>") } } }), "Waiting screens: <style> is not allowed"],
  ["a DOCTYPE with an entity", theme({ art: { column: { svg: `<!DOCTYPE svg [<!ENTITY x "y">]>${svg("<text>&x;</text>")}` } } }), "Planny's column: <!DOCTYPE> is not allowed"],
  ["CDATA", theme({ art: { column: { svg: svg("<text><![CDATA[x]]></text>") } } }), "Planny's column: CDATA is not allowed"],
  ["an SVG of 101 KB", theme({ art: { corner: { svg: big(101 * 1024) } } }), "Corner figure: larger than 100 KB"],
  ["a 301 KB file", JSON.stringify(theme()) + " ".repeat(301 * 1024), "Larger than 300 KB"],
  ['"format": 2', theme({ format: 2 }), "Made for a newer Plan2Code"],
  ["an unknown override name", theme({ light: { colors: { ...DEFAULT.light.colors }, overrides: { tint: "#ffffff" } } }), "Unknown setting tint in light overrides"],
  ["an unknown bundled font", theme({ fonts: { headings: "Comic Neue" } }), "Unknown font Comic Neue in headings: name a bundled font or a stack ending in a generic family"],
  ['a calm piece with dur="2s"', theme({ art: { waiting: { svg: svg('<circle><animate attributeName="r" dur="2s"/></circle>'), calm: true } } }), "Waiting screens: marked calm but one animation runs every 2 seconds; calm pieces need 8 seconds or more"],
  ["body text at 2.5:1", theme({ light: { colors: { ...DEFAULT.light.colors, page: "#ffffff", panel: "#ffffff", ink: "#a2a2a2" } } }), "Light: body text is unreadable: 2.5:1 on the page"],
  ["a file claiming to be a built-in", theme({ builtin: "default" }), "Unknown setting builtin in the theme"],
  ["a style attribute", theme({ art: { corner: { svg: svg('<rect style="fill:red"/>') } } }), "Corner figure: the attribute style is not allowed"],
  ["an animated link", theme({ art: { corner: { svg: svg('<set attributeName="href" to="https://x.test"/>') } } }), "Corner figure: animating href is not allowed"],
  ["an unknown color name", theme({ art: { corner: { svg: svg('<rect fill="{{accent}}"/>') } } }), "Corner figure: the color name {{accent}} is not one a theme may use"],
  ["not JSON", "{ nope", /^Not a theme file: /],
  ["an animated sky shape", theme({ sky: { shapes: [svg('<circle r="1" fill="{{ink-3}}"><animate attributeName="r" values="1;2;1" dur="1s"/></circle>')], motion: "rise" } }), "Sky shape 1: <animate> is not allowed; the sky moves its shapes itself"],
  ["a pattern with only a viewBox", theme({ art: { pattern: { svg: svg('<rect width="10" height="10" fill="{{line}}"/>') } } }), "Repeating pattern: needs a width and a height on <svg> (plain numbers or px), so the tile repeats at its own size"],
  ["a pattern sized in percent", theme({ art: { pattern: { svg: svg('<rect width="10" height="10" fill="{{line}}"/>', 'width="100%" height="100%" viewBox="0 0 10 10"') } } }), "Repeating pattern: needs a width and a height on <svg> (plain numbers or px), so the tile repeats at its own size"],
  ["a CSS escape spelling url(", theme({ art: { corner: { svg: svg('<rect fill="u\\72l(https://x.test/a.svg)"/>') } } }), "Corner figure: the attribute fill may not hold a backslash"],
  ["an escaped url( in an animation", theme({ art: { corner: { svg: svg('<set attributeName="fill" to="\\75rl(https://x.test/a.svg)"/>') } } }), "Corner figure: the attribute to may not hold a backslash"],
  ["a url() in the page background", theme({ light: { colors: { ...DEFAULT.light.colors }, overrides: { "bg-image": "linear-gradient(#ffffff, #000000), url(https://x.test/a.png)" } } }), "The light override bg-image is not none or a gradient of plain colors"],
  ["a shadow base out of range", theme({ dark: { colors: { ...DEFAULT.dark.colors }, overrides: { "shadow-ink": "0, 0, 256" } } }), "The dark override shadow-ink is not three numbers from 0 to 255, like 0, 0, 0"],
  ["a lone surrogate in art text", theme({ art: { corner: { svg: svg("<text>\ud800</text>") } } }), "Corner figure: the text holds the character U+D800, which is not allowed"],
  ["an unknown accent name", theme({ highlight: "blue" }), "The highlight names blue, which is not a highlight color the picker offers"],
  ["a number as the highlight", theme({ highlight: 7 }), 'The highlight must be "yours", an accent name or fixed light and dark shades'],
];

test("themes: every hostile file is broken, with the reason naming the place and the part", () => {
  for (const [label, input, reason] of HOSTILE) {
    const r = checkTheme(input);
    if (reason instanceof RegExp) assert.match(r.broken || "", reason, label);
    else assert.equal(r.broken, reason, label);
    assert.equal(r.theme, null, `${label}: a broken theme gives no theme`);
  }
  assert.ok(ratio("#a2a2a2", "#ffffff") >= 2.5 && ratio("#a2a2a2", "#ffffff") < 2.6, "the unreadable fixture really is 2.5:1");
});

test("themes: the calm rule reads every clock form and refuses an endless or unreadable length", () => {
  const calm = (dur) => checkTheme(theme({ art: { waiting: { svg: svg(`<circle><animate attributeName="r" dur="${dur}"/></circle>`), calm: true } } })).broken;
  for (const dur of ["8s", "12.5s", "9000ms", "0:00:09", "00:08", "8"]) assert.equal(calm(dur), null, dur);
  assert.match(calm("7999ms"), /runs every 7\.9 seconds/, "never rounded up past the rule");
  assert.match(calm("indefinite"), /is not a number of seconds/);
  assert.equal(checkTheme(theme({ art: { waiting: { svg: svg('<circle><animate attributeName="r" dur="2s"/></circle>') } } })).broken, null, "a lively piece may move fast");
});

/* ------------------------------------------------------------------ the builder */

test("themes: svgWithColors swaps every placeholder, and stillCopy leaves no animation element", () => {
  const resolved = resolveHalf(checkTheme(DEFAULT_TEXT).theme, "light");
  const colored = svgWithColors(CALM_ART, resolved);
  assert.ok(!colored.includes("{{"), colored);
  assert.ok(colored.includes(`fill="${resolved.accent}"`) && colored.includes(`stop-color="${resolved.bg}"`));
  const still = stillCopy(CALM_ART);
  for (const el of ["animate", "animateTransform", "animateMotion", "set"]) assert.ok(!still.includes(`<${el}`), `${el} is gone`);
  assert.ok(still.includes("<circle") && readSvg(still).ok, "the rest stays, well formed");
  const url = svgDataUrl(svg('<rect fill="#fff"/>  <text>{a} \'b\'</text>'));
  assert.ok(url.startsWith("data:image/svg+xml;charset=utf-8,"));
  assert.ok(!/[\s#<>"'{}]/.test(url.slice(url.indexOf(",") + 1)), url);
});

test("themes: Default builds no stylesheet, and its file resolves to exactly tokens.css's colors", () => {
  const checked = checkTheme(DEFAULT_TEXT).theme;
  assert.equal(buildTheme({ ...checked, builtin: "default" }).css, "");
  const stacks = tokensValues(["sans", "serif", "mono"]).light;
  assert.deepEqual({ text: stacks.sans, headings: stacks.serif, code: stacks.mono }, { ...DEFAULTS.fonts }, "the fallback stacks are tokens.css's");
  assert.deepEqual(checked.fonts, { ...DEFAULTS.fonts }, "Default names those same stacks");
  const tokens = tokensColors();
  for (const half of ["light", "dark"]) {
    const resolved = resolveHalf(checked, half);
    assert.ok(Object.keys(tokens[half]).length >= 25, `${half}: tokens.css holds its colors`);
    for (const [name, value] of Object.entries(tokens[half])) assert.equal(resolved[name], value, `${half} --${name}`);
    // The values that are not one hex color: every theme inherits the shadows.
    const notHex = ["shadow-1", "shadow-2", "shadow-3", "shadow-up", "glow", "scrim",
      "bg-image", "art-on-muted", "art-on-faint", "overlay-bg", "overlay-line", "overlay-fill", "overlay-glass", "shadow-ink"];
    const others = tokensValues(notHex)[half];
    assert.equal(Object.keys(others).length, notHex.length, `${half}: tokens.css sets every shadow, the glow, the scrim, the background slot and the see-through art and overlay values`);
    for (const [name, value] of Object.entries(others)) assert.equal(resolved[name], value, `${half} --${name}`);
  }
});

test("themes: both dark blocks of tokens.css set every theme token, so a light-only theme never reaches dark", () => {
  const css = fs.readFileSync(path.join(CONSOLE_DIR, "public", "styles", "tokens.css"), "utf8");
  const media = css.match(/@media \(prefers-color-scheme: dark\) \{\s*:root:not\(\[data-theme="light"\]\) \{([^}]*)\}/)[1];
  const chosen = css.match(/^:root\[data-theme="dark"\] \{([^}]*)\}/m)[1];
  for (const [label, block] of [["the dark media block", media], ['the [data-theme="dark"] block', chosen]]) {
    for (const name of OVERRIDE_NAMES) assert.match(block, new RegExp(`--${name}:`), `${label} sets --${name}`);
  }
});

test("themes: a theme's stylesheet writes each half under tokens.css's own selectors, only checked values", () => {
  const fixed = checkTheme(GOOD["a fixed-highlight theme"]).theme;
  const { css, values } = buildTheme(fixed);
  assert.match(css, /^:root\{--bg:#f6f3ee;/m);
  assert.match(css, /@media \(prefers-color-scheme: dark\)\{:root:not\(\[data-theme="light"\]\)\{--bg:#171513;/);
  assert.match(css, /^:root\[data-theme="dark"\]\{--bg:#171513;/m);
  assert.match(css, /--accent:#206cc3/, "a fixed highlight writes its shades");
  const faces = css.split("\n").filter((l) => l.startsWith("@font-face"));
  assert.equal(faces.length, 1, "the one bundled font the theme names gets its rule");
  for (const face of faces) assert.match(face, /src:url\("fonts\/[a-z-]+\.woff2"\) format\("woff2"\)/, "a font's url is one of the served font files, page-relative");
  assert.doesNotMatch(css.split("\n").filter((l) => !l.startsWith("@font-face")).join("\n"), /url\(|@import|<|\\/);
  assert.deepEqual(Object.keys(values.halves), ["light", "dark"]);
  assert.equal(values.fonts.text.split(",")[0], '"Atkinson Hyperlegible Next"');
  assert.equal(values.corners, "sharp");
  assert.deepEqual(Object.keys(values), ["halves", "fonts", "fontFaces", "corners"], "the app's values carry what the shell paints and nothing more");
  assert.deepEqual(Object.keys(values.halves.light), ["bg", "panel", "panel-2", "ink", "ink-2", "ink-3", "rule", "rule-2", "ok", "warn", "stage", "focus", "scrim", "accent", "accent-soft", "accent-ink", "accent-line"]);
  assert.deepEqual(Object.keys(values.fonts), ["text", "headings", "code"]);
  assert.deepEqual(values.fontFaces, [{ family: "Atkinson Hyperlegible Next", file: "fonts/atkinson-hyperlegible-next.woff2", weight: "200 800" }], "one face per bundled font the theme names");
  const night = buildTheme(checkTheme(GOOD["a one-half dark theme"]).theme, { accentQuads: { dark: ACCENTS.violet.dark } });
  assert.doesNotMatch(night.css, /^:root\{/m, "a dark-only theme writes no light rule");
  assert.doesNotMatch(night.css, /--accent[a-z-]*:/, "a yours theme leaves the highlight to the person's pick");
  assert.equal(night.values.halves.dark.accent, ACCENTS.violet.dark[0]);
});

test("themes: density and corners build their step values under :root, for both halves", () => {
  const build = (extra) => buildTheme(checkTheme(theme(extra)).theme).css;
  const shape = (css) => css.split("\n").find((l) => l.startsWith(":root{--density") || l.startsWith(":root{--radius")) || "";
  const roomy = shape(build({ density: "roomy", corners: "round" }));
  assert.match(roomy, /--density:1\.15/);
  for (const [name, px] of [["radius-2xs", "4px"], ["radius-xs", "7px"], ["radius-sm", "11px"], ["radius-md", "14px"], ["radius", "18px"], ["radius-lg", "28px"]]) {
    assert.ok(roomy.includes(`--${name}:${px}`), `round --${name} is ${px}`);
  }
  const sharp = shape(build({ density: "compact", corners: "sharp" }));
  assert.match(sharp, /--density:0\.85/);
  for (const [name, v] of [["radius-2xs", "0"], ["radius-xs", "0"], ["radius-sm", "2px"], ["radius-md", "2px"], ["radius", "2px"], ["radius-lg", "2px"]]) {
    assert.ok(sharp.includes(`--${name}:${v};`) || sharp.endsWith(`--${name}:${v}}`), `sharp --${name} is ${v}`);
  }
  for (const css of [roomy, sharp]) assert.doesNotMatch(css, /--radius-pill/, "the pill stays round");
  assert.equal(shape(build({ density: "normal", corners: "soft" })), "", "soft and normal write nothing");
});

test("themes: a half's art, overlay and shadow overrides reach its rules; the rest derive or inherit", () => {
  const overrides = { "art-sky": "#0a1420", "art-on-muted": "rgba(250, 250, 250, 0.8)", "overlay-bg": "rgba(10, 20, 30, 0.9)", "shadow-ink": "20, 10, 0", "bg-image": "linear-gradient(180deg, #f6f3ee, #e4ddd1)" };
  const checked = checkTheme(theme({ light: { colors: { ...DEFAULT.light.colors }, overrides } }));
  assert.equal(checked.broken, null);
  const lines = buildTheme(checked.theme).css.split("\n");
  const light = lines.find((l) => l.startsWith(":root{--bg"));
  const dark = lines.find((l) => l.startsWith(':root[data-theme="dark"]'));
  for (const [name, value] of Object.entries(overrides)) {
    assert.ok(light.includes(`--${name}:${value};`) || light.endsWith(`--${name}:${value}}`), `light --${name}`);
    assert.ok(!dark.includes(`--${name}:${value}`), `the dark half keeps its own --${name}`);
  }
  const resolved = resolveHalf(checkTheme(theme()).theme, "dark");
  assert.ok(ratio(resolved["art-on"], resolved["art-sky"]) >= 4.5, "the derived welcome sky stays dark under readable text");
  assert.equal(resolved["overlay-bg"], DEFAULT.dark.overrides["overlay-bg"], "the picture viewer keeps today's dark");
  assert.equal(resolved["shadow-ink"], "0, 0, 0");
  for (const name of OVERRIDE_NAMES) assert.ok(resolved[name], `--${name} has a value`);
});

/* ------------------------------------------------------- art, see-through, skies */

const MOVING = (fill) => svg(`<circle cx="5" cy="5" r="2" fill="{{${fill}}}"><animate attributeName="r" values="2;3;2" dur="9s" repeatCount="indefinite"/></circle>`);
const STILL = (fill) => svg(`<rect width="10" height="10" fill="{{${fill}}}"/>`);
// A repeating pattern carries its own size, so it tiles at it.
const TILE = (fill) => svg(`<rect width="10" height="10" fill="{{${fill}}}"/>`, 'width="10" height="10" viewBox="0 0 10 10"');
const lines = (css) => css.split("\n").filter(Boolean);
const ruleFor = (css, selector) => lines(css).find((l) => l.startsWith(`${selector}{`)) || "";

test("themes: a theme with all five art places writes each place's rule, moving and still copies, and the motion rules", () => {
  const art = { background: { svg: MOVING("highlight") }, pattern: { svg: TILE("line") }, column: { svg: MOVING("ok"), calm: true }, waiting: { svg: STILL("panel") }, corner: { svg: MOVING("warn") } };
  const checked = checkTheme(theme({ art }));
  assert.equal(checked.broken, null);
  const css = buildTheme(checked.theme).css;
  const light = lines(css).find((l) => l.startsWith(":root{--art-"));
  for (const slot of Object.keys(art)) assert.match(light, new RegExp(`--art-${slot}:url\\("data:image/svg\\+xml`), `${slot} has its image`);
  for (const slot of ["background", "column", "corner"]) assert.match(light, new RegExp(`--art-${slot}-still:url\\(`), `animated ${slot} has a still copy`);
  for (const slot of ["pattern", "waiting"]) assert.doesNotMatch(light, new RegExp(`--art-${slot}-still`), `still ${slot} needs no still copy`);
  assert.ok(lines(css).some((l) => l.startsWith(':root[data-theme="dark"]{--art-')), "the dark half has its own colored copies");
  const page = ruleFor(css, "body::before");
  assert.match(page, /position:fixed;inset:0 var\(--aside-w,0px\) var\(--footer-h,0px\) 0;/, "page art ends at the footer and at the right panel");
  assert.match(page, /background-image:var\(--art-pattern\),var\(--art-background-on,var\(--art-background\)\)/, "the pattern lies over the background, the moving piece through its -on property");
  assert.match(page, /background-size:auto,cover;background-repeat:repeat,no-repeat/);
  // The background keeps the edge its SVG names, so a wide window crops the far edge, not the scene.
  const anchored = (ratio) => ruleFor(buildTheme(checkTheme(theme({ art: { background: { svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 900"${ratio ? ` preserveAspectRatio="${ratio}"` : ""}><rect width="1600" height="900" fill="{{line}}"/></svg>` } } })).theme).css, "body::before");
  assert.match(anchored("xMidYMax slice"), /background-position:center bottom\}$/);
  assert.match(anchored("xMinYMax slice"), /background-position:left bottom\}$/);
  assert.match(anchored("xMidYMid slice"), /background-position:center center\}$/);
  assert.match(anchored(""), /background-position:center\}$/, "no named edge stays centered");
  assert.match(ruleFor(css, ".pager .pager-count"), /margin-inline:auto;.*background:var\(--panel\)/, "the question counter gets a solid pill over page art");
  assert.match(ruleFor(css, ".rail::before"), /position:absolute;inset:0/);
  assert.match(ruleFor(css, ".launching.starting .launch-stage"), /height:min\(320px,40vh\);.*mask-image:none;background:var\(--art-waiting\) center\/contain no-repeat/, "the waiting picture fills Planny's stage on the starting screen");
  assert.equal(ruleFor(css, ".launching.starting .launch-stage > *"), ".launching.starting .launch-stage > *{display:none}", "Planny and his sky step aside for it");
  assert.match(ruleFor(css, LOOSE_TEXT.join(",")), /width:fit-content;background:var\(--panel\);.*box-shadow:0 0 0 calc\(6px \* var\(--density\)\) var\(--panel\)/, "loose text gets a solid plate over page art");
  assert.equal(ruleFor(css, ".learn-line"), ".learn-line{background:var(--panel)}", "the Learning row gets a solid fill over page art");
  assert.match(ruleFor(css, ".wake::before"), /background-image:var\(--art-waiting\)/);
  assert.match(ruleFor(css, "body::after"), /position:fixed;right:var\(--aside-w,0px\);bottom:var\(--footer-h,0px\);width:240px;height:160px/, "the corner figure sits beside the right panel");
  assert.ok(css.includes("@media (max-width: 999px){body::after{display:none}}"), "the corner figure hides on a narrow window");
  for (const sel of ["body::before", ".rail::before", "body::after"]) {
    assert.match(ruleFor(css, sel), /content:"";pointer-events:none;z-index:var\(--z-art\)/, `${sel} carries no text and takes no clicks`);
  }
  assert.doesNotMatch(css, /\.topbar|\.aside::/, "no art behind the top bar or in the side panel");
  const reduce = lines(css).find((l) => l.startsWith("@media (prefers-reduced-motion: reduce){:root{"));
  const still = ruleFor(css, ":root.art-still");
  const turn = ruleFor(css, ":root.art-turn");
  for (const slot of ["background", "column", "corner"]) {
    assert.ok(reduce.includes(`--art-${slot}-on:var(--art-${slot}-still)`), `reduce motion holds ${slot} still`);
    assert.ok(still.includes(`--art-${slot}-on:var(--art-${slot}-still)`), `Moving art off holds ${slot} still`);
  }
  assert.ok(turn.includes("--art-background-on:var(--art-background-still)") && turn.includes("--art-corner-on:var(--art-corner-still)"), "lively pieces hold still on the person's turn");
  assert.ok(!turn.includes("--art-column-on"), "a calm piece keeps moving on the person's turn");
  assert.doesNotMatch(css, /--art-(pattern|waiting)-on/, "a still piece has no motion rule");
});

test("themes: the question counter and loose text get their backing only when art covers the page", () => {
  const columnOnly = buildTheme(checkTheme(theme({ art: { column: { svg: STILL("ok") } } })).theme).css;
  assert.equal(ruleFor(columnOnly, ".pager .pager-count"), "", "art only in Planny's column leaves the counter as it is");
  assert.equal(ruleFor(columnOnly, LOOSE_TEXT.join(",")), "", "and writes no plates");
  assert.equal(ruleFor(columnOnly, ".learn-line"), "", "or the Learning row's fill");
  const waitingOnly = buildTheme(checkTheme(theme({ art: { waiting: { svg: STILL("ok") } } })).theme).css;
  assert.equal(ruleFor(waitingOnly, LOOSE_TEXT.join(",")), "", "a waiting picture alone writes no plates: it no longer sits behind the words");
  assert.ok(ruleFor(waitingOnly, ".launching.starting .launch-stage"), "but still takes Planny's place");
  for (const art of [{ background: { svg: STILL("ok") } }, { pattern: { svg: TILE("line") } }]) {
    const slot = Object.keys(art)[0];
    const css = buildTheme(checkTheme(theme({ art })).theme).css;
    assert.match(ruleFor(css, ".pager .pager-count"), /border-radius:999px;background:var\(--panel\)/, `${slot} art gives the counter its pill`);
    assert.ok(ruleFor(css, LOOSE_TEXT.join(",")), `${slot} art gives loose text its plates`);
    assert.equal(ruleFor(css, ".main > .dash,.main > .dash-confirm"), ".main > .dash,.main > .dash-confirm{padding-inline:calc(6px * var(--density))}", `${slot} art makes room for the plates' halo in the scrolling panes`);
    assert.equal(ruleFor(css, ".dash-group-title"), ".dash-group-title{background:var(--panel);box-shadow:0 0 0 calc(6px * var(--density)) var(--panel)}", `${slot} art fills the section titles`);
    assert.doesNotMatch(css, /\.sidebar\b/, `${slot} art leaves the session outline clear, so the art shows through it`);
    assert.equal(ruleFor(css, ".rail::before"), "", `${slot} art alone puts no picture in Planny's column`);
    const withColumn = buildTheme(checkTheme(theme({ art: { ...art, column: { svg: STILL("ok") } } })).theme).css;
    assert.ok(ruleFor(withColumn, ".rail::before"), `${slot} art with column art fills Planny's column with the column picture`);
    assert.doesNotMatch(withColumn, /\.sidebar\b/, `${slot} art with column art leaves the outline clear too`);
  }
  for (const sel of [".dash-confirm > .card-kicker", ".confirm-about", ".confirm-spec", ".confirm-review"]) {
    assert.ok(LOOSE_TEXT.includes(sel), `${sel} (the launch confirm and loop setup panes) gets a plate`);
  }
});

test("themes: a theme with no art and no see-through writes no art or see-through rules; 10 percent frosts cards and the side panel", () => {
  const plain = buildTheme(checkTheme(theme()).theme).css;
  assert.doesNotMatch(plain, /--art-(background|pattern|column|waiting|corner)|body::|\.rail|\.wake|art-still|art-turn|backdrop-filter|\.card|\.aside/);
  assert.doesNotMatch(plain, /--sky-|\.sky/, "Default's stars write nothing");
  const still = buildTheme(checkTheme(theme({ art: { corner: { svg: STILL("line") } } })).theme).css;
  assert.doesNotMatch(still, /reduced-motion|art-still|art-turn|-still:/, "a theme with no animated art writes no motion rules");
  const css = buildTheme(checkTheme(theme({ seeThrough: 10 })).theme).css;
  assert.equal(ruleFor(css, ".card"), ".card{background-color:color-mix(in srgb,var(--panel) 90%,transparent);-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px)}");
  assert.equal(ruleFor(css, ".aside"), ".aside{background-color:color-mix(in srgb,var(--panel-2) 90%,transparent);-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px)}");
});

test("themes: each starter sky recipe passes the checker and builds its keyframe name", () => {
  assert.deepEqual(Object.keys(SKIES), [...SKY_RECIPES]);
  const motions = { stars: "stream", bubbles: "rise", snow: "fall", leaves: "fall", fireflies: "twinkle", dust: "drift" };
  for (const name of SKY_RECIPES) {
    const recipe = SKIES[name];
    assert.equal(recipe.motion, motions[name], name);
    assert.ok(name === "stars" ? recipe.shapes.length === 0 : recipe.shapes.length >= 1 && recipe.shapes.length <= 3, `${name} has one to three shapes`);
    for (const shape of recipe.shapes) assert.ok(!/#[0-9a-f]{3,6}/i.test(shape) && /\{\{/.test(shape), `${name}: colors only through placeholders`);
    // The stars recipe shown when idle, so it too writes rules.
    // Each shape passes the SVG checks on its own, as a sky of its own would.
    if (recipe.shapes.length) {
      const own = checkTheme(theme({ sky: { shapes: [...recipe.shapes], colors: [...recipe.colors], motion: recipe.motion } }));
      assert.equal(own.broken, null, `${name}'s shapes pass the SVG checks: ${own.broken}`);
    }
    const input = name === "stars" ? { recipe: "stars", idle: "still" } : name;
    const r = checkTheme(theme({ sky: input }));
    assert.equal(r.broken, null, `${name}: ${r.broken}`);
    const css = buildTheme(r.theme).css;
    assert.ok(css.includes(`--sky-motion:sky-${recipe.motion}`), `${name} builds sky-${recipe.motion}`);
    if (recipe.shapes.length) {
      assert.match(css, /--sky-shape-1:url\(/, `${name} draws its shapes`);
      assert.match(css, /--sky-shape-1-hot:url\(/, `${name} has hot copies`);
    }
  }
  assert.equal(SKIES.fireflies.calm, true, "fireflies is the calm starter");
  const firefly = buildTheme(checkTheme(theme({ sky: "fireflies" })).theme).css;
  assert.match(firefly, /\.dock \.sky \.star\{animation:var\(--sky-motion\)[^}]*infinite\}/, "a calm sky may keep moving when idle");
  assert.doesNotMatch(firefly, /art-turn/, "a calm sky keeps moving on the person's turn");
  const bubbles = buildTheme(checkTheme(theme({ sky: { recipe: "bubbles", idle: "still" } })).theme).css;
  assert.match(bubbles, /\.dock \.sky \.star\{[^}]*animation-play-state:paused\}/, "a still idle sky pauses while nothing works");
  assert.match(bubbles, /:root\.art-turn \.launch-stage \.sky \.star/, "a lively sky pauses on the person's turn");
  assert.match(bubbles, /:root\.art-still \.sky \.star\{animation:none\}/);
  assert.match(bubbles, /@media \(prefers-reduced-motion: reduce\)\{\.sky \.star\{animation:none !important\}\}/);
  assert.equal(checkTheme(theme({ sky: { recipe: "bubbles", idle: "moving" } })).broken, "The sky can keep moving while you read only when it is marked calm");
  assert.deepEqual(resolveSky({ recipe: "snow", idle: "still" }), { ...resolveSky("snow"), idle: "still" }, "a recipe override keeps the recipe's shapes and motion");
  // The page cannot import themes/, so art.js keeps its own copy of the calm floor.
  const artJs = fs.readFileSync(path.join(HERE, "..", "src", "web-console", "public", "art.js"), "utf8");
  assert.equal(Number(/export const CALM_MIN_SECONDS = (\d+(?:\.\d+)?);/.exec(artJs)?.[1]), CALM_MIN_SECONDS, "art.js's calm floor matches names.mjs");
});

/* ------------------------------------------------------------------ the fonts */

test("themes: every bundled font has a served file with its license beside it", () => {
  assert.deepEqual(Object.keys(FONT_FILES).sort(), [...BUNDLED_FONTS].sort(), "one FONT_FILES entry per bundled font, and no other");
  for (const name of BUNDLED_FONTS) {
    const { file, weight } = FONT_FILES[name];
    assert.match(file, /^fonts\/[a-z-]+\.woff2$/, `${name}: a .woff2 under fonts/`);
    const onDisk = path.join(CONSOLE_DIR, "public", file);
    assert.ok(fs.existsSync(onDisk), `${name}: ${file} exists`);
    assert.equal(fs.readFileSync(onDisk).subarray(0, 4).toString("latin1"), "wOF2", `${name}: ${file} is a WOFF2 file`);
    const license = onDisk.replace(/\.woff2$/, "-OFL.txt");
    assert.ok(fs.existsSync(license), `${name}: its -OFL.txt sits beside it`);
    const licenseText = fs.readFileSync(license, "utf8");
    assert.ok(licenseText.startsWith("Copyright "), `${name}: the license opens with its copyright line`);
    assert.ok(licenseText.includes("SIL OPEN FONT LICENSE Version 1.1"), `${name}: the license holds the OFL 1.1 text`);
    assert.ok(SERVABLE.has(file), `${name}: ${file} is served`);
    assert.match(weight, /^\d{3,4} \d{3,4}$/, `${name}: a weight range`);
  }
});

test("themes: a theme naming bundled fonts builds one @font-face each and sets the font tokens", () => {
  const checked = checkTheme(theme({ fonts: { text: "Nunito", headings: "Fraunces" } }));
  assert.equal(checked.broken, null);
  const css = buildTheme(checked.theme).css;
  const faces = css.split("\n").filter((l) => l.startsWith("@font-face"));
  assert.equal(faces.length, 2, "exactly two @font-face rules");
  assert.ok(faces[0].includes('font-family:"Nunito"') && faces[0].includes('url("fonts/nunito.woff2") format("woff2")') && faces[0].includes("font-weight:200 1000"), faces[0]);
  assert.ok(faces[1].includes('font-family:"Fraunces"') && faces[1].includes('url("fonts/fraunces.woff2")'), faces[1]);
  for (const face of faces) assert.ok(face.includes("font-style:normal") && face.includes("font-display:swap"), face);
  assert.ok(css.startsWith("@font-face"), "the font faces lead the stylesheet");
  assert.ok(css.includes(`--sans:"Nunito", ${DEFAULTS.fonts.text}`), "--sans leads with Nunito, then Default's stack");
  assert.ok(css.includes(`--serif:"Fraunces", ${DEFAULTS.fonts.headings}`), "--serif leads with Fraunces, then Default's stack");
  const same = buildTheme(checkTheme(theme({ fonts: { text: "Nunito", headings: "Nunito" } })).theme).css;
  assert.equal(same.split("\n").filter((l) => l.startsWith("@font-face")).length, 1, "a font named twice gets one rule");
});

test("themes: a system font stack is written unchanged, and Default loads no font", () => {
  const stack = 'ui-monospace, "Cascadia Code", monospace';
  const built = buildTheme(checkTheme(theme({ fonts: { code: stack } })).theme);
  assert.ok(built.css.includes(`--mono:${stack}`), "the stack is written exactly as checked");
  assert.doesNotMatch(built.css, /@font-face/, "a system stack loads no font file");
  assert.equal(built.values.fonts.code, stack, "the app's values carry the same stack");
  const checked = checkTheme(DEFAULT_TEXT).theme;
  const def = buildTheme({ ...checked, builtin: "default" });
  assert.equal(def.css, "", "Default writes no rules, so no @font-face");
  assert.equal(def.values, null, "Default sends the app shell no values: it paints its own tokens.css copy");
});

/* -------------------------------------------------------------- the contrast */

test("themes: the contrast check marks body text under 3:1 broken and other misses as warnings", () => {
  assert.equal(ratio("#000000", "#ffffff").toFixed(1), "21.0");
  assert.equal(mix("#000000", "#ffffff", 0.5), "#808080");
  const resolved = resolveHalf(checkTheme(DEFAULT_TEXT).theme, "light");
  const faint = checkHalf({ ...resolved, "ink-3": "#b0aaa0" });
  assert.equal(faint.broken, null);
  assert.deepEqual(faint.misses.map((m) => m.pair), ["ink-3/bg", "ink-3/panel"]);
  const seeThrough = checkHalf({ ...resolved, "ink-2": "#77706a" }, { seeThrough: 15 });
  assert.ok(seeThrough.misses.some((m) => m.pair === "ink-2/see-dark"), "a see-through panel is judged over black");
  assert.match(checkHalf({ ...resolved, ink: "#cccccc" }).broken, /^Body text is unreadable: /);
  const warned = checkTheme(theme({ light: { colors: { ...DEFAULT.light.colors }, overrides: { "ink-3": "#b0aaa0" } } }));
  assert.equal(warned.broken, null);
  assert.deepEqual(warned.warnings, ["Light: faint text on the page reads at 2.0:1", "Light: faint text on the panel reads at 2.3:1"]);
  const pale = clashingHighlights({ ...resolved, bg: "#5a5a5a", panel: "#5a5a5a" }, ACCENTS, "light");
  assert.ok(pale.includes("ocean"), "a dark page clashes with the light highlight shades");
});

test("themes: a page gradient is judged as a surface: body text on any of its colors under 3:1 is broken", () => {
  assert.deepEqual(gradientColors("none", "#ffffff"), []);
  assert.deepEqual(gradientColors("linear-gradient(180deg, #F6F3EE, rgb(0, 0, 0), rgba(0, 0, 0, 0.5), transparent)", "#ffffff"), ["#f6f3ee", "#000000", "#808080"]);
  const dark = (bgImage) => theme({ light: { colors: { ...DEFAULT.light.colors, ink: "#000000" }, overrides: { "bg-image": bgImage } } });
  assert.equal(checkTheme(dark("linear-gradient(#000000, #000000)")).broken, "Light: body text is unreadable: 1.0:1 on the page background");
  assert.match(checkTheme(dark("linear-gradient(rgba(0, 0, 0, 1), #ffffff)")).broken, /on the page background$/, "an opaque rgba() stop counts");
  const dim = checkTheme(dark("linear-gradient(#ffffff, #666666)"));
  assert.equal(dim.broken, null, "3.6:1 is readable, if poorly");
  assert.ok(dim.warnings.includes("Light: body text on the page background's #666666 reads at 3.6:1"), dim.warnings.join("; "));
  assert.deepEqual(checkTheme(dark("linear-gradient(180deg, #f6f3ee, #e4ddd1)")).warnings, [], "a pale gradient under black text passes");
});

test("themes: Default passes the shared check with no warnings in both halves, for all 38 highlight colors", () => {
  assert.equal(Object.keys(ACCENTS).length, 38);
  const r = checkTheme(DEFAULT_TEXT);
  assert.equal(r.broken, null);
  assert.deepEqual(r.warnings, []);
  assert.deepEqual(r.clashes, { light: [], dark: [] });
  for (const half of ["light", "dark"]) {
    const resolved = resolveHalf(r.theme, half);
    assert.deepEqual(clashingHighlights(resolved, ACCENTS, half), [], half);
    assert.throws(() => clashingHighlights(resolved, ACCENTS), /needs the half/, "the half is never guessed");
    for (const [id, a] of Object.entries(ACCENTS)) {
      assert.deepEqual(checkHalf(resolved, { highlight: a[half] }).misses, [], `${half} ${id}`);
    }
  }
});

// The clashes each built-in that uses the person's highlight keeps on purpose,
// by half: empty today, so a palette change that makes a highlight color read
// badly fails here and is noticed. The themes in FIXED_HIGHLIGHT below bring a
// locked highlight of their own, so they have none to pin.
const STARTER_CLASHES = {
  campfire: { light: [], dark: [] },
  arcade: { light: [], dark: [] },
  slate: { light: [], dark: [] },
  graphite: { light: [], dark: [] },
  paper: { light: [], dark: [] },
  solstice: { light: [], dark: [] },
  evergreen: { light: [], dark: [] },
  groove: { light: [], dark: [] },
  mirage: { light: [], dark: [] },
  skyline: { light: [], dark: [] },
  meadow: { light: [], dark: [] },
  tidepool: { light: [], dark: [] },
  canopy: { light: [], dark: [] },
  maplewood: { light: [], dark: [] },
  "bamboo-grove": { light: [], dark: [] },
  honeybee: { light: [], dark: [] },
  "winter-wonderland": { light: [], dark: [] },
  "book-nook": { light: [], dark: [] },
  "sweater-weather": { light: [], dark: [] },
  boba: { light: [], dark: [] },
  "rubber-duck": { light: [], dark: [] },
  toadstool: { light: [], dark: [] },
  "lo-fi": { light: [], dark: [] },
  "up-and-away": { light: [], dark: [] },
  lanterns: { light: [], dark: [] },
  warcamp: { light: [], dark: [] },
  "dragon-hoard": { light: [], dark: [] },
  elvenwood: { light: [], dark: [] },
  "deep-forge": { light: [], dark: [] },
  "wizard-tower": { light: [], dark: [] },
  alchemist: { light: [], dark: [] },
  crypt: { light: [], dark: [] },
  "faerie-ring": { light: [], dark: [] },
  tavern: { light: [], dark: [] },
  "old-map": { light: [], dark: [] },
  "ink-wave": { light: [], dark: [] },
  rosewood: { light: [], dark: [] },
  macaron: { light: [], dark: [] },
  sakura: { light: [], dark: [] },
  aurora: { light: [], dark: [] },
  orbit: { light: [], dark: [] },
};
// The accent each changeable built-in starts the highlight pick at (Default's
// is the global ocean); pinned so a quiet default change is noticed. A default
// must never sit in its own theme's clash list.
const STARTER_DEFAULTS = {
  default: "ocean",
  campfire: "rust",
  arcade: "magenta",
  slate: "slate",
  graphite: "steel",
  paper: "brown",
  solstice: "gold",
  evergreen: "moss",
  groove: "coral",
  mirage: "clay",
  skyline: "graphite",
  meadow: "lime",
  tidepool: "teal",
  canopy: "forest",
  maplewood: "peach",
  "bamboo-grove": "moss",
  honeybee: "gold",
  "winter-wonderland": "cyan",
  "book-nook": "forest",
  "sweater-weather": "crimson",
  boba: "lavender",
  "rubber-duck": "lemon",
  toadstool: "scarlet",
  "lo-fi": "orchid",
  "up-and-away": "sky",
  lanterns: "tangerine",
  warcamp: "olive",
  "dragon-hoard": "maroon",
  elvenwood: "mint",
  "deep-forge": "tangerine",
  "wizard-tower": "violet",
  alchemist: "plum",
  crypt: "emerald",
  "faerie-ring": "pink",
  tavern: "cream",
  "old-map": "navy",
  "ink-wave": "mono",
  rosewood: "mauve",
  macaron: "lemon",
  sakura: "rose",
  aurora: "aqua",
  orbit: "indigo",
};
const FIXED_HIGHLIGHT = [
  "fjord", "harbor-day", "moonlit-apothecary", "south-beach", "sunset-limited",
  "blueprint", "nightshade", "deep-sea", "outrun", "pixel-garden",
];
// The built-ins drawn for one half only, by design: that half and nothing else.
// None today (Pixel Garden gained its night half); a one-half built-in joins here.
const ONE_HALF = {};

test("themes: the diff window's text, word marks and line numbers read in every built-in theme", () => {
  const css = fs.readFileSync(path.join(CONSOLE_DIR, "public", "styles", "git-diff.css"), "utf8");
  const share = (tone) => {
    const found = css.match(new RegExp(`color-mix\\(in srgb, var\\(--${tone}\\) (\\d+)%, var\\(--${tone}-soft\\)\\)`));
    assert.ok(found, `git-diff.css mixes --${tone} into its tint for a word mark`);
    return Number(found[1]) / 100;
  };
  for (const stem of BUILTIN_ORDER) {
    const { theme } = checkTheme(fs.readFileSync(path.join(CONSOLE_DIR, "themes", "builtin", `${stem}.json`), "utf8"));
    for (const half of ["light", "dark"]) {
      if (!theme[half]) continue;
      const c = resolveHalf(theme, half);
      const pairs = [["ink on ok-soft", c.ink, c["ok-soft"]], ["ink on warn-soft", c.ink, c["warn-soft"]], ["ink-3 on panel", c["ink-3"], c.panel]];
      for (const tone of ["ok", "warn"]) pairs.push([`ink on the ${tone} word mark`, c.ink, mix(c[tone], c[`${tone}-soft`], 1 - share(tone))]);
      for (const [label, text, ground] of pairs) assert.ok(ratio(text, ground) >= 4.5, `${stem} ${half}: ${label} is ${ratio(text, ground).toFixed(2)}`);
    }
  }
});

test("themes: the four themes after Fjord sit in the owner's order, before Blueprint", () => {
  assert.deepEqual(BUILTIN_ORDER.slice(3, 9), ["fjord", "harbor-day", "moonlit-apothecary", "south-beach", "sunset-limited", "blueprint"]);
});

test("themes: every built-in passes with no warnings, has both halves unless it is a one-half theme, and the starters' clashes are pinned", () => {
  const dir = path.join(CONSOLE_DIR, "themes", "builtin");
  const stems = fs.readdirSync(dir).filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -".json".length));
  assert.deepEqual([...stems].sort(), [...BUILTIN_ORDER].sort(), "one file per BUILTIN_ORDER entry");
  for (const stem of stems) {
    const text = fs.readFileSync(path.join(dir, `${stem}.json`), "utf8");
    const r = checkTheme(text);
    assert.equal(r.broken, null, stem);
    assert.deepEqual(r.warnings, [], stem);
    assert.deepEqual(Object.keys(r.theme).filter((k) => k === "light" || k === "dark"), ONE_HALF[stem] || ["light", "dark"], `${stem} has both halves, or only the one it is drawn for`);
    for (const [slot, piece] of Object.entries(r.theme.art)) {
      assert.ok(Buffer.byteLength(piece.svg) < 20 * 1024, `${stem} ${slot} art is under 20 KB`);
    }
    if (stem in STARTER_CLASHES) assert.deepEqual(r.clashes, STARTER_CLASHES[stem], `${stem} clashes`);
    else if (stem !== "default") assert.ok(FIXED_HIGHLIGHT.includes(stem) && isFixedHighlight(r.theme.highlight), `${stem} pins its clashes or brings its own highlight`);
    if (stem in STARTER_DEFAULTS) {
      assert.equal(highlightDefault(r.theme), STARTER_DEFAULTS[stem], `${stem} default highlight`);
      for (const half of Object.keys(r.clashes || {})) assert.ok(!r.clashes[half].includes(STARTER_DEFAULTS[stem]), `${stem}'s default never clashes in ${half}`);
    }
    assert.ok(r.theme.description && r.theme.author === "Plan2Code" || stem === "default", `${stem} has a description and an author`);
  }
});

test("a card carries a theme's status colors, body font and still art", () => {
  const builtin = (stem) => JSON.parse(fs.readFileSync(path.join(CONSOLE_DIR, "themes", "builtin", `${stem}.json`), "utf8"));
  const arcade = themeCard(builtin("arcade"));
  for (const key of ["ink2", "accentInk", "ok", "warn", "working"]) assert.match(arcade.light[key], /^#[0-9a-f]{6}$/, key);
  assert.equal(arcade.textFont, "Nunito");
  assert.ok(arcade.textFace.file.startsWith("fonts/"));
  assert.equal(arcade.light.background, null);
  for (const key of ["pattern", "corner"]) {
    assert.ok(arcade.light[key].startsWith("data:image/svg+xml"), key);
    assert.doesNotMatch(decodeURIComponent(arcade.light[key]), /<animate|{{/, "still, with its colors filled in");
  }
  assert.equal(themeCard(builtin("default")).light.corner, null);
  assert.equal(themeCard(builtin("ink-wave")).light.pattern, null, "a place the theme leaves empty is sent as null");
});

test("every built-in's card art is still and fully colored, in each half and art place", () => {
  let pieces = 0;
  for (const stem of BUILTIN_ORDER) {
    const { theme } = checkTheme(fs.readFileSync(path.join(CONSOLE_DIR, "themes", "builtin", `${stem}.json`), "utf8"));
    const card = themeCard(theme);
    for (const half of ["light", "dark"]) {
      if (!card[half]) continue;
      for (const slot of ["pattern", "background", "corner"]) {
        const src = card[half][slot];
        assert.equal(src === null, !theme.art[slot], `${stem} ${half} ${slot}: sent exactly when the theme has it`);
        if (src === null) continue;
        pieces++;
        assert.ok(src.startsWith("data:image/svg+xml"), `${stem} ${half} ${slot}`);
        assert.doesNotMatch(decodeURIComponent(src), /<(animate|animateTransform|animateMotion|set)\b|{{/, `${stem} ${half} ${slot}: still, with its colors filled in`);
      }
    }
  }
  assert.ok(pieces > 20, `checked ${pieces} pieces`);
});

test("a card leaves out an art piece that cannot be colored and keeps the rest", () => {
  const { theme } = checkTheme(fs.readFileSync(path.join(CONSOLE_DIR, "themes", "builtin", "arcade.json"), "utf8"));
  // Past the checker, which would refuse the unknown color, straight to the card.
  const bad = structuredClone(theme);
  bad.art.corner.svg = bad.art.corner.svg.replace("{{highlight}}", "{{nope}}");
  assert.notEqual(bad.art.corner.svg, theme.art.corner.svg, "the corner names an unknown color");
  const card = themeCard(bad);
  for (const half of ["light", "dark"]) {
    assert.equal(card[half].corner, null, `${half}: the corner is left out`);
    assert.ok(card[half].pattern.startsWith("data:image/svg+xml"), `${half}: the pattern still comes`);
    assert.match(card[half].accent, /^#[0-9a-f]{6}$/, `${half}: the colors still come`);
  }
});

test("a card's art follows the saved highlight, and a one-half theme sends one half", () => {
  const builtin = (stem) => JSON.parse(fs.readFileSync(path.join(CONSOLE_DIR, "themes", "builtin", `${stem}.json`), "utf8"));
  // Arcade uses the person's highlight, and its corner figure is drawn in it.
  const maroon = themeCard(builtin("arcade"), "maroon");
  const coral = themeCard(builtin("arcade"), "coral");
  assert.equal(maroon.light.accent, ACCENTS.maroon.light[0].toLowerCase());
  assert.match(decodeURIComponent(maroon.light.corner), new RegExp(ACCENTS.maroon.light[0], "i"), "the corner in the saved highlight");
  assert.doesNotMatch(decodeURIComponent(coral.light.corner), new RegExp(ACCENTS.maroon.light[0], "i"), "another highlight, another corner");
  assert.notEqual(maroon.dark.corner, coral.dark.corner);
  // Pixel Garden has both halves: a night sky and clouds in each half's panel color.
  const garden = themeCard(builtin("pixel-garden"));
  assert.ok(garden.light && garden.dark, "both halves are sent");
  assert.notEqual(garden.dark.bgImage, garden.light.bgImage, "a night sky of its own");
  assert.notEqual(garden.dark.pattern, garden.light.pattern, "the clouds follow the half");
  // A theme drawn for one half sends only that half.
  const night = themeCard(checkTheme({ format: 1, name: "Night", dark: builtin("arcade").dark }).theme);
  assert.ok(night.dark);
  assert.equal(night.light, undefined);
});
