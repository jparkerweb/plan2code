// Plan2Code Web Console - what is on a canvas board: text cards, notes, web links, pictures and regions, the plain placeholder for every other kind, the selected item's controls, and editing in place.
//
// One page element per item, kept and updated in place, so a redraw touches
// only what changed and a card being typed in is left alone. What a card holds
// is drawn the first time it comes near the view. Regions lie at the back, then
// the arrows (canvas/arrows.js), then the cards. Every change goes through
// send() in canvas/ops.js. One board is on screen at a time.
//
// Only defines: mountCards() and drawBoard() are what touch the page.

import { arrowItems, arrowOf, drawArrows, dressArrow, fillArrow, followArrows, mountArrows, sweepArrows } from "./arrows.js";
import { DEFAULT_SIZE, fileKind, linkedBoard } from "./board-core.js";
import { boardBody, factsOf, fileBody, keepScroll, linkNow, onFiles, onlyHere, openBoardLink, openFilePicture, openReader, scrollOf } from "./file-cards.js";
import { boxOf } from "./layer.js";
import { send, tellLine, toggleTick } from "./ops.js";
import { touchedSince } from "./record.js";
import { isPicture, openPicture, pictureBody } from "./pictures.js";
import { endPages, endPage, enterPage, isRunning, keepPage, mountPages, pageBody, redrawPage } from "./page-cards.js";
import { LAYOUT_NAMES, regionBody } from "./regions.js";
import { cachedBoard, onBoards, outcome } from "./store.js";
import { isSelected, keepOnly, onChange, overlaps, select, selected } from "./selection.js";
import { heldWords, hold, isHeld, isNews, isOvertaken, letGo, letGoOlder, loadHeld } from "./unsaved.js";
import { postJson } from "../net.js";
import { copyText, el, icon, md } from "../render.js";

const SAVE_PAUSE_MS = 1000; // after the last keystroke
const SAVE_LONGEST_MS = 5000; // while the typing goes on without a pause
const TRY_MS = 2000; // between tries for words held for a board
const KEEPALIVE_MAX = 60 * 1024; // browsers allow 64 KB
const AGAIN = ["locked", "stale"]; // refusals that pass
const SETTLE_MS = 100; // of quiet after a pan or a zoom
const KEEP_SCREENS = 1; // how far outside the view a card stays drawn
const COLORS = ["Red", "Orange", "Yellow", "Green", "Cyan", "Purple"]; // JSON Canvas's "1" to "6"
const EDGE = 8; // between the controls and the edge of the board area
const LINK_GAP = 14; // from a card to the handle beside it
const LABEL_MAX = 80; // characters in a region's or an arrow's label
const BAR_ROOM = 44; // the controls' height and the gap under them

let layer = null;
let viewport = null;
let under = null; // the regions
let cards = null; // everything else, over the arrows
let bar = null;
let handle = null;
let link = null; // the handle an arrow is drawn from

let board = null; // the board on screen, as last drawn
let canEdit = false;
let waiting = ""; // why it cannot be changed now, as the tip of every control that waits
const items = new Map(); // "<id> <nth of that id>" -> { id, el, node, face, box, at, filled, shown }
const moved = new Set(); // ids drawn somewhere else since the arrows were last worked out
let aimed = null; // the item a drag would land on or in
let outlined = new Set(); // what Show me points at
let topRoom = 0; // how much of the board's top the notices cover
let motion = null; // the timer that ends a pan or a zoom
// What is being typed: { id, boardId, el, kind, opened, sent, saved, known, value(), caret(), put(), destroy(), timer }.
// `opened` is what the box said before anything was typed.
// `known` holds what the card said when it was opened and what was sent since: any other text is somebody else's.
let edit = null;
const saving = new Set(); // the edits with a save on its way
let trying = null; // the timer of tryHeld()
let left = []; // what lastWords() held, in case the page comes back as it was

const cardOf = (id) => items.get(`${id} 1`);
const itemOf = (id) => cardOf(id) ?? arrowOf(id);
const nodeOf = (id) => itemOf(id)?.node;

/** The board on screen, and whether the person may change it. */
export const shownBoard = () => board;
export const editable = () => Boolean(board) && canEdit;

/** "text", "link", "image", "board", "region", "arrow", or "other" for one drawn as a placeholder; null when it is not on the board. */
export const kindOf = (id) => itemOf(id)?.kind ?? null;

