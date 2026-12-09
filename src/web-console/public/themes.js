// Plan2Code Web Console - the Theme section's pure helpers: the order of the
// cards, what one card draws, and the way-back note's words. No DOM access:
// the page and `node --test` both import this file.

// The theme every person starts on, and the one a broken theme falls back to.
export const DEFAULT_THEME_ID = "builtin/default";

// The corner radius a card's mini question card uses for each corners step: today's
// --radius for soft, and the builder's own values for sharp and round
// (themes/build.mjs CORNER_STEPS).
export const CARD_CORNERS = Object.freeze({ soft: "10px", sharp: "2px", round: "18px" });

// Built-in in the server's order (Default first, then its fixed order), then
// Yours A to Z by name. Returns { builtin, yours }.
export function groupThemes(list) {
  const themes = Array.isArray(list) ? list.filter((t) => t && typeof t.id === "string") : [];
  const builtin = themes.filter((t) => t.group === "builtin");
  const yours = themes
    .filter((t) => t.group !== "builtin")
    .sort((a, b) => String(a.name).localeCompare(String(b.name), "en-US", { sensitivity: "base" }));
  return { builtin, yours };
}

// A lone generic family is a keyword: quoted, it would name a font instead.
const GENERIC_FONT = /^(serif|sans-serif|monospace|system-ui|cursive|fantasy|ui-(sans-serif|serif|monospace|rounded))$/;
const keptAsWritten = (value) => value.includes(",") || GENERIC_FONT.test(value);

// A heading font as a CSS stack: a bundled font's bare name gets a serif
// fallback, a stack is kept as the checker passed it.
export function headingStack(value) {
  if (typeof value !== "string" || !value.trim()) return "serif";
  return keptAsWritten(value) ? value : `"${value}", serif`;
}

// A body font as a CSS stack, the same way with a sans-serif fallback.
export function textStack(value) {
  if (typeof value !== "string" || !value.trim()) return "sans-serif";
  return keptAsWritten(value) ? value : `"${value}", sans-serif`;
}

// The bundled font a card loads: { family, file, weight }, or null.
function faceModel(family, face) {
  if (!face || typeof face.file !== "string" || !face.file.startsWith("fonts/")) return null;
  return { family, file: face.file, weight: String(face.weight || "400") };
}

const artUrl = (value) => (typeof value === "string" && value.startsWith("data:image/svg+xml") ? `url("${value}")` : null);

// The page art's layers, the pattern on top of the background, laid out as
// themes/build.mjs lays them out on the real page.
function pageArt(colors) {
  const layers = [
    { image: artUrl(colors.pattern), size: "auto", repeat: "repeat", position: "0 0" },
    { image: artUrl(colors.background), size: "cover", repeat: "no-repeat", position: "center" },
  ].filter((l) => l.image);
  const join = (key, none) => layers.map((l) => l[key]).join(", ") || none;
  return { image: join("image", "none"), size: join("size", "auto"), repeat: join("repeat", "no-repeat"), position: join("position", "0 0") };
}

// What one card draws in the current mode ("light" or "dark"): that half,
// or the theme's only half when it has one. Null for a broken theme, which
// has no card to draw.
export function cardModel(entry, mode) {
  const card = entry && entry.card;
  if (!card || entry.broken) return null;
  const half = card[mode] ? mode : card.light ? "light" : card.dark ? "dark" : null;
  if (!half) return null;
  const colors = card[half];
  return {
    half,
    bg: colors.bg,
    bgImage: colors.bgImage || "none",
    panel: colors.panel,
    ink: colors.ink,
    ink2: colors.ink2,
    rule: colors.rule,
    accent: colors.accent,
    accentInk: colors.accentInk,
    ok: colors.ok,
    warn: colors.warn,
    working: colors.working,
    art: pageArt(colors),
    corner: artUrl(colors.corner) || "none",
    radius: CARD_CORNERS[card.corners] || CARD_CORNERS.soft,
    headingFont: headingStack(card.headingFont),
    textFont: textStack(card.textFont),
    headingFace: faceModel(card.headingFont, card.headingFace),
    textFace: faceModel(card.textFont, card.textFace),
  };
}

// The way-back note after a switch.
export function switchedNote(name) {
  return `Switched to ${name}.`;
}

// A card's accessible name: "Campfire, built-in theme, selected".
export function cardLabel(entry, selected) {
  const kind = entry.group === "builtin" ? "built-in theme" : "your theme";
  const parts = [entry.name, kind];
  if (entry.broken) parts.push("broken");
  if (selected) parts.push("selected");
  return parts.join(", ");
}

// The way back's key: Ctrl+Shift+D, or Cmd+Shift+D on a Mac, never with Alt.
// A chord, so it counts while typing too.
export function isDefaultThemeKey(e, mac) {
  if (!e || e.altKey || !e.shiftKey) return false;
  const chord = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  return chord && String(e.key || "").toLowerCase() === "d";
}
