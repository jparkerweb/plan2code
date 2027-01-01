// Plan2Code Web Console - a board's project files: the doc and picture cards, what every file card shares, the reader, and the search that adds one.
// The board link card and the search over boards that adds one are here too.
//
// A card holds only a path. The server says what is there now: watchFiles() asks
// GET /board/files for the open board every few seconds while the canvas is open
// and the window is visible, one request for the whole board, and onFiles() tells
// which paths changed. Nothing is ever written back. An HTML page's card is
// canvas/page-cards.js's.
//
// Only defines: the listeners and dialogs are made when first needed.

import { DEFAULT_SIZE, fileKind, linkedBoard } from "./board-core.js";
import { linkChoices, linkView } from "./board-list.js";
import { showBoardTab } from "./context.js";
import { isPicture } from "./pictures.js";
import { boardList, cachedBoard, getJson, listIsStale, outcome } from "./store.js";
import { el, md } from "../render.js";
import { openPicview } from "../uploads.js";

const CHECK_MS = 3000;
const SEARCH_PAUSE_MS = 200;
const CUT_LINE = "Only the first 512 KB is shown.";
const KIND_NAME = { doc: "Doc", page: "Page", picture: "Picture" };

const facts = new Map(); // path -> { path, kind, title, stamp, missing, ignored }
let hiddenPictures = new Set(); // pasted pictures of a kept board that git ignores, as the cards name them
const texts = new Map(); // doc path -> { asked, text, cut, error, busy }
const listeners = new Set();
const checked = new Set();
let mayRun = false; // whether the server lets this browser run a page

let boardId = null; // the board being watched
let watching = ""; // the board, its file paths and whether it is kept
let paths = []; // its project files
let timer = null;
let asking = false;
let wired = false;

/** Told the paths whose stamp, missing or ignored changed. */
export const onFiles = (fn) => listeners.add(fn);
const tell = (changed) => changed.length && listeners.forEach((fn) => fn(changed));

/** Told after each check, every few seconds while the canvas is open and the window visible. */
export const onCheck = (fn) => checked.add(fn);

/** Whether an HTML page may run here, as the server said. */
export const canRun = () => mayRun;

/** What is known of a project file, or undefined before the server has said. */
export const factsOf = (path) => facts.get(path);

/** Whether a kept board's card is for a file git ignores, so it is on this machine only. */
export const onlyHere = (path) => hiddenPictures.has(path) || Boolean(facts.get(path)?.ignored && !facts.get(path).missing);

const projectPaths = (board, id) =>
  board.nodes.filter((n) => n.type === "file" && typeof n.file === "string" && !isPicture(n, id) && fileKind(n.file, id) !== "other").map((n) => n.file);

/**
 * Keeps the facts of board `id`'s files, or of none for null. Called on every
 * drawing: a board whose files are the same goes on as it was.
 */
export function watchFiles(id) {
  if (!wired) {
    wired = true;
    document.addEventListener("visibilitychange", () => (document.hidden ? pause() : resume()));
  }
  const have = id ? cachedBoard(id) : null;
  const board = have?.board;
  paths = board ? [...new Set(projectPaths(board, id))].sort() : [];
  // A kept board's pasted pictures are asked about too, for the "only on this machine" mark.
  const pasted = board && have.kept ? board.nodes.filter((n) => isPicture(n, id)).map((n) => n.file).sort() : [];
  const key = paths.length || pasted.length ? JSON.stringify([id, paths, pasted]) : "";
  if (key === watching) return;
  if (id !== boardId) hiddenPictures = new Set();
  boardId = id;
  watching = key;
  pause();
  resume();
}

function pause() {
  clearInterval(timer);
  timer = null;
}

function resume() {
  if (!watching || document.hidden || timer) return;
  timer = setInterval(check, CHECK_MS);
  check();
}

