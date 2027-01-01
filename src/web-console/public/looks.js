// Plan2Code Web Console - how the page looks and sounds: the saved looks, their sync, and the preferences dialog's swatches; defines only.
//
// The one preference that belongs to the person rather than to the session.
// `looks` is a live binding: every file reads the current object, and only
// this file replaces it.

import { DEFAULT_ACCENT, soundPrefs, soundFilePrefs, DEFAULT_CARD_WIDTH, DEFAULT_TEXT_SIZE, TEXT_SIZES, ACCENTS, accentId, cardWidth, textSize, soundKey, soundFileKey } from "./palette.js";
import { normalizeRole, ROLE_NOT_SET } from "./starters.js";
import { bootData, hooks } from "./state.js";
import { el } from "./render.js";
import { tellApp } from "./app-bridge.js";
import { ACTIVITIES, bestKeys, memoKey, musicKey, musicLevel, playedKey } from "./activities.js";

const $ = (id) => document.getElementById(id);

// How the page looks and sounds, which is the one preference that belongs to
// the person rather than to the session. Kept per browser, applied before
// anything else is drawn, and deliberately touching nothing but presentation:
// a session opened in a different theme is the same session.
//
// The highlight colors live in palette.js, where the tests can reach them.
const ACCENT_VARS = ["--accent", "--accent-soft", "--accent-ink", "--accent-line"];

const LOOKS_KEY = "p2c-console:looks";

// The per-event sound switches (SOUND_EVENTS) live in palette.js too.
export const DEFAULT_LOOKS = {
  // Mode: follow the system, light or dark (the key keeps its old name).
  theme: "system",
  // The theme in use, by id (themes/store.mjs isThemeId()), and whether its art may move.
  themeId: "builtin/default",
  movingArt: true,
  // Random theme each time the console opens: the server rolls one into a
  // session's first page (routes.mjs) and records it in randomRolledFor.
  randomTheme: false,
  accent: DEFAULT_ACCENT,
  sound: true,
  ...soundPrefs(null),
  // Which sound file each pickable cue plays (soundFileQuestion: "sound-03").
  ...soundFilePrefs(null),
  width: DEFAULT_CARD_WIDTH,
  // The top bar's text size, in percent (palette.js TEXT_SIZES).
  textSize: DEFAULT_TEXT_SIZE,
  // The Notes panel's height in pixels when it is stacked under the question
  // (its drag handle sets it); 0 is the automatic height.
  asideHeight: 0,
  hideUnavailable: true,
  // Skip the wake-up intro: never play the dashboard's first-open wake-up (Planny asleep), off by default.
  skipIntro: false,
  // Hide Finalize's "Rate this run" question, off by default. Finalize reads it with `console.mjs prefs` (hidesRating() in files.mjs).
  hideRating: false,
  // Ask for suggestions automatically (System tab): the page presses Ask for
  // suggestions itself, once per card, whenever it is live. Off by default; the
  // first-run setup turns it on for a new person (screens/welcome-setup.js).
  autoSuggest: false,
  // First launch: set once a skill has been launched from this machine, and
  // never cleared (not by Back to default either). Until then the dashboard
  // holds the optional extras (the role banner, Learning at the top).
  skillLaunched: false,
  // The meter's one-time "what the colors mean" line: set once it has shown.
  meterTipSeen: false,
  // Activities: the top bar's die (hidden until someone turns on Show Activities), whether its games play sounds (under Play
  // sounds, which silences them too), the game last picked, and one best score
  // per listed game (activityBestSnake) or, for a game with courses, per
  // course (activityBestGolfPirate), each a flat key for cleanLooks().
  hideActivities: true,
  activitySounds: true,
  // Whether a game plays its music too (chiptune or recorded songs): on, like the sounds.
  gameMusic: true,
  lastActivity: "",
  ...Object.fromEntries(ACTIVITIES.flatMap((a) => bestKeys(a).map((key) => [key, 0]))),
  // And one memo per game (activityMemoSnake): Snake's surprises found.
  ...Object.fromEntries(ACTIVITIES.map((a) => [memoKey(a.id), 0])),
  // And, for a game with music, its music volume (activityMusicDrive), 0 to 100.
  ...Object.fromEntries(ACTIVITIES.filter((a) => a.music !== undefined).map((a) => [musicKey(a.id), a.music])),
  // And when each game was last picked (activityPlayedSnake, epoch ms, 0 for
  // never) and the picker's order, "recent" or "az". Neither is cleared by
  // Reset best scores or Back to default.
  ...Object.fromEntries(ACTIVITIES.map((a) => [playedKey(a.id), 0])),
  activityOrder: "recent",
  // The Git page's diff window switches, as words (diff-rows.js readDiffView()).
  gitDiffView: "wrap split",
};

