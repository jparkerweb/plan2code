// Plan2Code Web Console - the Ask chat (on its tab, or beside a canvas board), the Subagents tab, and attaching files to notes.

import { page, saveNow, redraw, freshChat, hooks, scrollMemory, setDraft } from "../state.js";
import { chatAnswering, chatOffline, chatView, sendState as chatSendState, newestReplyId, withChanges, CHAT_MAX_CHARS, nextAbout, CHAT_MAX_ATTACHMENTS, contextOptions } from "../chat.js";
import { consoleAsks } from "../canvas/asks.js";
import { boardAsks, boardContext, openCanvasAsk, setAskFiller, setAskTakes, showBoardTab } from "../canvas/context.js";
import { NEWER, WAIT, turnSet } from "../canvas/ops.js";
import { SINCE, askText, keptLines, landedSets, setLines, whyNotTurned } from "../canvas/record.js";
import { boardList, freshenList, listIsStale, onBoards } from "../canvas/store.js";
import { finish, activity, agentAbsent, agentAdrift, agentClosed, isDashboard, selSpec, overviewSpec, byId, isOpen, loopAskLocked, loopDriving, markEnded, sessionEnded } from "../selectors.js";
import { el, icon, md, isMac, shortTime } from "../render.js";
import { startersFor } from "../starters.js";
import { looks, saveLooks, paintAsideHeight, ASIDE_MIN_HEIGHT } from "../looks.js";
import { thumbs, uploadUrl, docChip, attachTray, CHAT_IMAGES, attachFiles, incomingFiles, deleteUrl, sentAttachments, noteImages, attachRow, openPicview, refocusThumb } from "../uploads.js";
import { attachMentions } from "../mention-box.js";
import { destroyFields, makeMdField } from "../md-field.js";
import { pickerAccept, attachmentKind, noteAwaiting, threadWho, threadText } from "../answers.js";
import { reconnectOffer } from "../continue-button.js";
import { SUGGEST_KINDS, suggestState } from "../send-state.js";
import { CHECKIN_LINE, helperRows, statusLine } from "../subagents.js";

const $ = (id) => document.getElementById(id);

// The Quick question chat's page-local state, gone on a reload (the frame's
// own `chat` block, the Ask tab's dot and the rest are on `page`, state.js).
let chatSending = false;

let chatResetting = false;

let askPaintedOffline = false;

export const declineOpen = new Map();

const deciding = new Set();

// The agent's board changes, as lines between the messages: which are opened,
// which wait on an Undo or a Put it back, and the lines under each since then.
const setsOpen = new Set();
const setsTurning = new Set();
const setNotes = new Map(); // set id -> { lines, state }: true only while the set is in that state
let changesDrawn = ""; // what the pane on screen was drawn from
let pane = null; // that pane

// The frame's chat block, with `offline` worked out now rather than when the
// frame was sent: the agent comes and goes between frames, and /ping keeps
// agentLastSeen current. The frame's own verdict stands when there is no clock.
function askFrame() {
  const base = page.chatFrame || { conversation: 0, messages: [], typed: 0, limit: 10, offline: false };
  if (agentClosed() || agentAbsent()) return { ...base, offline: true };
  if (!page.S || !page.agentLastSeen) return base;
  const offline = chatOffline({
    finish: finish(),
    agent: page.S.agent,
    agentLastSeenMs: Date.parse(page.agentLastSeen),
    now: Date.now(),
    answering: chatAnswering(base),
  });
  return { ...base, offline };
}

export function askState() {
  const frame = askFrame();
  const shown = chatView(frame, { pendingSends: page.local.chat.pending, agentActivity: activity() });
  const pendingSendCount = shown.rows.filter((r) => r.pending && !r.failed).length;
  const send = chatSendState({ frameChat: frame, gone: page.gone, pendingSendCount });
  // An ended session has nobody left to answer: Ask closes, with no offer to
  // wake an agent (reconnectOffer() draws nothing there).
  if (sessionEnded()) {
    return { frame, view: shown, send: { state: "offline", text: "This session has ended.", canType: false } };
  }
  // A loop's end screen: the agent is gone, not mid-task, and the screen's own
  // button is what starts one to ask.
  if (send.state === "offline" && !page.gone && agentAbsent()) {
    return { frame, view: shown, send: { ...send, text: askOffered() ? ASK_HINT : "No agent is running, so nobody can answer here." } };
  }
  // The Implementation Loop locks Ask like everything else it drives (FR-15),
  // unless a question waits for the person (FR-14).
  if (send.canType && loopAskLocked()) {
    return { frame, view: shown, send: { state: "ok", text: "Ask is off while the loop builds.", canType: false } };
  }
  return { frame, view: shown, send };
}

// The conversation a send belongs to. The page's own record wins over the
// frame for the moment after a 409 stale, before the new frame lands.
const askConversation = () => page.local.chat.conversation ?? askFrame().conversation;

// The sets of this conversation, as the board list last gave them. A set the
// agent is still saving is not there yet.
function changeRows({ since }) {
  const list = boardList();
  if (!list || !since) return [];
  const boards = new Map(list.boards.map((b) => [b.id, b]));
  const lock = (set) => {
    const b = boards.get(set.board);
    return b?.locked ? { by: b.locked, since: b.lockedSince } : null;
  };
  const why = (set) => (boards.get(set.board)?.readOnly ? NEWER : lock(set)?.by === "agent" ? WAIT : "");
  return list.sets
    .filter((set) => Date.parse(set.at) >= Date.parse(since) && landedSets([set], lock(set)).length)
    .map((set) => ({ ...set, kind: "change", why: why(set) }));
}

// The board list was read again, or went out of date. Only a pane on screen needs it now.
function boardsMoved() {
  if (!pane?.isConnected) return;
  if (listIsStale()) setTimeout(freshenList); // after the canvas, which reads the list itself while it is open
  else if (JSON.stringify(changeRows(askFrame())) !== changesDrawn) redraw();
}

