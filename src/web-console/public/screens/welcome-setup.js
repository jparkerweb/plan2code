// Plan2Code Web Console - the first-run setup inside the Welcome dialog: after
// the hello, four short steps (Light or dark, a theme, the card
// width, and a last step with the highlight color, Moving art, sounds,
// automatic suggestions and Skip the wake-up intro) for a person who has never picked a theme. Every choice applies and saves at once,
// as the same choice in User Preferences, Appearance does, so the page behind
// the dialog (and the dialog itself) wears it straight away. Closing the
// dialog by any route keeps whatever was chosen so far; help-dialog.js saves
// looks.welcomeSeen on close, so the setup never asks again on its own.

import { activeThemeInfo, effectiveTheme, looks, saveLooks, themeFixesHighlight } from "../looks.js";
import { dropPreview } from "../draft-tiles.js";
import { ACCENTS, CARD_WIDTHS, DEFAULT_CARD_WIDTH, SOUND_EVENTS } from "../palette.js";
import { dropHeldSound, sound, soundOn } from "../sound.js";
import { DEFAULT_THEME_ID, groupThemes } from "../themes.js";
import { themeCardNode, wireThemeCardKeys } from "../theme-cards.js";

const $ = (id) => document.getElementById(id);

const STEPS = ["hello", "mode", "theme", "width", "ready"];
const TITLES = { hello: "welcome-title", mode: "welcome-mode-title", theme: "welcome-theme-title", width: "welcome-width-title", ready: "welcome-ready-title" };
// A line under each card width's name; the widths themselves are palette.js's.
const WIDTH_HINTS = {
  narrow: "Short lines, like a book page",
  comfortable: "A classic reading width",
  wide: "More room for documents",
  ultrawide: "Fills a big screen",
};
// The screen the width tiles draw the card's share of.
const WIDTH_SCREEN_PX = 1600;
const MODE_WORDS = { system: "following your system", light: "light", dark: "dark" };
// The headings over the theme cards, as User Preferences, Appearance has
// them: the built-ins in GET /themes's order, then the person's own.
const THEME_GROUPS = [
  { id: "builtin", label: "Built-in" },
  { id: "yours", label: "Yours" },
];
// Default carries no description of its own.
const DEFAULT_LINE = "The look Plan2Code ships with: warm paper by day and deep ink by night, with a quiet starry sky behind Planny.";

let step = "hello";
let offered = false;
// A new person (the Welcome never seen) gets automatic suggestions turned on
// when they first reach the last step; anyone else keeps their setting.
let suggestByDefault = false;
// The last /themes answer's entries, or null before it came (or when it failed).
let themes = null;
let themesError = "";
let loadSeq = 0;

const systemDark = () => typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches;

// The half the person chose, resolved: what each card draws, whatever the
// theme in use forces on the page.
const chosenHalf = () => (looks.theme === "system" ? (systemDark() ? "dark" : "light") : looks.theme);

const entryOf = (id) => (themes ? themes.find((t) => t.id === id) : null) || null;

// The theme in use's name and halves: the server's word once it has given it.
function inUse() {
  const entry = entryOf(looks.themeId);
  if (entry) return { name: entry.name, halves: entry.halves || ["light", "dark"] };
  if (activeThemeInfo && activeThemeInfo.id === looks.themeId) return { name: activeThemeInfo.name, halves: activeThemeInfo.halves };
  return { name: looks.themeId === DEFAULT_THEME_ID ? "Default" : "your theme", halves: ["light", "dark"] };
}

// "Day Only is drawn for light only, so the page stays light while you use
// it." for a one-half theme, else "".
function oneHalfNote(name, halves) {
  if (!Array.isArray(halves) || halves.length !== 1) return "";
  return `${name} is drawn for ${halves[0]} only, so the page stays ${halves[0]} while you use it.`;
}

/* ------------------------------------------------------------- the steps */

// Called by openWelcome() (help-dialog.js, through hooks.startWelcome): the
// hello first, with the setup offered or not, or straight on a setup step
// (`at`: What's New's Pick a theme opens on "mode"). Returns the control to
// focus once the dialog is open.
export function startWelcome({ offerSetup, at = "hello" }) {
  offered = Boolean(offerSetup);
  suggestByDefault = looks.welcomeSeen !== true;
  // Read afresh each time: a theme made or a highlight picked since changes the cards.
  if (offered) loadThemes();
  const first = offered && STEPS.includes(at) ? at : "hello";
  showStep(first, { focus: false });
  return focusTargetFor(first);
}

function welcomeFocusTarget() {
  return offered ? $("welcome-next") : $("welcome-done");
}