// The stacked Notes panel's smallest height; a saved number is a whole count of pixels, or 0 for automatic.
export const ASIDE_MIN_HEIGHT = 96;
export const asideHeightOf = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.max(ASIDE_MIN_HEIGHT, Math.round(n)) : 0;
};

export let looks = { ...DEFAULT_LOOKS };

let syncedLooks = null;

export let looksReady = false;

// The theme in use as the server described it ({ id, name, halves,
// fixedHighlight, values }), or null before it has: then the page behaves as
// under Default, with both halves and the person's own highlight.
export let activeThemeInfo = null;

export function adoptThemeInfo(info) {
  if (info && typeof info === "object" && Array.isArray(info.halves)) activeThemeInfo = info;
}

// The theme id and accent the theme link was last addressed for, so a save
// that changes neither leaves the link alone.
let linkedFor = null;
const linkKey = () => `${looks.themeId}|${looks.accent}`;

// The theme link still loading, if any. Only the latest request may take over:
// an older one that finishes first must never paint over a newer pick.
let pendingLink = null;

// Swap the theme stylesheet for the one at `href`. The new link loads beside
// the old one and takes over its id once it has, so the page never shows a
// moment of no theme in between. A newer call drops the link an older call left
// loading, so two quick picks (or a pick and its Undo) always end on the last.
export function setThemeLink(href) {
  if (typeof href !== "string" || !href.startsWith("theme.css")) return;
  const old = document.getElementById("theme-css");
  if (!old) return;
  const dropped = Boolean(pendingLink);
  if (pendingLink) {
    pendingLink.remove();
    pendingLink = null;
  }
  const sky = () => hooks.fillSky(activeThemeInfo && activeThemeInfo.sky ? activeThemeInfo.sky : null);
  if (old.getAttribute("href") === href) {
    // Back to the sheet already showing: the dropped pick may have dealt its sky.
    if (dropped) sky();
    return;
  }
  const next = document.createElement("link");
  next.rel = "stylesheet";
  next.href = href;
  pendingLink = next;
  const swap = () => {
    // A newer call has dropped this one.
    if (next !== pendingLink) return;
    pendingLink = null;
    document.getElementById("theme-css")?.remove();
    next.id = "theme-css";
  };
  next.addEventListener("load", swap, { once: true });
  next.addEventListener("error", swap, { once: true });
  old.after(next);
  // A new theme may bring a new sky: Planny's dock deals its stars again.
  sky();
}

// A theme can hide Mode or add the highlight note, both above Preferences'
// theme cards. Redraw with the cards staying where they are: space that went
// is held as a margin over the Theme section (--theme-hold, which
// openPrefs() clears), and
// space that came uses that margin up, then scrolls.
function holdingThemeSection(redraw) {
  const section = $("looks-theme-section");
  // No boxes while the dialog or its Appearance tab is not showing.
  if (!section || !section.getClientRects().length) return redraw();
  const top = () => section.getBoundingClientRect().top;
  const before = top();
  redraw();
  const moved = top() - before;
  if (!moved) return;
  const held = parseFloat(section.style.getPropertyValue("--theme-hold")) || 0;
  section.style.setProperty("--theme-hold", `${Math.max(0, held - moved)}px`);
  section.closest(".prefs-body").scrollTop += top() - before;
}

