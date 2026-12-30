// Plan2Code Web Console - the Git page's diff window: one file, the last commit beside the copy on disk; defines only.
//
// screens/git-host.js loads this on the first click on a file's name. It asks
// the console's own server for the file (GET git-diff), never the agent, so it
// works while the agent is busy. diff-parse.js reads the answer, diff-rows.js
// decides the rows, folds and word marks, and this file draws them, keeps the
// person's place and moves the focus. It also steps through changes and files,
// holds the view switches (three of them remembered in looks.gitDiffView) and
// shows the file's commit tick, which the Git page owns. File text only ever
// goes in through el() and textContent.

import { el, lightDismiss } from "./render.js";
import { parseDiff } from "./diff-parse.js";
import { FOLD_CONTEXT, FOLD_STEP, buildRows, listChanges, makeFolds, markWords, onlyLineEndings, readDiffView, showRow, unfold, writeDiffView } from "./diff-rows.js";
import { looks, saveLooks } from "./looks.js";

// Rows drawn at first, and again with each press of Show more. Folded lines do not count.
const ROWS_AT_FIRST = 2000;
// A line more rows than this past the last one drawn is reached by folding what
// lies between: drawing it all would freeze the page.
const FAR_ROWS = 5 * ROWS_AT_FIRST;
// How long one draw may look for changed words, in milliseconds. The rows after
// that show without word marks.
const MARKS_MS = 150;
// A narrower window has no room for two sides.
// Made with the first window: the module loads without a browser.
let NARROW = null;
// The space a step leaves above its change, at most.
const STEP_LEAD = 48;

const $ = (id) => document.getElementById(id);

// The open window, or null while it is closed:
//   host        what the Git page offers: files(), tick(path), setTick(path, on) and returnFocus(path)
//   path, index the file on show, and where it last stood in files()
//   ignoreSpace, wrap, oneColumn  the remembered switches
//   whole       the Show whole file switch
//   request     { number, abort }: the latest request, which alone may draw
//   answered    whether any answer has been drawn yet
//   rows, folds, limit  the diff on show (rows is null while there is none) and how many rows may be drawn
//   drawn       the table rows on the page, by key (see entries())
//   changes     the runs of changed rows, and `current`, the one marked (-1 for none)
//   stepTop     the scroll position a step left, until the person scrolls away from it
//   place       the line at the top of the view when the diff was last on show
//   ui          the window's own nodes
let view = null;

// The dialog outlives every window, so its listeners are added once.
let wired = false;

/** Opens the window on `path`, or moves an open one to it. `whole` is kept from the file before. */
export function openDiffWindow(host, path, { whole = false, index = -1 } = {}) {
  const dlg = $("gdiff-modal");
  if (!wired) {
    wired = true;
    lightDismiss(dlg);
    dlg.addEventListener("close", closed);
    dlg.addEventListener("keydown", keys);
    NARROW = window.matchMedia("(max-width: 899.98px)");
    NARROW.addEventListener("change", () => view && applyColumns(view));
  }
  if (view) view.request.abort.abort();
  view = {
    host,
    path,
    index: index >= 0 ? index : host.files().indexOf(path),
    ...readDiffView(looks.gitDiffView),
    whole,
    request: { number: 0, abort: new AbortController() },
    answered: false,
    rows: null,
    folds: [],
    limit: ROWS_AT_FIRST,
    drawn: new Map(),
    changes: [],
    current: -1,
    stepTop: null,
    place: null,
    ui: null,
  };
  view.ui = drawWindow(dlg, view);
  if (!dlg.open) dlg.showModal();
  view.ui.scroll.focus();
  updateSteps(view);
  updateFiles(view);
  updateTick(view);
  load(view);
}

/** The page was redrawn behind the window, or the board has gone: its tick and file buttons follow, and it keeps the focus. */
export function refreshDiffWindow() {
  const dlg = $("gdiff-modal");
  if (!view || !dlg.open) return;
  updateTick(view);
  updateFiles(view);
  if (!dlg.contains(document.activeElement)) view.ui.scroll.focus({ preventScroll: true });
}

// Close, Esc and a click outside all end here.
function closed() {
  const dlg = $("gdiff-modal");
  // The event comes a moment after the closing: a window opened since is not the one it speaks of.
  if (!view || dlg.open) return;
  const { host, path, request } = view;
  request.abort.abort();
  view = null;
  const title = $("gdiff-title");
  title.textContent = "";
  dlg.replaceChildren(title);
  host.returnFocus(path);
}