/** Draws Ask into `main`: the page's main column, or the panel beside a canvas board. */
export function renderAsk(main, held = null) {
  const { frame, view: v, send: ss } = askState();
  const beside = main.id === "canvas-ask-body";
  const board = beside ? boardContext() : null;
  // Anything drawn here has been seen: no dot for it later.
  const newest = newestReplyId(frame);
  if (newest && page.local.chat.lastSeenReplyId !== newest) {
    page.local.chat.lastSeenReplyId = newest;
    saveNow();
  }
  page.chatDot = false;
  askPaintedOffline = ss.state === "offline";

  const head = el("div", "ask-head");
  head.appendChild(el("h2", null, "Quick question"));
  head.appendChild(el("span", "ask-counter", v.counterText));
  const reset = el("button", "btn sm ghost", "New conversation");
  reset.type = "button";
  reset.disabled = ss.state === "offline" || chatResetting;
  reset.addEventListener("click", newConversation);
  head.appendChild(reset);

  // The list is a live region (role="log"): one taken up from the last render
  // keeps every row that would draw the same, so a redraw announces nothing
  // and a new message is one appended row, the only thing read out.
  const kept = held && held.querySelector(":scope > .ask-list");
  const place = kept ? kept.scrollTop : null;
  const list = kept || el("div", "ask-list");
  if (!kept) {
    list.setAttribute("role", "log");
    list.setAttribute("aria-live", "polite");
  }
  const notes = new Map(v.rows.filter((r) => r.kind === "decision").map((r) => [r.re, r.text]));
  if (listIsStale()) freshenList();
  const changes = changeRows(frame);
  changesDrawn = JSON.stringify(changes);
  const wanted = withChanges(v.rows, changes).map((r) =>
    r.kind === "change" ? [changeKey(r, beside, board), () => changeRow(r, beside, board)] : [askRowKey(r, ss, notes), () => askRow(r, ss, notes)]
  );
  const rowCount = wanted.length;
  // Beside a board, the asks about it stand in for the starter questions, and fold behind Ideas once the conversation starts.
  const asks = beside ? boardAsks() : [];
  if (!v.rows.length && !beside) wanted.push([askStartersKey(ss), () => askStarters(ss)]);
  if (!v.rows.length && asks.length) wanted.push([JSON.stringify(["asks", ss.canType, asks]), () => boardAskList(ss, asks)]);
  syncRows(list, wanted);

  const composer = askComposer(ss, beside, board, v.rows.length ? asks : []);
  if (kept) {
    const oldHead = held.querySelector(":scope > .ask-head");
    const oldComposer = held.querySelector(":scope > .ask-composer");
    if (oldHead) oldHead.replaceWith(head);
    else held.insertBefore(head, list);
    if (oldComposer) {
      destroyFields(oldComposer);
      oldComposer.replaceWith(composer);
    } else held.appendChild(composer);
    if (held.parentNode !== main) main.appendChild(held);
    pane = held;
  } else {
    if (held) {
      destroyFields(held);
      held.remove();
    }
    pane = el("section", "ask-pane");
    pane.append(head, list, composer);
    main.appendChild(pane);
  }

  // Back where the person left the list, unless something new arrived (or it
  // is the first look), which brings the newest row into view.
  // The two places are not equally wide, so neither goes by the other's.
  if (beside) scrollMemory.delete("ask");
  const top = place ?? scrollMemory.get("ask")?.top;
  const grew = rowCount > page.askRowCount;
  page.askRowCount = rowCount;
  list.scrollTop = top === undefined || grew ? list.scrollHeight : top;
}

/* -------------------------------------------- the agent's board changes */

const notesOf = (set) => {
  const note = setNotes.get(set.id);
  return note?.state === set.state ? note.lines : [];
};
const changeKey = (set, beside, board) =>
  JSON.stringify([set, setsOpen.has(set.id), setsTurning.has(set.id), notesOf(set), beside && board?.id !== set.board]);

// A button that keeps the keyboard through a redraw. With `why` it waits, grayed, and says why.
function setButton(className, text, id, act, why = "") {
  const b = el("button", className, text);
  b.type = "button";
  b.id = id;
  b.dataset.keepFocus = "1";
  if (why) {
    b.setAttribute("aria-disabled", "true");
    b.title = why;
  } else b.addEventListener("click", act);
  return b;
}

// One set of the agent's changes: its own sentence, what the console counted, and the way back.
function changeRow(set, beside, board) {
  const row = el("div", "ask-row change");
  row.dataset.set = set.id;
  if (set.say) row.appendChild(el("p", "ask-text", set.say));
  const lines = setLines({ cards: set.cards });
  if (lines.length) {
    const open = setsOpen.has(set.id);
    const line = setButton("ask-change-line", askText(set), `ask-set-${set.id}`, () => {
      if (!setsOpen.delete(set.id)) setsOpen.add(set.id);
      redraw();
    });
    line.title = "What happened to each card";
    line.setAttribute("aria-expanded", String(open));
    row.appendChild(line);
    if (open) {
      const list = el("ul", "ask-change-list");
      list.append(...lines.map((text) => el("li", "", text)));
      row.appendChild(list);
    }
  } else row.appendChild(el("p", "ask-change-line", askText(set)));
  for (const text of notesOf(set)) row.appendChild(el("p", "ask-change-note", text));

  const back = set.state === "undone";
  const why = set.why || (setsTurning.has(set.id) ? "One moment." : back && !set.canPutBack ? SINCE : "");
  const actions = el("div", "ask-change-actions");
  actions.appendChild(setButton("btn xs", back ? "Put it back" : "Undo", `ask-turn-${set.id}`, () => turnChange(set, back), why));
  if (beside && board?.id !== set.board) actions.appendChild(setButton("btn xs ghost", "Open board", `ask-board-${set.id}`, () => showBoardTab(set.board)));
  row.appendChild(actions);
  return row;
}

async function turnChange(set, back) {
  setsTurning.add(set.id);
  redraw();
  const came = await turnSet(set.board, set.id, { back });
  await freshenList();
  setsTurning.delete(set.id);
  const state = boardList()?.sets.find((s) => s.id === set.id)?.state;
  setNotes.set(set.id, { state, lines: came.ok ? keptLines(came.kept ?? [], set.board) : [whyNotTurned(came)] });
  redraw();
}

// What a row draws from: the row itself and every outside fact askRow() reads,
// so two equal keys draw the same row and the one on the page can stay.
// Each outside fact counts only on the rows that read it, or a send in flight
// (chatSending) would redraw every row in the log.
function askRowKey(r, ss, notes) {
  const offline = ss.state === "offline";
  if (r.kind === "decision") return JSON.stringify([r]);
  if (r.kind === "agent") {
    const open = Boolean(r.proposal && !r.decided);
    return JSON.stringify([r, notes.get(r.id) ?? null, open && [offline, deciding.has(r.id), declineOpen.has(r.id)]]);
  }
  return JSON.stringify([
    r,
    r.pending && r.failed ? [offline, chatSending] : null,
    !r.pending && r.waiting && r.working ? [offline, agentAdrift()] : null,
    (r.images || []).map((img) => thumbs.get(img.key) || ""),
  ]);
}

