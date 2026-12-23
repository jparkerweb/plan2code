// Plan2Code Web Console - picture tiles, one per row, for a choice card whose options carry
// `preview` (a Themes skill draft, or "current" for the saved theme), and the
// page following the picked one with no send. Not a screen: the card builder,
// the render loop and the theme picker all use it.

import { el } from "./render.js";
import { previewWanted } from "./answers.js";
import { page, redraw, saveNow } from "./state.js";
import { byId, finish, isOpen } from "./selectors.js";
import { adoptThemeInfo, looks, reloadLooks, followThemeAnswer } from "./looks.js";
import { themeFace } from "./theme-cards.js";

// What /draft-previews answered, per card and its names: { id, entries }, the
// entries null while loading.
const fetched = new Map();
// The card and preview the page is on ({ id, name }). A pick the person left
// behind by choosing a theme elsewhere is page.local.mutedPreview ("id:name").
let showing = null;

export const hasPreviews = (item) => item.kind === "choice" && (item.options || []).some((o) => o.preview);

const namesOf = (item) => [...new Set(["current", ...item.options.map((o) => o.preview).filter(Boolean)])];

function entriesFor(item) {
  const names = namesOf(item).join(",");
  const key = `${item.id}:${names}:${looks.themeId}:${looks.accent}`;
  if (!fetched.has(key)) {
    const stored = { id: item.id, entries: null };
    fetched.set(key, stored);
    fetch(`draft-previews?names=${encodeURIComponent(names)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((body) => {
        stored.entries = body.entries || {};
        redraw();
      })
      // The rows still work as a plain choice; a later render asks again.
      .catch(() => {
        fetched.delete(key);
      });
  }
  return fetched.get(key)?.entries;
}

// The person's own Mode, never the half a previewed theme forces.
const ownMode = () => (looks.theme === "system" ? (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light") : looks.theme);

const pictureOf = (entry) => {
  const face = entry ? themeFace({ name: entry.name, card: entry.card }, ownMode()) : null;
  const picture = face || el("span", "theme-card-face draft-tile-blank");
  picture.setAttribute("aria-hidden", "true");
  return picture;
};

// The saved theme, Mode or highlight changed: repaint the tiles in place,
// without rebuilding a card someone may be typing in.
export function repaintTiles() {
  for (const li of document.querySelectorAll(".draft-tile")) {
    const item = byId(li.dataset.item);
    const entry = item && (entriesFor(item) || {})[li.dataset.preview];
    // While new entries load, the old picture stays.
    if (entry) li.querySelector(".theme-card-face").replaceWith(pictureOf(entry));
  }
}

// One option as a tile: the theme's picture beside its radio and words, above
// them when the card is narrow.
export function draftTile(item, o, radio, words) {
  const li = el("li", "option draft-tile");
  // The label is the whole tile, so a click anywhere on it picks.
  const label = el("label", "draft-tile-label");
  li.dataset.item = item.id;
  li.dataset.preview = o.preview;
  const picture = pictureOf((entriesFor(item) || {})[o.preview]);
  const row = el("span", "draft-tile-row");
  row.append(radio, words);
  label.append(picture, row);
  li.appendChild(label);
  // A click, not only a change: it brings back a preview the person dropped.
  radio.addEventListener("click", () => {
    if (page.local.mutedPreview) {
      delete page.local.mutedPreview;
      saveNow();
    }
    // Only the tile already picked: it fires no change, and a click on it
    // brings its draft back. A render now, for another tile, would replace this
    // radio before its change fired and lose the click.
    const staged = page.local.staged[item.id];
    if (!staged || staged.k !== o.k) return;
    showing = null;
    redraw();
  });
  return li;
}

function follow(entry) {
  adoptThemeInfo(entry.theme);
  followThemeAnswer(entry);
}

// Back to whatever the server serves: the saved theme.
function revert(current) {
  showing = null;
  reloadLooks().then((read) => {
    // A tile picked while this was on its way wins.
    if (showing) follow(showing.entry);
    else if (!read && current) follow(current);
  });
}

// Run after each render, a staged answer and a theme change. `flightOf` gives
// the send still on its way for a card.
export function followPreview(flightOf) {
  const items = (page.S && page.S.items) || [];
  // A card that closed or left the page takes its stored entries with it.
  const openIds = new Set(items.filter(isOpen).map((i) => i.id));
  for (const [key, stored] of fetched) if (!openIds.has(stored.id)) fetched.delete(key);
  const answerOf = (item) => {
    const flight = flightOf(item);
    return flight ? flight.value : page.local.staged[item.id];
  };
  const want = previewWanted(items, { answerOf, finished: Boolean(finish()), muted: page.local.mutedPreview });
  const entries = want ? entriesFor(items.find((i) => i.id === want.id)) : null;
  const entry = entries && entries[want.name];
  if (!want || (entries && !entry)) {
    if (showing) revert(showing.current);
    return;
  }
  if (!entry) return;
  // The same sheet already up, under the same saved settings: nothing to do but
  // keep the way back current. A changed setting has put the saved theme back on
  // the page, so the draft goes up again.
  const under = `${looks.themeId}:${looks.accent}`;
  const same = showing && showing.id === want.id && showing.under === under && showing.entry.themeCss === entry.themeCss;
  showing = { id: want.id, name: want.name, under, entry, current: entries.current };
  // After this render, never inside it.
  if (!same) setTimeout(() => follow(entry), 0);
}

// The person picked a theme elsewhere (the picker, Use Default): leave the
// preview at once, and do not put the same pick back.
export function dropPreview() {
  if (!showing) return;
  page.local.mutedPreview = `${showing.id}:${showing.name}`;
  saveNow();
  const current = showing.current;
  showing = null;
  if (current) follow(current);
}
