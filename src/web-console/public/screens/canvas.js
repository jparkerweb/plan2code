// Plan2Code Web Console - the Canvas screen: the top bar's button, the full-screen dialog, its board tabs, the Boards panel, the tool strip, the board on show, the agent's lock on it, the notices of what the agent did, and the panel Ask is drawn in.
//
// The dialog sits outside #main, so an agent post never redraws it. The boards
// themselves are on disk, and the page's copies are canvas/store.js's: this file
// draws the list, keeps which are open, and sends what the person does. Which group
// a board shows in and which tabs fit are canvas/board-list.js's rules; what is on
// a board is drawn by canvas/cards.js and moved by canvas/input.js; the words
// about a lock or a set of changes are canvas/record.js's. Nothing
// here reaches the agent, so all of it works with no agent running.

import { boardMarks, defaultFeature, editedWords, featureNames, filterBoards, groupBoards, groupTargets, movedWords, tabsToShow, titleProblem } from "../canvas/board-list.js";
import { boardAsks, starterLabel, starterText, startersOffered } from "../canvas/asks.js";
import { DEFAULT_SIZE, titleOf } from "../canvas/board-core.js";
import {
  closeEditor, drawBoard as drawCards, editable, editing, holdTyping, inEditor, keepBelow, kindOf, lostBoard, mountCards, moveKept, openItem, outline, outlining, resumeTyping,
} from "../canvas/cards.js";
import { askTakes, fillAsk, setBoardAsks, setBoardContext, setBoardOpener, setCanvasAskOpener, setCanvasBoardOpener } from "../canvas/context.js";
import { closeReader, fileSize, pickBoard, pickFile, watchFiles } from "../canvas/file-cards.js";
import { typing, wireInput } from "../canvas/input.js";
import { deleteWords, keepBoard, keepFacts, keepWords, saveCopy, unkeepBoard, unkeepWords } from "../canvas/keep.js";
import { makeLayer } from "../canvas/layer.js";
import { NEWER, WAIT, changeBoard, onLine, roomAt, send, settled, turnSet } from "../canvas/ops.js";
import { pickPictures, wirePictures } from "../canvas/pictures.js";
import { REFUSED, SINCE, goneLines, keptLines, landedSets, lockView, noticeText, setLines, unseenSets, whyNot, whyNotTurned } from "../canvas/record.js";
import { endPages } from "../canvas/page-cards.js";
import { clear, forgetSelection, select as selectItems, onChange as onSelection, selectOn, selected } from "../canvas/selection.js";
import {
  boardList, cachedBoard, checkBoard, deleteBoard, forgetBoard, listIsStale, loadBoard, loadBoards, moveGroup, newBoard, onBoard, onBoards, saveUi, showBoard, takeBoardBack,
} from "../canvas/store.js";
import { el, icon } from "../render.js";
import { overviewSpec, sessionEnded } from "../selectors.js";
import { isAgentless } from "../skills.js";
import { page, redraw } from "../state.js";

const $ = (id) => document.getElementById(id);

const NEW_TITLE = "Untitled board";
const OPEN_MAX = 12; // as many tabs as the store keeps
const RECENT_MAX = 8;
const TAB_WIDTH = 180; // .cv-tab in canvas.css
const MORE_WIDTH = 90;
const CHECK_MS = 2000;
const SEARCH_PAUSE_MS = 200;
const VIEW_PAUSE_MS = 500;
const LINE_MS = 6000;
const ZOOM_STEP = 1.25;
const LOCK_CHECK_MS = 1000;
const NOTICES_MAX = 3;
const SELECTED_MAX = 20; // the cards a message in Ask names

// The strip is drawn short, with its last tools under More, in a board area lower than
// this: the smallest app window, 600 tall, leaves 556.
const TOOLS_ROOM = 560;
const FOLDED = 3;

const HINT = "Drag the board to move around. Shift and drag selects.";
const LOST = "This board's file is gone from the project.";
const MOVING = "The board is being moved. One moment.";
const NO_PRIVATE = "Private boards stay with this folder on this machine. Keep a board to take it with the repository.";
const FILTERS = [["all", "All"], ["kept", "Kept"], ["private", "Private"]];
// A note starts yellow, so it reads as one; a link needs an address, and its box opens with this one selected.
const TOOLS = [
  { name: "Text card", icon: "card", size: DEFAULT_SIZE.text, op: { kind: "text" } },
  { name: "Note", icon: "note", size: DEFAULT_SIZE.note, op: { kind: "text", look: "note", color: "3" } },
  { name: "Picture", icon: "picture", act: pickPictures },
  { name: "Region", icon: "region", arm: "region", how: "Drag a box on the board to draw one." },
  { name: "Arrow", icon: "arrow", arm: "arrow", how: "Drag from one item to another to join them." },
  { name: "Web link", icon: "link", size: DEFAULT_SIZE.link, op: { kind: "link", url: "https://example.com" } },
  { name: "Project file", icon: "file", act: () => pickFile(addFile) },
  { name: "Link to a board", icon: "board", act: () => pickBoard(active, recent, addLink) },
];

// `ready` once the tabs of this opening are known; `silent` when the server did
// not answer for the list. `open` has the tab opened last at its end.
let ready = false;
let silent = false;
let open = [];
let active = null;
let recent = [];

// What is folded out: the panel; one menu, named by `at` ("new", "more", "tools" or a
// row's key), with a row's `step`; and the one title being typed, in its tab
// (`row` null) or in its row.
let panelOpen = false;
let menu = null;
let naming = null;

let query = "";
let found = null; // the search's answer; `false` when it could not be had
let which = "all"; // the Boards panel's filter
let finishedOpen = false; // the Finished section, for this opening of the canvas
let notice = "";
let making = false;
let lostTabs = []; // tabs of lost boards, held while the canvas is closed: only closing a tab lets its copy go
const moving = new Set(); // boards being kept or moved back
const saving = new Set(); // lost boards being saved as a private copy
let checkTimer = null;
let searchTimer = null;
let following = new Map(); // open board -> stops following it

let layer = null; // canvas/layer.js's, made once
let input = null; // canvas/input.js's
let short = false; // the last tools are under More
let shown = null; // the board the layer is showing
let views = {}; // board id -> where the person was looking, newer than the list's
let lastView = null; // as last remembered, or as the board opened
let viewTimer = null;
let lineTimer = null; // while a line that a click does not put away is up

// The agent's sets, by id. The notices of a board stay up until they are
// dismissed, also once they have been seen, which is what the tab's dot is about.
let lockTimer = null; // while a lock cannot be taken back yet
let seenAt = {}; // board id -> when the person last looked, newer than the list's
const notices = new Map(); // board id -> Set of the sets with a notice
const handled = new Set(); // dismissed, or Show me, Undo or Put it back was pressed
const dismissed = new Set();
const turning = new Set(); // an Undo or a Put it back is on its way
const folds = new Map(); // set id -> { out, lines }: its cards folded out, and the lines under it

// Ask beside the board: open or folded (null until this opening's memory is back
// or the person has pressed the button), and the board Ask was last drawn for.
let askOpen = null;
let forAsk = false; // this opening came from a starter in the console's Ask
let wanted = null; // the board this opening was asked to show
let askedFor = "";

/** Drawn from the render pass: on every workflow, and never disabled, since boards need no agent. */
export function renderCanvasButton() {
  const btn = $("btn-canvas");
  btn.hidden = false;
  btn.disabled = false;
  if (!$("canvas-modal").open) return;
  drawAsk();
  drawEmpty(); // its starters follow whether there is an agent to take them
}