const askStartersKey = (ss) =>
  JSON.stringify(["starters", ss.canType, page.S.workflow, looks.role, Boolean(page.local.chat.about), overviewSpec()]);

// Brings the live list's children in line with `wanted` ([key, make] pairs,
// in order): a child whose key is still wanted stays untouched, also when a
// line came in or went before it; the others go and the new ones are drawn.
function syncRows(list, wanted) {
  const keys = new Set(wanted.map(([key]) => key));
  for (const row of [...list.children]) if (!keys.has(row.dataset.rowKey)) row.remove();
  wanted.forEach(([key, make], i) => {
    const at = list.children[i] ?? null;
    if (at?.dataset.rowKey === key) return;
    const node = [...list.children].slice(i).find((row) => row.dataset.rowKey === key) ?? make();
    node.dataset.rowKey = key;
    list.insertBefore(node, at);
  });
  while (list.children.length > wanted.length) list.lastElementChild.remove();
}

// An empty conversation offers a few questions for this step, the role's
// first. A click only fills the box: nothing is ever sent for the person.
function askStarters(ss) {
  const box = el("div", "ask-starters");
  box.appendChild(el("p", "ask-starters-lead", "Not sure what to ask? Try one of these:"));
  const questions = startersFor(page.S.workflow, looks.role, { hasContext: Boolean(page.local.chat.about) });
  // The asks about boards come after the first two questions.
  const asks = consoleAsks({ workflow: page.S.workflow, specDir: overviewSpec() });
  for (const starter of [...questions.slice(0, 2), ...asks.map((a) => ({ ...a, ask: true })), ...questions.slice(2)]) {
    if (starter.ask) {
      box.appendChild(askButton(ss, starter, () => {
        // Opened first: the canvas draws a box of its own, and the words and the cursor belong in that one.
        if (starter.starter) openCanvasAsk();
        fillAsk(starter.text);
      }));
      continue;
    }
    const b = el("button", "btn sm ask-starter", starter.text);
    b.type = "button";
    b.disabled = !ss.canType;
    b.addEventListener("click", () => fillAsk(starter.text));
    box.appendChild(b);
  }
  return box;
}

function askRow(r, ss, notes) {
  if (r.kind === "decision") {
    const row = el("div", "ask-row decision");
    const working = r.decision === "approve" && !r.done;
    const line = el("p", working ? "ask-decision working" : "ask-decision");
    if (working) line.appendChild(el("span", "spinner tiny"));
    line.appendChild(document.createTextNode(r.decision !== "approve" ? "You declined the edit." : r.done ? "You approved the edit." : "You approved the edit. Applying it…"));
    row.appendChild(line);
    if (r.text) row.appendChild(el("p", "ask-text", r.text));
    return row;
  }
  if (r.kind === "agent") {
    const row = el("div", "ask-row agent");
    row.appendChild(el("div", "msg-who", "Plan2Code"));
    row.appendChild(md(r.md, "md"));
    if (r.proposal) row.appendChild(askProposal(r, ss, notes.get(r.id)));
    if (Array.isArray(r.changed) && r.changed.length) {
      const ul = el("ul", "ask-changed");
      for (const c of r.changed) {
        const li = el("li");
        li.appendChild(el("code", null, c.file));
        li.appendChild(el("span", "ask-changed-count", ` +${c.added} −${c.removed}`));
        ul.appendChild(li);
      }
      row.appendChild(ul);
    }
    return row;
  }
  const row = el("div", "ask-row person" + (r.pending ? " pending" : ""));
  if (r.about && r.about.label) row.appendChild(el("p", "ask-about", "About: " + r.about.label));
  row.appendChild(el("p", "ask-text", r.text));
  if (r.board) {
    const chip = el("p", "ask-board", r.board.title);
    chip.title = "Asked beside this board";
    row.appendChild(chip);
  }
  const hasImages = r.images && r.images.length;
  const hasFiles = r.files && r.files.length;
  if (hasImages || hasFiles) {
    const tray = el("div", "attach-tray");
    // A message echoed by the server has no key (it keeps path and name), so
    // the thumbnail's refocus token is the picture's own URL, which is unique
    // and the same for a pending send and its echo: the token survives a
    // redraw while the picview is open.
    (r.images || []).forEach((img, i) => {
      const fig = el("figure", "attach-thumb is-ready");
      fig.dataset.key = uploadUrl(img);
      const pic = el("img");
      pic.src = thumbs.get(img.key) || uploadUrl(img);
      pic.alt = img.name || "image";
      const open = el("button", "attach-open");
      open.type = "button";
      open.appendChild(pic);
      open.addEventListener("click", () => {
        const slides = (r.images || []).map((x) => ({ url: uploadUrl(x), alt: x.name || "image" }));
        openPicview(slides, i, () => refocusThumb(fig.dataset.key));
      });
      fig.appendChild(open);
      tray.appendChild(fig);
    });
    for (const file of r.files || []) tray.appendChild(docChip(file, "ready"));
    row.appendChild(tray);
  }
  if (r.pending && r.failed) {
    const fail = el("p", "ask-waiting ask-failed", "Not sent: retry");
    const retry = el("button", "btn xs soft", "Retry");
    retry.type = "button";
    retry.disabled = ss.state === "offline" || chatSending;
    retry.addEventListener("click", () => retryChat(r.tempId));
    fail.appendChild(retry);
    row.appendChild(fail);
  } else if (r.pending) {
    row.appendChild(el("p", "ask-waiting", "Sending…"));
  } else if (r.waiting) {
    const wait = el("p", "ask-waiting");
    // Picked up and still answering: the ring says so, unless the agent has
    // gone quiet, when a turning ring would pass a dead session for a slow one.
    if (r.working && ss.state !== "offline" && !agentAdrift()) {
      const spin = el("span", "spinner tiny");
      spin.setAttribute("aria-hidden", "true");
      wait.appendChild(spin);
    }
    wait.appendChild(el("span", null, r.waitingText));
    row.appendChild(wait);
    if (r.activity) row.appendChild(el("p", "ask-waiting", "Right now: " + r.activity));
  }
  return row;
}

