// store.mjs: where themes live and which one is in use.
//
// Two groups: the built-ins shipped in builtin/ beside this module (read-only,
// in BUILTIN_ORDER) and the person's own, the *.json files directly in
// THEMES_DIR (~/.plan2code/themes/, moved by PLAN2CODE_THEMES_DIR for tests).
// Every entry goes through checkTheme(), so a broken file is listed with its
// reason and never applied. The only writes are copyTheme() (a new file in
// THEMES_DIR) and deleteTheme() (a move into THEMES_DIR/.previous/); ids are
// the only input either takes, and both refuse anything isThemeId() does not
// accept. themeCss() is what GET /theme.css and the first paint serve.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { THEMES_DIR, ensureDir, writeJsonAtomic } from "../files.mjs";
import { ACCENTS, DEFAULT_ACCENT, accentId } from "../public/palette.js";
import { buildTheme, resolveHalf, stillCopy, svgDataUrl, svgWithColors } from "./build.mjs";
import { checkTheme } from "./check.mjs";
import { FONT_FILES, highlightDefault, isFixedHighlight } from "./names.mjs";
import { isDefaultSky } from "./skies.mjs";

// The built-ins on six shelves: Default and the three starters, then the
// quieter themes, then the nature ones, the cozy ones, the fantasy ones and
// the livelier ones. The first-run setup heads its cards
// with them (GET /themes sends each built-in's shelf). Pixel Garden is the one
// built-in with a single half (light).
export const BUILTIN_SHELVES = Object.freeze({
  starter: Object.freeze(["default", "campfire", "arcade", "pixel-garden"]),
  quiet: Object.freeze(["slate", "graphite", "paper", "solstice", "fjord", "evergreen", "groove", "mirage", "blueprint", "skyline"]),
  nature: Object.freeze(["meadow", "tidepool", "canopy", "maplewood", "bamboo-grove"]),
  cozy: Object.freeze(["honeybee", "winter-wonderland", "book-nook", "sweater-weather", "boba", "rubber-duck", "toadstool", "lo-fi", "up-and-away", "lanterns"]),
  fantasy: Object.freeze(["warcamp", "dragon-hoard", "elvenwood", "deep-forge", "wizard-tower", "alchemist", "crypt", "faerie-ring", "tavern", "old-map"]),
  lively: Object.freeze(["ink-wave", "rosewood", "macaron", "sakura", "nightshade", "deep-sea", "aurora", "orbit", "outrun"]),
});
export const BUILTIN_ORDER = Object.freeze([...BUILTIN_SHELVES.starter, ...BUILTIN_SHELVES.quiet, ...BUILTIN_SHELVES.nature, ...BUILTIN_SHELVES.cozy, ...BUILTIN_SHELVES.fantasy, ...BUILTIN_SHELVES.lively]);

// The shelf a built-in's stem sits on, or null for anything else.
export function builtinShelf(stem) {
  for (const [shelf, stems] of Object.entries(BUILTIN_SHELVES)) if (stems.includes(stem)) return shelf;
  return null;
}
export const DEFAULT_THEME_ID = "builtin/default";

const BUILTIN_DIR = fileURLToPath(new URL("./builtin/", import.meta.url));
const YOURS_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,79}$/;
const PREVIOUS = ".previous";

// The errors copy and delete throw; routes.mjs answers { error: code } with status.
export class ThemeError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

// builtin/<stem> with a stem in BUILTIN_ORDER, or yours/<name>.json with a
// plain file name: no slash, backslash or "..", so an id never leaves its folder.
export function isThemeId(id) {
  if (typeof id !== "string") return false;
  if (id.startsWith("builtin/")) return BUILTIN_ORDER.includes(id.slice("builtin/".length));
  if (!id.startsWith("yours/") || !id.endsWith(".json")) return false;
  const name = id.slice("yours/".length, -".json".length);
  return YOURS_NAME.test(name) && !name.includes("..");
}