async function check() {
  if (asking) return;
  asking = true;
  const asked = watching;
  const { status, body } = await getJson(`board/files?id=${boardId}`);
  asking = false;
  if (asked !== watching) return void (watching && !document.hidden && check()); // another board, or other files, meanwhile
  if (status !== 200 || !Array.isArray(body.files)) return;
  mayRun = body.canRun === true;
  const changed = [];
  for (const now of body.files) {
    const was = facts.get(now.path);
    facts.set(now.path, now);
    if (!was || was.stamp !== now.stamp || was.missing !== now.missing || was.ignored !== now.ignored) changed.push(now.path);
  }
  // A doc that could not be read is asked for again, here and not in read(),
  // whose own tell() would ask at once and without end.
  for (const { path, missing } of body.files) {
    const known = texts.get(path);
    if (missing || !known?.error || known.busy) continue;
    known.asked = null;
    if (!changed.includes(path)) changed.push(path);
  }
  const hidden = new Set(body.ignoredPictures ?? []);
  changed.push(...[...hidden].filter((p) => !hiddenPictures.has(p)), ...[...hiddenPictures].filter((p) => !hidden.has(p)));
  hiddenPictures = hidden;
  tell(changed);
  checked.forEach((fn) => fn());
}

/* ------------------------------------------------------------- the text */

const docUrl = (path) => `board/doc?path=${encodeURIComponent(path)}`;

// Reads a doc once for each stamp of it, and tells when it has come. The text
// read before stays on screen meanwhile.
function textOf(path, stamp) {
  let known = texts.get(path);
  if (!known) texts.set(path, (known = { asked: null, text: null, cut: false, error: false, busy: false }));
  if (!known.busy && known.asked !== stamp) read(path, stamp, known);
  return known;
}

async function read(path, stamp, known) {
  known.busy = true;
  known.asked = stamp;
  const { status, body } = await getJson(docUrl(path));
  known.busy = false;
  known.error = status !== 200;
  if (status === 200) {
    known.text = body.text;
    known.cut = body.cut;
  }
  tell([path]);
}

/* ---------------------------------------------------------- inside a doc */

const SCHEMED = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i;

/**
 * Where a link or a picture in the doc at `from` points, as a project path: null
 * when it leaves the project, undefined when it is not a relative path at all.
 * One starting with "/" runs from the project's top folder.
 */