function askProposal(r, ss, note) {
  const box = el("div", "callout is-stage ask-proposal");
  box.appendChild(el("p", "note-kicker", "Proposed change"));
  box.appendChild(md(r.proposal.summary, "md"));
  const files = el("ul", "ask-proposal-files");
  for (const f of r.proposal.files || []) {
    const li = el("li");
    li.appendChild(el("code", null, f));
    files.appendChild(li);
  }
  box.appendChild(files);

  if (r.decided) {
    box.appendChild(el("p", "ask-decided " + r.decided, r.decided === "approve" ? "Approved" : "Declined"));
    if (note) box.appendChild(el("p", "help", note));
    return box;
  }
  const busy = deciding.has(r.id) || ss.state === "offline";
  const row = el("div", "ask-proposal-actions");
  const approve = el("button", "btn sm primary", "Approve");
  approve.type = "button";
  approve.disabled = busy;
  approve.addEventListener("click", () => decideChat(r.id, "approve", ""));
  row.appendChild(approve);
  if (!declineOpen.has(r.id)) {
    const decline = el("button", "btn sm ghost", "Decline");
    decline.type = "button";
    decline.disabled = busy;
    decline.addEventListener("click", () => {
      declineOpen.set(r.id, "");
      redraw();
      $("decline-" + r.id)?.focus();
    });
    row.appendChild(decline);
  } else {
    const input = el("input");
    input.type = "text";
    input.id = "decline-" + r.id;
    input.placeholder = "Why not? (optional)";
    input.maxLength = CHAT_MAX_CHARS;
    input.value = declineOpen.get(r.id) || "";
    input.addEventListener("input", () => declineOpen.set(r.id, input.value));
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      e.stopPropagation();
      decideChat(r.id, "decline", input.value);
    });
    row.appendChild(input);
    const go = el("button", "btn sm", "Send decline");
    go.type = "button";
    go.disabled = busy;
    go.addEventListener("click", () => decideChat(r.id, "decline", declineOpen.get(r.id) || ""));
    row.appendChild(go);
  }
  box.appendChild(row);
  if (deciding.has(r.id)) box.appendChild(el("p", "help", "Sent. It will show here once Plan2Code has it."));
  return box;
}

// A ready-made ask about a board: a starter question's look.
function askButton(ss, ask, press) {
  const b = el("button", "btn sm ask-starter", ask.text);
  b.type = "button";
  b.dataset.ask = ask.id;
  b.disabled = !ss.canType;
  b.addEventListener("click", press);
  return b;
}

// Puts words in the Ask box with the cursor after them; typed words stay, on the line above.
function fillAsk(text) {
  const typed = (page.local.chat.draft || "").trimEnd();
  page.local.chat.draft = typed ? `${typed}\n${text}` : text;
  saveNow();
  redraw();
  const ta = $("ask-input");
  if (!ta || !ta.field) return;
  ta.field.focus();
  ta.field.setSelectionRange(ta.field.value.length, ta.field.value.length);
}
setAskFiller(fillAsk);
setAskTakes(() => askState().send.canType);

function boardAskList(ss, asks) {
  const box = el("div", "ask-starters");
  box.appendChild(el("p", "ask-starters-lead", "About this board:"));
  for (const ask of asks) box.appendChild(askButton(ss, ask, () => fillAsk(ask.text)));
  return box;
}

// Whether the Ideas list beside the box is folded out.
let ideasOpen = false;

function foldIdeas(on) {
  ideasOpen = on;
  redraw();
}

// The same asks once the conversation has started, behind a button.
function ideas(ss, asks) {
  const toggle = el("button", "btn sm ghost", "Ideas");
  toggle.type = "button";
  toggle.id = "ask-ideas";
  toggle.dataset.keepFocus = "1";
  toggle.setAttribute("aria-expanded", String(ideasOpen));
  toggle.addEventListener("click", () => foldIdeas(!ideasOpen));
  if (!ideasOpen) return [toggle, null];
  const list = el("div", "ask-ideas");
  for (const ask of asks) {
    list.appendChild(askButton(ss, ask, () => {
      ideasOpen = false;
      fillAsk(ask.text);
    }));
  }
  return [toggle, list];
}

const COUNTER_FROM = 3500;