/* ---------------------------------------------------- Ask beside the board */

const asking = () => Boolean(askOpen) && $("canvas-modal").open && !isAgentless(page.S?.workflow);

/** Where Ask is drawn while the canvas is open with its panel unfolded, else null. screens/core.js draws it. */
export const canvasAskSlot = () => (asking() ? $("canvas-ask-body") : null);

// The panel's frame. The point in the middle of the board stays there as the board's area changes width.
function drawAsk() {
  const on = asking();
  $("canvas-ask-open").hidden = isAgentless(page.S?.workflow);
  $("canvas-ask-open").setAttribute("aria-expanded", String(on));
  if (on !== $("canvas-ask").hidden) return;
  const was = layer.size().width;
  $("canvas-modal").classList.toggle("is-asking", on);
  $("canvas-ask").hidden = !on;
  layer.measure();
  if (!shown) return;
  const { x, y, z } = layer.view();
  layer.setView({ x: x + (layer.size().width - was) / 2, y, z });
}

function foldAsk(on) {
  askOpen = on;
  saveUi({ askOpen: on });
  drawAsk();
  redraw();
  if (on) $("ask-input")?.field?.focus();
  else $("canvas-ask-open").focus();
}

// The board on show, for a message typed beside it.
function context() {
  const have = $("canvas-modal").open && active && cachedBoard(active);
  if (!have) return null;
  const { title, nodes, edges } = have.board;
  const picked = new Set(selected());
  const items = [...nodes, ...edges].filter((n) => picked.has(n.id));
  return {
    id: active,
    title,
    path: have.file,
    selected: items.slice(0, SELECTED_MAX).map((n) => ({ id: n.id, title: String(titleOf(n)) })),
    selectedCount: items.length,
  };
}

// The ready-made asks about the board on show.
function asksNow() {
  const have = $("canvas-modal").open && active && cachedBoard(active);
  if (!have) return [];
  const board = { ...have.board, fixed: Boolean(whyWait(active)) };
  const picked = new Set(selected());
  const selectedCount = board.nodes.filter((n) => picked.has(n.id) && n.type !== "group").length; // cards, not arrows or regions
  return boardAsks({ workflow: page.S?.workflow, specDir: overviewSpec(), board, selectedCount });
}

// Whether there is an agent to take an ask, and Ask can be typed in.
const hasAgent = () => !isAgentless(page.S?.workflow) && !sessionEnded() && askTakes();

// A press on a starter: Ask unfolds, and the words go in its box.
function useStarter(id, onBoard) {
  if (!asking()) foldAsk(true);
  fillAsk(starterText(id, { onBoard, feature: defaultFeature({ specDir: overviewSpec() }) }));
}

// Ask names the board on show and offers asks about it, so it is drawn again when any of that changes.
function askFollows() {
  const have = active && cachedBoard(active);
  const now = have ? JSON.stringify([active, have.board.title, asksNow()]) : "";
  if (now === askedFor) return;
  askedFor = now;
  if (asking()) redraw();
}

/* --------------------------------------------------------------- drawing */

const drawnAs = new WeakMap(); // host -> what it was last drawn from

// Puts `make()`'s nodes in `host`, unless `from` is what they were last drawn
// from: a redraw between a press and its release would lose the click. Focus
// stays on the same control, and the cursor in a title being typed.
function put(host, from, make) {
  const key = JSON.stringify(from);
  if (drawnAs.get(host) === key) return;
  drawnAs.set(host, key);
  const had = host.contains(document.activeElement) ? document.activeElement : null;
  const name = had?.dataset.focus;
  const cursor = had && had === naming?.input ? [had.selectionStart, had.selectionEnd] : null;
  host.replaceChildren(...make());
  if (!name) return;
  focusOn(name);
  if (cursor) naming?.input.setSelectionRange(...cursor);
}

function focusOn(name) {
  $("canvas-modal").querySelector(`[data-focus="${CSS.escape(name)}"]`)?.focus();
}

// With `why`, the control waits: it is grayed, its tip says why, and a press does nothing.
function button(className, text, name, act, why = "") {
  const b = el("button", className, text);
  b.type = "button";
  b.dataset.focus = name;
  if (why) {
    b.setAttribute("aria-disabled", "true");
    b.title = why;
  } else b.addEventListener("click", act);
  return b;
}

const listed = (id) => boardList()?.boards.find((b) => b.id === id);
const titleFor = (id) => cachedBoard(id)?.board.title ?? listed(id)?.title ?? "Opening…";

// A board that is open here is known better than from the list.
function lockOf(id) {
  const have = cachedBoard(id);
  if (have) return have.lock;
  return listed(id)?.locked ? { by: listed(id).locked, since: listed(id).lockedSince } : null;
}
const isLost = (id) => Boolean(cachedBoard(id)?.lost);
const isBusy = (id) => !isLost(id) && lockOf(id)?.by === "agent";

// Why a board cannot be changed now, or "".
function whyWait(id) {
  if (isLost(id)) return LOST;
  if (moving.has(id)) return MOVING;
  if ((cachedBoard(id)?.board ?? listed(id))?.readOnly) return NEWER;
  return isBusy(id) ? WAIT : "";
}

function draw() {
  drawTabs();
  drawPanel();
  drawLock();
  drawSets();
  drawBoard();
  askFollows();
}

// One line about what just happened, in the panel while it covers the board.
function say(text) {
  clearTimeout(lineTimer);
  lineTimer = null;
  notice = text;
  $("canvas-list-note").textContent = panelOpen ? text : "";
  $("canvas-note").textContent = panelOpen ? "" : text;
}

// A line about a change that was not saved: it may arrive during the next
// press, so it stays its time whatever is clicked.
function sayAwhile(text) {
  say(text);
  lineTimer = setTimeout(() => say(""), LINE_MS);
}

function drawBoard() {
  const have = active && cachedBoard(active);
  drawItems(have?.board ?? null);
  drawEmpty();
  $("canvas-board").setAttribute("aria-label", active ? titleFor(active) : "Board");
}

// What the middle of the board says while there is nothing on it.
function drawEmpty() {
  const have = active && cachedBoard(active);
  let lines = [];
  if (!ready) lines = silent ? ["The boards could not be loaded.", "The console is not answering. This tries again by itself."] : [];
  else if (!active) lines = ["No board is open.", "Pick one from Boards, or make a new one with +."];
  else if (have && !have.board.nodes.length) lines = ["Nothing on this board yet.", "Add a card from the strip on the left, or ask the agent to lay something out."];
  // A board with nothing on it offers to be filled.
  const empty = ready && have && !have.board.nodes.length && !have.board.readOnly && !whyWait(active) && hasAgent();
  const starters = empty ? startersOffered(overviewSpec()) : [];
  put($("canvas-empty"), [lines, starters], () => {
    const out = lines.map((line, i) => el("p", i ? "cv-empty-more" : "cv-empty-line", line));
    if (!starters.length) return out;
    const box = el("div", "cv-empty-starters");
    for (const id of starters) box.append(button("btn sm", starterLabel(id), `starter:${id}`, () => useStarter(id, true)));
    return [...out, box];
  });
  $("canvas-empty").hidden = !lines.length;
}

/* ------------------------------------------ the lock, and what the agent did */