function focusTargetFor(where) {
  if (where === "mode") return $("welcome-modes").querySelector('[aria-checked="true"]') || $("welcome-next");
  if (where === "theme") return $("welcome-theme-list").querySelector('.theme-card[tabindex="0"]') || $("welcome-next");
  if (where === "width") return $("welcome-widths").querySelector('[aria-checked="true"]') || $("welcome-next");
  if (where === "ready") return $("welcome-done");
  return welcomeFocusTarget();
}

function showStep(next, { focus = true } = {}) {
  step = next;
  for (const node of document.querySelectorAll("#welcome-modal .welcome-step")) node.hidden = node.dataset.step !== step;
  $("welcome-modal").setAttribute("aria-labelledby", TITLES[step]);
  const at = STEPS.indexOf(step);
  const progress = $("welcome-progress");
  progress.hidden = step === "hello";
  progress.textContent = step === "hello" ? "" : `Step ${at} of ${STEPS.length - 1}`;
  $("welcome-back").hidden = step === "hello";
  $("welcome-skip").hidden = !offered || step === "ready";
  $("welcome-next").hidden = !offered || step === "ready";
  $("welcome-next").textContent = step === "hello" ? "Choose my look" : "Next";
  $("welcome-done").hidden = offered && step !== "ready";
  if (step === "mode") drawModes();
  if (step === "theme") drawThemes();
  if (step === "width") drawWidths();
  if (step === "ready") drawReady();
  if (!focus) return;
  const target = focusTargetFor(step);
  if (target) target.focus();
}

const go = (delta) => {
  const at = STEPS.indexOf(step) + delta;
  if (at >= 0 && at < STEPS.length) showStep(STEPS[at]);
};

/* -------------------------------------------------------- Light or dark */

function drawModes() {
  for (const tile of $("welcome-modes").querySelectorAll(".welcome-mode")) {
    const on = tile.dataset.mode === looks.theme;
    tile.setAttribute("aria-checked", String(on));
    tile.tabIndex = on ? 0 : -1;
  }
  $("welcome-mode-system-hint").textContent = `${systemDark() ? "Dark" : "Light"} right now, as your system is set`;
  const { name, halves } = inUse();
  const note = $("welcome-mode-note");
  note.textContent = oneHalfNote(name, halves) ? `${oneHalfNote(name, halves)} Your choice here is kept for the other themes.` : "";
  note.hidden = !note.textContent;
}

function pickMode(mode) {
  if (!["system", "light", "dark"].includes(mode)) return;
  if (looks.theme !== mode) {
    looks.theme = mode;
    saveLooks();
  }
  drawModes();
  const tile = $("welcome-modes").querySelector(`[data-mode="${mode}"]`);
  if (tile) tile.focus();
}

/* ------------------------------------------------------------ a theme */

async function loadThemes() {
  const seq = ++loadSeq;
  try {
    const res = await fetch("themes");
    if (!res.ok) throw new Error(String(res.status));
    const data = await res.json();
    if (seq !== loadSeq) return;
    const { builtin, yours } = groupThemes(Array.isArray(data.themes) ? data.themes : []);
    // A broken theme has nothing to try on, so the setup leaves it out.
    themes = [...builtin, ...yours].filter((t) => !t.broken && t.card);
    themesError = "";
  } catch {
    if (seq !== loadSeq) return;
    themes = null;
    themesError = "The themes could not be read just now. Default stays on, and User Preferences, Appearance has them all later.";
  }
  if (step === "theme") drawThemes();
}

// The group a listed theme sits under: Built-in or Yours.
const groupOf = (entry) => (entry.group === "builtin" ? "builtin" : "yours");