export function beside(from, href) {
  const target = String(href ?? "").trim();
  if (!target || SCHEMED.test(target)) return undefined;
  let clean = target.split(/[?#]/)[0];
  try {
    clean = decodeURIComponent(clean);
  } catch {} // a lone % is part of the name
  const parts = clean.startsWith("/") ? [] : from.split("/").slice(0, -1);
  for (const part of clean.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (!parts.length) return null;
    else parts.pop();
  }
  return parts.join("/") || null;
}

const imageUrl = (path, stamp) => `board/image?path=${encodeURIComponent(path)}&stamp=${encodeURIComponent(stamp)}`;

// The doc's text drawn: a relative picture comes through the server, a link to
// another doc opens it in the reader, and any other relative link is its text and path.
function markdown(path, text, stamp) {
  return md(text, "md", {
    image(href) {
      const to = beside(path, href);
      if (to === undefined) return null;
      return to && fileKind(to) === "image" ? imageUrl(to, stamp) : false;
    },
    link(href) {
      const to = beside(path, href);
      if (to === undefined) return null;
      return to && fileKind(to) === "doc" ? () => openReader(to) : false;
    },
  });
}

/* ------------------------------------------------------- the scroll place */

const wanted = new WeakMap(); // scrolled box -> { top: the place asked for, at: where it could go }

/** Where a box is scrolled to, or where it was being put when its pictures are still on the way. */
export function scrollOf(box) {
  const held = wanted.get(box);
  return held && box.scrollTop === held.at ? held.top : box.scrollTop;
}

/**
 * Puts a redrawn box back where it was scrolled to, and again once its pictures
 * have taken their room, unless the person has moved it meanwhile. The box has
 * `overflow-anchor: none` where pictures can load above the place.
 */
export function keepScroll(box, top) {
  box.scrollTop = top;
  const held = { top, at: box.scrollTop };
  wanted.set(box, held);
  for (const pic of box.querySelectorAll("img")) {
    if (pic.complete) continue;
    pic.addEventListener(
      "load",
      () => {
        if (box.scrollTop !== held.at) return;
        box.scrollTop = top;
        held.at = box.scrollTop;
      },
      { once: true }
    );
  }
}

/* ---------------------------------------------------------------- cards */

const nameOf = (path) => path.split("/").pop();
export const line = (text) => el("p", "cv-other-line", text);

/** The head of a file's card: its name and path. */
export function headOf(path, name = nameOf(path)) {
  const head = el("div", "cv-file-head");
  const words = el("div", "cv-file-words");
  words.append(el("b", "cv-file-name", name), el("span", "cv-file-path", path));
  words.title = path;
  head.append(words);
  return head;
}

// A card whose file is not there keeps its place, with no buttons; it fills in
// by itself when the file appears.
export function missingBody(path) {
  const body = el("div", "cv-card-body cv-missing");
  body.append(el("span", "cv-file-path", path), el("b", "", "Not found here"));
  if (facts.get(path)?.ignored) body.append(line("This file is not saved with the repository."));
  return body;
}

function docBody(path, restore) {
  const known = facts.get(path);
  if (known?.missing) return missingBody(path);
  const body = el("div", "cv-doc");
  const head = headOf(path);
  const open = el("button", "btn xs", "Open");
  open.type = "button";
  open.title = "Read the whole doc";
  open.addEventListener("click", () => openReader(path, restore));
  head.append(open);
  const text = el("div", "cv-doc-text cv-scroll");
  const got = known ? textOf(path, known.stamp) : null;
  if (got?.text != null) text.append(markdown(path, got.text, known.stamp));
  else text.append(line(got?.error ? "This doc could not be read." : "Loading."));
  body.append(head, text);
  return body;
}

function pictureFileBody(path) {
  const known = facts.get(path);
  if (known?.missing) return missingBody(path);
  const body = el("div", "cv-card-body cv-picture");
  if (!known) {
    body.append(line("Loading."));
    return body;
  }
  const pic = el("img");
  pic.loading = "lazy";
  pic.draggable = false;
  pic.alt = nameOf(path);
  pic.addEventListener("error", () => pic.replaceWith(line("This picture could not be shown.")));
  pic.src = imageUrl(path, known.stamp);
  body.append(pic);
  return body;
}

/** What a doc or project picture card holds. `restore` gets the keyboard back after the reader. */
export function fileBody({ node, kind }, restore) {
  return kind === "doc" ? docBody(node.file, restore) : pictureFileBody(node.file);
}

/* ----------------------------------------------------------- board links */

/** What the link card `node` on board `here` shows now: linkView()'s answer. */
export const linkNow = (node, here) => linkView(linkedBoard(node), node.text, { list: boardList(), stale: listIsStale(), here: { id: here, kept: Boolean(cachedBoard(here)?.kept) } });

/** Opens the linked board in its tab. Nothing for the board the card is on, or one that cannot be shown. */
export function openBoardLink(node, here) {
  if (linkNow(node, here).state === "ok") showBoardTab(linkedBoard(node));
}

const LINK_LINE = { gone: "This board is gone.", broken: "This board cannot be read." };

export function boardBody(node, here) {
  const view = linkNow(node, here);
  const body = el("div", "cv-card-body cv-link cv-board-link");
  const words = el("div", "cv-link-words");
  words.append(el("b", "cv-link-host", view.title));
  const under = LINK_LINE[view.state] ?? [view.feature, view.onlyHere && "only on this machine"].filter(Boolean).join(" \u00b7 ");
  if (under) words.append(el("span", "cv-link-url", under));
  body.append(words);
  if (!LINK_LINE[view.state]) {
    const open = button("btn xs", "Open");
    open.addEventListener("click", () => openBoardLink(node, here));
    body.append(open);
  }
  return body;
}

/** Shows a project picture full screen; nothing for one that is not drawn. */
export function openFilePicture({ el: card }, restore) {
  const pic = card.querySelector("img");
  if (pic) openPicview([{ url: pic.getAttribute("src"), alt: pic.alt }], 0, restore);
}

/* --------------------------------------------------------------- reader */

let reader = null; // the dialog, made once
let reading = null; // { path, restore, shown }
let readerTimer = null;

// Escape closes this dialog only, so the canvas under it stays.
function ownEscape(dialog) {
  dialog.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
    e.preventDefault();
    dialog.close();
  });
  dialog.addEventListener("cancel", (e) => e.preventDefault());
  // Or a file dropped on it would take the page's place.
  for (const type of ["dragover", "drop"]) dialog.addEventListener(type, (e) => e.preventDefault());
}