// The strip under the tabs. It is looked at again every second, for the button that comes later.
function drawLock() {
  const host = $("canvas-lock");
  const have = active && cachedBoard(active);
  const lost = Boolean(have?.lost);
  const newer = !lost && Boolean(have?.board.readOnly);
  const view = have && !newer && !lost ? lockView(have.lock) : null;
  clearTimeout(lockTimer);
  lockTimer = view && !view.takeBack ? setTimeout(drawLock, LOCK_CHECK_MS) : null;
  const had = host.contains(document.activeElement);
  host.hidden = !view && !newer && !lost;
  put(host, [newer, view, lost && [active, saving.has(active)]], () => {
    if (lost) {
      const id = active;
      return [
        el("p", "cv-lock-line", LOST),
        button("btn xs primary", "Save a private copy", "lost-save", () => keepLost(id), saving.has(id) ? "One moment." : ""),
        button("btn ghost xs", "Close", "lost-close", () => {
          closeTab(id);
          focusOn(active ? `tab:${active}` : "new");
        }),
      ];
    }
    if (newer) return [el("p", "cv-lock-line", NEWER)];
    if (!view) return [];
    const spin = el("span", "cv-spin");
    spin.setAttribute("aria-hidden", "true");
    return [
      spin,
      el("p", "cv-lock-line", "The agent is changing this board. You can pan, zoom and read; editing comes back when it is done."),
      ...(view.takeBack ? [button("btn xs", "Take the board back", "take-back", takeBack)] : []),
      button("btn ghost xs", "Back to the console", "lock-leave", () => $("canvas-modal").close()),
    ];
  });
  if (had && host.hidden) $("canvas-board").focus({ preventScroll: true });
}

// The private copy takes the lost board's tab, where the person was looking kept.
async function keepLost(id) {
  if (saving.has(id)) return;
  saving.add(id);
  draw();
  const made = await saveCopy(id);
  saving.delete(id);
  if (!made.ok) {
    sayAwhile(whyNot(made));
    return draw();
  }
  const next = made.board.id;
  const at = open.indexOf(id);
  if (at < 0 || !$("canvas-modal").open) return draw(); // the tab was closed: the copy is in the list
  const view = id === shown ? layer.view() : (views[id] ?? boardList()?.ui.views[id]);
  keepView();
  if (view) {
    views[next] = view;
    saveUi({ views: { [next]: view } });
  }
  lostBoard(id, made.board); // words caught before the file went away may not be in the copy
  open[at] = next;
  if (active === id) active = next;
  recent = [next, ...recent.filter((r) => r !== id)].slice(0, RECENT_MAX);
  follow();
  forgetBoard(id);
  forgetSelection(id);
  remember();
  draw();
  focusOn(`tab:${next}`);
  const missing = made.picturesMissing;
  if (missing > 0) sayAwhile(`${missing === 1 ? "1 picture" : `${missing} pictures`} could not be brought along.`);
}

// What was being typed when the file went away shows on the held copy, and so goes into a private copy.
function showTyped(id, { id: item, field, text }) {
  const have = cachedBoard(id);
  if (!have?.lost) return;
  const put = (list) => list.map((n) => (n.id === item ? { ...n, [field]: text } : n));
  showBoard(id, { ...have.board, nodes: put(have.board.nodes), edges: put(have.board.edges) });
}

async function takeBack() {
  const done = await takeBoardBack(active);
  if (!done.ok) sayAwhile(whyNot(done));
}

const newest = (a, b) => (Date.parse(a ?? "") > (Date.parse(b ?? "") || 0) ? a : b);
const lookedAt = (id) => newest(seenAt[id], boardList()?.ui.seen[id]);

// A board's sets whose changes are over. One that is not read here has its newest in the list.
const setsOf = (id) => landedSets(cachedBoard(id)?.sets ?? boardList()?.sets.filter((s) => s.board === id) ?? [], lockOf(id));
const unseen = (id) => unseenSets(setsOf(id), lookedAt(id));

// One notice was dealt with. The board counts as looked at once all are: up to
// its newest set here, so one that lands this moment still gets its own.
function deal(id, setId) {
  handled.add(setId);
  const left = unseen(id);
  if (left.length && left.every((s) => handled.has(s.id))) {
    seenAt[id] = left[0].at;
    saveUi({ seen: { [id]: seenAt[id] } });
  }
  draw();
}

function drawSets() {
  const id = active;
  const have = id && cachedBoard(id);
  const up = notices.get(id) ?? new Set();
  if (have) {
    for (const s of unseen(id)) if (!dismissed.has(s.id)) up.add(s.id);
    notices.set(id, up);
  }
  const sets = have ? setsOf(id).filter((s) => up.has(s.id)) : [];
  const first = sets.slice(0, NOTICES_MAX);
  const why = id ? whyWait(id) : "";
  const from = [id, why, sets.length, first.map((s) => [s.id, noticeText(s), s.canPutBack, turning.has(s.id), folds.get(s.id)])];
  put($("canvas-sets"), from, () => [
    ...first.map((s) => noticeNode(id, s, why)),
    ...(sets.length > first.length ? [el("p", "cv-set-rest", `and ${sets.length - first.length} more`)] : []),
  ]);
}

function noticeNode(id, set, why) {
  const { out = false, lines = [] } = folds.get(set.id) ?? {};
  const box = el("div", "cv-set");
  const row = el("div", "cv-set-row");
  const line = button("cv-set-line", noticeText(set), `set:${set.id}`, () => {
    folds.set(set.id, { lines, out: !out });
    draw();
  });
  line.title = "What happened to each card";
  line.setAttribute("aria-expanded", String(out));
  const wait = why || (turning.has(set.id) ? "One moment." : "");
  const x = button("cv-set-x", "", `set-x:${set.id}`, () => {
    dismissed.add(set.id);
    notices.get(id)?.delete(set.id);
    folds.delete(set.id);
    deal(id, set.id);
    $("canvas-board").focus({ preventScroll: true });
  });
  x.append(icon("close"));
  x.title = "Dismiss";
  x.setAttribute("aria-label", "Dismiss");
  row.append(line);
  if (set.state === "undone") row.append(button("btn xs", "Put it back", `turn:${set.id}`, () => turn(id, set.id, true), wait || (set.canPutBack ? "" : SINCE)));
  else {
    if (set.cards.length) row.append(button("btn xs", "Show me", `show:${set.id}`, () => showSet(id, set)));
    row.append(button("btn xs", "Undo", `turn:${set.id}`, () => turn(id, set.id, false), wait));
  }
  row.append(x);
  box.append(row);
  if (out) {
    const list = el("ul", "cv-set-list");
    list.append(...setLines(set).map((text) => el("li", "", text)));
    box.append(list);
  }
  box.append(...lines.map((text) => el("p", "cv-set-more", text)));
  return box;
}

const underSet = (setId, lines) => folds.set(setId, { ...folds.get(setId), lines });

// Frames and outlines what is still there of a set. An arrow is framed by the items it joins.
function showSet(id, set) {
  const { nodes, edges } = cachedBoard(id).board;
  const ids = set.cards.map((c) => c.id);
  const there = [...nodes, ...edges].filter((n) => ids.includes(n.id));
  const framed = there.flatMap((n) => (n.fromNode === undefined ? [n.id] : [n.fromNode, n.toNode]));
  underSet(set.id, goneLines(set, (card) => there.some((n) => n.id === card)));
  deal(id, set.id);
  // After the notices are drawn, so nothing is framed behind them.
  if (nodes.some((n) => framed.includes(n.id))) layer.fit(framed, $("canvas-sets").offsetHeight);
  outline(there.map((n) => n.id));
}