function drawThemes() {
  const list = $("welcome-theme-list");
  const detail = $("welcome-theme-detail");
  $("welcome-surprise").hidden = !themes || themes.length < 2;
  if (!themes) {
    list.replaceChildren();
    detail.textContent = themesError || "Reading the themes...";
    return;
  }
  const focused = document.activeElement && document.activeElement.closest ? document.activeElement.closest("#welcome-theme-list .theme-card") : null;
  const half = chosenHalf();
  // The saved id may name a theme not listed (a broken one): then no card is
  // checked and the first takes the Tab stop.
  const current = entryOf(looks.themeId) ? looks.themeId : null;
  const groups = [];
  let first = null;
  for (const heading of THEME_GROUPS) {
    const entries = themes.filter((t) => groupOf(t) === heading.id);
    if (!entries.length) continue;
    const cards = entries.map((entry) =>
      themeCardNode(entry, { selected: entry.id === current, active: entry.id === current, mode: half, onPick: pickTheme })
    );
    first ??= cards[0];
    const group = document.createElement("div");
    group.className = "theme-group";
    group.setAttribute("role", "group");
    const label = el("p", heading.label);
    label.className = "theme-group-label";
    label.id = `welcome-group-${heading.id}`;
    group.setAttribute("aria-labelledby", label.id);
    const row = document.createElement("div");
    row.className = "theme-list";
    row.append(...cards);
    group.append(label, row);
    groups.push(group);
  }
  if (!current && first) first.tabIndex = 0;
  list.replaceChildren(...groups);
  if (focused) list.querySelector(`.theme-card[data-theme-id="${CSS.escape(focused.dataset.themeId)}"]`)?.focus();
  const entry = entryOf(looks.themeId);
  if (!entry) {
    detail.textContent = "";
    return;
  }
  const line = entry.description || (entry.id === DEFAULT_THEME_ID ? DEFAULT_LINE : "");
  const note = oneHalfNote(entry.name, entry.halves);
  detail.replaceChildren(el("strong", entry.name), document.createTextNode(`${line ? `: ${line}` : "."}${note ? ` ${note}` : ""}`));
}

function el(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function pickTheme(id) {
  if (!entryOf(id)) return;
  dropPreview();
  if (looks.themeId !== id) {
    looks.themeId = id;
    saveLooks();
  }
  drawThemes();
  const card = $("welcome-theme-list").querySelector(`.theme-card[data-theme-id="${CSS.escape(id)}"]`);
  if (card) {
    card.focus();
    card.scrollIntoView({ block: "nearest" });
  }
}

// Surprise me: any listed theme but the one in use.
function surprise() {
  const others = (themes || []).filter((t) => t.id !== looks.themeId);
  if (others.length) pickTheme(others[Math.floor(Math.random() * others.length)].id);
}

/* ------------------------------------------------------------ the width */

// The four tiles, built once from CARD_WIDTHS and repainted in place, so the
// tile just picked keeps focus. Each draws a little screen with a bar as wide
// as the card's share of a 1600 px window.
function drawWidths() {
  const box = $("welcome-widths");
  if (!box.children.length) {
    for (const [id, w] of Object.entries(CARD_WIDTHS)) {
      const tile = document.createElement("button");
      tile.type = "button";
      tile.className = "welcome-mode welcome-width";
      tile.setAttribute("role", "radio");
      tile.dataset.width = id;
      const face = document.createElement("span");
      face.className = "welcome-width-face";
      face.setAttribute("aria-hidden", "true");
      const bar = document.createElement("span");
      // Through setProperty: the page's CSP refuses style attributes.
      bar.style.setProperty("--share", `${Math.min(100, Math.round((w.px / WIDTH_SCREEN_PX) * 100))}%`);
      face.append(bar);
      const px = `${w.px.toLocaleString("en-US")} px${id === DEFAULT_CARD_WIDTH ? ", the default" : ""}`;
      const name = el("span", w.label);
      name.className = "welcome-mode-name";
      const hint = el("span", WIDTH_HINTS[id] || "");
      hint.className = "welcome-mode-hint";
      const size = el("span", px);
      size.className = "welcome-mode-hint welcome-width-px";
      tile.append(face, name, hint, size);
      tile.addEventListener("click", () => pickWidth(id));
      box.append(tile);
    }
  }
  for (const tile of box.children) {
    const on = tile.dataset.width === looks.width;
    tile.setAttribute("aria-checked", String(on));
    tile.tabIndex = on ? 0 : -1;
  }
}

function pickWidth(id) {
  if (!Object.hasOwn(CARD_WIDTHS, id)) return;
  if (looks.width !== id) {
    looks.width = id;
    saveLooks();
  }
  drawWidths();
  $("welcome-widths").querySelector(`[data-width="${id}"]`)?.focus();
}

/* ------------------------------------------------------------- all set */

function drawReady() {
  const slot = $("welcome-ready-bot");
  if (!slot.firstElementChild && $("planny")) {
    const bot = $("planny").cloneNode(true);
    bot.removeAttribute("id");
    bot.setAttribute("class", "planny is-done v1");
    slot.appendChild(bot);
  }
  const { name, halves } = inUse();
  const forced = Array.isArray(halves) && halves.length === 1 ? `${halves[0]} only` : null;
  const how = forced || MODE_WORDS[looks.theme] || MODE_WORDS.system;
  const width = (CARD_WIDTHS[looks.width] || CARD_WIDTHS[DEFAULT_CARD_WIDTH]).label;
  $("welcome-ready-summary").textContent = `${name}, ${how}, ${width} cards. Planny is ready when you are.`;
  $("welcome-moving-art").checked = looks.movingArt !== false;
  $("welcome-sound").checked = looks.sound !== false;
  if (suggestByDefault) {
    suggestByDefault = false;
    looks.autoSuggest = true;
    saveLooks();
  }
  $("welcome-auto-suggest").checked = looks.autoSuggest === true;
  $("welcome-skip-intro").checked = looks.skipIntro === true;
  drawSwatches();
}

// The highlight colors, built once and repainted in place (as Preferences'
// row is), so the swatch just clicked keeps focus. A theme that brings its own
// highlight hides the row: there is nothing to choose under it.
function drawSwatches() {
  const row = $("welcome-accent-row");
  const fixed = themeFixesHighlight();
  row.hidden = fixed;
  if (fixed) return;
  const box = $("welcome-swatches");
  if (!box.children.length) {
    for (const [id, a] of Object.entries(ACCENTS)) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "swatch";
      b.dataset.accent = id;
      b.setAttribute("aria-label", a.name);
      b.addEventListener("click", () => {
        if (looks.accent === id) return;
        looks.accent = id;
        saveLooks();
        drawSwatches();
      });
      box.append(b);
    }
  }
  const half = effectiveTheme();
  const clashing = new Set((activeThemeInfo && activeThemeInfo.clashes && activeThemeInfo.clashes[half]) || []);
  for (const b of box.children) {
    const id = b.dataset.accent;
    const [fill, , , line] = ACCENTS[id][half];
    b.setAttribute("aria-pressed", String(looks.accent === id));
    b.classList.toggle("is-clash", clashing.has(id));
    b.title = clashing.has(id) ? `${ACCENTS[id].name}: reads poorly in this theme` : ACCENTS[id].name;
    b.style.background = fill;
    b.style.borderColor = line;
  }
  const note = $("welcome-accent-note");
  note.textContent = clashing.has(looks.accent) ? `${ACCENTS[looks.accent].name} reads poorly in this theme; a color without the dashed ring reads better.` : "";
  note.hidden = !note.textContent;
}