// What a GET or POST /looks answer says of the theme: adopt it, swap the link
// and repaint when it changed anything.
export function followThemeAnswer(reply) {
  if (!reply || typeof reply !== "object") return;
  if (reply.theme) adoptThemeInfo(reply.theme);
  if (reply.themeCss) setThemeLink(reply.themeCss);
  linkedFor = linkKey();
  holdingThemeSection(() => {
    applyLooks();
    renderSwatches();
    hooks.themeChanged();
  });
}

export function adoptLooks(saved) {
  looks = { ...DEFAULT_LOOKS, ...saved };
  looks.accent = accentId(looks.accent);
  if (!["system", "light", "dark"].includes(looks.theme)) looks.theme = DEFAULT_LOOKS.theme;
  // The server checks an id against the themes it has; here only its shape.
  if (typeof looks.themeId !== "string" || !looks.themeId) looks.themeId = DEFAULT_LOOKS.themeId;
  if (typeof looks.movingArt !== "boolean") looks.movingArt = DEFAULT_LOOKS.movingArt;
  if (typeof looks.randomTheme !== "boolean") looks.randomTheme = DEFAULT_LOOKS.randomTheme;
  if (typeof looks.sound !== "boolean") looks.sound = DEFAULT_LOOKS.sound;
  Object.assign(looks, soundPrefs(looks));
  Object.assign(looks, soundFilePrefs(looks));
  if (typeof looks.hideUnavailable !== "boolean") looks.hideUnavailable = DEFAULT_LOOKS.hideUnavailable;
  looks.width = cardWidth(looks.width);
  looks.textSize = textSize(looks.textSize);
  looks.asideHeight = asideHeightOf(looks.asideHeight);
  if (typeof looks.skipIntro !== "boolean") looks.skipIntro = DEFAULT_LOOKS.skipIntro;
  if (typeof looks.hideRating !== "boolean") looks.hideRating = DEFAULT_LOOKS.hideRating;
  if (typeof looks.autoSuggest !== "boolean") looks.autoSuggest = DEFAULT_LOOKS.autoSuggest;
  if (typeof looks.skillLaunched !== "boolean") looks.skillLaunched = DEFAULT_LOOKS.skillLaunched;
  if (typeof looks.meterTipSeen !== "boolean") looks.meterTipSeen = DEFAULT_LOOKS.meterTipSeen;
  // The version whose What's New was last seen (screens/whats-new.js); kept
  // only as text, like welcomeSeen kept outside DEFAULT_LOOKS.
  if (Object.hasOwn(looks, "whatsNewSeen") && typeof looks.whatsNewSeen !== "string") delete looks.whatsNewSeen;
  if (typeof looks.hideActivities !== "boolean") looks.hideActivities = DEFAULT_LOOKS.hideActivities;
  if (typeof looks.activitySounds !== "boolean") looks.activitySounds = DEFAULT_LOOKS.activitySounds;
  if (typeof looks.gameMusic !== "boolean") looks.gameMusic = DEFAULT_LOOKS.gameMusic;
  if (typeof looks.lastActivity !== "string") looks.lastActivity = DEFAULT_LOOKS.lastActivity;
  // A best score is a whole number of points, never below none.
  for (const a of ACTIVITIES) {
    for (const key of bestKeys(a)) {
      const n = Number(looks[key]);
      looks[key] = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    }
    const memo = Number(looks[memoKey(a.id)]);
    looks[memoKey(a.id)] = Number.isFinite(memo) && memo > 0 ? Math.floor(memo) : 0;
    const played = Number(looks[playedKey(a.id)]);
    looks[playedKey(a.id)] = Number.isFinite(played) && played > 0 ? Math.floor(played) : 0;
    if (a.music !== undefined) looks[musicKey(a.id)] = Math.round(musicLevel(a, looks[musicKey(a.id)]) * 100);
  }
  if (!["recent", "az"].includes(looks.activityOrder)) looks.activityOrder = DEFAULT_LOOKS.activityOrder;
  if (saved && typeof saved === "object" && Object.hasOwn(saved, "role")) looks.role = normalizeRole(saved.role);
  else delete looks.role;
}

