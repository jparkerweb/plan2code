// Plan2Code Web Console - one theme card and the keys that move between
// cards, shared by the Theme section of User Preferences
// (screens/theme-picker.js) and the first-run setup in the Welcome
// (screens/welcome-setup.js). Not a screen, so both may import it.

import { el } from "./render.js";
import { cardLabel, cardModel } from "./themes.js";

// A card's bundled font, loaded once from the console's own /fonts/
// (font-src 'self'); the stack's fallback shows until it arrives.
const facesLoaded = new Set();
function loadFace(face) {
  if (!face || facesLoaded.has(face.family) || typeof FontFace !== "function" || !document.fonts) return;
  facesLoaded.add(face.family);
  try {
    const font = new FontFace(face.family, `url("${face.file}") format("woff2")`, { weight: face.weight, style: "normal", display: "swap" });
    document.fonts.add(font);
    font.load().catch(() => {});
  } catch {}
}

// The model's values a card's styles read, each as --card-<name>.
const CARD_PROPS = {
  bg: "bg", bgImage: "bg-image", panel: "panel", ink: "ink", ink2: "ink-2", rule: "rule", accent: "accent", accentInk: "accent-ink",
  ok: "ok", warn: "warn", working: "working", radius: "radius", headingFont: "font", textFont: "text-font", corner: "corner",
};

const part = (name, text) => el("span", `theme-mini-${name}`, text);

function withParts(node, ...parts) {
  node.append(...parts);
  return node;
}

// The picture in a card: a small console page in the theme's own colors,
// fonts and art, with one question on it and the three status colors.
function miniPage() {
  const question = withParts(
    part("question"),
    part("title", "Export"),
    part("text", "Which file format?"),
    withParts(part("row"), part("button", "Use CSV"), part("ghost", "JSON"))
  );
  const dots = withParts(part("dots"), ...["ok", "warn", "working"].map((s) => el("span", `theme-mini-dot is-${s}`)));
  return [part("art"), question, dots, part("corner")];
}

// One theme card, drawn in `mode` ("light" or "dark"): a radio button with a
// mini-page of the theme over its name. Shared by the picker and the first-run
// setup.
export function themeCardNode(entry, { selected, active, mode, onPick }) {
  const card = el("button", "theme-card");
  card.type = "button";
  card.setAttribute("role", "radio");
  card.setAttribute("aria-checked", String(selected));
  const oneHalf = !entry.broken && entry.halves?.length === 1 ? `${entry.halves[0] === "light" ? "Light" : "Dark"} only` : "";
  card.setAttribute("aria-label", cardLabel(entry, selected) + (oneHalf ? `, ${oneHalf.toLowerCase()}` : "") + (active ? ", in use" : ""));
  card.dataset.themeId = entry.id;
  card.tabIndex = selected ? 0 : -1;
  if (active) card.classList.add("is-active");
  const face = el("span", "theme-card-face");
  face.setAttribute("aria-hidden", "true");
  const model = cardModel(entry, mode);
  if (model) {
    // Values through setProperty: the page's CSP refuses style attributes.
    for (const [key, prop] of Object.entries(CARD_PROPS)) card.style.setProperty(`--card-${prop}`, model[key]);
    for (const [key, value] of Object.entries(model.art)) card.style.setProperty(`--card-art-${key}`, value);
    loadFace(model.headingFace);
    loadFace(model.textFace);
    face.append(...miniPage());
  } else {
    card.classList.add("is-broken");
    face.append(el("span", "theme-card-broken", "⚠ Broken"));
  }
  const foot = el("span", "theme-card-foot");
  foot.append(el("span", "theme-card-name", entry.name));
  if (oneHalf) foot.append(el("span", "theme-tag", oneHalf));
  if (active) {
    const mark = el("span", "theme-card-mark", "✓");
    mark.setAttribute("aria-hidden", "true");
    foot.append(mark);
  }
  card.append(face, foot);
  card.addEventListener("click", () => onPick(entry.id));
  return card;
}

// Arrow keys, Home and End move between the cards in `box` (both groups, in
// order); Enter or Space picks, as each card is a button.
export function wireThemeCardKeys(box) {
  box.addEventListener("keydown", (e) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step && e.key !== "Home" && e.key !== "End") return;
    const cards = [...box.querySelectorAll(".theme-card")];
    const at = cards.indexOf(document.activeElement);
    if (at < 0 || !cards.length) return;
    e.preventDefault();
    const next = e.key === "Home" ? 0 : e.key === "End" ? cards.length - 1 : (at + step + cards.length) % cards.length;
    for (const c of cards) c.tabIndex = -1;
    cards[next].tabIndex = 0;
    cards[next].focus();
  });
}