/* ------------------------------------------------------ the window itself */

function drawWindow(dlg, v) {
  const title = $("gdiff-title");
  title.textContent = v.path;

  const renamed = el("p", "gdiff-renamed");
  renamed.hidden = true;

  const tickRow = el("div", "gdiff-tick");
  const tickLabel = el("label", "gdiff-switch");
  const tick = el("input");
  tick.type = "checkbox";
  tick.addEventListener("change", () => v.host.setTick(v.path, tick.checked));
  tickLabel.append(tick, el("span", null, "Include in the commit"));
  const why = el("span", "gdiff-why");
  why.setAttribute("role", "status");
  tickRow.append(tickLabel, why);

  const bar = el("div", "gdiff-bar");
  const counts = el("span", "gdiff-counts");
  const prevChange = keyButton("Previous change", "p", () => step(v, -1));
  const nextChange = keyButton("Next change", "n", () => step(v, 1));
  const position = el("span", "gdiff-position");
  position.setAttribute("role", "status");
  position.hidden = true;
  const prevFile = keyButton("Previous file", "[", () => changeFile(v, -1));
  const nextFile = keyButton("Next file", "]", () => changeFile(v, 1));
  // After a change of file the focus is on one of these: name the file there.
  for (const b of [prevFile, nextFile]) b.setAttribute("aria-describedby", title.id);
  const space = toggle("Ignore whitespace", v.ignoreSpace, (on) => setIgnoreSpace(v, on));
  const wrap = toggle("Wrap long lines", v.wrap, (on) => setWrap(v, on));
  const one = toggle("One column", v.oneColumn || NARROW.matches, (on) => setOneColumn(v, on));
  const whole = toggle("Show whole file", v.whole, (on) => setWhole(v, on));
  const reload = button("btn sm", "Reload", () => load(v));
  const busy = el("span", "gdiff-busy");
  busy.setAttribute("role", "status");
  const close = button("btn sm primary gdiff-close", "Close", () => dlg.close());
  bar.append(counts, group(prevChange, position, nextChange), group(prevFile, nextFile), space.label, wrap.label, one.label, whole.label, reload, busy, close);

  // Only this part scrolls. It takes the focus, so the arrow and page keys work at once.
  const scroll = el("div", "gdiff-scroll");
  scroll.tabIndex = 0;
  scroll.setAttribute("role", "region");
  scroll.setAttribute("aria-label", `Changes in ${v.path}`);
  scroll.addEventListener("scroll", () => scrolled(v), { passive: true });
  const note = el("div", "gdiff-note");
  note.setAttribute("role", "status");
  const slot = el("div", "gdiff-slot");
  scroll.append(note, slot);

  dlg.replaceChildren(title, renamed, tickRow, bar, scroll);
  narrowNote(one);
  return { renamed, counts, tick, why, prevChange, nextChange, position, prevFile, nextFile, ignore: space.input, one, busy, scroll, note, slot };
}

function group(...nodes) {
  const g = el("span", "gdiff-group");
  g.append(...nodes);
  return g;
}

function toggle(text, on, change) {
  const label = el("label", "gdiff-switch");
  const input = el("input");
  input.type = "checkbox";
  input.checked = on;
  input.addEventListener("change", () => change(input.checked));
  label.append(input, el("span", null, text));
  return { label, input };
}

function keyButton(label, key, run) {
  const b = button("btn sm", label, run);
  b.title = `${label} (${key})`;
  b.setAttribute("aria-keyshortcuts", key);
  return b;
}