/** Called once: `on` is the layer, `area` the board area around it, `over` what lies over the cards and does not zoom. */
export function mountCards(on, area, over) {
  layer = on;
  viewport = area;
  bar = el("div", "cv-picks");
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", "Selected items");
  handle = el("div", "cv-handle");
  handle.title = "Drag to resize";
  link = el("div", "cv-connect");
  link.title = "Drag to another item to join them with an arrow";
  bar.hidden = handle.hidden = link.hidden = true;
  over.append(bar, handle, link);
  const arrows = el("div", "cv-under is-arrows");
  under = el("div", "cv-under");
  cards = el("div", "cv-under");
  layer.el.append(under, arrows, cards);
  mountArrows(arrows, (id) => cardOf(id)?.box ?? null);
  layer.onView(() => {
    placeControls();
    clearTimeout(motion);
    motion = setTimeout(() => {
      motion = null;
      sweep();
    }, SETTLE_MS);
  });
  onChange(() => {
    for (const item of items.values()) item.el.classList.toggle("is-selected", isSelected(item.id));
    for (const item of arrowItems()) dress(item);
    drawControls();
  });
  mountPages(viewport, (id) => {
    const item = cardOf(id);
    if (!item) return;
    item.filled = false;
    if (!motion) sweep();
  });
  // A link card says what the list says of its board, so it is filled again when that changes.
  onBoards(() => {
    for (const item of items.values()) {
      if (item.kind === "board" && item.linked !== JSON.stringify(linkNow(item.node, board.id))) item.filled = false;
    }
    if (!motion) sweep();
  });
  // Only the cards of the paths that changed are filled again.
  onFiles((changed) => {
    for (const item of items.values()) {
      if (item.node.type === "file" && changed.includes(item.node.file)) item.filled = false;
    }
    if (!motion) sweep(); // the end of a pan or a zoom sweeps by itself
  });
  loadHeld();
  if (heldWords().length) trying = setTimeout(tryHeld, TRY_MS);
  document.addEventListener("visibilitychange", () => document.hidden && edit?.kind === "text" && save(edit));
  addEventListener("pagehide", lastWords);
  addEventListener("pageshow", (e) => {
    if (e.persisted) left.forEach(letGo); // the edit is still open
    left = [];
  });
}

/* --------------------------------------------------------------- drawing */

function kindFor(node, refused, boardId) {
  if (refused) return "other";
  if (linkedBoard(node)) return "board";
  if (node.type === "text" || node.type === "link") return node.type;
  if (node.type === "group") return "region";
  if (node.type !== "file") return "other";
  return isPicture(node, boardId) ? "image" : fileKind(node.file, boardId);
}

const NOUN = { text: "card", link: "card", region: "region", arrow: "arrow" };

// The item being typed in was deleted elsewhere: what a card said is on no
// board now, and neither is a new label.
function takenAway() {
  const { kind, saved } = edit;
  const typed = edit.value();
  edit.sent = null; // told here, not again by a save on its way
  closeEditor({ save: false });
  const gone = `The ${NOUN[kind]} you were typing in was deleted.`;
  if (typed && (kind === "text" || kind === "link" || typed !== saved)) keepWords(`${gone} What it said is kept here:`, typed);
  else tellLine(gone);
}

// A task box on a board that waits is still there to read.
function dressTick(box) {
  box.title = waiting;
  if (waiting) box.setAttribute("aria-disabled", "true");
  else box.removeAttribute("aria-disabled");
}

/**
 * Draws `next`, or nothing for null. Items keep their elements, in the board's
 * order: a later one is on top. `why` says why the board cannot be changed now,
 * and is "" when it can.
 */
export function drawBoard(next, { refused = [], why = "" } = {}) {
  if (next === board && why === waiting) return;
  if (next?.id !== board?.id) {
    closeEditor();
    endPages();
    drawArrows([], {});
    moved.clear();
    for (const item of items.values()) item.el.remove();
    items.clear();
    outlined = new Set();
    clearTimeout(motion); // a board just opened is drawn at once
    motion = null;
  }
  board = next;
  canEdit = !why;
  if (why !== waiting) {
    waiting = why;
    layer.el.querySelectorAll(".cv-tick").forEach(dressTick);
  }
  const counts = new Map();
  const order = [];
  for (const node of next?.nodes ?? []) {
    counts.set(node.id, (counts.get(node.id) ?? 0) + 1);
    order.push([`${node.id} ${counts.get(node.id)}`, node]);
  }
  const there = new Map(order);
  for (const [key, item] of items) {
    // One that became a region, or stopped being one, is made anew where it belongs.
    if (there.has(key) && (there.get(key).type === "group") === (item.kind === "region")) continue;
    if (edit?.el === item.el) takenAway();
    if (isRunning(item)) endPage(item.id);
    item.el.remove();
    items.delete(key);
    moved.add(item.id);
  }
  if (edit?.kind === "arrow" && !next.edges.some((e) => e.id === edit.id)) takenAway();
  const after = new Map([under, cards].map((host) => [host, host.firstChild]));
  for (const [key, node] of order) {
    const item = items.get(key) ?? newItem(key, node);
    // Keeping a board changes the mark on its file cards, and nothing in the node.
    const face = JSON.stringify([{ ...node, x: 0, y: 0, width: 0, height: 0 }, refused.includes(node.id), node.type === "file" && Boolean(cachedBoard(next.id)?.kept)]);
    item.node = node;
    if (item.face !== face) {
      item.face = face;
      item.filled = false;
      item.refused = refused.includes(node.id);
      item.kind = kindFor(node, item.refused, next.id);
      if (isRunning(item)) keepPage(item);
      dress(item);
    }
    place(item);
    // An element already in its place is not moved: moving one drops its focus.
    const host = item.kind === "region" ? under : cards;
    after.set(host, putBefore(host, item, after.get(host)));
  }
  if (next) drawArrows(next.edges, { dress, fill });
  follow();
  if (edit) meetChange();
  if (next) keepOnly([...next.nodes, ...next.edges].map((n) => n.id));
  if (!motion) sweep();
  drawControls();
}