// The file an id names, or null when the id is not one or would resolve
// outside its folder.
export function themePath(id) {
  if (!isThemeId(id)) return null;
  const builtin = id.startsWith("builtin/");
  const folder = builtin ? BUILTIN_DIR : THEMES_DIR;
  const file = path.resolve(folder, builtin ? `${id.slice("builtin/".length)}.json` : id.slice("yours/".length));
  const rel = path.relative(folder, file);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return file;
}

// A regular file's stat, never following a link; null for anything else.
function regularFile(file) {
  try {
    const st = fs.lstatSync(file);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
}

// The name a broken file shows: its own when it has one, else the file's stem.
function rawName(text, stem) {
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.name === "string" && parsed.name.trim()) return parsed.name.slice(0, 40);
  } catch {}
  return stem;
}

// One listed theme. `file` is read whole and checked with its byte size.
function entryFor(id, group, file, stem) {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return { id, group, name: stem, broken: "Could not be read", warnings: [], clashes: null, theme: null };
  }
  const text = buf.toString("utf8");
  const result = checkTheme(text, { bytes: buf.length });
  const theme = result.theme;
  // Only the store marks a built-in (the checker refuses a file's own key).
  if (theme && group === "builtin") theme.builtin = stem;
  return {
    id,
    group,
    name: theme ? theme.name : rawName(text, stem),
    broken: result.broken,
    warnings: result.warnings,
    clashes: result.clashes || null,
    theme,
  };
}

function listBuiltins() {
  const out = [];
  for (const stem of BUILTIN_ORDER) {
    const file = path.join(BUILTIN_DIR, `${stem}.json`);
    if (!regularFile(file)) continue;
    out.push(entryFor(`builtin/${stem}`, "builtin", file, stem));
  }
  return out;
}

function listYours() {
  let names;
  try {
    names = fs.readdirSync(THEMES_DIR);
  } catch {
    return [];
  }
  const out = [];
  for (const fileName of names) {
    if (!fileName.endsWith(".json")) continue;
    const file = path.join(THEMES_DIR, fileName);
    if (!regularFile(file)) continue;
    const id = `yours/${fileName}`;
    const stem = fileName.slice(0, -".json".length);
    if (!isThemeId(id)) {
      out.push({ id, group: "yours", name: stem, broken: "Its file name has characters a theme file name may not use", warnings: [], clashes: null, theme: null });
      continue;
    }
    out.push(entryFor(id, "yours", file, stem));
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, "en-US", { sensitivity: "base" }));
}

// Every theme: the built-ins in BUILTIN_ORDER, then Yours A to Z by name.
// A missing THEMES_DIR lists only the built-ins and creates nothing.
export function listThemes() {
  return [...listBuiltins(), ...listYours()];
}

// The entry for one id, or null when the id is not one or names no file.
export function readThemeById(id) {
  const file = themePath(id);
  if (!file || !regularFile(file)) return null;
  const builtin = id.startsWith("builtin/");
  const stem = builtin ? id.slice("builtin/".length) : id.slice("yours/".length, -".json".length);
  return entryFor(id, builtin ? "builtin" : "yours", file, stem);
}

// The theme in use: the saved themeId's entry, or Default when that id is
// missing, unknown, unreadable or broken (the picker shows why).
export function activeTheme(looks) {
  const id = looks && looks.themeId;
  const entry = isThemeId(id) ? readThemeById(id) : null;
  if (entry && !entry.broken) return entry;
  return readThemeById(DEFAULT_THEME_ID);
}

const YOURS_PREFIX = "yours/";

// A file name made from a theme name: lowercase, spaces to hyphens, anything
// outside [a-z0-9-] dropped, numbered on a clash.
export function freeFileName(name) {
  const slug = name.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "").replace(/-+/g, "-").replace(/^-|-$/g, "") || "theme";
  let fileName = `${slug}.json`;
  for (let n = 2; fs.existsSync(path.join(THEMES_DIR, fileName)); n += 1) fileName = `${slug}-${n}.json`;
  return fileName;
}