/* -------------------------------------------------------------- wiring */

// Roving focus for a row of tiles (the modes, the widths), like the theme
// cards: an arrow picks the next tile, as a radio group does.
function wireTileKeys(box, pick, key) {
  box.addEventListener("keydown", (e) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    const tiles = [...box.querySelectorAll(".welcome-mode")];
    const at = tiles.indexOf(document.activeElement);
    if (at < 0) return;
    e.preventDefault();
    pick(tiles[(at + step + tiles.length) % tiles.length].dataset[key]);
  });
}

export function wireWelcomeSetup() {
  $("welcome-next").addEventListener("click", () => go(1));
  $("welcome-back").addEventListener("click", () => go(-1));
  $("welcome-skip").addEventListener("click", () => $("welcome-modal").close());
  for (const tile of $("welcome-modes").querySelectorAll(".welcome-mode")) {
    tile.addEventListener("click", () => pickMode(tile.dataset.mode));
  }
  wireTileKeys($("welcome-modes"), pickMode, "mode");
  wireTileKeys($("welcome-widths"), pickWidth, "width");
  wireThemeCardKeys($("welcome-theme-cards"));
  $("welcome-surprise").addEventListener("click", surprise);
  $("welcome-moving-art").addEventListener("change", (e) => {
    looks.movingArt = e.target.checked;
    saveLooks();
  });
  $("welcome-auto-suggest").addEventListener("change", (e) => {
    looks.autoSuggest = e.target.checked;
    saveLooks();
  });
  $("welcome-skip-intro").addEventListener("change", (e) => {
    looks.skipIntro = e.target.checked;
    saveLooks();
  });
  // As Preferences' Play sounds does: off drops any held cue, on plays one so
  // the person hears what they turned on.
  $("welcome-sound").addEventListener("change", (e) => {
    looks.sound = e.target.checked;
    if (!looks.sound) dropHeldSound();
    saveLooks();
    const preview = looks.sound ? ["question", ...Object.keys(SOUND_EVENTS)].find(soundOn) : null;
    if (preview) sound(preview);
  });
}

// A theme or mode change made anywhere (the system's light or dark, another
// tab): redraw the step on screen so its cards and words stay true.
export function welcomeThemeChanged() {
  if (!$("welcome-modal").open) return;
  if (step === "mode") drawModes();
  else if (step === "theme") drawThemes();
  else if (step === "width") drawWidths();
  else if (step === "ready") drawReady();
}