// Puts an item's element before `next`, and returns what now comes after it. A
// running page's element is never moved, since its frame would load again: what
// stands before it and belongs after it goes behind it instead.
function putBefore(host, item, next) {
  if (item.el === next) return next.nextSibling;
  if (!isRunning(item)) {
    host.insertBefore(item.el, next);
    return next;
  }
  if (!next || !(next.compareDocumentPosition(item.el) & Node.DOCUMENT_POSITION_FOLLOWING)) return next;
  const stays = new Set([...items.values()].filter(isRunning).map((i) => i.el));
  for (let one = next; one !== item.el; ) {
    const then = one.nextSibling;
    if (!stays.has(one)) item.el.after(one);
    one = then;
  }
  return item.el.nextSibling;
}

function newItem(key, node) {
  const item = { id: node.id, el: el("div", "cv-card"), node, face: "", at: "", filled: false, shown: false };
  item.el.dataset.id = node.id;
  item.el.style.display = "none";
  items.set(key, item);
  return item;
}

function place(item, dx = 0, dy = 0, size = null) {
  const box = boxOf(item.node);
  item.box = { ...box, ...size, x: box.x + dx, y: box.y + dy }; // where it is drawn, also during a drag
  const { x, y, width, height } = item.box;
  const at = `${x} ${y} ${width} ${height}`;
  if (item.at === at) return;
  item.at = at;
  moved.add(item.id);
  const { style } = item.el;
  style.transform = `translate(${x}px, ${y}px)`;
  style.width = `${width}px`;
  style.height = `${height}px`;
}

// The arrows go along with what they join.
function follow() {
  followArrows(moved);
  moved.clear();
}

// A color of another tool's own is used as it is, with text that reads on it.
function isDark(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return r * 0.299 + g * 0.587 + b * 0.114 < 140;
}

// An item's classes, from what it is and whether it is selected or typed in.
function dress(item) {
  const { node, kind } = item;
  if (kind === "arrow") return dressArrow(item, { selected: isSelected(item.id), outlined: outlined.has(item.id), typing: edit?.el === item.el });
  const color = typeof node.color === "string" ? node.color : "";
  const own = /^#[0-9a-f]{6}$/i.test(color);
  item.el.className = [
    kind === "region" ? "cv-region" : "cv-card",
    kind === "text" && node.p2cLook === "note" && "is-note",
    kind === "link" && "is-link",
    kind === "board" && "is-link is-board",
    kind === "image" && "is-picture",
    (kind === "doc" || kind === "page") && `is-${kind}`,
    kind === "other" && "is-placeholder",
    /^[1-6]$/.test(color) && `is-c${color}`,
    own && (isDark(color) ? "is-own on-dark" : "is-own on-light"),
    isSelected(item.id) && "is-selected",
    outlined.has(item.id) && "is-outlined",
    aimed === item.id && "is-target",
    edit?.el === item.el && "is-editing",
  ].filter(Boolean).join(" ");
  item.el.style.setProperty("--cv-tint", own ? color : "");
}

// What is far from the view is not drawn, and what comes near for the first
// time gets its content. Never while the view is moving.
function sweep() {
  if (!board || !layer.size().width) return;
  const near = layer.seen(KEEP_SCREENS);
  for (const item of items.values()) {
    const show = edit?.el === item.el || overlaps(item.box, near);
    if (show && !item.filled) fill(item);
    if (show === item.shown) continue;
    item.shown = show;
    item.el.style.display = show ? "" : "none";
  }
  sweepArrows((box) => overlaps(box, near));
}

// The keyboard goes back to the card a reader or a picture was opened from.
const backTo = (id) => () => {
  if (!board || !itemOf(id)) return;
  select([id]);
  viewport.focus({ preventScroll: true });
};
const projectFileBody = (item) => fileBody(item, backTo(item.id));
const imageBody = (item) => (isPicture(item.node, board.id) ? pictureBody(item, board.id) : projectFileBody(item));
const linkBoardBody = (item) => {
  item.linked = JSON.stringify(linkNow(item.node, board.id));
  return boardBody(item.node, board.id);
};
const FILL = { text: textBody, link: linkBody, board: linkBoardBody, image: imageBody, doc: projectFileBody, page: (item) => pageBody(item, board.id), region: regionBody, other: placeholderBody };

function fill(item) {
  if (edit?.el === item.el) return; // filled again when it closes
  if (item.kind === "arrow") return fillArrow(item);
  item.filled = true;
  if (isRunning(item)) {
    redrawPage(item.id);
    return markHere(item);
  }
  // A doc scrolls under its head, every other card as a whole.
  const scroller = () => item.el.querySelector(".cv-scroll") ?? item.el.firstChild;
  const top = scroller() ? scrollOf(scroller()) : 0;
  const tick = [...item.el.querySelectorAll(".cv-tick")].indexOf(document.activeElement);
  item.el.replaceChildren(FILL[item.kind](item));
  markHere(item);
  if (top) keepScroll(scroller(), top);
  if (tick >= 0) item.el.querySelectorAll(".cv-tick")[tick]?.focus({ preventScroll: true });
}