async function turn(id, setId, back) {
  if (turning.has(setId)) return;
  turning.add(setId);
  draw();
  const came = await turnSet(id, setId, { back });
  turning.delete(setId);
  if (came.ok) {
    outline([]);
    underSet(setId, keptLines(came.kept, id));
    return deal(id, setId);
  }
  if (!(came.refused === "locked" && isBusy(id))) sayAwhile(whyNotTurned(came)); // the strip says it
  draw();
}

/* ----------------------------------------------------- the board on show */

// Whether the person is at something else, which a card opening by itself would take the keyboard from.
const elsewhere = () => panelOpen || naming || menu || typing([document.activeElement ?? document.body]) || Boolean(document.querySelector("dialog[open]:not(#canvas-modal)"));

// Frames every card, below the notices.
const fitAll = () => layer.fit(undefined, $("canvas-sets").offsetHeight);

function drawItems(board) {
  const why = board ? whyWait(active) : "";
  const locked = Boolean(board) && isBusy(active);
  const lost = Boolean(board) && isLost(active);
  $("canvas-board").classList.toggle("is-locked", Boolean(why));
  if (why) {
    input.letGo();
    // Before the board is drawn, which may hold the agent's changes already.
    if (lost) {
      endPages();
      const id = active;
      const typed = holdTyping(id, cachedBoard(id).lost);
      if (typed) queueMicrotask(() => showTyped(id, typed)); // after this drawing
    } else if (locked) holdTyping(active, lockOf(active).since);
    else closeEditor();
  }
  selectOn(active);
  if (board && shown !== active) {
    keepView();
    shown = active;
    input.arm(null);
    drawCards(null); // before the view moves, so nothing of the last board is drawn for it
    layer.measure();
    const view = views[active] ?? boardList()?.ui.views[active];
    if (view) layer.setView(view);
    else fitAll();
    lastView = layer.view(); // where a board opens is no choice of the person's
  } else if (!board) {
    keepView();
    shown = null;
  }
  drawCards(board, { refused: board?.refused, why });
  watchFiles(board ? active : null);
  for (const id of ["canvas-zoom-out", "canvas-zoom-in", "canvas-fit"]) $(id).disabled = !board;
  if (!editable()) input.arm(null);
  drawTools();
  if (board && !locked && !lost && !moving.has(active)) {
    keepBelow($("canvas-sets").offsetHeight); // the set that just landed has its notice up already
    resumeTyping(cachedBoard(active).sets, !elsewhere());
  }
}

function viewMoved({ z }) {
  $("canvas-zoom-at").textContent = `${Math.round(z * 100)}%`;
  clearTimeout(viewTimer);
  viewTimer = shown && setTimeout(keepView, VIEW_PAUSE_MS);
}

// Remembers where the person is looking, when that moved since the last time.
function keepView() {
  if (!viewTimer) return;
  clearTimeout(viewTimer);
  viewTimer = null;
  const now = layer.view();
  if (lastView.x === now.x && lastView.y === now.y && lastView.z === now.z) return;
  views[shown] = lastView = now;
  saveUi({ views: { [shown]: now } });
}

// Puts a new item in free room near the middle of what is in view, ready to be typed in.
function addItem({ size, op }, { edit = true } = {}) {
  if (!editable()) return;
  const { board } = cachedBoard(active);
  const seen = layer.seen();
  const at = roomAt(board, size, { x: seen.x + seen.width / 2, y: seen.y + seen.height / 2 });
  const added = send(active, [{ op: "add", ...op, place: at }]);
  if (!added.ok) return;
  const [id] = added.ids;
  selectItems([id]);
  layer.reveal({ ...at, ...size }, $("canvas-sets").offsetHeight);
  if (edit) openItem(id);
}

// A file card has nothing to type, so it is added and left selected.
function addFile({ kind, file }) {
  addItem({ size: fileSize(kind), op: { kind, file } }, { edit: false });
  $("canvas-board").focus({ preventScroll: true });
}

function addLink({ board, title }) {
  addItem({ size: fileSize("board"), op: { kind: "board", board, text: title } }, { edit: false });
  $("canvas-board").focus({ preventScroll: true });
}

// Region and Arrow wait for a drag on the board; a second press puts them away.
function useTool(tool) {
  if (menu?.at === "tools") {
    setMenu(null);
    focusOn("tools");
  }
  if (tool.arm) return input.arm(input.armed() === tool.arm ? null : tool.arm);
  input.arm(null);
  if (tool.act) tool.act();
  else addItem(tool);
}

function toolButton(tool, className = "cv-tool") {
  const why = active ? whyWait(active) : "";
  const b = button(className, "", `tool:${tool.icon}`, () => useTool(tool), why);
  b.append(icon(tool.icon));
  if (className === "cv-tool") b.setAttribute("aria-label", tool.name);
  else b.append(tool.name);
  b.disabled = !why && !editable();
  b.title = why || [`${tool.name}.`, tool.how, HINT].filter(Boolean).join(" ");
  if (tool.arm) b.setAttribute("aria-pressed", String(input.armed() === tool.arm));
  return b;
}

function drawTools() {
  const why = active ? whyWait(active) : "";
  const out = short && !why && menu?.at === "tools";
  const from = [editable(), why, short, out, input.armed()];
  put($("canvas-tools"), from, () => {
    if (!short) return TOOLS.map((tool) => toolButton(tool));
    return [...TOOLS.slice(0, -FOLDED).map((tool) => toolButton(tool)), moreTools(TOOLS.slice(-FOLDED), out, why)];
  });
}

function moreTools(tools, out, why) {
  const box = el("div", "cv-tools-more");
  const toggle = button("cv-tool", "⋯", "tools", () => {
    setMenu(out ? null : { at: "tools" });
    focusOn(out ? "tools" : `tool:${tools[0].icon}`);
  }, why);
  toggle.dataset.menu = "";
  toggle.title = why || "More tools";
  toggle.setAttribute("aria-label", "More");
  toggle.setAttribute("aria-expanded", String(out));
  toggle.classList.toggle("is-on", tools.some((tool) => tool.arm && tool.arm === input.armed()));
  toggle.disabled = !why && !editable();
  box.append(toggle);
  if (!out) return box;
  const list = el("div", "cv-menu is-side");
  list.dataset.menu = "";
  list.append(...tools.map((tool) => toolButton(tool, "cv-menu-item cv-tool-item")));
  box.append(list);
  return box;
}

/* ------------------------------------------------------------------ tabs */

// How many tabs fit, with room kept for the "more" button when not all do.
function tabRoom() {
  const width = $("canvas-strip").clientWidth;
  const all = Math.max(1, Math.floor(width / TAB_WIDTH));
  return open.length <= all ? all : Math.max(1, Math.floor((width - MORE_WIDTH) / TAB_WIDTH));
}

function drawTabs() {
  const { shown, more } = tabsToShow(open, active, tabRoom());
  const naked = (ids) => ids.map((id) => [id, titleFor(id), markOf(id), tipOf(id)]);
  const typing = naming && !naming.row ? [naming.id, naming.error] : null;
  put($("canvas-tabs"), [naked(shown), active, typing], () => shown.map(tabNode));
  const out = menu?.at === "more";
  put($("canvas-more"), [naked(more), out], () => (more.length ? moreNodes(more, out) : []));
}

// What a tab says beside its title: "busy" while the agent changes the board, "new" while it holds changes not seen yet.
function markOf(id) {
  if (isBusy(id)) return "busy";
  return unseen(id).length ? "new" : "";
}

