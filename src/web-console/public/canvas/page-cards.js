// Plan2Code Web Console - an HTML page's card: the quiet card with Run, the page running in its locked frame, who has the mouse and the keys, and what the page could not load.
//
// Only a click on Run starts a page, and nothing about running is saved. The
// server gives the page an address of its own (page-frame.mjs), and the frame
// allows scripts and nothing else. An iframe loads again whenever it is moved in
// the page, so a running card's element stays where it is: canvas/cards.js asks
// isRunning() before it fills or moves one.
//
// Only defines: mountPages() adds the listeners.

import { canRun, factsOf, headOf, line, missingBody, onCheck, onFiles } from "./file-cards.js";
import { tellLine } from "./ops.js";
import { clear, onChange, select, selected } from "./selection.js";
import { getJson, outcome } from "./store.js";
import { postJson } from "../net.js";
import { el } from "../render.js";

const BLOCKED_AFTER_MS = 2000;
const SLOW_MS = 5000;
const KEYS_MS = 250;
const GRABS_MAX = 5; // in GRABS_MS
const GRABS_MS = 2000;
const WEB_LINE = "This page uses files from the web, which are not loaded here.";
// The browser runs every page in one process, and keeps it for some seconds
// after a Stop: a page started meanwhile waits for an endless loop in the last.
const SLOW_LINE = "This page has not loaded yet. Another page may be holding it up: stop them, wait 15 seconds and run it again.";
const GRAB_LINE = "A page kept taking the keyboard from the board, so it was stopped.";
const NOT_RUN = {
  full: "20 pages are running already. Stop one of them first.",
  engine: "Pages cannot run in this browser. Use Open in browser.",
  missing: "That page is not there any more.",
  outside: "That page is outside the project, so it cannot run.",
  offline: "The console is not answering, so the page was not started.",
};

// card id -> { board, id, path, stamps, root, box, head, frame, blocked, live, slow, grabs, and its timers }, of the board on screen
const running = new Map();
let viewport = null;
let refill = null; // draws a card's content again
let held = null; // what had the keyboard last, outside the frames
let away = false; // the keyboard was taken elsewhere, to Ask or by a press beside the page
let pressId = null; // the card of the last press on the board
let keysTimer = null;
let pressing = false; // a press on the board, or a file dragged over it, is under way

const nameOf = (path) => path.split("/").pop();
const titleOf = (path) => factsOf(path)?.title || nameOf(path);

/** Called once: `area` is the board area, `draw(id)` fills a card again. */
export function mountPages(area, draw) {
  viewport = area;
  refill = draw;
  onChange(drawLive);
  onFiles((changed) => {
    for (const page of running.values()) if (changed.includes(page.path) && factsOf(page.path)?.missing) endPage(page.id);
  });
  onCheck(() => {
    for (const page of running.values()) if (page.frame && !page.timer) askBlocked(page);
  });
  document.addEventListener("focusin", (e) => {
    if (e.target.classList.contains("cv-page-frame")) return;
    held = e.composedPath()[0]; // the Markdown editor's own field, not the host around it
    away = !area.contains(e.target);
    if (away) drawLive();
  });
  // A moment later: inside the event itself the browser does not give it back.
  addEventListener("blur", () => setTimeout(keepKeys));
  // A page that goes away takes its frames along, and the server is told.
  addEventListener("pagehide", () => {
    for (const id of new Set([...running.values()].map((p) => p.board))) {
      fetch("board/stop", { method: "POST", keepalive: true, headers: { "content-type": "application/json" }, body: JSON.stringify({ id }) }).catch(() => {});
    }
  });
  // A file dragged from outside would end in the page's frame, and take the page's place.
  area.addEventListener("dragenter", () => cover(true));
  area.addEventListener("dragleave", (e) => !area.contains(e.relatedTarget) && cover(false));
  document.addEventListener("drop", () => cover(false), true); // before the canvas takes a dropped picture, and the event with it
}

/** Whether this card's page runs in this element, which then may not be moved or emptied. */
export const isRunning = ({ id, el: card }) => running.get(id)?.root.parentNode === card;

/* ------------------------------------------------- the mouse and the keys */

const isLive = (page) => Boolean(page.frame) && !away && selected().length === 1 && selected()[0] === page.id;