function askComposer(ss, beside, board, asks) {
  const comp = el("div", "ask-composer");
  const about = page.local.chat.about;
  if (about) {
    const chip = el("div", "ask-about-chip");
    chip.appendChild(el("span", null, "About: " + about.label));
    const x = el("button", "attach-remove");
    x.appendChild(icon("close"));
    x.type = "button";
    x.setAttribute("aria-label", "Send without this");
    x.addEventListener("click", () => {
      Object.assign(page.local.chat, nextAbout(page.local.chat, { type: "drop" }));
      saveNow();
      redraw();
    });
    chip.appendChild(x);
    comp.appendChild(chip);
  }
  if (board) comp.appendChild(el("p", "ask-about", "About: " + board.title));
  if (page.local.chat.images.length) comp.appendChild(attachTray(CHAT_IMAGES, page.local.chat.images));

  const ta = makeMdField({
    id: "ask-input",
    placeholder: board ? "Ask about this board" : "Ask anything about this project",
    label: board ? "About: " + board.title : "Your question",
    value: page.local.chat.draft || "",
    disabled: !ss.canType,
  });
  attachMentions(ta);
  const [ideasButton, ideasList] = asks.length ? ideas(ss, asks) : [null, null];
  if (ideasList) comp.appendChild(ideasList);
  comp.appendChild(ta.el);
  comp.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !ideasList) return;
    e.preventDefault(); // or the same press goes on to the canvas
    foldIdeas(false);
    $("ask-ideas")?.focus();
  });

  const row = el("div", "ask-actions");
  const add = el("button", "btn sm ghost", "+ Attach file");
  add.type = "button";
  add.setAttribute("aria-label", "Add files to this question");
  add.disabled = !ss.canType || page.local.chat.images.length >= CHAT_MAX_ATTACHMENTS;
  const picker = el("input");
  picker.type = "file";
  picker.accept = pickerAccept();
  picker.multiple = true;
  picker.hidden = true;
  add.addEventListener("click", () => picker.click());
  picker.addEventListener("change", () => {
    attachFiles(CHAT_IMAGES, picker.files);
    picker.value = "";
  });
  row.appendChild(add);
  row.appendChild(picker);
  if (!page.local.chat.about) row.appendChild(addContext(ss));
  if (ideasButton) row.appendChild(ideasButton);

  // Where the counter sits, the reason Send is off when it cannot be typed in:
  // the limit, the last question still waiting, or nobody there to answer.
  const counter = el("span", "ask-count");
  if (!ss.canType) {
    const cls = ss.state === "offline" ? "is-offline" : ss.state === "limit" ? "is-limit" : "is-waiting";
    row.appendChild(el("p", "ask-disabled-note " + cls + (ss.state === "offline" ? " callout is-warn" : ""), ss.text));
  } else {
    row.appendChild(counter);
    const hint = el("span", "ask-send-hint");
    hint.appendChild(el("kbd", null, isMac() ? "⌘" : "Ctrl"));
    hint.appendChild(document.createTextNode(" + "));
    hint.appendChild(el("kbd", null, "Enter"));
    row.appendChild(hint);
  }

  // No agent there: under the app a button that types continue web console in its terminal,
  // left of Send; in a browser, the line telling the person to.
  const offer = ss.state === "offline" && !finish() ? reconnectOffer("ask-reconnect") : null;
  if (offer) row.appendChild(offer);

  const go = el("button", "btn sm primary", "Send");
  go.type = "button";
  row.appendChild(go);
  comp.appendChild(row);
  if (page.chatError) comp.appendChild(el("p", "ask-error", page.chatError));

  const held = () => page.local.chat.images.some((img) => img.status !== "ready");
  const sync = () => {
    const len = ta.value.length;
    counter.textContent = len >= COUNTER_FROM ? `${len} / ${CHAT_MAX_CHARS}` : "";
    counter.classList.toggle("is-over", len > CHAT_MAX_CHARS);
    go.disabled = !ss.canType || chatSending || !ta.value.trim() || len > CHAT_MAX_CHARS || held();
  };
  sync();
  ta.addEventListener("input", () => {
    page.local.chat.draft = ta.value;
    saveNow();
    sync();
  });
  // Ctrl/Cmd+Enter sends and a plain Enter is a line break. Every Enter stops
  // here, so the page-wide Ctrl+Enter never sends the question cards from this box.
  ta.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.stopPropagation();
    if (!(e.ctrlKey || e.metaKey) || e.isComposing) return;
    e.preventDefault();
    if (!go.disabled) sendChat(beside);
  });
  ta.addEventListener("paste", (e) => {
    const files = incomingFiles(e.clipboardData && e.clipboardData.files);
    if (!files.length || !ss.canType) return;
    if (!e.clipboardData.getData("text/plain")) e.preventDefault();
    attachFiles(CHAT_IMAGES, files);
  });
  const canDrop = (e) => ss.canType && e.dataTransfer && [...e.dataTransfer.types].includes("Files");
  const onOver = (e) => {
    if (!canDrop(e)) return;
    e.preventDefault();
    comp.classList.add("is-dropping");
  };
  comp.addEventListener("dragenter", onOver);
  comp.addEventListener("dragover", onOver);
  comp.addEventListener("dragleave", (e) => {
    if (!comp.contains(e.relatedTarget)) comp.classList.remove("is-dropping");
  });
  comp.addEventListener("drop", (e) => {
    comp.classList.remove("is-dropping");
    if (!canDrop(e)) return;
    e.preventDefault();
    attachFiles(CHAT_IMAGES, e.dataTransfer.files);
  });
  go.addEventListener("click", () => sendChat(beside));
  return comp;
}

const CONTEXT_KIND = { card: "Question", section: "Section", spec: "Spec" };

// + Add context: the only way a message gets an `about`. A menu of the last
// three places visited, then This spec, built fresh on every render.
function addContext(ss) {
  const wrap = el("span", "ask-context");
  const spec = isDashboard() ? selSpec() : page.S && page.S.specDir ? { dir: page.S.specDir } : null;
  const options = contextOptions(page.local.chat, spec);
  const btn = el("button", "btn sm ghost", "+ Add context");
  btn.type = "button";
  btn.setAttribute("aria-haspopup", "menu");
  btn.setAttribute("aria-expanded", "false");
  btn.disabled = !ss.canType || !options.length;
  if (!options.length) btn.title = "Visit a question or a document section first";
  wrap.appendChild(btn);

  let menu = null;
  const outside = (e) => {
    if (!wrap.contains(e.target)) close();
  };
  // Focus moves before the menu goes: removing the focused item fires a
  // focusout of its own, which would otherwise re-enter here.
  const close = (refocus) => {
    if (!menu) return;
    const gone = menu;
    menu = null;
    btn.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", outside, true);
    if (refocus) btn.focus();
    gone.remove();
  };
  const open = () => {
    menu = el("div", "ask-context-menu");
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", "Add context");
    for (const option of options) {
      const item = el("button", "ask-context-item");
      item.type = "button";
      item.setAttribute("role", "menuitem");
      item.appendChild(el("span", "ask-context-label", option.label));
      item.appendChild(el("span", "ask-context-kind", CONTEXT_KIND[option.kind] || ""));
      item.addEventListener("click", () => {
        close();
        Object.assign(page.local.chat, nextAbout(page.local.chat, { type: "pick", about: option }));
        saveNow();
        redraw();
      });
      menu.appendChild(item);
    }
    // A press inside the menu never moves focus. Safari (and Firefox on
    // macOS) do not focus a clicked button, so the press would blur the
    // focused item to nowhere and the focusout below would close the menu
    // before the click landed.
    menu.addEventListener("mousedown", (e) => e.preventDefault());
    menu.addEventListener("keydown", (e) => {
      const items = [...menu.querySelectorAll('[role="menuitem"]')];
      const at = items.indexOf(document.activeElement);
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close(true);
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        items[(at + step + items.length) % items.length].focus();
      } else if (e.key === "Home" || e.key === "End") {
        e.preventDefault();
        items[e.key === "Home" ? 0 : items.length - 1].focus();
      }
    });
    wrap.appendChild(menu);
    btn.setAttribute("aria-expanded", "true");
    document.addEventListener("pointerdown", outside, true);
    menu.querySelector('[role="menuitem"]').focus();
  };
  btn.addEventListener("click", () => (menu ? close() : open()));
  wrap.addEventListener("focusout", (e) => {
    if (menu && !wrap.contains(e.relatedTarget)) close();
  });
  return wrap;
}

const CHAT_ERRORS = {
  stale: "A new conversation started. Your message is still here: press Send again.",
  "too-long": `That message is over ${CHAT_MAX_CHARS.toLocaleString()} characters. Shorten it and send again.`,
  image: "One of the images could not be attached. Remove it and try again.",
  file: "One of the files could not be attached. Remove it and try again.",
};