// The mark of a kept board's file that git ignores.
function markHere({ el: card, node }) {
  card.querySelector(":scope > .cv-onlyhere")?.remove();
  if (node.type === "file" && cachedBoard(board.id)?.kept && onlyHere(node.file)) card.append(el("span", "cv-onlyhere", "only on this machine"));
}

function textBody({ id, node }) {
  const body = md(typeof node.text === "string" ? node.text : "", "cv-card-body md");
  // The spec's own marks ([/], [!], [?]) are drawn like task boxes and are not ones to tick.
  body.querySelectorAll(".md-task:not(.is-doing, .is-blocked, .is-assumed)").forEach((box, n) => {
    const flip = () => editable() && send(board.id, [{ op: "edit", id, text: toggleTick(nodeOf(id).text, n) }]);
    box.classList.add("cv-tick");
    dressTick(box);
    box.tabIndex = 0;
    box.setAttribute("role", "checkbox");
    box.setAttribute("aria-checked", String(box.classList.contains("is-done")));
    box.addEventListener("click", flip);
    box.addEventListener("keydown", (e) => {
      if (e.key !== " " && e.key !== "Enter") return;
      e.preventDefault();
      flip();
    });
  });
  return body;
}

function hostOf(url) {
  try {
    return new URL(url).hostname || url;
  } catch {
    return url;
  }
}

function linkBody({ node }) {
  const url = String(node.url ?? "");
  const body = el("div", "cv-card-body cv-link");
  const words = el("div", "cv-link-words");
  words.append(el("b", "cv-link-host", hostOf(url)), el("span", "cv-link-url", url));
  const go = el("button", "btn xs", "Open");
  go.type = "button";
  go.title = "Open in your browser";
  go.addEventListener("click", async () => {
    const { status, body: answer } = await postJson("open-link", { url });
    if (status !== 200 || answer.ok === false) tellLine(answer.reason || "That link could not be opened.");
  });
  body.append(words, go);
  return body;
}

function placeholderBody({ node, refused }) {
  const body = el("div", "cv-card-body cv-other");
  body.append(el("b", "cv-other-type", String(node.type ?? "unknown")));
  if (node.type === "file") body.append(el("span", "cv-other-path", String(node.file ?? "")));
  body.append(el("span", "cv-other-line", refused ? "This path was refused." : "This kind of card is not shown yet."));
  return body;
}

/* ------------------------------------------------- the selection's controls */

/** Shows items `dx`, `dy` from where they are, during a drag. */
export function nudge(ids, dx, dy) {
  for (const id of ids) if (cardOf(id)) place(cardOf(id), dx, dy);
  follow();
  if (!handle.hidden) placeControls(); // the corner goes along
}

/** Shows an item at another size, during a drag of its corner. */
export function stretch(id, size) {
  const item = cardOf(id);
  if (!item) return;
  place(item, 0, 0, size);
  follow();
  putHandles(item.box);
}

/** Outlines the item a drag would land on or in; none for null. */
export function aim(id) {
  if (id === aimed) return;
  const was = aimed;
  aimed = id;
  for (const one of [was, id]) cardOf(one)?.el.classList.toggle("is-target", one === aimed);
}

/** Outlines the items Show me points at, in place of the ones before. */
export function outline(ids) {
  const was = outlined;
  outlined = new Set(ids);
  for (const id of new Set([...was, ...outlined])) if (itemOf(id)) dress(itemOf(id));
}
export const outlining = () => outlined.size > 0;

/** Puts everything back where the board has it, and the controls with it. */
export function unnudge() {
  for (const item of items.values()) place(item);
  follow();
  placeControls();
}

/** Keeps the controls below what covers the top `height` pixels of the board. */
export function keepBelow(height) {
  topRoom = height;
  placeControls();
}

/** Hides the controls while a drag is under way. */
export function hideControls(on) {
  bar.classList.toggle("is-away", on);
}

function drawControls() {
  const picks = selected().map(itemOf).filter((i) => i?.box); // an arrow with no room to be drawn has none
  const drawn = picks.filter((i) => i.kind !== "other");
  const one = picks.length === 1 ? picks[0] : null;
  bar.hidden = !board || !picks.length;
  handle.hidden = !canEdit || !one || one.kind === "other" || one.kind === "arrow";
  link.hidden = handle.hidden || one.kind === "region";
  if (bar.hidden) return;
  const color = drawn.every((i) => (i.node.color ?? "") === (drawn[0].node.color ?? "")) ? (drawn[0]?.node.color ?? "") : null;
  const look = one?.kind === "text" ? (one.node.p2cLook === "note" ? "note" : "card") : null;
  const layout = one?.kind === "region" ? (one.node.p2cLayout ?? "free") : null;
  const from = JSON.stringify([picks.map((i) => i.id), drawn.length, color, look, layout, waiting]);
  if (bar.dataset.from !== from) {
    bar.dataset.from = from;
    const had = bar.contains(document.activeElement) ? document.activeElement.dataset.act : null;
    bar.replaceChildren(...(drawn.length ? swatches(drawn, color) : []), ...(look ? looks(one, look) : []), ...(layout ? layouts(one, layout) : []), removeButton(picks));
    if (had) (bar.querySelector(`[data-act="${had}"]`) ?? viewport).focus({ preventScroll: true });
    // It has no width while it is hidden, and placeControls() hides it again where it should be.
    const away = bar.classList.contains("is-away");
    bar.classList.remove("is-out", "is-away");
    bar.dataset.width = bar.offsetWidth;
    bar.classList.toggle("is-away", away);
  }
  placeControls();
}