// The page has the mouse and the keys while exactly its card is selected and the
// keyboard has not gone elsewhere, where a page must not take what is typed. Every
// other one lies under a cover, and is inert, so Tab does not lead into it.
function drawLive() {
  for (const page of running.values()) {
    const live = isLive(page);
    if (live === page.live) continue;
    page.live = live;
    page.box.classList.toggle("is-live", live);
    if (page.frame) page.frame.inert = !live;
    const had = page.head.contains(document.activeElement);
    drawHead(page);
    if (live) page.frame.focus({ preventScroll: true });
    else if (had || document.activeElement === page.frame) viewport.focus({ preventScroll: true });
  }
}

// A page that was clicked once can take the keyboard whenever its script likes,
// inert or not. It is taken back here, and a page that keeps at it is stopped,
// since every grab can cost a letter typed on the board.
function keepKeys() {
  const page = [...running.values()].find((p) => p.frame && p.frame === document.activeElement);
  if (!page || page.live) return;
  const now = Date.now();
  page.grabs = [...page.grabs.filter((at) => now - at < GRABS_MS), now];
  const live = [...running.values()].find((p) => p.live);
  (live?.frame ?? held ?? viewport).focus({ preventScroll: true });
  // What had it can be gone or hidden by now, like the button that opened Ask.
  if (document.activeElement === page.frame) viewport.focus({ preventScroll: true });
  if (page.grabs.length < GRABS_MAX) return;
  endPage(page.id);
  tellLine(GRAB_LINE);
}

/** Says that a press on the board started, on the card `id` or beside every one, or ended. The covers are up meanwhile, or a page would swallow the drag. */
export function pressed(on, id = null) {
  if (on) pressId = id;
  cover(on);
  if (on) return;
  // Only a press on its own card gives a page the keys, back from Ask too. One
  // with Shift beside it leaves the card selected, and still takes them.
  if (running.has(pressId)) return enterPage(pressId);
  away = true;
  drawLive();
}

function cover(on) {
  if (pressing === on) return;
  pressing = on;
  viewport.classList.toggle("is-pressing", on);
}

/** A press on the board that is not on the card `id` lets go of a running page's card, and so takes the mouse and the keys from it. */
export function pressedBeside(id) {
  const [only, more] = selected();
  if (!more && only !== id && running.has(only)) clear();
}

/** Gives the page of a selected card the mouse and the keys, when it runs: a press on the card, or Enter on it. */
export function enterPage(id) {
  away = false;
  drawLive();
  const page = running.get(id);
  if (page?.live) page.frame.focus({ preventScroll: true });
}

/* ------------------------------------------------------------- the card */

function button(text, title, act) {
  const b = el("button", "btn xs", text);
  b.type = "button";
  b.title = title;
  b.addEventListener("click", act);
  return b;
}

const openButton = (board, id) => button("Open in browser", "Open the page in your own browser", () => openPage(board, id));

/** What an HTML page's card holds: its running page, or the quiet card. */
export function pageBody(item, board) {
  const { id, node } = item;
  const page = running.get(id);
  if (page) return page.root;
  const path = node.file;
  const known = factsOf(path);
  if (known?.missing) return missingBody(path);
  const body = el("div", "cv-card-body cv-page");
  body.append(el("b", "cv-file-name", titleOf(path)), el("span", "cv-file-path", path));
  if (!known) return body;
  const acts = el("div", "cv-page-acts");
  if (canRun()) acts.append(button("Run", "Run this page here", () => run(board, id, path)));
  acts.append(openButton(board, id));
  body.append(acts);
  return body;
}

async function openPage(id, card) {
  const { status, body } = await postJson("board/open-page", { id, card });
  if (status === 200 && body.ok) return;
  tellLine(body.reason ? `${body.reason} Open it yourself: ${body.path}` : (NOT_RUN[body.refused] ?? "That page could not be opened."));
}

/** Draws a running card's head again: its title, and what the files say now. */
export function drawHead(page) {
  const { board, id, path, head, frame, blocked, live, slow } = page;
  const changed = Boolean(frame) && !page.stamps.includes(factsOf(path)?.stamp);
  const key = JSON.stringify([titleOf(path), Boolean(frame), changed, blocked, live, slow]);
  if (page.drawn === key) return;
  page.drawn = key;
  const focus = head.contains(document.activeElement) ? document.activeElement.textContent : null;
  const top = headOf(path, titleOf(path));
  if (live) top.append(button("Done", "Give the mouse and the keys back to the board", done));
  top.append(button("Stop", "Stop this page", () => endPage(id, { focus: true })));
  const rows = [top];
  if (!frame) rows.push(note("Starting."));
  if (slow) rows.push(note(SLOW_LINE));
  if (changed) rows.push(note("This page changed.", button("Run again", "Start the page again from the file as it is now", () => run(board, id, path))));
  if (blocked.length) {
    const row = note(WEB_LINE, openButton(board, id));
    row.title = [...new Set(blocked.map((a) => hostOf(a)))].join(", ");
    rows.push(row);
  }
  head.replaceChildren(...rows);
  if (focus) [...head.querySelectorAll("button")].find((b) => b.textContent === focus)?.focus({ preventScroll: true });
}