function button(className, label, onClick) {
  const b = el("button", className, label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

/* ------------------------------------------------------ asking the server */

function setIgnoreSpace(v, on) {
  v.ignoreSpace = on;
  v.ui.ignore.checked = on;
  remember(v);
  load(v);
}

async function load(v) {
  v.request.abort.abort();
  const request = { number: v.request.number + 1, abort: new AbortController() };
  v.request = request;
  loading(v, true);
  // Page-relative: the macOS app serves the page under a prefix.
  const url = `git-diff?path=${encodeURIComponent(v.path)}${v.ignoreSpace ? "&ws=1" : ""}`;
  let answer;
  try {
    const res = await fetch(url, { signal: request.abort.signal, cache: "no-store" });
    answer = await res.json();
    if (!res.ok && !answer.error) answer = { error: "failed" };
  } catch {
    answer = { error: "failed" };
  }
  // Closed, moved to another file, or asked again since: this answer is not wanted.
  if (view !== v || v.request.number !== request.number) return;
  loading(v, false);
  show(v, answer);
}

// The first read says so in the window. After that what was on show stays up,
// and the toolbar says that a new answer is on its way.
function loading(v, on) {
  const { busy, note, scroll } = v.ui;
  scroll.setAttribute("aria-busy", String(on));
  if (!v.answered) {
    if (on) note.replaceChildren(el("p", null, "Reading this file's changes…"));
    return;
  }
  busy.textContent = on ? "Loading…" : "";
  scroll.classList.toggle("is-loading", on);
}

/* ------------------------------------------------------------- an answer */

function show(v, answer) {
  if (v.rows) v.place = readPlace(v);
  v.answered = true;
  const rows = answer.kind === "text" ? readRows(answer.diff) : null;

  // A failed read says nothing new about the file, so the header stays as it
  // was. A file git no longer lists has no counts and no old name.
  if (!answer.error) drawHeader(v, answer);
  else if (answer.error === "not-listed") drawHeader(v, { path: v.path });

  v.rows = rows;
  v.drawn = new Map();
  v.changes = rows ? listChanges(rows) : [];
  v.current = -1;
  v.stepTop = null;
  v.ui.slot.replaceChildren();
  drawNote(v, rows ? noticeFor(rows) : messageFor(v, answer));
  if (rows) {
    v.folds = v.whole ? [] : makeFolds(rows);
    v.limit = ROWS_AT_FIRST;
    v.ui.slot.appendChild(drawTable(v));
    returnToPlace(v);
  }
  findCurrent(v);
  keepFocus(v);
}

// The rows of the one file in the answer, or null when it cannot be read.
function readRows(diff) {
  const { files, bad } = parseDiff(diff);
  if (bad || files.length !== 1) return null;
  const rows = buildRows(files[0].hunks.flatMap((hunk) => hunk.lines));
  return rows.length ? rows : null;
}

function drawHeader(v, { path, oldPath, added, removed }) {
  const { renamed, counts } = v.ui;
  renamed.hidden = !oldPath;
  renamed.textContent = oldPath ? `${oldPath} → ${path}` : "";
  counts.replaceChildren();
  const count = (n, sign, className, word) => {
    if (n == null) return;
    const shown = el("span", className, `${sign}${n}`);
    shown.setAttribute("aria-hidden", "true");
    counts.append(shown, el("span", "sr-only", `${n} ${n === 1 ? "line" : "lines"} ${word}. `));
  };
  count(added, "+", "gdiff-plus", "added");
  count(removed, "-", "gdiff-minus", "removed");
}

// What to say above a diff that has lines, if anything.
const noticeFor = (rows) =>
  onlyLineEndings(rows) ? { text: "Only the line endings changed in this file. The words on every line are the same." } : null;

// What to say in place of lines: { text, action?: { label, run } }.
function messageFor(v, answer) {
  const tryAgain = { label: "Try again", run: () => load(v) };
  switch (answer.error) {
    case undefined:
      break;
    case "not-listed":
      return { text: "This file has no changes to show now." };
    case "not-git":
      return { text: "The Git page is no longer open, so this file's changes cannot be read." };
    case "timeout":
      return { text: "Git took too long to read this file.", action: tryAgain };
    case "git-failed":
      return { text: `Git could not read this file. It said: ${answer.message}`, action: tryAgain };
    default:
      return { text: "This file's changes could not be read.", action: tryAgain };
  }
  switch (answer.kind) {
    case "binary":
      return { text: "This is a binary file, so it has no lines to show." };
    case "hidden":
      return { text: "The lines of this file stay hidden, because it may hold a secret." };
    case "too-large":
      return { text: "This file is too large to show: it is over 2 MB." };
    case "type-changed":
      return { text: "This file changed between a regular file and a link, so its lines cannot be compared." };
    case "submodule":
      return { text: "This is a linked repository, not a file, so it has no lines to show." };
    case "mode-only": {
      const names = answer.oldPath ? ` It was ${answer.oldPath}, and is now ${answer.path}.` : "";
      return { text: `No line in this file changed, only its name or permissions.${names}` };
    }
    case "whitespace-only":
      return {
        text: "Only whitespace changed in this file.",
        action: { label: "Show whitespace changes", run: () => setIgnoreSpace(v, false) },
      };
    default:
      return { text: "Git's answer for this file could not be read.", action: tryAgain };
  }
}

function drawNote(v, message) {
  const { note } = v.ui;
  note.replaceChildren();
  if (!message) return;
  note.appendChild(el("p", null, message.text));
  if (message.action) note.appendChild(button("btn sm", message.action.label, message.action.run));
}

// A redraw can take the pressed button away. The focus then goes to what
// stands in its place, never back to the page behind the window.
function keepFocus(v) {
  if ($("gdiff-modal").contains(document.activeElement)) return;
  (v.ui.note.querySelector("button") || v.ui.scroll).focus({ preventScroll: true });
}

/* -------------------------------------------------------------- the table */

const isOneColumn = (v) => v.oneColumn || NARROW.matches;

function drawTable(v) {
  const one = isOneColumn(v);
  const table = el("table", `gdiff-table${one ? " is-one" : ""}${v.wrap ? "" : " is-nowrap"}`);
  const cols = el("colgroup");
  if (one) cols.append(el("col", "gdiff-col-no"), el("col", "gdiff-col-no"), el("col"));
  else cols.append(el("col", "gdiff-col-no"), el("col"), el("col", "gdiff-col-no"), el("col"));
  const head = el("thead");
  const names = el("tr");
  for (const name of one ? ["Last commit and on disk now"] : ["Last commit", "On disk now"]) {
    const th = el("th");
    th.appendChild(el("span", "gdiff-col-name", name));
    th.colSpan = one ? 3 : 2;
    th.scope = "colgroup";
    names.appendChild(th);
  }
  head.appendChild(names);
  table.append(cols, head, el("tbody"));
  return table;
}

// What the table should hold now, top to bottom, as { key, draw }: each row up
// to the limit, a line for each fold, and Show more when rows are left. A key
// names the same content every time, so sync() leaves what is there alone.
// In one column a change is its removed lines, then its added ones.
function entries(v) {
  const list = [];
  const folds = [...v.folds];
  const one = isOneColumn(v);
  let room = v.limit;
  let i = 0;
  while (i < v.rows.length) {
    if (folds.length && folds[0].from === i) {
      const fold = folds.shift();
      list.push({ key: `fold ${fold.from} ${fold.to}`, draw: () => drawFold(v, fold) });
      i = fold.to;
    } else if (room <= 0) {
      const left = v.rows.length - i - folds.reduce((sum, fold) => sum + fold.to - fold.from, 0);
      list.push({ key: `more ${i}`, draw: () => drawMore(v, left) });
      break;
    } else if (!one || v.rows[i].kind === "same") {
      const at = i;
      list.push({ key: `row ${at}`, draw: () => (one ? drawOneRow(v.rows[at]) : drawRow(v.rows[at])) });
      room--;
      i++;
    } else {
      let to = i;
      // A fold can begin inside a very long change (see foldGap()).
      while (to < v.rows.length && to - i < room && v.rows[to].kind !== "same" && !(folds.length && folds[0].from === to)) to++;
      for (const [side, name] of [["old", "old"], ["new", "new"]]) {
        for (let at = i; at < to; at++) {
          if (v.rows[at][side]) list.push({ key: `${name} ${at}`, draw: () => drawOneRow(v.rows[at], side) });
        }
      }
      room -= to - i;
      i = to;
    }
  }
  return list;
}

// Brings the table in line with entries(): only what is new is drawn.
function sync(v) {
  const wanted = entries(v);
  const keys = new Set(wanted.map((entry) => entry.key));
  for (const [key, node] of v.drawn) {
    if (keys.has(key)) continue;
    node.remove();
    v.drawn.delete(key);
  }
  marksUntil = performance.now() + MARKS_MS;
  const body = v.ui.slot.querySelector("tbody");
  let next = body.firstChild;
  for (const { key, draw } of wanted) {
    const node = v.drawn.get(key);
    if (node) {
      // Opening a fold inside a change can put its later removed lines above its added ones.
      if (node !== next) body.insertBefore(node, next);
      next = node.nextSibling;
      continue;
    }
    const made = draw();
    v.drawn.set(key, made);
    body.insertBefore(made, next);
  }
  paintCurrent(v);
}

// The word marks found so far, by row: a view switch draws the same rows again.
const marksFound = new WeakMap();
let marksUntil = 0;

function marksOf(row) {
  if (row.kind !== "change" || row.eolOnly) return null;
  if (!marksFound.has(row)) {
    if (performance.now() > marksUntil) return null;
    marksFound.set(row, markWords(row.old.text, row.new.text));
  }
  return marksFound.get(row);
}

// Two lines can differ only in the newline at the end of the file: name it.
const newlineDiffers = (row) => row.kind !== "same" && Boolean(row.old?.noNewline) !== Boolean(row.new?.noNewline);
const REMOVED = { className: "is-removed", sign: "-", word: "Removed" };
const ADDED = { className: "is-added", sign: "+", word: "Added" };

function drawRow(row) {
  const marks = marksOf(row);
  const changed = row.kind !== "same";
  const newline = newlineDiffers(row);
  const tr = rowOf(row);
  tr.append(
    ...drawSide(row.old, changed && { ...REMOVED, newline }, marks && marks.old, "gdiff-no"),
    ...drawSide(row.new, changed && { ...ADDED, newline }, marks && marks.new, "gdiff-no is-new"),
  );
  return tr;
}

// A table row that knows which line it shows, for readPlace().
function rowOf(row, side) {
  const tr = el("tr", "gdiff-row");
  const at = side !== "old" && row.new ? "new" : "old";
  tr.place = { side: at, no: row[at].no };
  return tr;
}

// One line across both number columns: an unchanged row, or the `side` of a changed one.
function drawOneRow(row, side) {
  const which = side || "new";
  const marks = side ? marksOf(row) : null;
  const change = side && { ...(side === "old" ? REMOVED : ADDED), newline: newlineDiffers(row) };
  const [, text] = drawSide(row[which], change, marks && marks[which], "gdiff-no");
  const number = (show, className) => el("td", className, show ? String(show.no) : "");
  const tr = rowOf(row, side);
  tr.append(number(side === "new" ? null : row.old, "gdiff-no"), number(side === "old" ? null : row.new, "gdiff-no is-new"), text);
  return tr;
}

// One side of a row, as its two cells: the line number and the text.
function drawSide(side, change, pieces, numberClass) {
  if (!side) return [el("td", `${numberClass} is-none`), el("td", "gdiff-text is-none")];
  const text = el("td", "gdiff-text");
  if (change) {
    text.classList.add(change.className);
    const sign = el("span", "gdiff-sign", change.sign);
    sign.setAttribute("aria-hidden", "true");
    text.append(sign, el("span", "sr-only", `${change.word}: `));
  }
  const line = el("span", "gdiff-line", pieces ? null : side.text);
  for (const piece of pieces || []) line.appendChild(el(piece.mark ? "mark" : "span", piece.mark ? "gdiff-mark" : null, piece.text));
  text.appendChild(line);
  if (change && change.newline && side.noNewline) text.appendChild(el("span", "gdiff-eof", "No newline at the end of the file"));
  return [el("td", numberClass, String(side.no)), text];
}

// A full-width row: what it says, and its buttons.
function drawWide(className, text, buttons) {
  const tr = el("tr", className);
  const cell = el("td");
  cell.colSpan = view && isOneColumn(view) ? 3 : 4;
  const line = el("div", "gdiff-wide");
  line.append(el("span", null, text), ...buttons);
  cell.appendChild(line);
  tr.appendChild(cell);
  return tr;
}

const lines = (n) => `${n.toLocaleString("en-US")} ${n === 1 ? "line" : "lines"}`;

function drawFold(v, fold) {
  const size = fold.to - fold.from;
  const press = (how, label) => {
    const b = button("btn sm", label, () => openFold(v, fold, how));
    b.dataset.how = how;
    return b;
  };
  const buttons = [press("all", `Show all ${size.toLocaleString("en-US")}`)];
  if (size > FOLD_STEP) buttons.unshift(press("up", `${FOLD_STEP} more above`), press("down", `${FOLD_STEP} more below`));
  // Only a fold made by foldGap() can hold changed lines.
  const changed = v.changes.some((change) => change.from < fold.to && change.to > fold.from);
  return drawWide("gdiff-fold", `${lines(size)} ${changed ? "not shown, with changes among them" : "unchanged"}`, buttons);
}

function drawMore(v, left) {
  const more = button("btn sm", "Show more", () => {
    // In one column the new removed lines come in above added ones on show.
    const last = more.closest("tr").previousElementSibling;
    const top = last.getBoundingClientRect().top;
    v.limit += ROWS_AT_FIRST;
    sync(v);
    v.ui.scroll.scrollTop += last.getBoundingClientRect().top - top;
    const next = v.ui.slot.querySelector(".gdiff-more button");
    (next || v.ui.scroll).focus({ preventScroll: true });
  });
  return drawWide("gdiff-more", `${lines(left)} not shown yet`, [more]);
}

/* --------------------------------------------------------- opening a fold */

function openFold(v, fold, how) {
  const index = v.folds.indexOf(fold);
  const foldedRows = () => v.folds.reduce((sum, f) => sum + f.to - f.from, 0);
  const before = foldedRows();

  // Lines that appear above what the person was reading must not push it away:
  // the part under the fold stays put when they join it, and when nothing is
  // over the fold to join.
  const joinsBelow = how === "down" || (how === "all" && fold.from === 0);
  const anchor = joinsBelow ? nodeAt(v, fold.to) : null;
  const top = anchor && anchor.getBoundingClientRect().top;

  v.folds = unfold(v.folds, index, how);
  // Room for the lines just asked for, one step at most, so what was on show stays on show.
  v.limit += Math.min(before - foldedRows(), ROWS_AT_FIRST);
  sync(v);
  if (anchor && anchor.isConnected) v.ui.scroll.scrollTop += anchor.getBoundingClientRect().top - top;

  // The pressed button went with its row: on to the same one on what is left
  // of the fold, else to the next fold's first button, else the one before's.
  const rest = v.folds.find((f) => f.from >= fold.from && f.to <= fold.to);
  const near = rest || v.folds[index] || v.folds[index - 1];
  const row = near && v.drawn.get(`fold ${near.from} ${near.to}`);
  const next = row && ((rest && row.querySelector(`[data-how="${how}"]`)) || row.querySelector("button"));
  (next || v.ui.scroll).focus({ preventScroll: true });
}

/* ------------------------------------------------------ the reading place */

// Where the lines on show begin: under the headings, which stick to the top of
// the scrolling part.
const viewTop = (v) => v.ui.scroll.getBoundingClientRect().top + v.ui.slot.querySelector("thead").offsetHeight;

// The line nearest the top of the view, and how far below it the line starts:
// the first one on show, or the last one above when none does. A line is named
// by its number on disk, a removed one by its number in the last commit. Null at
// the very top, where there is no place to keep.
function readPlace(v) {
  if (!v.ui.scroll.scrollTop) return null;
  const top = viewTop(v);
  let above = null;
  // The rows on the page, top to bottom: one column shows a change's removed lines first.
  for (const node of v.ui.slot.querySelectorAll(".gdiff-row")) {
    const box = node.getBoundingClientRect();
    const place = { ...node.place, offset: box.top - top };
    if (box.bottom > top) return place;
    above = place;
  }
  return above;
}

// The table row that shows row `i` as it is on disk, else as it was.
const nodeAt = (v, i) => v.drawn.get(`row ${i}`) || v.drawn.get(`new ${i}`) || v.drawn.get(`old ${i}`);

// Draws the table with the line of the last place where it was, opening its
// fold and drawing more rows when it needs them.
function returnToPlace(v) {
  const at = v.place ? v.rows.findIndex((row) => row[v.place.side] && row[v.place.side].no === v.place.no) : -1;
  if (at >= 0) makeDrawable(v, at);
  sync(v);
  v.ui.scroll.scrollTop = 0;
  if (at < 0) return;
  const node = (v.place.side === "old" && v.drawn.get(`old ${at}`)) || nodeAt(v, at);
  v.ui.scroll.scrollTop = node.getBoundingClientRect().top - viewTop(v) - v.place.offset;
}

// Opens the folds holding rows `from` to `last` and raises the limit past them.
function makeDrawable(v, from, last = from) {
  v.folds = showRow(v.folds, from, last);
  const shownBefore = (at) => at - v.folds.reduce((sum, fold) => (fold.to <= at ? sum + fold.to - fold.from : sum), 0);
  if (shownBefore(from) - v.limit > FAR_ROWS) foldGap(v, from - FOLD_CONTEXT);
  while (v.limit <= shownBefore(last)) v.limit += ROWS_AT_FIRST;
}

// One fold from the first row past the limit up to row `to`, in place of the
// folds in between. Its buttons open it like any other.
function foldGap(v, to) {
  let from = v.limit;
  for (const fold of v.folds) {
    if (fold.from > from) break;
    from += fold.to - fold.from;
  }
  v.folds = [...v.folds.filter((fold) => fold.to <= from), { from, to }, ...v.folds.filter((fold) => fold.from >= to)];
}

/* ------------------------------------------------------- the view switches */

// Draws the table again under new switches, the same line at the top.
function redrawTable(v, change) {
  const place = v.rows ? readPlace(v) : null;
  change();
  if (!v.rows) return;
  v.place = place;
  v.drawn = new Map();
  v.stepTop = null;
  v.ui.slot.replaceChildren(drawTable(v));
  returnToPlace(v);
  findCurrent(v);
}

const remember = (v) => {
  looks.gitDiffView = writeDiffView(v);
  saveLooks();
};

function setWrap(v, on) {
  redrawTable(v, () => (v.wrap = on));
  remember(v);
}

function setOneColumn(v, on) {
  redrawTable(v, () => (v.oneColumn = on));
  remember(v);
}

function setWhole(v, on) {
  redrawTable(v, () => {
    v.whole = on;
    if (v.rows) v.folds = on ? [] : makeFolds(v.rows);
  });
}

function narrowNote({ label, input }) {
  input.disabled = NARROW.matches;
  label.title = NARROW.matches ? "The window is narrower than 900 pixels, so it shows one column." : "";
}

// The window was made narrower or wider than two sides need.
function applyColumns(v) {
  redrawTable(v, () => {
    v.ui.one.input.checked = isOneColumn(v);
    narrowNote(v.ui.one);
  });
  keepFocus(v);
}

/* ----------------------------------------------------------- the changes */

// The first table row of a change: its first removed line in one column, else
// its first line. For a change inside a fold, the fold.
function firstNode(v, change) {
  const fold = v.folds.find((f) => change.from >= f.from && change.from < f.to);
  if (fold) return v.drawn.get(`fold ${fold.from} ${fold.to}`) || null;
  if (isOneColumn(v)) {
    for (const side of ["old", "new"]) {
      for (let i = change.from; i < change.to; i++) {
        const node = v.drawn.get(`${side} ${i}`);
        if (node) return node;
      }
    }
    return null;
  }
  return v.drawn.get(`row ${change.from}`) || null;
}

// The last change that starts above the middle of the view, -1 when none does.
function changeAbove(v) {
  const box = v.ui.scroll.getBoundingClientRect();
  const middle = box.top + box.height / 2;
  let low = 0;
  let high = v.changes.length;
  while (low < high) {
    const at = (low + high) >> 1;
    const node = firstNode(v, v.changes[at]);
    // A change not drawn yet is below everything.
    if (node && node.getBoundingClientRect().top < middle) low = at + 1;
    else high = at;
  }
  return low - 1;
}

// The current change after a draw. At the very top that is the first one at
// most, so the changes below it can still be stepped to.
function findCurrent(v) {
  const found = v.changes.length ? changeAbove(v) : -1;
  setCurrent(v, v.ui.scroll.scrollTop ? found : Math.min(found, 0));
  // Only moving up or down from here counts again, not sideways.
  v.stepTop = v.ui.scroll.scrollTop;
}

// The person's own scrolling moves the current change; a step's does not.
function scrolled(v) {
  if (view !== v || !v.changes.length) return;
  if (v.stepTop !== null && Math.abs(v.ui.scroll.scrollTop - v.stepTop) < 2) return;
  v.stepTop = null;
  const index = changeAbove(v);
  if (index !== v.current) setCurrent(v, index);
}

function setCurrent(v, index) {
  v.current = index;
  paintCurrent(v);
  updateSteps(v);
}

function paintCurrent(v) {
  for (const node of v.ui.slot.querySelectorAll(".is-current")) node.classList.remove("is-current");
  const change = v.changes[v.current];
  if (!change) return;
  for (let i = change.from; i < change.to; i++) {
    for (const side of ["row", "old", "new"]) v.drawn.get(`${side} ${i}`)?.classList.add("is-current");
  }
}

// Disables a button without dropping the focus out of the window with it.
function setOff(v, button, off) {
  if (off && document.activeElement === button) v.ui.scroll.focus({ preventScroll: true });
  button.disabled = off;
}

// Whether a change starts inside a fold, so it has not been shown.
const isFolded = (v, change) => v.folds.some((fold) => change.from >= fold.from && change.from < fold.to);

function updateSteps(v) {
  const { prevChange, nextChange, position } = v.ui;
  const total = v.changes.length;
  position.hidden = !total;
  const text = v.current < 0 ? `${total} ${total === 1 ? "change" : "changes"}` : `${v.current + 1} of ${total}`;
  if (position.textContent !== text) position.textContent = text;
  setOff(v, prevChange, v.current < 0 || (v.current === 0 && !isFolded(v, v.changes[0])));
  setOff(v, nextChange, v.current >= total - 1);
}

function step(v, by) {
  // Going back from below a fold, the change hidden in it comes first.
  const hidden = by < 0 && v.current >= 0 && isFolded(v, v.changes[v.current]);
  const index = hidden ? v.current : v.current + by;
  const change = v.changes[index];
  if (!change) return;
  // The whole change, one step's worth of a very long one.
  makeDrawable(v, change.from, Math.min(change.to, change.from + ROWS_AT_FIRST) - 1);
  sync(v);
  keepFocus(v);
  const { scroll } = v.ui;
  const lead = Math.min(STEP_LEAD, scroll.clientHeight / 4);
  scroll.scrollTop += firstNode(v, change).getBoundingClientRect().top - viewTop(v) - lead;
  v.stepTop = scroll.scrollTop;
  setCurrent(v, index);
}

/* ------------------------------------------------------------- the files */

// The list is read each time, since the board may have changed behind the
// window. A file that left it leaves its place to the one after it.
function neighbor(v, by) {
  const files = v.host.files();
  const at = files.indexOf(v.path);
  if (at >= 0) v.index = at;
  // More than one file may have left, so the old place can be past the end.
  const here = Math.min(v.index, files.length);
  const to = at >= 0 ? at + by : by > 0 ? here : here - 1;
  return to >= 0 && to < files.length ? { path: files[to], index: to } : null;
}

function updateFiles(v) {
  setOff(v, v.ui.prevFile, !neighbor(v, -1));
  setOff(v, v.ui.nextFile, !neighbor(v, 1));
}

function changeFile(v, by) {
  const next = neighbor(v, by);
  if (!next) return updateFiles(v);
  const name = by > 0 ? "nextFile" : "prevFile";
  const pressed = document.activeElement === v.ui[name];
  openDiffWindow(v.host, next.path, { whole: v.whole, index: next.index });
  if (pressed && !view.ui[name].disabled) view.ui[name].focus();
}

/* -------------------------------------------------------------- the tick */

function updateTick(v) {
  const { checked, enabled, why } = v.host.tick(v.path);
  v.ui.tick.checked = checked;
  setOff(v, v.ui.tick, !enabled);
  if (v.ui.why.textContent !== why) v.ui.why.textContent = why;
}

/* -------------------------------------------------------------- the keys */

const TEXT_INPUTS = new Set(["text", "search", "url", "tel", "email", "password", "number"]);

function typing(node) {
  if (!node || !node.tagName) return false;
  return node.isContentEditable || node.tagName === "TEXTAREA" || node.tagName === "SELECT" || (node.tagName === "INPUT" && TEXT_INPUTS.has(node.type));
}

// n and p step through the changes, ] and [ through the files.
function keys(e) {
  if (!view || e.defaultPrevented || typing(e.composedPath()[0])) return;
  const key = e.key.toLowerCase();
  // Many keyboards need AltGr for the brackets, which reads as Ctrl and Alt.
  const bracketByAltGr = (key === "[" || key === "]") && e.getModifierState("AltGraph");
  if ((e.ctrlKey || e.altKey || e.metaKey) && !bracketByAltGr) return;
  if (key === "n") step(view, 1);
  else if (key === "p") step(view, -1);
  else if (key === "]") changeFile(view, 1);
  else if (key === "[") changeFile(view, -1);
  else return;
  e.preventDefault();
}