function control(className, act, label, press) {
  const b = el("button", className);
  b.type = "button";
  b.dataset.act = act;
  b.title = waiting || label;
  b.setAttribute("aria-label", label);
  if (waiting) b.setAttribute("aria-disabled", "true");
  else b.addEventListener("click", press);
  return b;
}

function swatches(drawn, color) {
  return ["", ...COLORS].map((name, i) => {
    const value = i ? String(i) : "";
    const b = control(`cv-swatch ${i ? `is-c${i}` : "is-none"}`, `color-${i}`, name || "No color", () =>
      send(board.id, drawn.map((item) => ({ op: "edit", id: item.id, color: value })))
    );
    b.setAttribute("aria-pressed", String(color === value));
    return b;
  });
}

function looks({ id }, look) {
  return choices([["card", "Card"], ["note", "Note"]], look, (to) => {
    const { width, height } = boxOf(nodeOf(id));
    const [was, next] = to === "note" ? [DEFAULT_SIZE.text, DEFAULT_SIZE.note] : [DEFAULT_SIZE.note, DEFAULT_SIZE.text];
    const ops = [{ op: "edit", id, look: to }];
    if (width === was.width && height === was.height) ops.push({ op: "resize", id, ...next });
    send(board.id, ops);
  });
}

const layouts = ({ id }, layout) => choices(LAYOUT_NAMES, layout, (to) => send(board.id, [{ op: "edit", id, layout: to }]));

// One button per [value, name], the one in force pressed.
function choices(names, now, pick) {
  return names.map(([to, name]) => {
    const b = control("cv-look", `look-${to}`, name, () => to !== now && pick(to));
    b.textContent = name;
    b.setAttribute("aria-pressed", String(to === now));
    return b;
  });
}

function removeButton(picks) {
  const b = control("cv-remove", "delete", "Delete", () => deleteItems(picks.map((i) => i.id)));
  b.append(icon("close"));
  return b;
}

export function deleteItems(ids) {
  if (!editable() || !ids.length) return;
  if (ids.includes(edit?.id)) closeEditor({ save: false }); // the person's own delete, so nothing is kept
  // Arrows first: an item takes the ones joined to it along.
  const arrows = ids.filter((id) => kindOf(id) === "arrow");
  send(board.id, [...arrows, ...ids.filter((id) => !arrows.includes(id))].map((id) => ({ op: "delete", id })));
  viewport.focus({ preventScroll: true });
}

// The controls keep their size at every zoom: they lie over the layer, above
// the selection, or at the top edge when there is no room above it.
function placeControls() {
  if (!bar || bar.hidden) return;
  const boxes = selected().map((id) => itemOf(id)?.box).filter(Boolean);
  const left = Math.min(...boxes.map((b) => b.x));
  const top = Math.min(...boxes.map((b) => b.y));
  const right = Math.max(...boxes.map((b) => b.x + b.width));
  const bottom = Math.max(...boxes.map((b) => b.y + b.height));
  const whole = { x: left, y: top, width: right - left, height: bottom - top };
  const inView = overlaps(whole, layer.seen());
  for (const node of [bar, handle, link]) node.classList.toggle("is-out", !inView);
  if (!inView) return;
  const { x, y, z } = layer.view();
  const barX = Math.max(EDGE, Math.min(left * z + x, layer.size().width - Number(bar.dataset.width) - EDGE));
  bar.style.transform = `translate(${barX}px, ${Math.max(topRoom + EDGE, top * z + y - BAR_ROOM)}px)`;
  putHandles(whole);
}

// The corner to drag, and the handle an arrow starts from beside the right edge.
function putHandles(box) {
  const { x, y, z } = layer.view();
  const right = (box.x + box.width) * z + x;
  handle.style.transform = `translate(${right}px, ${(box.y + box.height) * z + y}px)`;
  link.style.transform = `translate(${right + LINK_GAP}px, ${(box.y + box.height / 2) * z + y}px)`;
}

/* --------------------------------------------------------------- editing */

/** What is being edited: its id, and the text not sent yet (null when all of it is). Null when nothing is. */
export function editing() {
  if (!edit) return null;
  const text = edit.value();
  return { id: edit.id, text: text === edit.sent ? null : text };
}

/** Whether an event happened inside what is being edited. */
export const inEditor = (e) => Boolean(edit) && e.composedPath().includes(edit.el);

/** Opens an item the way a double-click does: a text card's editor, a one-line box for an address or a label, or a picture full screen. */
export function openItem(id) {
  const kind = kindOf(id);
  if (kind === "text") return openEditor(id);
  const node = nodeOf(id);
  const toBoard = () => viewport.focus({ preventScroll: true });
  if (kind === "image" && isPicture(node, board.id)) openPicture(cardOf(id), board.id, toBoard);
  else if (kind === "image") openFilePicture(cardOf(id), toBoard);
  else if (kind === "doc") !factsOf(node.file)?.missing && openReader(node.file, backTo(id));
  else if (kind === "page") enterPage(id);
  else if (kind === "board") openBoardLink(node, board.id);
  else if (kind in FIELD) openLine(id, kind);
}