// `beside`: typed beside a canvas board, so the message says which, and what is selected on it.
async function sendChat(beside) {
  const text = (page.local.chat.draft || "").trim();
  const { send: ss } = askState();
  if (!text || chatSending || !ss.canType || text.length > CHAT_MAX_CHARS) return;
  if (page.local.chat.images.some((img) => img.status !== "ready")) return;
  const ofKind = (kind) => page.local.chat.images.filter((a) => attachmentKind(a) === kind);
  const pend = {
    tempId: crypto.randomUUID(),
    text,
    about: page.local.chat.about,
    board: (beside && boardContext()) || undefined,
    images: ofKind("image").map(({ key, path, name, url }) => ({ key, path, name, url })),
    files: ofKind("file").map(({ key, path, name, size }) => ({ key, path, name, size })),
  };
  page.local.chat.pending.push(pend);
  saveNow();
  await postChat(pend);
}

function retryChat(tempId) {
  const pend = page.local.chat.pending.find((p) => p.tempId === tempId);
  if (!pend || chatSending) return;
  pend.failed = false;
  saveNow();
  postChat(pend);
}

async function postChat(pend) {
  chatSending = true;
  page.chatError = "";
  redraw();
  let res = null;
  let body = {};
  try {
    res = await fetch("chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text: pend.text,
        about: pend.about || undefined,
        board: pend.board,
        images: pend.images.length ? pend.images.map(({ path, name }) => ({ path, name })) : undefined,
        files: pend.files && pend.files.length ? pend.files.map(({ path, name }) => ({ path, name })) : undefined,
        conversation: askConversation(),
      }),
    });
    body = await res.json().catch(() => ({}));
  } catch {
    res = null;
  }
  chatSending = false;
  const still = page.local.chat.pending.find((p) => p.tempId === pend.tempId);
  if (!res) {
    if (still) still.failed = true;
  } else if (res.ok) {
    if (still) still.seq = body.seq;
    // What was sent leaves the composer, and the context leaves with it: a
    // follow-up is a general question unless it is picked again.
    Object.assign(page.local.chat, nextAbout(page.local.chat, { type: "sent" }));
    if ((page.local.chat.draft || "").trim() === pend.text) {
      page.local.chat.draft = "";
      page.local.chat.images = [];
    }
  } else if (res.status === 409 && body.error === "ended") {
    // The session ended while this was on its way: nobody will answer it, so
    // the page turns read-only instead of showing a refusal.
    page.local.chat.pending = page.local.chat.pending.filter((p) => p.tempId !== pend.tempId);
    markEnded();
  } else {
    page.local.chat.pending = page.local.chat.pending.filter((p) => p.tempId !== pend.tempId);
    if (body.error === "stale" && typeof body.conversation === "number") page.local.chat.conversation = body.conversation;
    // A limit or offline refusal needs no words: the disabled composer says why.
    if (body.error !== "limit" && body.error !== "offline") {
      page.chatError = CHAT_ERRORS[body.error] || "That message could not be sent. Try again.";
    }
  }
  saveNow();
  redraw();
}

async function newConversation() {
  // One reset at a time: a second press would only come back stale and put
  // an error under the clean conversation the first one opened.
  if (chatResetting) return;
  chatResetting = true;
  redraw();
  let res = null;
  let body = {};
  try {
    res = await fetch("chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reset: true, conversation: askConversation() }),
    });
    body = await res.json().catch(() => ({}));
  } catch {}
  if (res && res.ok) {
    // An explicit fresh start: the unsent draft and its pictures go too.
    for (const img of page.local.chat.images) if (img.id) fetch(deleteUrl(img), { method: "DELETE" }).catch(() => {});
    page.local.chat = { ...freshChat(), history: page.local.chat.history, about: null, conversation: body.conversation };
    page.chatError = "";
    page.askRowCount = 0;
    declineOpen.clear();
  } else if (body.error === "stale" && typeof body.conversation === "number") {
    page.local.chat.conversation = body.conversation;
    page.chatError = "A new conversation had already started.";
  } else if (body.error !== "offline") {
    page.chatError = "A new conversation could not be started. Try again.";
  }
  chatResetting = false;
  saveNow();
  redraw();
}

async function decideChat(re, decision, text) {
  if (deciding.has(re)) return;
  deciding.add(re);
  page.chatError = "";
  redraw();
  let ok = false;
  let body = {};
  try {
    const res = await fetch("chat/decision", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ re, decision, text: text.trim() || undefined, conversation: askConversation() }),
    });
    ok = res.ok;
    body = await res.json().catch(() => ({}));
  } catch {}
  // Kept in `deciding` on success: the buttons stay off until the frame
  // brings the decision back, rather than flashing live again in between.
  if (ok) declineOpen.delete(re);
  else {
    deciding.delete(re);
    page.chatError =
      body.error === "stale"
        ? "That proposal belongs to an earlier conversation."
        : "That decision could not be sent. Try again.";
  }
  redraw();
}

// A stopped loop's screen, with its Ask a question button on offer: its agent
// is gone, so a note here would reach nobody, and the panel says how to ask.
const askOffered = () => {
  const end = page.S && page.S.loopEnd;
  return Boolean(end && end.kind !== "finished" && Array.isArray(end.can) && end.can.includes("ask") && !finish());
};
const ASK_HINT = "Press Ask a question to wake an agent, then ask in the Ask tab.";

// The handle on the top edge of the Notes panel while it is stacked under the
// question (responsive.css draws it only then). Dragging it up makes the panel
// taller; the height is kept in the looks, double-click gives the automatic
// height back, and the arrow keys move it a step. The drag listens on the
// window, so a redraw that replaces the handle mid-drag does not end it.
const GRIP_STEP = 24;

