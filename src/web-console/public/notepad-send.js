// Plan2Code Web Console - the Notebook's Send to board: the button, the picker folded out above it, the wait while the agent holds the board, and the way to the board after.
//
// The page copies the tab on screen to a board once, through POST
// /board/send-tab; the server reads the tab itself. screens/notepad.js hands
// over what only it knows (the tab, and how to save its words) and draws the
// line under the editor. Nothing here reaches the agent.

import { openCanvasBoard } from "./canvas/context.js";
import { defaultFeature } from "./canvas/board-list.js";
import { postJson } from "./net.js";
import { noteWords } from "./notepad.js";
import { el } from "./render.js";
import { page } from "./state.js";

const $ = (id) => document.getElementById(id);

const SHOWN = 8; // boards listed before a search field is needed
const RETRY_MS = 2000;
const NEW = "new";

const EMPTY = "This tab is empty.";
const UPLOADING = "Wait until every picture has uploaded, or delete the one that failed.";
const WAITING = "Waiting for the agent to finish with this board";
const READ = "The agent can read boards.";
const KEPT = "This board is saved with the project, so the note can end up in a commit.";
const NOT_SENT = "This note could not be sent: ";
const OFFLINE = "Plan2Code could not be reached.";

// The server's word for a refusal, as the end of the sentence.
const WHY = {
  full: "the board would pass 200 pictures.",
  tooBig: "a picture is too large for a board.",
  notJpeg: "one of its pictures is not a JPEG.",
  newer: "a newer version of Plan2Code saved that board.",
  missing: "that board is gone.",
  outside: "the project's boards folder leads outside the project.",
  empty: "the tab is empty.",
  stale: "the board changed meanwhile. Try again.",
  "no-such-tab": "the tab is gone.",
  "not-found": "one of its pictures is gone.",
};

let host = null; // what screens/notepad.js handed over
let shown = null; // the picker's { tab, boards, choice, query, status, busy }
let run = 0; // counts sends, so a canceled wait tries no more
let sending = false; // a request is out: the next one starts only after it answers

const emptyTab = (tab) => !tab.id || (!noteWords(tab.name, tab.text) && !tab.pictures);

/** Brings the button up to the tab on screen, and folds a picker left open for another one. */
export function refreshSend() {
  if (!host) return;
  const tab = host.tab();
  const empty = emptyTab(tab);
  const btn = $("notepad-send-open");
  if (empty) btn.setAttribute("aria-disabled", "true");
  else btn.removeAttribute("aria-disabled");
  btn.title = empty ? EMPTY : "Copy this tab to a board";
  if (shown && shown.tab.id !== tab.id) closeSend();
}

/** Folds the picker, and ends any wait. */
export function closeSend() {
  run += 1;
  shown = null;
  const box = $("notepad-send");
  box.hidden = true;
  box.replaceChildren();
  $("notepad-send-open").setAttribute("aria-expanded", "false");
}

async function boards() {
  try {
    const res = await fetch("boards", { cache: "no-store" });
    const body = await res.json();
    return res.ok && Array.isArray(body.boards) ? body : null;
  } catch {
    return null;
  }
}

// The words and pictures as they are now, saved: false with the reason said.
async function ready() {
  if (host.tab().waiting) return host.say(UPLOADING), false;
  return host.save();
}

async function open() {
  if (shown) return closeSend();
  host.say(""); // a reason left from the last try
  const tab = host.tab();
  if (emptyTab(tab) || !(await ready())) return;
  const list = await boards();
  // Closed, or another tab put on screen, while it was read.
  if (!$("notepad-modal").open || host.tab().id !== tab.id || shown) return;
  if (!list) return host.say(NOT_SENT + OFFLINE);
  // One that cannot be read, or that a newer version saved, takes nothing.
  const offered = list.boards.filter((b) => b.id && !b.broken && !b.readOnly).sort((a, b) => Date.parse(b.changed) - Date.parse(a.changed));
  const feature = defaultFeature(page.S);
  const last = offered.find((b) => b.id === list.ui?.last);
  const choice = last?.id ?? offered.find((b) => feature && b.feature === feature)?.id ?? NEW;
  // The one it starts on is listed first, so it is among those shown.
  offered.sort((a, b) => (b.id === choice) - (a.id === choice));
  shown = { tab, boards: offered, choice, feature, query: "", status: "", busy: false };
  draw();
  $("notepad-send").querySelector("input:checked")?.focus();
}

function option(value, title, marks) {
  const label = el("label", "notepad-send-row");
  const radio = el("input");
  radio.type = "radio";
  radio.name = "notepad-send-to";
  radio.value = value;
  radio.checked = shown.choice === value;
  radio.addEventListener("change", () => {
    shown.choice = value;
    shown.status = "";
    paint();
  });
  label.append(radio, el("span", "notepad-send-title", title));
  for (const mark of marks) label.appendChild(el("span", "notepad-send-mark", mark));
  return label;
}