/** Opens an item as openItem() does, moving the view to it first when it is out of sight. */
export function revealItem(id) {
  const item = itemOf(id);
  if (!item?.box) return;
  if (!overlaps(item.box, layer.seen(0, topRoom))) layer.reveal(item.box, topRoom);
  openItem(id);
}

// What is typed in each kind of item, and what an item holds of it on the board.
const FIELD = { text: "text", link: "url", region: "label", arrow: "label" };
const rawOf = ({ node, kind }) => String(node[FIELD[kind]] ?? "");

// The card being typed in may have been changed by somebody else. Their text is
// taken when nothing here is unsaved. Otherwise theirs stays on the board, and
// what was typed is shown beside it to copy: saving it would undo theirs.
function meetChange() {
  const mine = edit;
  const item = itemOf(mine.id);
  if (!item || board.id !== mine.boardId) return;
  const now = rawOf(item);
  if (item.kind === mine.kind && mine.known.includes(now)) return;
  const typed = mine.value();
  if (typed === null || typed === mine.saved || typed === now) {
    if (item.kind !== mine.kind) {
      closeEditor({ save: false });
      return deselect(mine.id);
    }
    mine.known = [now];
    if (typed !== null && typed !== now) mine.put(now);
    mine.opened = mine.sent = mine.saved = mine.value();
    return;
  }
  mine.sent = null; // told here, not again by a save on its way
  closeEditor({ save: false });
  deselect(mine.id);
  keepWords(changedLine(mine.kind), typed);
}
const changedLine = (kind) => `The ${NOUN[kind]} you were typing in was changed somewhere else. What you had typed is kept here:`;

// A card whose editor closed on the person: the next key, meant for the text, must not move or delete it.
const deselect = (id) => select(selected().filter((one) => one !== id));

// Shows words that are on no board, to copy, under a line that says why.
function keepWords(why, text) {
  const box = el("div", "cv-kept");
  box.setAttribute("role", "alert");
  const words = el("textarea", "cv-kept-text");
  words.readOnly = true;
  words.value = text;
  words.setAttribute("aria-label", "What you typed");
  const row = el("div", "cv-kept-row");
  const shut = el("button", "btn sm", "Dismiss");
  shut.type = "button";
  shut.addEventListener("click", () => {
    box.remove();
    if (canvasOpen()) viewport.focus({ preventScroll: true });
  });
  const copy = el("button", "btn sm", "Copy");
  copy.type = "button";
  copy.addEventListener("click", () => copyText(text, copy, "Copy", () => words.select()));
  row.append(copy, shut);
  box.append(el("p", "cv-kept-line", why), words, row);
  (canvasOpen() ? bar.parentNode : document.body).append(box);
}

const canvasOpen = () => viewport.closest("dialog").open;

/** Takes the boxes of kept words along as the canvas opens or closes, so they are always in sight. */
export function moveKept() {
  (canvasOpen() ? bar.parentNode : document.body).append(...document.querySelectorAll(".cv-kept"));
}

// Starts an edit in `id`'s element, whose content `host` takes the place of.
function begin(id, kind, host) {
  closeEditor();
  const item = itemOf(id);
  // Opened on words whose save is still on its way: if that is refused, the card
  // says again what it said before them.
  const before = [...saving].filter((m) => m.boardId === board.id && m.id === id).flatMap((m) => m.known);
  edit = { id, boardId: board.id, el: item.el, kind, opened: null, sent: null, saved: null, known: [...before, rawOf(item)], value: () => null, caret: () => undefined, put() {}, destroy() {}, timer: null, unsavedAt: null, begun: Date.now() };
  item.filled = false;
  item.shown = true;
  item.el.style.display = "";
  item.el.replaceChildren(host);
  dress(item);
  select([id]);
  return edit;
}

/** Opens the Markdown editor in a text card, with the caret at `at`, or at the end. `text` are words typed before, put in and saved. */
export async function openEditor(id, { at, text } = {}) {
  if (!editable() || kindOf(id) !== "text" || edit?.id === id) return;
  const host = el("div", "cv-card-edit");
  const mine = begin(id, "text", host);
  if (text !== undefined) {
    // Until the editor is there: whatever closes it meanwhile saves them.
    mine.value = () => text;
    mine.caret = () => at;
  }
  let made;
  try {
    ({ makeCodeMirrorEditor: made } = await import("../notepad-editor.js"));
  } catch {
    if (edit !== mine) return;
    closeEditor({ save: text !== undefined });
    return tellLine("The editor could not be loaded. Try again.");
  }
  if (edit !== mine) return;
  const editor = made(host, {
    label: "Card text",
    onChange() {
      clearTimeout(mine.timer);
      mine.unsavedAt ??= Date.now();
      mine.timer = setTimeout(() => save(mine), Math.min(SAVE_PAUSE_MS, Math.max(0, mine.unsavedAt + SAVE_LONGEST_MS - Date.now())));
    },
  });
  editor.setValue(String(nodeOf(id).text ?? ""));
  // As the editor has it: it reads CRLF as LF, which is no change of the person's.
  mine.opened = mine.sent = mine.saved = editor.getValue();
  mine.value = editor.getValue;
  mine.caret = editor.caret;
  mine.put = editor.setValue;
  mine.destroy = editor.destroy;
  if (text !== undefined) {
    editor.setValue(text);
    save(mine);
  }
  // Before the editor hears it, which would start a new line.
  host.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      e.stopPropagation();
      closeEditor();
    },
    true
  );
  editor.focus(at ?? editor.getValue().length);
}