// A tab's tip says where its board lives, too.
function tipOf(id) {
  const entry = listed(id);
  const kept = cachedBoard(id)?.kept ?? entry?.kept;
  const marks = kept ? boardMarks({ ...entry, kept }) : [];
  return marks.length ? `${titleFor(id)} (${marks.join(", ")})` : titleFor(id);
}

function markNodes(mark) {
  if (!mark) return [];
  const node = el("span", mark === "busy" ? "cv-spin" : "cv-dot");
  node.setAttribute("role", "img");
  node.title = mark === "busy" ? "The agent is changing this board" : "The agent changed this board";
  node.setAttribute("aria-label", node.title);
  return [node];
}

function tabNode(id) {
  const on = id === active;
  const title = titleFor(id);
  const tab = el("div", "cv-tab");
  tab.setAttribute("role", "presentation");
  tab.classList.toggle("is-on", on);
  if (naming && !naming.row && naming.id === id) {
    tab.append(...nameNodes());
    return tab;
  }
  const pick = button("cv-tab-pick", title, `tab:${id}`, () => select(id));
  pick.title = tipOf(id);
  pick.setAttribute("role", "tab");
  pick.setAttribute("aria-selected", String(on));
  pick.setAttribute("aria-controls", "canvas-board");
  pick.tabIndex = on ? 0 : -1;
  pick.addEventListener("dblclick", () => id === active && startNaming(id));
  pick.addEventListener("keydown", (e) => tabKey(e, id));
  const x = button("cv-tab-x", "", `x:${id}`, () => {
    closeTab(id);
    focusOn(active ? `tab:${active}` : "new");
  });
  x.append(icon("close"));
  x.title = "Close this tab";
  x.setAttribute("aria-label", `Close ${title}`);
  x.tabIndex = on ? 0 : -1;
  tab.append(...markNodes(markOf(id)), pick, x);
  return tab;
}

function tabKey(e, id) {
  const tabs = [...$("canvas-tabs").querySelectorAll('[role="tab"]')];
  const at = tabs.indexOf(e.currentTarget);
  const to = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: tabs.length - 1 }[e.key];
  if (to !== undefined) {
    e.preventDefault();
    tabs[to]?.focus();
  } else if (e.key === "F2" && id === active) {
    e.preventDefault();
    startNaming(id);
  }
}

function moreNodes(more, out) {
  const toggle = button("btn ghost xs", `${more.length} more`, "more", () => setMenu(out ? null : { at: "more" }));
  toggle.dataset.menu = "";
  toggle.setAttribute("aria-expanded", String(out));
  const marks = more.map(markOf);
  toggle.prepend(...markNodes(marks.find((m) => m === "busy") ?? marks.find(Boolean)));
  if (!out) return [toggle];
  const box = el("div", "cv-menu");
  box.dataset.menu = "";
  box.append(
    ...more.map((id) => {
      const b = button("cv-menu-item", titleFor(id), `more:${id}`, () => {
        select(id);
        focusOn(`tab:${id}`);
      });
      b.prepend(...markNodes(markOf(id)));
      return b;
    })
  );
  return [toggle, box];
}

const remember = () => saveUi({ open, last: active, recent });

// Follows every open board, so one changed or deleted anywhere shows here, and
// the lost boards held while the canvas is closed: the store holds the copy of a
// board that is followed, also when its file comes back and goes again.
function follow() {
  const wanted = [...open, ...lostTabs];
  for (const [id, stop] of following) {
    if (wanted.includes(id)) continue;
    stop();
    following.delete(id);
  }
  const hear = (id) => (entry) => {
    if (!$("canvas-modal").open) return;
    if (entry) draw();
    else goneBoard(id);
  };
  for (const id of wanted) if (!following.has(id)) following.set(id, onBoard(id, hear(id)));
}

function goneBoard(id) {
  const shownNow = id === active;
  closeTab(id);
  if (shownNow) clear(); // the next key was meant for the board that is gone, not for what is selected on the one beside it
  lostBoard(id);
}

function select(id) {
  menu = null;
  if (id !== active || !open.includes(id)) {
    closeEditor();
    if (!open.includes(id)) addTab(id);
    active = id;
    recent = [id, ...recent.filter((r) => r !== id)].slice(0, RECENT_MAX);
    follow();
    remember();
    checkBoard(id);
  }
  draw();
}

// A lost board's tab is the only way to its held copy, so it is never the one
// pushed out to make room.
function addTab(id) {
  open = [...open, id];
  while (open.length > OPEN_MAX) {
    const drop = open.find((o) => o !== id && !isLost(o));
    if (!drop) return;
    open = open.filter((o) => o !== drop);
  }
}

// Takes a board's tab away; the board itself stays. The one beside it takes over.
function closeTab(id) {
  const at = open.indexOf(id);
  if (at < 0) return;
  const lost = isLost(id);
  if (id === active) closeEditor(); // while there is still a copy to change
  open = open.filter((o) => o !== id);
  if (naming?.id === id && !naming.row) naming = null; // drawPanel() ends one in a row
  if (active === id) active = open[at] ?? open[at - 1] ?? null;
  follow();
  forgetBoard(id);
  forgetSelection(id);
  if (lost) lostBoard(id);
  remember();
  if (active) checkBoard(active);
  draw();
}

/* ------------------------------------------------------- typing a title */

function startNaming(id, row = null) {
  if (whyWait(id)) return say(whyWait(id));
  const was = titleFor(id);
  const input = el("input", "cv-name is-compact");
  input.type = "text";
  input.value = was;
  input.autocomplete = "off";
  input.spellcheck = false;
  input.dataset.focus = "name";
  input.setAttribute("aria-label", "Board title");
  input.setAttribute("aria-describedby", "canvas-name-error");
  input.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229 || (e.key !== "Enter" && e.key !== "Tab")) return; // 229: WebKit, on the Enter that picks a word
    e.preventDefault();
    saveName(true);
  });
  menu = null;
  naming = { id, row, was, input, error: "", saving: false };
  draw();
  input.focus();
  input.select();
}

function nameNodes() {
  const error = el("p", "cv-name-error", naming.error);
  error.id = "canvas-name-error";
  error.setAttribute("role", "alert");
  naming.input.classList.toggle("invalid", Boolean(naming.error));
  return [naming.input, error];
}

function endNaming() {
  const { id, row, input } = naming;
  const here = document.activeElement === input;
  naming = null;
  draw();
  if (here) focusOn(row ? `row:${row}` : `tab:${id}`);
}

// Enter keeps the box, with a line under it, until the title is saved. A click
// elsewhere closes it at once, and a title that was not saved is said as a line.
async function saveName(stay) {
  const mine = naming;
  if (mine.saving) return;
  const title = mine.input.value.replace(/\s+/g, " ").trim();
  if (title === mine.was) return endNaming();
  const refuse = (line) => {
    if (naming !== mine) return say(line);
    if (stay) mine.error = line;
    else naming = null;
    draw();
    if (!stay) say(line);
  };
  const problem = titleProblem(title);
  if (problem) return refuse(problem);
  mine.saving = true;
  if (!stay) endNaming();
  const done = await changeBoard(mine.id, [{ op: "board", title }]);
  mine.saving = false;
  if (!done.ok) refuse(whyNot(done));
  else if (naming === mine) endNaming();
}

/* ------------------------------------------------------- the Boards panel */