function drawRows(list) {
  const words = shown.query.trim().toLowerCase();
  const found = words ? shown.boards.filter((b) => `${b.title} ${b.feature ?? ""}`.toLowerCase().includes(words)) : shown.boards;
  // The chosen one is always listed, so Send never goes to a board that is not on screen.
  const chosen = shown.boards.find((b) => b.id === shown.choice);
  const rows = [...(chosen ? [chosen] : []), ...found.filter((b) => b !== chosen)].slice(0, SHOWN).map((b) => option(b.id, b.title, [b.feature || "Project", ...(b.kept ? ["kept"] : [])]));
  if (words && !found.length) rows.push(el("p", "help", "No board matches."));
  list.replaceChildren(option(NEW, `New board "${shown.tab.name}"`, [shown.feature || "Project"]), ...rows);
}

// What changes without the list being rebuilt, so the focus stays put.
function paint() {
  const box = $("notepad-send");
  const kept = shown.boards.find((b) => b.id === shown.choice)?.kept;
  // The board is fixed once Send is pressed: Cancel is the way to another.
  for (const radio of box.querySelectorAll('input[type="radio"]')) radio.disabled = shown.busy;
  box.querySelector(".notepad-send-kept").hidden = !kept;
  box.querySelector(".notepad-send-status").textContent = shown.status;
  const go = box.querySelector(".notepad-send-go");
  if (shown.busy) go.setAttribute("aria-disabled", "true");
  else go.removeAttribute("aria-disabled");
}

function draw() {
  const box = $("notepad-send");
  const list = el("div", "notepad-send-list");
  list.setAttribute("role", "radiogroup");
  list.setAttribute("aria-label", "Board");
  const parts = [el("h3", null, "Send to board")];
  if (shown.boards.length > SHOWN) {
    const search = el("input", "notepad-send-search is-compact");
    search.type = "search";
    search.placeholder = "Find a board";
    search.setAttribute("aria-label", "Find a board");
    search.addEventListener("input", () => {
      shown.query = search.value;
      drawRows(list);
      paint();
    });
    parts.push(search);
  }
  drawRows(list);
  const status = el("p", "help notepad-send-status");
  status.setAttribute("aria-live", "polite");
  const cancel = el("button", "btn sm ghost notepad-send-cancel", "Cancel");
  cancel.type = "button";
  cancel.addEventListener("click", () => {
    closeSend();
    $("notepad-send-open").focus();
  });
  const go = el("button", "btn sm primary notepad-send-go", "Send");
  go.type = "button";
  go.addEventListener("click", send);
  const actions = el("div", "notepad-send-actions");
  actions.append(cancel, go);
  box.replaceChildren(...parts, list, el("p", "help", READ), el("p", "help notepad-send-kept", KEPT), status, actions);
  box.hidden = false;
  $("notepad-send-open").setAttribute("aria-expanded", "true");
  paint();
}

const whyNot = (res) => {
  if (!res.status) return OFFLINE;
  const word = res.body.refused ?? res.body.error;
  return WHY[word] ?? `${word ?? res.body.problems?.[0]?.message ?? "the server refused it"}.`;
};

async function send() {
  const picker = shown;
  if (!picker || picker.busy || sending) return;
  host.say("");
  picker.busy = true;
  picker.status = "";
  paint();
  const mine = ++run;
  const { tab, choice } = picker;
  const target = choice === NEW ? { title: tab.name, feature: picker.feature } : { board: choice };
  // Typed or pasted since the picker opened.
  if (!(await ready())) {
    picker.busy = false;
    if (shown === picker) paint();
    return;
  }
  while (run === mine) {
    sending = true;
    const res = await postJson("board/send-tab", { tab: tab.id, ...target });
    sending = false;
    // It landed, whether or not anyone is still waiting for it.
    if (res.status === 200) {
      host.sent(tab.id, { board: res.body.board, title: res.body.title, at: new Date().toISOString() });
      if (run === mine) {
        closeSend();
        $("notepad-send-open").focus();
      }
      return;
    }
    if (run !== mine) return;
    if (res.body.refused !== "locked") {
      picker.busy = false;
      picker.status = NOT_SENT + whyNot(res);
      return paint();
    }
    picker.status = WAITING;
    paint();
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  }
}

/** Puts an Open board link after the sent line, while that board is still there. */
export async function offerBoard(line, id) {
  line.dataset.board = id;
  const list = await boards();
  if (line.dataset.board !== id || line.querySelector("button") || !list?.boards.some((b) => b.id === id)) return;
  const link = el("button", "btn xs ghost notepad-open-board", "Open board");
  link.type = "button";
  link.addEventListener("click", () => {
    $("notepad-modal").close();
    openCanvasBoard(id);
  });
  line.append(" ", link);
}

/**
 * `tab()` is the tab on screen as { id, name, text, pictures, waiting };
 * `save()` resolves to whether its words are on disk; `sent(id, record)` keeps
 * a send; `say(words)` puts a line under the editor.
 */
export function wireSend(given) {
  host = given;
  const dlg = $("notepad-modal");
  $("notepad-send-open").addEventListener("click", open);
  // Escape folds the picker and leaves the Notebook open.
  dlg.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Escape" || !shown) return;
      e.preventDefault();
      e.stopPropagation();
      closeSend();
      $("notepad-send-open").focus();
    },
    true,
  );
  dlg.addEventListener("close", closeSend);
}