// The one-line box for a web link's address, or for the label of a region or an
// arrow. `text` are words typed before, put back in with the caret at `at`.
function openLine(id, kind, { at, text } = {}) {
  if (!editable() || edit?.id === id) return;
  const address = kind === "link";
  const host = el("div", address ? "cv-card-body cv-address" : "cv-label-edit");
  const input = el("input", "is-compact");
  input.type = "text";
  input.value = rawOf(itemOf(id));
  if (!address) input.maxLength = LABEL_MAX;
  input.autocomplete = "off";
  input.spellcheck = false;
  input.setAttribute("aria-label", address ? "Web address" : `The ${kind}'s label`);
  const line = el("p", "cv-address-line");
  line.setAttribute("role", "alert");
  host.append(input, line);
  const mine = begin(id, kind, host);
  mine.value = () => input.value.trim();
  mine.opened = mine.sent = mine.saved = mine.value();
  mine.caret = () => input.selectionStart;
  mine.put = (url) => (input.value = url);
  input.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return; // 229: WebKit, on the Enter that picks a word
    e.preventDefault();
    if (save(mine)) closeEditor({ save: false });
    else if (address) line.textContent = ADDRESS_LINE;
  });
  input.focus({ preventScroll: true });
  if (text === undefined) return input.select();
  input.value = text;
  input.setSelectionRange(at, at);
}

const ADDRESS_LINE = "The address must start with http:// or https://.";
const NOT_KEPT = "What you typed could not be saved. It is kept here:";

// Sends what was typed since the last time. False when it was refused at once.
function save(mine) {
  clearTimeout(mine.timer);
  mine.unsavedAt = null;
  const text = mine.value();
  if (text === null || text === mine.sent) return true;
  mine.known.push(text); // before the board is drawn with it
  const done = send(mine.boardId, [{ op: "edit", id: mine.id, [FIELD[mine.kind]]: text }], { quiet: mine.kind === "link", retried: text !== "" });
  if (!done.ok) {
    mine.known.pop();
    return false;
  }
  mine.sent = text;
  saving.add(mine);
  const since = new Date().toISOString();
  done.saved.then((came) => {
    if (mine.sent === text || mine.sent === null) saving.delete(mine);
    if (!came.ok) {
      if (mine.sent !== text) return; // a later save of it tells
      mine.sent = null; // what is still in the box is unsaved again
      // Closed meanwhile: sent again once the board takes it, or shown.
      if (edit !== mine && text) {
        if (AGAIN.includes(came.refused)) holdWords({ boardId: mine.boardId, mine, since, text, closed: true });
        else keepWords(NOT_KEPT, text);
      }
      // The board changed under this save, and has been read again since: once more, without waiting for a key.
      if (edit === mine && mine.kind === "text" && AGAIN.includes(came.refused)) {
        clearTimeout(mine.timer);
        mine.timer = setTimeout(() => save(mine), SAVE_PAUSE_MS);
      }
      return;
    }
    mine.saved = text;
    letGoOlder(mine);
    mine.known = mine.known.slice(Math.max(0, mine.known.indexOf(text))); // an older text is nobody's now
  });
  return true;
}

/** Closes what is being edited, saving what was typed unless told not to. */
export function closeEditor({ save: keep = true } = {}) {
  const was = edit;
  if (!was) return;
  const typing = was.el.matches(":focus-within");
  const saved = !keep || save(was);
  if (!saved && was.kind === "link") tellLine("The address was not changed: it must start with http:// or https://.");
  else if (!saved && was.value()) {
    keepWords(NOT_KEPT, was.value()); // the board is gone, or takes no changes now
    was.sent = null; // told here, not again by a save on its way
  }
  clearTimeout(was.timer);
  edit = null;
  was.destroy();
  const item = [...items.values(), ...arrowItems()].find((i) => i.el === was.el);
  if (item) {
    item.filled = false;
    dress(item);
    fill(item);
  }
  if (typing) viewport.focus({ preventScroll: true });
}

/* ------------------------------------------------- words not on the board yet */

/**
 * Closes what is being typed on board `boardId`, which can take no change since
 * `since` (the agent's lock, or its file gone), and keeps the words and the
 * caret. Returns { id, field, text } when they are more than the board holds.
 */
export function holdTyping(boardId, since) {
  const mine = edit;
  if (mine?.boardId !== boardId) return null;
  const was = { boardId, mine, since, text: mine.value(), at: mine.caret(), closed: false };
  holdWords(was);
  mine.sent = null; // a save on its way that is refused is made good from here
  closeEditor({ save: false });
  return isNews(was) ? { id: mine.id, field: FIELD[mine.kind], text: was.text } : null;
}

function holdWords(was) {
  hold(was);
  trying ??= setTimeout(tryHeld, TRY_MS);
}