const button = (className, text) => {
  const b = el("button", className, text);
  b.type = "button";
  return b;
};

function makeReader() {
  reader = el("dialog", "modal cv-reader");
  reader.id = "canvas-reader";
  reader.setAttribute("aria-labelledby", "canvas-reader-path");
  const title = el("h2", "cv-reader-path");
  title.id = "canvas-reader-path";
  const cut = el("p", "cv-reader-cut", CUT_LINE);
  const text = el("div", "cv-reader-text");
  text.tabIndex = 0;
  const actions = el("div", "modal-actions");
  const shut = button("btn", "Close");
  shut.addEventListener("click", () => reader.close());
  actions.append(shut);
  reader.append(title, cut, text, actions);
  ownEscape(reader);
  reader.addEventListener("close", () => {
    clearInterval(readerTimer);
    const restore = reading?.restore;
    reading = null;
    restore?.();
  });
  document.body.append(reader);
  onFiles((changed) => reading && changed.includes(reading.path) && drawReader());
}

/** Opens the whole doc over the board; a link inside it takes the reader to another. */
export function openReader(path, restore) {
  if (!reader) makeReader();
  reading = { path, restore: restore ?? reading?.restore, shown: null };
  reader.querySelector(".cv-reader-text").replaceChildren(line("Loading."));
  if (!reader.open) reader.showModal();
  clearInterval(readerTimer);
  // A doc with no card on the board is not in the board's check, so it is asked about here.
  readerTimer = setInterval(pollReader, CHECK_MS);
  drawReader();
  reader.querySelector(".cv-reader-text").focus({ preventScroll: true });
}

export const closeReader = () => reader?.open && reader.close();

async function pollReader() {
  const mine = reading;
  if (!mine || document.hidden || paths.includes(mine.path)) return;
  const { status, body } = await getJson(docUrl(mine.path));
  if (reading !== mine || status !== 200) return;
  const known = texts.get(mine.path);
  if (!known || known.busy) return;
  known.text = body.text;
  known.cut = body.cut;
  known.error = false;
  drawReader();
}

function drawReader() {
  const { path } = reading;
  reader.querySelector(".cv-reader-path").textContent = path;
  const stamp = facts.get(path)?.stamp ?? "";
  const got = textOf(path, stamp);
  reader.querySelector(".cv-reader-cut").hidden = !got.cut;
  const host = reader.querySelector(".cv-reader-text");
  const missing = facts.get(path)?.missing || (got.error && got.text == null);
  const key = missing ? "missing" : got.text;
  if (key === null || key === reading.shown) return;
  // A first drawing, or another doc, starts at the top.
  const top = reading.shown === null ? 0 : scrollOf(host);
  reading.shown = key;
  host.replaceChildren(missing ? line("Not found here") : markdown(path, got.text, stamp));
  keepScroll(host, top);
}

/* --------------------------------------------------------------- picker */

let picker = null;
let pick = null; // what to do with the one picked
let source = null; // what is being searched: FILES or boardsSource()
let searchTimer = null;
let results = [];
let searched = null; // the words the results answer
let at = 0; // the result the arrows are on

function makePicker() {
  picker = el("dialog", "modal cv-find-file");
  picker.id = "canvas-find-file";
  picker.setAttribute("aria-labelledby", "canvas-find-title");
  const title = el("h2");
  title.id = "canvas-find-title";
  const field = el("input", "cv-find-input");
  field.type = "text";
  field.autocomplete = "off";
  field.spellcheck = false;
  field.setAttribute("role", "combobox");
  field.setAttribute("aria-expanded", "true");
  field.setAttribute("aria-controls", "canvas-find-list");
  const list = el("ul", "cv-find-list");
  list.id = "canvas-find-list";
  list.setAttribute("role", "listbox");
  const none = el("p", "cv-find-none");
  none.setAttribute("role", "status");
  const actions = el("div", "modal-actions");
  const cancel = button("btn ghost", "Cancel");
  cancel.addEventListener("click", () => picker.close());
  actions.append(cancel);
  picker.append(title, field, list, none, actions);
  ownEscape(picker);
  field.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(search, SEARCH_PAUSE_MS);
  });
  field.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (results.length) mark((at + (e.key === "ArrowDown" ? 1 : results.length - 1)) % results.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      enter(field);
    }
  });
  picker.addEventListener("close", () => clearTimeout(searchTimer));
  document.body.append(picker);
}