// "<name> (copy)", then (copy 2), (copy 3) while Yours has that name; the base
// is cut so the whole name stays within the checker's 40 characters.
export function copyName(name) {
  const taken = new Set(listYours().map((e) => e.name.toLowerCase()));
  for (let n = 1; ; n += 1) {
    const suffix = n === 1 ? " (copy)" : ` (copy ${n})`;
    const candidate = `${name.slice(0, 40 - suffix.length).trimEnd()}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

// Copy a built-in, or one of Yours that is not broken, into Yours. The file is
// the source as written with only its name changed. Returns the new id.
export function copyTheme(id) {
  if (!isThemeId(id)) throw new ThemeError("bad-id", 400);
  const entry = readThemeById(id);
  if (!entry) throw new ThemeError("not-found", 404);
  if (entry.broken) throw new ThemeError("broken", 409);
  let source;
  try {
    source = JSON.parse(fs.readFileSync(themePath(id), "utf8"));
  } catch {
    throw new ThemeError("not-found", 404);
  }
  const copy = { ...source, name: copyName(entry.name) };
  ensureDir(THEMES_DIR);
  const fileName = freeFileName(copy.name);
  writeJsonAtomic(path.join(THEMES_DIR, fileName), copy);
  return `${YOURS_PREFIX}${fileName}`;
}

const pad = (n) => String(n).padStart(2, "0");
const stampOf = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

// The file deleteTheme() would move, or the ThemeError it would throw, so a
// caller can refuse before it changes anything else (routes.mjs's looks switch).
export function deletableThemePath(id) {
  if (!isThemeId(id)) throw new ThemeError("bad-id", 400);
  if (id.startsWith("builtin/")) throw new ThemeError("builtin", 403);
  const file = themePath(id);
  if (!file || !regularFile(file)) throw new ThemeError("not-found", 404);
  return file;
}

// Move one of Yours into THEMES_DIR/.previous/ as <stem>-<YYYYMMDD-HHmmss>.json.
// Built-ins are refused. Nothing is ever removed outright.
export function deleteTheme(id, now = new Date()) {
  const file = deletableThemePath(id);
  const previous = ensureDir(path.join(THEMES_DIR, PREVIOUS));
  const stem = path.basename(file, ".json");
  let target = path.join(previous, `${stem}-${stampOf(now)}.json`);
  for (let n = 2; fs.existsSync(target); n += 1) target = path.join(previous, `${stem}-${stampOf(now)}-${n}.json`);
  fs.renameSync(file, target);
  return { id };
}

// A card's picture of one art slot in a half's colors, always the still copy:
// two dozen cards moving at once would be noise. Null for an empty slot.
function cardArt(theme, slot, resolved) {
  const piece = theme.art?.[slot];
  if (!piece) return null;
  try {
    return svgDataUrl(svgWithColors(stillCopy(piece.svg), resolved));
  } catch {
    return null;
  }
}

// What the picker's card is drawn from: each half's page, panel, text, line,
// highlight and status colors, resolved with the accent it is given for a theme
// that uses the person's (the caller passes the saved one for the theme in use
// and the theme's own default for the rest), with its page art and corner
// figure.
export function themeCard(theme, accent) {
  const quads = ACCENTS[accentId(accent)] || ACCENTS[DEFAULT_ACCENT];
  const card = {};
  for (const half of ["light", "dark"]) {
    if (!theme[half]) continue;
    const r = resolveHalf(theme, half, quads[half]);
    card[half] = {
      bg: r.bg, panel: r.panel, ink: r.ink, ink2: r["ink-2"], rule: r.rule,
      accent: r.accent, accentInk: r["accent-ink"], ok: r.ok, warn: r.warn, working: r.stage,
      bgImage: r["bg-image"] || "none",
      pattern: cardArt(theme, "pattern", r),
      background: cardArt(theme, "background", r),
      corner: cardArt(theme, "corner", r),
    };
  }
  card.corners = theme.corners;
  card.headingFont = theme.fonts.headings;
  card.textFont = theme.fonts.text;
  // A bundled font's file and weights, so the card can load it (font-src
  // 'self'); null for a system stack.
  const faceOf = (name) => (FONT_FILES[name] ? { file: FONT_FILES[name].file, weight: FONT_FILES[name].weight } : null);
  card.headingFace = faceOf(theme.fonts.headings);
  card.textFace = faceOf(theme.fonts.text);
  return card;
}

// The page's sky builder's view of a checked sky: how many shapes, whether it
// is calm, whether it is the theme's own rather than Default's stars.
function skyBoot(sky) {
  if (!sky || typeof sky !== "object") return { shapes: 0, calm: false, themed: false };
  return { shapes: Math.min(sky.shapes.length, 3), calm: sky.calm === true, themed: !isDefaultSky(sky) };
}

// What the page and the app need of the theme in use, without its art or its
// file: { id, name, halves, fixedHighlight, defaultAccent, clashes, values },
// where `values` is the
// builder's flat list for the app shell. Built with the person's accent, as
// themeCss() is. Falls back to Default as activeTheme() does.
// Memoized like themeCss() (below): the first paint and every GET and POST
// /looks ask for it, and building it re-reads, re-checks and builds the theme.
export function themeBoot(looks) {
  const key = memoKey(looks);
  if (bootMemo.has(key)) return bootMemo.get(key);
  const value = themeBootOf(activeTheme(looks), looks);
  if (bootMemo.size >= MEMO_MAX) bootMemo.clear();
  bootMemo.set(key, value);
  return value;
}

// The same for one checked entry ({ id, name, theme, clashes }): what the
// server sends while a Themes skill draft is on preview (routes.mjs), so the
// page forces a one-half draft's half and drops the person's highlight for a
// draft with its own.
export function themeBootOf(entry, looks) {
  if (!entry || !entry.theme) return null;
  const accent = accentId(looks && looks.accent);
  let values = null;
  try {
    values = buildTheme(entry.theme, { accentQuads: ACCENTS[accent] ?? ACCENTS[DEFAULT_ACCENT] }).values;
  } catch {}
  return {
    id: entry.id,
    name: entry.name,
    halves: ["light", "dark"].filter((h) => entry.theme[h]),
    fixedHighlight: isFixedHighlight(entry.theme.highlight),
    // The accent the pick starts at for a theme that names one (null for
    // "yours" and fixed shades): a themeId save sets it.
    defaultAccent: highlightDefault(entry.theme),
    // Per half, the highlight colors that read poorly in it (a theme using the
    // person's highlight only), for the Highlight row's marks.
    clashes: entry.clashes || null,
    values,
    // What the page's sky builder needs (fillSky(), art.js skyStars()): how many
    // shapes to deal, whether the sky is calm (its cycle 8 s or more), and
    // whether it is a sky of the theme's own rather than Default's stars.
    sky: skyBoot(entry.theme.sky),
  };
}

// The memos of built stylesheets and boot info, keyed on the theme file's path,
// size and modification time plus the accent, so a reload never rebuilds an
// unchanged theme.
const cssMemo = new Map();
const bootMemo = new Map();
const MEMO_MAX = 16;

function memoKey(looks) {
  const accent = accentId(looks && looks.accent);
  const id = isThemeId(looks && looks.themeId) ? looks.themeId : DEFAULT_THEME_ID;
  const file = themePath(id);
  const st = file && regularFile(file);
  return `${file}:${st ? `${st.size}:${st.mtimeMs}` : "none"}:${accent}`;
}

const etagOf = (text) => `"${crypto.createHash("sha1").update(text).digest("base64url").slice(0, 20)}"`;

// { css, etag } for the saved looks' active theme. Default (and any theme that
// falls back to it) is the empty stylesheet.
export function themeCss(looks) {
  const accent = accentId(looks && looks.accent);
  const key = memoKey(looks);
  const hit = cssMemo.get(key);
  if (hit) return hit;
  const entry = activeTheme(looks);
  let css = "";
  if (entry && entry.theme) {
    try {
      css = buildTheme(entry.theme, { accentQuads: ACCENTS[accent] ?? ACCENTS[DEFAULT_ACCENT] }).css;
    } catch {
      css = "";
    }
  }
  const value = { css, etag: etagOf(css) };
  if (cssMemo.size >= MEMO_MAX) cssMemo.clear();
  cssMemo.set(key, value);
  return value;
}