/**
 * Goes on with what the lock cut short, once the board on screen has none. A
 * card the agent left alone gets the words, and opens again where the caret
 * was when `reopen` allows it and the person has not picked another card or
 * moved away from it meanwhile. One out of view is let go of too, or the next
 * key would move or delete it unseen. One the agent changed is not written
 * over: the words are shown to copy. `sets` are the board's.
 */
export function resumeTyping(sets, reopen) {
  for (const was of heldWords()) if (was.boardId === board?.id) resume(was, sets, reopen && !was.closed);
}

function resume(was, sets, reopen) {
  const { mine: { id, kind, known }, since, text, at } = was;
  const overtaken = isOvertaken(was);
  if (edit?.id === id || !letGo(was)) return; // typed in again: once that is over
  if (overtaken) return void (text && isNews(was) && keepWords(NOT_KEPT, text));
  const item = itemOf(id)?.kind === kind ? itemOf(id) : null;
  const typed = isNews(was) && text !== (item && rawOf(item).replace(/\r\n?/g, "\n"));
  const keep = (why) => typed && text && keepWords(why, text);
  if (!item) return keep(`The ${NOUN[kind]} you were typing in was deleted. What it said is kept here:`);
  const agents = touchedSince(sets, since, id);
  if (agents || !known.includes(rawOf(item))) {
    deselect(id);
    return keep(agents || !was.closed ? `The agent changed the ${NOUN[kind]} you were typing in. What you had typed is kept here:` : changedLine(kind));
  }
  if (!editable()) return keep(NOT_KEPT);
  const words = { at, text: typed ? text : undefined };
  const inView = item.box && overlaps(item.box, layer.seen(0, topRoom));
  if (reopen && inView && isSelected(id)) return void (kind === "text" ? openEditor(id, words) : openLine(id, kind, words));
  if (!inView && selected().length === 1) deselect(id);
  if (!typed) return;
  const done = send(board.id, [{ op: "edit", id, [FIELD[kind]]: text }], { quiet: true, retried: text !== "" });
  if (!done.ok) return keep(NOT_KEPT);
  const going = { ...was.mine, boardId: was.boardId, sent: text, saved: null };
  saving.add(going); // for lastWords()
  done.saved.then((came) => {
    saving.delete(going);
    if (came.ok) return;
    if (text && AGAIN.includes(came.refused)) holdWords({ ...was, closed: true });
    else keep(NOT_KEPT);
  });
}

// Words held for a board that is not on show, its tab or the whole canvas
// closed, are put on it by the server, which looks at the card itself: there is
// no copy here to compare. Goes on until none are held.
async function tryHeld() {
  for (const was of heldWords()) {
    const { boardId, mine: { id, kind, known }, text } = was;
    if (!isHeld(was)) continue;
    if (boardId === board?.id) {
      if (was.closed && editable()) resume(was, cachedBoard(boardId)?.sets ?? [], false);
      continue;
    }
    if (cachedBoard(boardId)?.lost) continue; // held for its private copy, or for when the file is back
    if (!isNews(was) || isOvertaken(was)) {
      const show = text && isNews(was);
      if (letGo(was) && show) keepWords(NOT_KEPT, text);
      continue;
    }
    const came = outcome(await postJson("board/typed", { id: boardId, card: id, field: FIELD[kind], text, known }));
    if (!isHeld(was) || [...AGAIN, "offline"].includes(came.refused)) continue;
    if (letGo(was) && !came.ok && text) keepWords(came.refused === "changed" ? changedLine(kind) : NOT_KEPT, text);
  }
  trying = heldWords().length ? setTimeout(tryHeld, TRY_MS) : null;
}

/** Shows the words caught on a board that is gone, unless `copy`, a board saved from it, holds them. */
export function lostBoard(boardId, copy) {
  for (const was of heldWords()) {
    if (was.boardId !== boardId || !letGo(was) || !was.text || !isNews(was)) continue;
    const item = copy && [...copy.nodes, ...copy.edges].find((n) => n.id === was.mine.id);
    if (item?.[FIELD[was.mine.kind]] !== was.text) keepWords(NOT_KEPT, was.text);
  }
}

// The page goes away: what is typed and not known to be saved goes out in a
// request that outlives it. A save may be on its way, so this one carries what
// the card may say by now in place of a fingerprint. It is held as well, for a
// board that is locked or a request that never arrives.
function lastWords() {
  for (const mine of new Set(edit ? [...saving, edit] : saving)) {
    const text = mine === edit ? mine.value() : mine.sent;
    if (text === null || (text === mine.saved && (mine.sent === null || mine.sent === mine.saved))) continue;
    if (mine.kind === "link" && !/^https?:\/\//i.test(text)) continue; // half an address, as Escape drops it
    const was = { boardId: mine.boardId, mine, since: new Date().toISOString(), text, closed: true };
    hold(was);
    left.push(was);
    const body = JSON.stringify({ id: mine.boardId, card: mine.id, field: FIELD[mine.kind], text, known: mine.known });
    const keepalive = new Blob([body]).size < KEEPALIVE_MAX;
    fetch("board/typed", { method: "POST", keepalive, headers: { "content-type": "application/json" }, body }).catch(() => {});
  }
}