// The localStorage copy is only a cache now. It exists so the first paint can
// apply a theme synchronously rather than flashing the defaults while the
// fetch below is in flight; the server's looks.json is the truth, because it
// is the copy that follows the app when a new session lands on a new port.
export function loadLooks() {
  try {
    const raw = localStorage.getItem(LOOKS_KEY);
    if (raw) adoptLooks(JSON.parse(raw));
  } catch {}
}

// Called once the page is up. Server wins: its copy is shared by every port,
// while this origin's localStorage may be a leftover from a previous session
// on this port or empty on a fresh one. A 404 means the server has never been
// told -- including every install that predates the file -- so a browser that
// DOES hold a setting seeds it, which is also the upgrade path.
export async function syncLooks() {
  let saved = null;
  // The server already put its copy in the page: no request, and no second
  // repaint a moment after the first. `looks: null` there is the 404 case.
  const boot = bootData();
  if (boot && "looks" in boot) {
    saved = boot.looks ? { looks: boot.looks } : null;
    adoptThemeInfo(boot.theme);
  } else {
    try {
      const res = await fetch("looks");
      if (res.ok) saved = await res.json();
    } catch {}
  }
  if (saved && saved.looks && typeof saved.looks === "object") {
    adoptLooks(saved.looks);
    adoptThemeInfo(saved.theme);
    if (saved.themeCss) setThemeLink(saved.themeCss);
    linkedFor = linkKey();
    syncedLooks = { ...looks };
    try {
      localStorage.setItem(LOOKS_KEY, JSON.stringify(looks));
    } catch {}
    applyLooks();
    renderSwatches();
  } else {
    // Blocked storage throws on read, and that must not stop the page loading.
    let held = false;
    try {
      held = Boolean(localStorage.getItem(LOOKS_KEY));
    } catch {}
    if (held) pushLooks();
  }
  looksReady = true;
  // Not inline: with the server's copy in the page this runs before `S` exists.
  setTimeout(hooks.maybeWelcome, 0);
}

// Read looks.json again and follow it: the server's copy wins over this
// tab's, as at start-up. For a change made outside the page (the console's
// `theme default` command). Resolves true when it read one.
export async function reloadLooks() {
  let saved = null;
  try {
    const res = await fetch("looks");
    if (res.ok) saved = await res.json();
  } catch {}
  if (!saved || !saved.looks || typeof saved.looks !== "object") return false;
  adoptLooks(saved.looks);
  syncedLooks = { ...looks };
  try {
    localStorage.setItem(LOOKS_KEY, JSON.stringify(looks));
  } catch {}
  followThemeAnswer(saved);
  return true;
}

// The save on its way, or null. Saves go one at a time, in the order they were
// made: side by side, an earlier one can land last and put a newer change back.
let saving = null;