function asideGrip(aside) {
  const grip = el("div", "aside-grip");
  grip.setAttribute("role", "separator");
  grip.setAttribute("aria-orientation", "horizontal");
  grip.setAttribute("aria-label", "Resize the notes panel");
  grip.title = "Drag to resize, double-click to reset";
  grip.tabIndex = 0;
  // Never past what leaves the question its room (the stylesheet caps it the same way).
  const clamp = (h) => (h > 0 ? Math.min(Math.max(ASIDE_MIN_HEIGHT, window.innerHeight - 260), Math.max(ASIDE_MIN_HEIGHT, Math.round(h))) : 0);
  const keep = (h) => {
    looks.asideHeight = h;
    saveLooks();
    announce();
  };
  // A focusable separator tells a screen reader its value: the panel's height in pixels.
  // Measured after the next frame, once the panel has the height just set (or, drawn fresh, has its content).
  // Written to the handle on the page now: a redraw mid-drag replaces this one, and the
  // new handle would otherwise keep the height it was drawn at.
  const announce = () =>
    requestAnimationFrame(() => {
      const shown = aside.querySelector(".aside-grip") || grip;
      shown.setAttribute("aria-valuemin", String(ASIDE_MIN_HEIGHT));
      shown.setAttribute("aria-valuemax", String(Math.max(ASIDE_MIN_HEIGHT, window.innerHeight - 260)));
      shown.setAttribute("aria-valuenow", String(Math.round(aside.getBoundingClientRect().height)));
    });
  announce();
  grip.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startY = e.clientY;
    const startH = Math.round(aside.getBoundingClientRect().height);
    let h = startH;
    const move = (m) => {
      if (!(m.buttons & 1)) return up(); // its release was never heard
      h = clamp(startH + startY - m.clientY);
      paintAsideHeight(h);
      announce();
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      // A plain click (the first half of a double-click) saves nothing.
      if (h !== startH) keep(h);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  });
  grip.addEventListener("dblclick", () => keep(0));
  grip.addEventListener("keydown", (e) => {
    const dir = e.key === "ArrowUp" ? 1 : e.key === "ArrowDown" ? -1 : 0;
    if (!dir) return;
    e.preventDefault();
    keep(clamp(Math.round(aside.getBoundingClientRect().height) + dir * GRIP_STEP));
  });
  return grip;
}

export function renderAside() {
  const aside = $("aside");
  // Redrawing empties the panel, which drops its scroll to the top. An image
  // upload redraws two or three times while the person watches its tray, so
  // the place is kept while the same question stays on screen.
  const place = aside.dataset.item === String(page.selected) ? aside.scrollTop : 0;
  aside.replaceChildren();
  aside.dataset.item = String(page.selected);
  // The end page is about the session, not any one question: the notes that
  // belong to a question stay on its own page.
  const item = page.view === "end" ? null : byId(page.selected);
  if (!item) {
    // No question, so no notes either: the pane stays empty (and its column
    // collapses, shell.css) unless the stopped loop has its one hint to give.
    if (!isDashboard() && askOffered()) aside.appendChild(el("p", "empty", ASK_HINT));
    return;
  }
  // Off the question's own page (a doc tab, Ask) "this" points at nothing on
  // screen, so the pane names the question a note here will go to.
  const onQuestion = page.view === "questions" || page.view === "end";
  aside.appendChild(asideGrip(aside));
  aside.appendChild(el("h2", null, onQuestion ? "Notes on this" : `Notes on “${item.title || "this question"}”`));

  const thread = item.thread || [];
  if (!thread.length && !(isOpen(item) && !finish() && noteAwaiting(item))) {
    aside.appendChild(
      el(
        "p",
        "empty",
        askOffered()
          ? ASK_HINT
          : isOpen(item) && !finish()
            ? "No back and forth yet. Anything you type here goes with your next send."
            : "Nothing was said about this one."
      )
    );
  }
  // A note that has been sent but not yet picked up: marked as waiting, so the
  // send is seen to have gone, until the agent replies. The server writes the
  // note into the thread as it arrives; a session from before that has only
  // `sentNote`, which gets a box of its own below.
  const waiting = isOpen(item) && !finish() ? noteAwaiting(item) : null;
  let waitingShown = false;
  for (const m of thread) {
    const mine = threadWho(m) === "user";
    const pending = Boolean(waiting && mine && m.at && m.at === waiting.at);
    if (pending) waitingShown = true;
    const box = el("div", "msg" + (mine ? " you" : "") + (pending ? " pending" : ""));
    const who = el("div", "msg-who");
    who.appendChild(el("span", null, mine ? "You" : "Plan2Code"));
    if (pending) who.appendChild(sentWaitingTag());
    else if (m.at) who.appendChild(el("span", null, shortTime(m.at)));
    box.appendChild(who);
    if (m.suggest === true) box.appendChild(suggestTag());
    const text = threadText(m);
    if (text) box.appendChild(md(text, "md"));
    const tray = mine ? sentAttachments(m) : null;
    if (tray) box.appendChild(tray);
    aside.appendChild(box);
  }

  // The agent answered a note and has not yet dealt with the question itself:
  // say so, because the reply may have changed what the question asks.
  const last = thread[thread.length - 1];
  if (item.noted === true && isOpen(item) && !finish() && last && threadWho(last) === "agent") {
    const tag = el("p", "pill is-stage noted-tag", "Plan2Code replied, check this still fits");
    tag.setAttribute("role", "note");
    aside.appendChild(tag);
  }

  if (waiting && !waitingShown) {
    const box = el("div", "msg you pending");
    const who = el("div", "msg-who");
    who.appendChild(el("span", null, "You"));
    who.appendChild(sentWaitingTag());
    box.appendChild(who);
    if (waiting.suggest === true) box.appendChild(suggestTag());
    if (waiting.text) box.appendChild(md(waiting.text, "md"));
    const tray = sentAttachments(waiting);
    if (tray) box.appendChild(tray);
    aside.appendChild(box);
  }

  // A finished session has nobody left for a note to reach, so the box would
  // be a place to type words that go nowhere.
  // A stopped loop has no agent either, even with a question left open.
  if (!isOpen(item) || finish() || askOffered()) {
    aside.scrollTop = place;
    return;
  }

  const wrap = el("div", "field");
  const id = "thread-" + item.id;
  const label = el("label", null, "Add a note, attach a file, or ask something");
  label.htmlFor = id;
  wrap.appendChild(label);

  const attached = noteImages(item.id);
  const row = attachRow(item.id, "Add files to this note");
  if (!loopDriving() && !isDashboard() && SUGGEST_KINDS.includes(item.kind)) {
    const chip = suggestChip(item);
    if (!chip.disabled) row.appendChild(suggestNudge());
    row.appendChild(chip);
  }
  wrap.appendChild(row);

  if (attached.length) wrap.appendChild(attachTray(item.id, attached));

  const ta = makeMdField({
    id,
    placeholder: "Goes with your next send. It does not answer the question.",
    label: "Add a note, attach a file, or ask something",
    value: page.local.drafts[id] || "",
  });
  attachMentions(ta);
  ta.addEventListener("input", () => {
    setDraft(id, ta.value);
    hooks.renderFooter();
  });
  ta.addEventListener("paste", (e) => {
    const files = incomingFiles(e.clipboardData && e.clipboardData.files);
    if (!files.length) return;
    // A copy from some apps carries the picture and its text together; the
    // text still pastes as it always did.
    if (!e.clipboardData.getData("text/plain")) e.preventDefault();
    attachFiles(item.id, files);
  });
  label.addEventListener("click", () => ta.focus());
  wrap.appendChild(ta.el);
  aside.appendChild(wrap);
  aside.scrollTop = place;
}