function mark(next) {
  at = next;
  const field = picker.querySelector(".cv-find-input");
  field.removeAttribute("aria-activedescendant");
  picker.querySelectorAll(".cv-find-item").forEach((item, i) => {
    item.setAttribute("aria-selected", String(i === at));
    if (i !== at) return;
    field.setAttribute("aria-activedescendant", item.id);
    item.scrollIntoView({ block: "nearest" });
  });
}

function choose(found) {
  if (!found) return;
  const then = pick;
  picker.close();
  then?.(found.value);
}

// Enter picks from the results of what is typed, so one pressed before they
// have come searches first.
async function enter(field) {
  const words = field.value;
  if (words === searched) return choose(results[at]);
  clearTimeout(searchTimer);
  await search();
  if (picker.open && field.value === words && searched === words) choose(results[0]);
}

async function search() {
  const field = picker.querySelector(".cv-find-input");
  const asked = field.value;
  const using = source;
  const came = await using.find(asked);
  if (!picker.open || source !== using || field.value !== asked) return;
  results = came.items ?? [];
  searched = asked;
  const items = results.map((found, i) => {
    const item = el("li", "cv-find-item");
    item.id = `canvas-find-${i}`;
    item.setAttribute("role", "option");
    item.append(el("span", "cv-find-kind", found.mark), el("span", "cv-find-path", found.text));
    item.addEventListener("click", () => choose(found));
    return item;
  });
  picker.querySelector(".cv-find-list").replaceChildren(...items);
  let words = "";
  if (!came.ok) words = using.failed;
  else if (!results.length) words = using.none;
  picker.querySelector(".cv-find-none").textContent = words;
  mark(0);
}

const FILES = {
  title: "Add a project file",
  hint: "Search docs, pages and pictures",
  list: "Files",
  failed: "The files could not be searched.",
  none: "No files match.",
  async find(words) {
    const came = outcome(await getJson(`board/find-file?q=${encodeURIComponent(words)}`));
    const items = (came.files ?? []).map((f) => ({ mark: KIND_NAME[f.kind] ?? f.kind, text: f.path, value: { kind: f.kind === "picture" ? "image" : f.kind, file: f.path } }));
    return { ok: came.ok, items };
  },
};

// Searched in the list on hand, so no request is made.
const boardsSource = (openId, recent) => ({
  title: "Link to a board",
  hint: "Search boards",
  list: "Boards",
  failed: "The boards could not be searched.",
  none: "No boards match.",
  async find(words) {
    const list = boardList();
    const finished = (b) => (list.finished?.includes(b.feature) ? ", finished" : "");
    const items = linkChoices(list?.boards ?? [], { recent }, openId, words).map((b) => ({
      mark: b.kept ? "Kept" : "",
      text: b.feature ? `${b.title} (${b.feature}${finished(b)})` : b.title,
      value: { board: b.id, title: b.title },
    }));
    return { ok: Boolean(list), items };
  },
});

/** Opens the search for a project file; `onPick` gets { kind, file } of the one chosen. */
export const pickFile = (onPick) => openPicker(FILES, onPick);

/** Opens the search over the other boards, those in `recent` (ids, newest first) first; `onPick` gets { board, title } of the one chosen. */
export const pickBoard = (openId, recent, onPick) => openPicker(boardsSource(openId, recent), onPick);

function openPicker(from, onPick) {
  if (!picker) makePicker();
  source = from;
  pick = onPick;
  picker.querySelector("h2").textContent = from.title;
  const field = picker.querySelector(".cv-find-input");
  field.placeholder = from.hint;
  field.setAttribute("aria-label", from.hint);
  picker.querySelector(".cv-find-list").setAttribute("aria-label", from.list);
  results = [];
  searched = null;
  picker.querySelector(".cv-find-input").value = "";
  picker.querySelector(".cv-find-list").replaceChildren();
  picker.querySelector(".cv-find-none").textContent = "";
  picker.showModal();
  picker.querySelector(".cv-find-input").focus();
  search();
}

/** The size a new card of this kind starts at. */
export const fileSize = (kind) => DEFAULT_SIZE[kind];
