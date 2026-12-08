// Plan2Code Web Console - one theme card and the keys that move between
// cards, shared by the Theme section of User Preferences
// (screens/theme-picker.js) and the first-run setup in the Welcome
// (screens/welcome-setup.js). Not a screen, so both may import it.

import { el } from "./render.js";
import { cardLabel, cardModel } from "./themes.js";

// A card's bundled heading font, loaded once from the console's own /fonts/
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

// One theme card, drawn in `mode` ("light" or "dark"): a radio button with the
// theme's page, panel, "Aa" in its heading font and its highlight star. Shared
// by the picker and the first-run setup.
export function themeCardNode(entry, { selected, active, mode, onPick }) {
  const card = el("button", "theme-card");
  card.type = "button";
  card.setAttribute("role", "radio");
  card.setAttribute("aria-checked", String(selected));
  card.setAttribute("aria-label", cardLabel(entry, selected) + (active ? ", in use" : ""));
  card.dataset.themeId = entry.id;
  card.tabIndex = selected ? 0 : -1;
  if (active) card.classList.add("is-active");
  const face = el("span", "theme-card-face");
  face.setAttribute("aria-hidden", "true");
  const model = cardModel(entry, mode);
  if (model) {
    // Colors through setProperty: the page's CSP refuses style attributes.
    card.style.setProperty("--card-bg", model.bg);
    card.style.setProperty("--card-panel", model.panel);
    card.style.setProperty("--card-ink", model.ink);
    card.style.setProperty("--card-rule", model.rule);
    card.style.setProperty("--card-accent", model.accent);
    card.style.setProperty("--card-radius", model.radius);
    card.style.setProperty("--card-font", model.headingFont);
    loadFace(model.headingFace);
    const panel = el("span", "theme-card-panel");
    panel.append(el("span", "theme-card-aa", "Aa"), el("span", "theme-card-stripe"));
    face.append(panel, el("span", "theme-card-star", "★"));
  } else {
    card.classList.add("is-broken");
    face.append(el("span", "theme-card-broken", "⚠ Broken"));
  }
  const name = el("span", "theme-card-name", entry.name);
  card.append(face, name);
  if (active) card.append(el("span", "theme-card-mark", "✓"));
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