// Ask for suggestions: its own send, beside the main one (core.js). Focus
// stays in the panel: on the chip when it is live again, else the note box.
function suggestChip(item) {
  const st = suggestState(item);
  const chip = el("button", "btn xs soft suggest-chip", "Ask for suggestions");
  chip.type = "button";
  chip.id = "suggest-" + item.id;
  chip.setAttribute("aria-label", "Ask Plan2Code for suggestions on this question");
  chip.title = st.why;
  chip.disabled = st.disabled;
  chip.addEventListener("click", async () => {
    await hooks.askSuggestions(item.id);
    const again = $("suggest-" + item.id);
    if (again && !again.disabled) again.focus();
    else $("thread-" + item.id)?.field?.focus();
  });
  return chip;
}

// The question mark that sways beside a live Ask for suggestions chip, so the
// chip is noticed. The panel is redrawn often, so the sway starts where the
// clock says it should be: a fresh mark never jumps back to its first frame.
const NUDGE_CYCLE_MS = 2800;
function suggestNudge() {
  const mark = el("span", "nudge suggest-nudge", "?");
  mark.setAttribute("aria-hidden", "true");
  mark.style.animationDelay = `-${Math.round(performance.now() % NUDGE_CYCLE_MS)}ms`;
  return mark;
}

// The label on a note that is sent and not yet picked up, with the page's small
// ring in front so it is plain Plan2Code is still on it. Like the Ask reply
// line, no ring once the agent has gone quiet: a turning ring would pass a
// dead session for a slow one.
function sentWaitingTag() {
  const tag = el("span", "sent-wait");
  if (askState().send.state !== "offline" && !agentAdrift()) {
    const spin = el("span", "spinner tiny");
    spin.setAttribute("aria-hidden", "true");
    tag.appendChild(spin);
  }
  tag.appendChild(el("span", null, "Sent, waiting for Plan2Code"));
  return tag;
}

function suggestTag() {
  return el("span", "pill is-accent suggest-tag", "Asked for suggestions");
}

// What this skill is set to, with the way to change it, then the helpers the
// agent reported, as it last posted them. Everything in a row is the agent's
// text, so it goes in as text, never as markup.
export function renderSubagents(main) {
  const card = el("section", "card sa-card");
  card.appendChild(el("h2", null, "Subagents"));
  const status = el("div", "sa-status");
  status.appendChild(el("span", null, statusLine(page.subagentsFrame)));
  const change = el("button", "linky", "Change");
  change.type = "button";
  change.id = "subagents-change";
  change.setAttribute("aria-label", "Change the Subagents setting");
  change.setAttribute("aria-haspopup", "dialog");
  change.dataset.keepFocus = "1";
  change.addEventListener("click", () => hooks.openPrefs("subagents", { row: page.S.workflow }));
  status.appendChild(change);
  card.appendChild(status);
  card.appendChild(el("p", "help", CHECKIN_LINE));
  const { alone, rows } = helperRows(page.S.helpers);
  if (alone) {
    card.appendChild(
      el("p", "sa-alone", "Working alone: your agent has no way to start subagents here, so it is doing this skill's work itself.")
    );
    main.appendChild(card);
    return;
  }
  if (!rows.length) {
    card.appendChild(el("p", "sa-none", "No subagents started yet."));
    main.appendChild(card);
    return;
  }
  const list = el("ul", "sa-list");
  for (const row of rows) {
    const item = el("li", "sa-row");
    const head = el("div", "sa-head");
    head.appendChild(el("strong", "sa-title", row.title));
    const pill = el("span", "pill sa-pill is-" + row.state);
    if (row.state === "running") {
      const spin = el("span", "spinner tiny");
      spin.setAttribute("aria-hidden", "true");
      pill.appendChild(spin);
    }
    pill.appendChild(document.createTextNode(row.stateLabel));
    head.appendChild(pill);
    item.appendChild(head);
    item.appendChild(el("p", "sa-ask", row.ask));
    if (row.strengthLine) {
      // Badges for the eye, the plain line for screen readers and the tooltip.
      const strength = el("p", "sa-strength");
      strength.setAttribute("aria-label", row.strengthLine);
      strength.title = row.strengthLine;
      for (const badge of row.badges) {
        const chip = el("span", `sa-badge is-${badge.kind} lvl-${badge.level}`);
        chip.setAttribute("aria-hidden", "true");
        if (badge.level) {
          const bars = el("span", "sa-bars");
          for (let i = 1; i <= 3; i++) bars.appendChild(el("i", i <= badge.level ? "on" : null));
          chip.appendChild(bars);
        }
        chip.appendChild(document.createTextNode(badge.label));
        strength.appendChild(chip);
      }
      item.appendChild(strength);
    }
    if (row.result) item.appendChild(el("p", "sa-result", row.result));
    list.appendChild(item);
  }
  card.appendChild(list);
  main.appendChild(card);
}

// Whether the agent coming or going has changed what the Ask pane painted,
// with no frame to say so (the page's clock asks, once a second).
export const askOfflineFlipped = () => (askState().send.state === "offline") !== askPaintedOffline;

// Dropping files onto the notes panel.
export function wireAsk() {
  onBoards(boardsMoved);
  // Dropping files onto the notes panel attaches them to the selected
  // question's note. Bound once here: the panel's contents are redrawn on every
  // render, the panel itself is not.
  {
    const aside = $("aside");
    const canDrop = (e) => {
      const item = page.view === "end" ? null : byId(page.selected);
      return (
        Array.from((e.dataTransfer && e.dataTransfer.types) || []).includes("Files") &&
        item &&
        isOpen(item) &&
        !finish()
      );
    };
    const onOver = (e) => {
      if (!canDrop(e)) return;
      e.preventDefault();
      aside.classList.add("is-dropping");
    };
    aside.addEventListener("dragenter", onOver);
    aside.addEventListener("dragover", onOver);
    aside.addEventListener("dragleave", (e) => {
      // Moving between children fires dragleave too; only leaving the panel counts.
      if (!aside.contains(e.relatedTarget)) aside.classList.remove("is-dropping");
    });
    aside.addEventListener("drop", (e) => {
      aside.classList.remove("is-dropping");
      if (!canDrop(e)) return;
      e.preventDefault();
      attachFiles(page.selected, e.dataTransfer.files);
    });
  }
}