function openPanel() {
  panelOpen = true;
  query = "";
  found = null;
  which = "all";
  $("canvas-search").value = "";
  say(notice); // likewise, from the board to the panel
  draw();
  $("canvas-search").focus();
}

function closePanel() {
  clearTimeout(searchTimer);
  panelOpen = false;
  if (menu?.at !== "more") menu = null;
  if (naming?.row) naming = null;
  say(notice); // a line just said in the panel shows on the board instead
  draw();
}

function setMenu(next) {
  menu = next;
  draw();
}

function drawPanel() {
  $("canvas-list").hidden = !panelOpen;
  $("canvas-boards").setAttribute("aria-expanded", String(panelOpen));
  if (!panelOpen) return;
  const list = boardList();
  const today = new Date().toDateString(); // "edited today" goes stale at midnight
  const groups = $("canvas-groups");
  const had = groups.contains(document.activeElement);
  drawFilter(list);
  const from = [which, finishedOpen, ready, list, found, query, menu, naming?.row, naming?.error, active, recent, defaultFeature(page.S), silent, today, (found || list)?.boards.map((b) => b.id && whyWait(b.id))];
  put(groups, from, () => groupNodes(list));
  // The row that had the focus is gone: moved, deleted or no longer a match. A title being typed in it
  // goes too, and the rest of the typing must not land in the search box.
  const cut = naming?.row && !groups.contains(naming.input) ? naming : null;
  if (cut) naming = null;
  if (cut && !cut.saving) say("That board is no longer in this list, so its title was not changed.");
  if (had && !groups.contains(document.activeElement)) $(cut ? "canvas-list" : "canvas-search").focus();
  groups.querySelector(".cv-row-menu")?.scrollIntoView({ block: "nearest" });
  const out = menu?.at === "new";
  put($("canvas-list-new"), out, () => newNodes(out));
}

// Offered only while there is something to tell apart.
function drawFilter(list) {
  const boards = list?.boards ?? [];
  const offered = ready && boards.some((b) => b.kept) && boards.some((b) => !b.kept);
  if (!offered) which = "all";
  const host = $("canvas-filter");
  host.hidden = !offered;
  put(host, [offered, which], () => {
    if (!offered) return [];
    return FILTERS.map(([value, words]) => {
      const b = button("", words, `filter:${value}`, () => {
        which = value;
        menu = null;
        draw();
      });
      b.setAttribute("aria-pressed", String(which === value));
      return b;
    });
  });
}

const noneShown = () => el("p", "cv-line", which === "kept" ? "No kept boards." : "No private boards.");

function newNodes(out) {
  const toggle = button("btn sm primary", "+ New board", "new-board", () => {
    setMenu(out ? null : { at: "new" });
    focusOn(out ? "new-board" : "new-blank");
  });
  toggle.dataset.menu = "";
  toggle.setAttribute("aria-expanded", String(out));
  if (!out) return [toggle];
  const box = el("div", "cv-menu is-up");
  box.dataset.menu = "";
  box.append(button("cv-menu-item", "Blank", "new-blank", makeBoard));
  for (const id of hasAgent() ? startersOffered(overviewSpec()) : []) {
    box.append(button("cv-menu-item", starterLabel(id), `new-${id}`, () => {
      closePanel();
      useStarter(id, false);
    }));
  }
  return [toggle, box];
}

function groupNodes(list) {
  // No rows until this opening's tabs are back: a board picked before would be saved as the only one open.
  if (!ready) return silent ? [el("p", "cv-line", "The boards could not be loaded.")] : [];
  if (found !== null) return foundNodes();
  const lone = list.boards.every((b) => b.kept) ? [el("p", "cv-line", NO_PRIVATE)] : [];
  if (!list.boards.length) return lone;
  const shown = filterBoards(list.boards, which);
  if (!shown.length) return [noneShown()];
  const { specs, finished, noFolder } = list;
  const groups = groupBoards(shown, { specs, finished, noFolder, currentSpec: defaultFeature(page.S), ui: { recent } });
  const { recent: latest, project, features } = groups;
  return [
    ...lone,
    ...(latest.length ? [group("recent", "Recent", "", latest)] : []),
    ...(which === "all" || project.length ? [group("project", `Project (${project.length})`, "", project)] : []),
    ...features.map(featureGroup),
    ...finishedNodes(groups.finished),
  ];
}

// A group whose spec folder is gone says so, with the way out of it beside.
function featureGroup(f) {
  const box = group(`f-${f.name}`, `${f.name} (${f.boards.length})`, f.noFolder ? "no spec folder here" : f.label, f.boards);
  if (f.noFolder) box.firstChild.after(...moveAll(f.name, "Move all to").filter(Boolean));
  return box;
}

// Folded at the bottom until asked for.
function finishedNodes(groups) {
  if (!groups.length) return [];
  const count = groups.reduce((n, f) => n + f.boards.length, 0);
  const toggle = button("cv-finished-toggle", `Finished (${count})`, "finished", () => {
    finishedOpen = !finishedOpen;
    menu = null;
    draw();
  });
  toggle.setAttribute("aria-expanded", String(finishedOpen));
  const box = el("div", "cv-finished");
  box.append(toggle);
  if (!finishedOpen) return [box];
  for (const f of groups) {
    const one = group(`f-${f.name}`, `${f.name} (${f.boards.length})`, "", f.boards);
    const [control, list] = moveAll(f.name, "⋯", `More for ${f.name}`);
    one.firstChild.append(control);
    if (list) one.firstChild.after(list);
    box.append(one);
  }
  return [box];
}

// "Move all to" as [its button, its list when folded out]. Behind a group's
// dots the list says what it does first.
function moveAll(from, words, label) {
  const at = `all:${from}`;
  const out = menu?.at === at;
  const toggle = button(label ? "cv-row-dots" : "btn ghost xs cv-move-all", words, at, () => {
    setMenu(out ? null : { at });
    focusOn(at);
  });
  toggle.dataset.menu = "";
  toggle.setAttribute("aria-expanded", String(out));
  if (label) {
    toggle.title = "Move all to";
    toggle.setAttribute("aria-label", label);
  }
  if (!out) return [toggle, null];
  const list = el("div", "cv-row-menu");
  list.dataset.menu = "";
  if (label) list.append(el("p", "cv-line", "Move all to"));
  list.append(...groupTargets(from, boardList().specs).map((to) => button("cv-menu-item", to.name, `all-to:${to.feature}`, () => moveFeature(from, to.feature))));
  return [toggle, list];
}

async function moveFeature(from, to) {
  setMenu(null);
  const group = (boardList()?.boards ?? []).filter((b) => b.feature === from && b.id);
  if (group.some((b) => b.id === active)) closeEditor(); // saved first
  await Promise.all(group.map((b) => settled(b.id)));
  const done = await moveGroup(from, to);
  say(done.ok ? movedWords(done) : whyNot(done));
  for (const id of open) checkBoard(id);
}

function foundNodes() {
  if (!found) return [el("p", "cv-line", "The search did not go through. Try it again.")];
  if (!found.boards.length) return [el("p", "cv-line", `No boards match "${query.trim()}".`)];
  const shown = filterBoards(found.boards, which);
  if (!shown.length) return [noneShown()];
  const newest = [...shown].sort((a, b) => Date.parse(b.changed) - Date.parse(a.changed));
  return newest.map((b) => rowNode("found", b, b.id && found.matches.find((m) => m.board === b.id)?.title));
}

const isFinished = (board) => Boolean(board.feature) && Boolean(boardList()?.finished?.includes(board.feature));

