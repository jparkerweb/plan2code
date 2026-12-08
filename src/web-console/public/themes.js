// Plan2Code Web Console - the Theme section's pure helpers: the order of the
// cards, what one card draws, and the way-back note's words. No DOM access:
// the page and `node --test` both import this file.

// The theme every person starts on, and the one a broken theme falls back to.
export const DEFAULT_THEME_ID = "builtin/default";

// The corner radius a card's stripe uses for each corners step: today's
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

// A heading font as a CSS stack: a bundled font's bare name gets a serif
// fallback, a stack is kept as the checker passed it.
export function headingStack(value) {
  if (typeof value !== "string" || !value.trim()) return "serif";
  return value.includes(",") ? value : `"${value}", serif`;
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
    panel: colors.panel,
    ink: colors.ink,
    rule: colors.rule,
    accent: colors.accent,
    radius: CARD_CORNERS[card.corners] || CARD_CORNERS.soft,
    headingFont: headingStack(card.headingFont),
    // The bundled font to load for "Aa": { family, file, weight }, or null.
    headingFace:
      card.headingFace && typeof card.headingFace.file === "string" && card.headingFace.file.startsWith("fonts/")
        ? { family: card.headingFont, file: card.headingFace.file, weight: String(card.headingFace.weight || "400") }
        : null,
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