// The mirror on the server. A failed POST costs nothing the next session would
// notice on this port; the localStorage copy still covers the reload case. It
// resolves with whether the write landed, for Preferences' Saved mark.
function pushLooks(always = []) {
  try {
    // Only what this tab changed since it last synced, so a tab with stale
    // settings never overwrites another tab's change to a different key.
    // `always` names keys sent even unchanged: an Undo's accent, which the
    // server would otherwise replace with the restored theme's default.
    const set = {};
    for (const [k, v] of Object.entries(looks)) if (!syncedLooks || syncedLooks[k] !== v || always.includes(k)) set[k] = v;
    const partial = Boolean(syncedLooks);
    if (partial && !Object.keys(set).length) return Promise.resolve({ ok: true });
    syncedLooks = { ...looks };
    const body = partial ? { set } : { looks };
    // A write that did not land must be sent again with the next change. Only
    // its own keys: a save made after it may have landed, or failed too.
    const unsend = () => {
      if (!partial) syncedLooks = null;
      else if (syncedLooks) for (const k of Object.keys(set)) if (syncedLooks[k] === set[k]) delete syncedLooks[k];
    };
    const failed = (error) => {
      unsend();
      return { ok: false, error: error || "Could not save." };
    };
    const post = () =>
      fetch("looks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
        .then(async (res) => {
          const reply = await res.json().catch(() => ({}));
          if (res.ok) return { ok: true, theme: reply.theme, themeCss: reply.themeCss };
          return failed(reply.error);
        })
        .catch(() => failed());
    const sent = saving ? saving.then(post) : post();
    saving = sent;
    sent.then(() => {
      if (saving === sent) saving = null;
    });
    return sent;
  } catch {
    return Promise.resolve({ ok: false, error: "Could not save." });
  }
}

const systemDark = () => matchMedia("(prefers-color-scheme: dark)").matches;

// The theme's only half when it has one; otherwise what Mode says.
const onlyHalf = () => (activeThemeInfo && activeThemeInfo.halves.length === 1 ? activeThemeInfo.halves[0] : null);

export const effectiveTheme = () => onlyHalf() || (looks.theme === "system" ? (systemDark() ? "dark" : "light") : looks.theme);

// Whether the theme in use sets its own highlight color.
export const themeFixesHighlight = () => Boolean(activeThemeInfo && activeThemeInfo.fixedHighlight);

// The top bar's text size control: the label says the size, and a button at an end of the range is spent.
function paintTextSize() {
  const at = TEXT_SIZES.indexOf(looks.textSize);
  const label = $("btn-text-size");
  if (!label) return;
  label.textContent = looks.textSize + "%";
  // The accessible name replaces the visible text, so it carries the size too.
  label.setAttribute("aria-label", `Text size ${looks.textSize}%, back to 100%`);
  $("btn-text-smaller").setAttribute("aria-disabled", String(at <= 0));
  $("btn-text-larger").setAttribute("aria-disabled", String(at >= TEXT_SIZES.length - 1));
}

// The stacked Notes panel's height, as a variable the stylesheet reads
// (responsive.css); with none set the panel keeps its automatic height.
export function paintAsideHeight(height = looks.asideHeight) {
  const root = document.documentElement;
  if (height > 0) {
    root.style.setProperty("--aside-h", height + "px");
    root.setAttribute("data-aside-h", "");
  } else {
    root.style.removeProperty("--aside-h");
    root.removeAttribute("data-aside-h");
  }
}

export function applyLooks() {
  const root = document.documentElement;
  // The desktop app's shell wears this page's theme and highlight: the resolved
  // theme and both shade sets, so a theme change restyles it at once. `accent`
  // stays the dark shades for an older shell. `values` is the theme's own
  // colors, fonts and corners for the shell (null under Default), sent once the
  // server has described the theme (boot or the latest /looks answer); before
  // that it is left out, so the shell keeps what it saved. A theme change runs
  // this again through followThemeAnswer().
  tellApp("looks", { accent: ACCENTS[looks.accent].dark, theme: effectiveTheme(), light: ACCENTS[looks.accent].light, dark: ACCENTS[looks.accent].dark, ...(activeThemeInfo ? { values: activeThemeInfo.values ?? null } : {}) });
  // The server's stand-in for the saved accent, which only has to last until
  // this runs. From here on the colors are set below, and a stale rule left
  // switched on would win over "Back to default".
  root.removeAttribute("data-looks-accent");
  // A one-half theme forces its half; otherwise Mode decides.
  const forced = onlyHalf() || (looks.theme === "system" ? null : looks.theme);
  if (!forced) root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", forced);
  // Tell the browser too, so form controls, scrollbars and the date picker
  // follow the choice rather than staying on the system's idea of it.
  root.style.colorScheme = forced || "light dark";
  // Moving art off: the theme's art and sky show their still copies (/theme.css).
  root.classList.toggle("art-still", !looks.movingArt);
  // Before the accent's early return, so a default accent never skips it.
  if (looks.width === DEFAULT_CARD_WIDTH) root.removeAttribute("data-width");
  else root.dataset.width = looks.width;
  if (looks.textSize === DEFAULT_TEXT_SIZE) root.removeAttribute("data-text-size");
  else root.dataset.textSize = String(looks.textSize);
  paintTextSize();
  paintAsideHeight();

  // The default lives in the stylesheet, where it is written once per theme.
  // Clearing the override is how it gets its own values back. A theme with its
  // own highlight carries it in its rules, so the person's pick (kept, untouched)
  // is not painted over them.
  if (looks.accent === DEFAULT_LOOKS.accent || themeFixesHighlight()) {
    for (const name of ACCENT_VARS) root.style.removeProperty(name);
    return;
  }
  const shades = ACCENTS[looks.accent][effectiveTheme()];
  ACCENT_VARS.forEach((name, i) => root.style.setProperty(name, shades[i]));
}

// Resolves { ok: true } once the server has it (or there was nothing new to
// send), or { ok: false, error } when the write did not land.
export function saveLooks(always = []) {
  try {
    localStorage.setItem(LOOKS_KEY, JSON.stringify(looks));
  } catch {}
  const relink = linkedFor !== linkKey();
  const pushed = pushLooks(always).then((result) => {
    // A new theme or accent: the server built its stylesheet; follow it.
    if (relink && result && result.ok && result.themeCss) followThemeAnswer(result);
    return result;
  });
  applyLooks();
  // A width change reflows the card without resizing the column, so the
  // column's observer never hears of it: refit the growing box here.
  hooks.fitGrowBox();
  renderSwatches();
  return pushed;
}

// Told of each swatch's save, for Preferences' Saved mark: set by the dialog's
// screen, since this module never imports one.
let swatchSaved = null;
export function onSwatchSaved(fn) {
  swatchSaved = fn;
}

// Built once, repainted in place. Rebuilding the row on every choice destroyed
// the button that had just been clicked, so focus fell to <body> and a keyboard
// user lost their place in the dialog each time they tried a color.
export function renderSwatches() {
  const box = $("looks-swatches");
  if (!box.children.length) {
    for (const [id, a] of Object.entries(ACCENTS)) {
      const b = el("button", "swatch");
      b.type = "button";
      b.dataset.accent = id;
      b.title = a.name;
      b.setAttribute("aria-label", a.name);
      b.addEventListener("click", () => {
        looks.accent = id;
        const saved = saveLooks();
        if (swatchSaved) swatchSaved(saved);
      });
      box.appendChild(b);
    }
  }
  // A theme with its own highlight grays the row out (still saved, not
  // painted); a theme using the person's marks the colors that read poorly in
  // it, which stay choosable.
  const fixed = themeFixesHighlight();
  const clashing = new Set((!fixed && activeThemeInfo && activeThemeInfo.clashes && activeThemeInfo.clashes[effectiveTheme()]) || []);
  box.classList.toggle("is-fixed", fixed);
  for (const b of box.children) {
    const id = b.dataset.accent;
    const [fill, , , line] = ACCENTS[id][effectiveTheme()];
    b.setAttribute("aria-pressed", String(looks.accent === id));
    b.disabled = fixed;
    b.classList.toggle("is-clash", clashing.has(id));
    b.title = clashing.has(id) ? "Reads poorly in this theme" : ACCENTS[id].name;
    // Fill and ring, so the swatch shows the pair the choice actually sets
    // rather than half of it. The chosen one is still told apart by its
    // double ring, which is drawn in ink and owes nothing to the accent.
    b.style.background = fill;
    b.style.borderColor = line;
  }
  const note = $("looks-accent-note");
  if (fixed) note.textContent = "This theme sets its own highlight color.";
  else if (clashing.has(looks.accent)) note.textContent = `Your highlight, ${ACCENTS[looks.accent].name}, reads poorly in this theme.`;
  else note.textContent = "";
  note.hidden = !note.textContent;
  // Mode has nothing to choose while the theme has only one half.
  $("looks-mode").hidden = Boolean(onlyHalf());
  for (const radio of document.querySelectorAll('input[name="looks-theme"]')) {
    radio.checked = radio.value === looks.theme;
  }
  for (const radio of document.querySelectorAll('input[name="looks-width"]')) {
    radio.checked = radio.value === looks.width;
  }
  $("looks-sound").checked = looks.sound;
  // Each cue keeps its own tick while the master switch is off, so turning
  // sound back on returns exactly the set that was chosen.
  $("looks-sound-events").classList.toggle("is-off", !looks.sound);
  for (const box of document.querySelectorAll("input[data-sound]")) {
    box.checked = looks[soundKey(box.dataset.sound)];
    box.disabled = !looks.sound;
  }
  // The pick per pickable cue; a select and a play button lock with the master switch.
  for (const select of document.querySelectorAll("select[data-sound-file]")) {
    select.value = looks[soundFileKey(select.dataset.soundFile)];
    select.disabled = !looks.sound;
  }
  for (const button of document.querySelectorAll("button[data-sound-play]")) button.disabled = !looks.sound;
  $("looks-role").value = looks.role ?? ROLE_NOT_SET;
  $("looks-hide-rating").checked = looks.hideRating;
  $("looks-skip-intro").checked = looks.skipIntro;
  $("looks-auto-suggest").checked = looks.autoSuggest;
  $("looks-moving-art").checked = looks.movingArt;
  $("looks-random-each").checked = looks.randomTheme;
  $("looks-activities").checked = !looks.hideActivities;
  // Like a cue, the game sounds keep their tick while Play sounds is off.
  $("looks-activity-sounds").checked = looks.activitySounds;
  $("looks-activity-sounds").disabled = !looks.sound;
  $("looks-game-music").checked = looks.gameMusic;
  $("looks-game-music").disabled = !looks.sound;
}

// "Back to default": every look returns to its default, but the role is
// marked as asked, the welcome stays seen, the first-launch and meter-tip flags stay, and the Activities' best scores
// and last pick stay (only Reset best scores clears those), and so do the
// played times and the picker's order (nothing clears those). Given `keys` (one
// Preferences tab's, prefsResetScope() in prefs.js), only those change: the
// role is cleared but marked as asked, the rest take their defaults, and
// every other key stays as it is.
export function resetLooks(keys) {
  if (keys) {
    for (const key of keys) looks[key] = key === "role" ? ROLE_NOT_SET : DEFAULT_LOOKS[key];
    return;
  }
  const kept = { lastActivity: looks.lastActivity, activityOrder: looks.activityOrder };
  for (const a of ACTIVITIES) {
    for (const key of bestKeys(a)) kept[key] = looks[key];
    kept[memoKey(a.id)] = looks[memoKey(a.id)];
    kept[playedKey(a.id)] = looks[playedKey(a.id)];
  }
  looks = { ...DEFAULT_LOOKS, ...kept, role: ROLE_NOT_SET, welcomeSeen: looks.welcomeSeen, whatsNewSeen: looks.whatsNewSeen, skillLaunched: looks.skillLaunched, meterTipSeen: looks.meterTipSeen };
}