function hostOf(address) {
  try {
    return new URL(address).host;
  } catch {
    return address; // cut short in its host
  }
}

function note(text, ...more) {
  const row = el("div", "cv-page-note");
  row.append(line(text), ...more);
  return row;
}

/** Draws the head of the page this card runs, when it runs one. */
export const redrawPage = (id) => running.has(id) && drawHead(running.get(id));

function done() {
  clear();
  viewport.focus({ preventScroll: true });
}

/* ------------------------------------------------------ starting, ending */

async function run(board, id, path) {
  dropPage(running.get(id)); // Run again: the server gives a new address in place of the old one
  const root = el("div", "cv-page-run");
  const head = el("div", "cv-page-head");
  const box = el("div", "cv-page-box");
  box.append(el("div", "cv-page-cover"));
  root.append(head, box);
  const page = { board, id, path, stamps: [factsOf(path)?.stamp], root, head, box, frame: null, blocked: [], live: false, slow: false, grabs: [], timer: null, slowTimer: null };
  running.set(id, page);
  keysTimer ??= setInterval(keepKeys, KEYS_MS);
  drawHead(page);
  refill(id);
  viewport.focus({ preventScroll: true }); // the button pressed is gone
  const came = outcome(await postJson("board/run", { id: board, card: id }));
  if (running.get(id) !== page) {
    // Ended while it was starting: the key may have been made after the stop.
    if (came.ok && !running.has(id)) postJson("board/stop", { id: board, card: id });
    return;
  }
  if (!came.ok) {
    endPage(id);
    return tellLine(NOT_RUN[came.refused] ?? "That page could not be started.");
  }
  // What is known of the file can be a check older than what the server now sends.
  page.stamps.push(came.stamp);
  const frame = el("iframe", "cv-page-frame");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.setAttribute("allow", "");
  frame.title = titleOf(path);
  frame.inert = true; // until drawLive() says otherwise
  frame.src = came.src;
  page.frame = frame;
  page.timer = setTimeout(() => {
    page.timer = null;
    askBlocked(page);
  }, BLOCKED_AFTER_MS);
  const isSlow = (slow) => {
    page.slow = slow;
    drawHead(page);
  };
  page.slowTimer = setTimeout(isSlow, SLOW_MS, true);
  frame.addEventListener("load", () => {
    clearTimeout(page.slowTimer);
    isSlow(false);
  });
  box.prepend(frame);
  drawHead(page);
  select([id]);
  drawLive(); // also when it was selected already
}

async function askBlocked(page) {
  const { status, body } = await getJson(`board/blocked?id=${page.board}&card=${encodeURIComponent(page.id)}`);
  if (running.get(page.id) !== page || status !== 200 || body.blocked.length <= page.blocked.length) return;
  page.blocked = body.blocked;
  drawHead(page);
}

// Takes the frame out of the page, which ends whatever it was doing.
function dropPage(page) {
  if (!page) return;
  clearTimeout(page.timer);
  clearTimeout(page.slowTimer);
  page.root.remove();
  running.delete(page.id);
  if (running.size) return;
  clearInterval(keysTimer);
  keysTimer = null;
}

/** Ends a card's page, when it runs one. `focus` keeps the keyboard on the board. */
export function endPage(id, { focus = false } = {}) {
  const page = running.get(id);
  if (!page) return;
  const typing = Boolean(page.frame) && document.activeElement === page.frame;
  const had = focus || page.root.contains(document.activeElement);
  dropPage(page);
  postJson("board/stop", { id: page.board, card: id });
  refill(id);
  if (typing) clear(); // the next key was meant for the page, and Backspace would delete the card
  if (had) viewport.focus({ preventScroll: true });
}

/** Ends every page: another board comes on screen, the canvas closes, or the board is gone. */
export function endPages() {
  const ended = [...running.values()];
  ended.forEach(dropPage);
  for (const id of new Set(ended.map((p) => p.board))) postJson("board/stop", { id });
  ended.forEach((p) => refill(p.id));
}

/** Ends the page of a card that now holds another file, or is no page any more. */
export function keepPage({ id, kind, node }) {
  const page = running.get(id);
  if (page && (kind !== "page" || node.file !== page.path)) endPage(id);
}