function group(key, title, label, boards) {
  const box = el("section", "cv-group");
  const head = el("h3", "cv-group-head");
  head.append(el("span", key.startsWith("f-") ? "cv-group-name" : "cv-group-name is-caps", title));
  if (label) head.append(el("span", "cv-group-state", label));
  box.append(head, ...boards.map((b) => rowNode(key, b)));
  return box;
}

// The same board shows under Recent and in its group, so a row is known by both.
function rowNode(groupKey, board, match) {
  const row = `${groupKey}:${board.id}`;
  const box = el("div", "cv-row");
  if (naming && naming.row === row) {
    box.append(...nameNodes());
    return box;
  }
  const pick = button("cv-row-open", "", `row:${row}`, () => {
    closePanel();
    select(board.id);
    focusOn(`tab:${board.id}`);
  });
  pick.append(el("span", "cv-row-title", board.title), el("span", "cv-row-when", board.id ? `${editedWords(board.changed)}${isBusy(board.id) ? " (busy)" : ""}` : "cannot be read"));
  // Under its own Finished heading a row needs no word for it.
  const marks = [...boardMarks(board), ...((groupKey === "recent" || groupKey === "found") && isFinished(board) ? ["finished"] : [])];
  if (marks.length) {
    const line = el("span", "cv-row-marks");
    line.append(...marks.map((mark) => el("span", "cv-row-mark", mark)));
    pick.append(line);
  }
  if (match) pick.append(el("span", "cv-row-match", match));
  pick.disabled = !board.id;
  if (board.id && board.id === active) pick.setAttribute("aria-current", "true");
  box.append(pick);
  if (!board.id) return box;
  const out = menu?.at === row;
  const dots = button("cv-row-dots", "⋯", `dots:${row}`, () => {
    setMenu(out ? null : { at: row, step: "actions" });
    focusOn(out ? `dots:${row}` : "act-rename");
  });
  dots.dataset.menu = "";
  dots.title = "Rename, move or delete";
  dots.setAttribute("aria-label", `Rename, move or delete ${board.title}`);
  dots.setAttribute("aria-expanded", String(out));
  box.append(dots);
  if (out) box.append(rowMenu(row, board));
  return box;
}

// Folds out under its row, inside the scrolling list, so nothing clips it.
function rowMenu(row, board) {
  const box = el("div", "cv-row-menu");
  const why = whyWait(board.id);
  box.dataset.menu = "";
  const step = (next) => () => {
    setMenu({ at: row, step: next });
    $("canvas-groups").querySelector(".cv-row-menu button:not(:disabled)")?.focus();
    // What the step says about other people is the server's to tell.
    if (next === "keep" ? !board.kept : next === "delete" && board.kept) askFacts(row, board.id);
  };
  // The safe button first: it is where the focus lands.
  const sure = (lines, safe, go) => {
    const both = el("div", "cv-row-sure");
    const no = button("btn xs", safe, "act-keep", () => {
      setMenu(null);
      focusOn(`dots:${row}`);
    });
    both.append(no, go);
    box.append(...lines.map((line) => el("p", "cv-line", line)), both);
  };
  const { facts } = menu;
  if (menu.step === "move") {
    const { boards, specs } = boardList();
    const to = (name, feature) => {
      const here = (board.feature ?? "") === feature;
      const b = button("cv-menu-item", here ? `${name} (here)` : name, `move:${feature}`, () => rowChange(row, changeBoard(board.id, [{ op: "board", feature }])), why);
      b.disabled = here;
      return b;
    };
    box.append(el("p", "cv-line", "Move to"), to("Project", ""), ...featureNames(boards, specs).map((name) => to(name, name)));
  } else if (menu.step === "delete") {
    const wait = why || (board.kept && !facts ? "One moment." : "");
    const go = button("btn xs danger", "Delete", "act-delete-go", () => rowChange(row, deleteBoard(board.id)), wait);
    sure(deleteWords({ kept: board.kept, everCommitted: facts?.everCommitted }), "Keep", go);
  } else if (menu.step === "keep") {
    // A board from a newer Plan2Code moves as it is, so only a change under way holds this up.
    const wait = switchWait(board.id) || (!board.kept && !facts ? "One moment." : "");
    const go = button("btn xs primary", board.kept ? "Stop keeping" : "Keep with the project", "act-keep-go", () => moveBoard(row, board), wait);
    let lines = board.kept ? unkeepWords() : [];
    if (!board.kept && facts) lines = facts.ok ? keepWords(facts) : [whyNot(facts)];
    sure(lines, "Cancel", go);
  } else {
    box.append(
      button("cv-menu-item", "Rename", "act-rename", () => startNaming(board.id, row), why),
      button("cv-menu-item", "Move to", "act-move", step("move"), why),
      button("cv-menu-item", board.kept ? "Stop keeping" : "Keep with the project", "act-switch", step("keep"), switchWait(board.id)),
      button("cv-menu-item", "Delete", "act-delete", step("delete"), why)
    );
  }
  return box;
}

// Why a board cannot be kept or moved back now, or "".
const switchWait = (id) => (whyWait(id) === NEWER ? "" : whyWait(id));

// Puts what the server says about a board into the step that waits for it.
async function askFacts(row, id) {
  const facts = await keepFacts(id);
  if (menu?.at !== row || (menu.step !== "keep" && menu.step !== "delete")) return;
  setMenu({ ...menu, facts });
  $("canvas-groups").querySelector(".cv-row-menu button:not([aria-disabled])")?.focus();
}

// Keeps a board or moves it back. It stays open, with its view and selection.
async function moveBoard(row, { id, kept }) {
  if (moving.has(id)) return;
  setMenu(null);
  focusOn(`dots:${row}`);
  if (id === active) closeEditor(); // saved first: the move needs the newest board
  moving.add(id);
  draw();
  const done = await (kept ? unkeepBoard(id) : keepBoard(id));
  moving.delete(id);
  if (!done.ok) say(`This board could not be ${kept ? "moved back" : "kept"}. ${whyNot(done)}`);
  draw();
}

// Sees a row's change through: the menu folds, and a refusal is one line.
async function rowChange(row, change) {
  setMenu(null);
  focusOn(`dots:${row}`);
  const done = await change;
  if (!done.ok) say(whyNot(done));
}

async function search() {
  const asked = query;
  const answer = asked.trim() ? await loadBoards(asked.trim()) : null;
  if (asked !== query || !panelOpen) return;
  found = asked.trim() ? (answer ?? false) : null;
  draw();
}

async function makeBoard() {
  if (making) return;
  if (!ready) return say(silent ? REFUSED.offline : "The boards are still loading. Try again in a moment.");
  making = true;
  const made = await newBoard({ title: NEW_TITLE, feature: defaultFeature(page.S) });
  making = false;
  // Left meanwhile, or opened again with its tabs not back yet: the board is in the list.
  if (!$("canvas-modal").open || !ready) return;
  if (!made.ok) return say(whyNot(made));
  if (panelOpen) closePanel();
  select(made.id);
  startNaming(made.id);
}

/* --------------------------------------------------- opening and leaving */

async function refresh() {
  silent = !(await loadBoards());
  if (!$("canvas-modal").open) return;
  if (query.trim()) await search();
  draw();
}

// The list was read again, or went out of date.
function boardsChanged() {
  if (!$("canvas-modal").open) return;
  if (listIsStale()) return refresh();
  if (!ready) restore();
  // Read, so that one whose file goes away keeps its tab, whether or not it was looked at.
  for (const id of open) if (id !== active && listed(id)?.kept && !cachedBoard(id)) loadBoard(id);
  draw();
}

// The tabs as they were left. With no boards at all, the way to a first one.
function restore() {
  const { ui, boards } = boardList();
  open = ui.last && !ui.open.includes(ui.last) ? [...ui.open, ui.last] : [...ui.open];
  active = ui.last ?? open.at(-1) ?? null;
  recent = [...ui.recent];
  // The list leaves a lost board out of what the page remembers.
  const held = lostTabs.filter((id) => cachedBoard(id) && !open.includes(id));
  open = [...held, ...open];
  active ??= open.at(-1) ?? null;
  lostTabs = [];
  askOpen ??= ui.askOpen;
  ready = true;
  silent = false;
  say(""); // "still loading" is over
  follow();
  drawAsk();
  if (asking()) redraw();
  if (wanted && listed(wanted)) select(wanted);
  wanted = null;
  if (active) loadBoard(active);
  // Opened for Ask, the panel would take the keyboard from its box.
  if (!boards.length && !open.length && !forAsk) openPanel();
}

// The event stream is what tells the page of a change; this is for when it is
// cut, or the server's watch is not working.
function check() {
  if (!ready || listIsStale()) refresh();
  // A board behind the one on show is only asked about while it looks busy, so its spinner never stays.
  for (const id of open) if (id === active || isBusy(id)) checkBoard(id);
}

function openCanvas({ ask = false, board = null } = {}) {
  const dlg = $("canvas-modal");
  if (dlg.open) return;
  wanted = board;
  ready = false;
  silent = false;
  open = [];
  active = null;
  askOpen = ask || null;
  forAsk = ask;
  finishedOpen = false;
  say("");
  dlg.showModal();
  moveKept();
  drawAsk();
  redraw(); // Ask leaves the page behind
  checkTimer = setInterval(check, CHECK_MS);
  draw();
  refresh();
}

function left() {
  closeEditor();
  closeReader();
  input.cancel();
  input.arm(null);
  keepView();
  clearInterval(checkTimer);
  clearTimeout(lockTimer);
  clearTimeout(searchTimer);
  if (ready) lostTabs = open.filter(isLost);
  open.filter((id) => !lostTabs.includes(id)).forEach(forgetBoard);
  open.forEach(forgetSelection);
  open = [];
  active = null;
  menu = null;
  naming = null;
  panelOpen = false;
  query = "";
  follow();
  drawItems(null);
  moveKept();
  drawAsk();
  askedFor = "";
  redraw(); // and is back on it
  $("btn-canvas").focus();
}

// Escape closes the innermost thing that is open, and never the canvas.
function stepBack() {
  if (input.cancel() || input.arm(null)) return;
  const typed = editing();
  if (typed) closeEditor({ save: kindOf(typed.id) === "text" }); // an address or a label half typed is dropped, as a title is
  else if (naming) {
    naming.input.focus();
    endNaming();
  } else if (menu) {
    const { at } = menu;
    setMenu(null);
    focusOn({ more: "more", new: "new-board", tools: "tools" }[at] ?? (at.startsWith("all:") ? at : `dots:${at}`));
  } else if (panelOpen) {
    closePanel();
    $("canvas-boards").focus();
  } else if (outlining()) outline([]);
  else if (selected().length) clear();
}

function onKey(e) {
  const dlg = $("canvas-modal");
  if (e.key !== "Escape" || !dlg.open || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
  // composedPath(): a card's editor is in a shadow root. A dialog over the canvas keeps its own Escape.
  if (e.composedPath().some((n) => n.localName === "dialog" && n !== dlg)) return;
  e.preventDefault();
  // Out of Ask, with the cards the message was about still selected.
  if (e.composedPath().includes($("canvas-ask"))) return $("canvas-board").focus({ preventScroll: true });
  stepBack();
}

// Every click, before the control it lands on hears it: what it is outside of
// closes. The control still gets the click, even when this redraws it.
function onAnyClick(e) {
  const path = e.composedPath();
  if (notice && !lineTimer) say("");
  if (naming && !path.includes(naming.input)) saveName(false);
  if (menu && !path.some((n) => n.dataset?.menu !== undefined)) setMenu(null);
  if (panelOpen && !path.includes($("canvas-list")) && !path.includes($("canvas-boards"))) closePanel();
}

function wireBoard(dlg) {
  const viewport = $("canvas-board");
  const over = $("canvas-over");
  layer = makeLayer(viewport, () => cachedBoard(active)?.board.nodes ?? []);
  layer.onView(viewMoved);
  mountCards(layer, viewport, over);
  input = wireInput({ dialog: dlg, viewport, layer, over, onArm: () => drawTools(), onClick: () => outline([]) });
  wirePictures({ dialog: dlg, viewport, layer, active: () => active, editable, why: () => whyWait(active), typing });
  onLine(sayAwhile);
  drawTools();
  new ResizeObserver(() => {
    const height = $("canvas-tools").clientHeight;
    if (!height || short === height < TOOLS_ROOM) return;
    short = !short;
    if (!short && menu?.at === "tools") menu = null;
    drawTools();
  }).observe($("canvas-tools"));
  new ResizeObserver(() => keepBelow($("canvas-sets").offsetHeight)).observe($("canvas-sets"));
  $("canvas-zoom-out").addEventListener("click", () => layer.zoomBy(1 / ZOOM_STEP));
  $("canvas-zoom-in").addEventListener("click", () => layer.zoomBy(ZOOM_STEP));
  $("canvas-fit").addEventListener("click", fitAll);
  // A press anywhere else ends the typing, before the press does anything of its own.
  dlg.addEventListener("pointerdown", (e) => !inEditor(e) && closeEditor(), true);
}

export function wireCanvas() {
  const dlg = $("canvas-modal");
  wireBoard(dlg);
  $("btn-canvas").addEventListener("click", () => openCanvas());
  $("canvas-back").addEventListener("click", () => dlg.close());
  $("canvas-boards").addEventListener("click", () => {
    if (panelOpen) return closePanel();
    openPanel();
    refresh(); // a board made while events were missed
  });
  $("canvas-ask-open").addEventListener("click", () => foldAsk(!asking()));
  $("canvas-ask-fold").addEventListener("click", () => foldAsk(false));
  setBoardContext(context);
  setBoardAsks(asksNow);
  setCanvasAskOpener(() => openCanvas({ ask: true }));
  setCanvasBoardOpener((id) => openCanvas({ board: id }));
  onSelection(() => dlg.open && askFollows());
  setBoardOpener((id) => {
    if (!ready) return; // or this board would be saved as the only open tab
    select(id);
    focusOn(`tab:${id}`); // the button pressed goes with its line
  });
  $("canvas-new").addEventListener("click", makeBoard);
  $("canvas-new").dataset.focus = "new";
  $("canvas-list").tabIndex = -1;
  $("canvas-search").addEventListener("input", (e) => {
    query = e.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(search, query.trim() ? SEARCH_PAUSE_MS : 0);
  });
  dlg.addEventListener("click", onAnyClick, true);
  dlg.addEventListener("cancel", (e) => e.target === dlg && e.preventDefault());
  dlg.addEventListener("close", left);
  document.addEventListener("keydown", onKey);
  onBoards(boardsChanged);
  let room = 0;
  new ResizeObserver(() => {
    if (!dlg.open || room === tabRoom()) return;
    room = tabRoom();
    drawTabs();
  }).observe($("canvas-strip"));
}
