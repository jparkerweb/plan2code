// Plan2Code Web Console - hosts the git board: tabs, panels and what each click sends.

import { hooks, page, saveNow, redraw } from "../state.js";
import {
  GIT_TABS, BRANCH_TYPES, busyMode, cardShowsFiles, cleanupGroups, commitAction, formSpent, commitLanded, createSources, gitReply, nextStep, pickTab, resultText,
  saveForm, tabBadges,
} from "../git-board.js";
import { finish, agentWorking, agentAdrift, agentClosed, gitAwaiting, isGitBoard, myTurn, byId, activity } from "../selectors.js";
import { drawGitBoard, activeTab } from "../git-board-view.js";
import { opensDiff } from "../git-save-view.js";
import { el, md, copyButton } from "../render.js";
import { helpKeyTarget } from "../help.js";
import { postJson } from "../net.js";
import { AGENT_CLOSED_WHY } from "../labels.js";

// The git board: drawn from state.git, which only console.mjs writes. A click
// never runs git here. It sends one `__git` action through /submit, and the
// agent confirms by card, runs the command and posts a `reread`, whose frame
// redraws the board. The rules live in git-board.js and the drawing in
// git-board-view.js; this is the host: the busy mode, the tab, the scroll,
// the keys, and the panels' state.

const $ = (id) => document.getElementById(id);

// The Save form with nothing changed. A function: each reset gets its own to write to.
const blankForm = () => ({ subject: null, accepted: false, emptiedOver: null, where: null, branchName: null, otherBranch: null });

// What the person has typed or ticked on the board. Every state frame redraws
// the board from state.git, so this is what carries their place across it.
//   panel     the open panel: "create" or "cleanup", or null
//   create    the Create prompt's fields, while it is open
//   form      what they changed on the Save form: the message, and which branch;
//             null for a field they left alone, which then follows the suggestion;
//             accepted marks a message they sent as suggested, not typed;
//             emptiedOver is the suggested message they emptied before a press
//   ticks     the Save form's ticked paths, null until they change one; ignore, its .gitignore boxes
//   sent      the commit on its way, { at, result }: when it went, and the git-result on show then
//   sweep     the cleanup list's ticked branches
//   base      the pull-request base the picker chose
//   settled   cards the agent settled since the last click on the board
//   tools     whether the "All branches and tools" fold-out is open (closed by default)
//   tab       the tab on show inside it: "changes", "branches" or "sync", or null before the first draw
//   scroll    how far the column was scrolled on each tab, put back after each redraw
//   repickAt  when their last board click went out (ms): the first agent post
//             after it moves the board to the new next step's tab
export const board = {
  tools: false,
  tab: null,
  scroll: { changes: 0, branches: 0, sync: 0 },
  repickAt: null,
  query: "",
  showAll: false,
  remoteOpen: null,
  panel: null,
  create: null,
  form: blankForm(),
  ticks: null,
  ignore: new Set(),
  sent: null,
  sweep: null,
  base: null,
  settled: new Set(),
};

// The search, ticks and open panel are also kept in `local`, so a reload (and
// a skill hop back) restores them the way card drafts already do. Stale picks
// are harmless: the next send re-checks every path against the snapshot. The
// restore waits for the first draw: load() has not run when this module does.
const boardBlank = {
  tools: false,
  tab: null,
  scroll: { changes: 0, branches: 0, sync: 0 },
  repickAt: null,
  query: "",
  showAll: false,
  remoteOpen: null,
  panel: null,
  create: null,
  form: null,
  ticks: null,
  sent: null,
  sweep: null,
  base: null,
};

// Each reset gets its own scroll memory and form: boardBlank's must never be the ones written to.
export const resetBoard = () => {
  Object.assign(board, boardBlank, { scroll: { ...boardBlank.scroll }, form: blankForm() });
  board.ignore.clear();
};

let boardHydrated = false;

// True from hydration until the first draw has picked its tab: that draw is a reload.
let boardReloaded = false;

const hydrateBoard = () => {
  boardHydrated = true;
  const g = page.local.gitBoard;
  if (!g) return;
  boardReloaded = true;
  Object.assign(board, boardBlank, {
    tools: g.tools === true,
    tab: GIT_TABS.some((t) => t.id === g.tab) ? g.tab : null,
    scroll: { changes: 0, branches: 0, sync: 0, ...(g.scroll || {}) },
    repickAt: typeof g.repickAt === "number" ? g.repickAt : null,
    query: g.query || "",
    showAll: Boolean(g.showAll),
    remoteOpen: g.remoteOpen ?? null,
    panel: g.panel || null,
    create: g.create || null,
    form: { ...blankForm(), ...(g.form || {}) },
    ticks: g.ticks ? new Set(g.ticks) : null,
    sent: g.sent || null,
    sweep: g.sweep ? new Set(g.sweep) : null,
    base: g.base || null,
    ignore: new Set(g.ignore || []),
  });
};

const persistBoard = () => {
  page.local.gitBoard = {
    tools: board.tools,
    tab: board.tab,
    scroll: { ...board.scroll },
    repickAt: board.repickAt,
    query: board.query,
    showAll: board.showAll,
    remoteOpen: board.remoteOpen,
    panel: board.panel,
    create: board.create,
    form: { ...board.form },
    ticks: board.ticks ? [...board.ticks] : null,
    sent: board.sent,
    sweep: board.sweep ? [...board.sweep] : null,
    base: board.base,
    ignore: [...board.ignore],
  };
  saveNow();
};

// How busy the board is (busyMode in git-board.js). Running while a send is
// uncollected or the agent is mid-turn, and nothing queues. A "working" agent
// that has gone adrift lets go, as gitAwaiting() does: collecting a click
// marks it working, and an agent that died there must not leave the board
// locked for good. A question card of the agent's open in the card slot holds
// the board too: the card is the turn, and a board click sent beside it went
// alone while the staged answer waited for some later, unrelated send.
// An agent that has closed takes no click, so the board is as good as offline.
const gitMode = () =>
  busyMode({
    gone: page.gone || agentClosed(),
    pending: page.pendingResult,
    running: Boolean(finish()) || (agentWorking() && !agentAdrift()) || gitAwaiting(),
    cardWaiting: myTurn().some((i) => i.kind !== "notice"),
  });

const gitLocked = () => gitMode() !== "idle";

// `wording` only shapes the sentence (the operation an Abort names, say); it
// is not part of the action. True once it went out.
async function sendGit(op, fields = {}, wording = {}) {
  if (page.gone || agentClosed() || finish()) return false;
  if (page.pendingResult) {
    page.pendingBannerUp = hooks.banner("Your last click is still being picked up. One moment.", "info");
    return false;
  }
  try {
    const res = await fetch("submit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        actions: [{ i: "__git", type: "git", op, ...fields }],
        reply: gitReply(op, { ...fields, ...wording }),
      }),
    });
    if (res.status === 409) {
      page.pendingResult = true;
      page.pendingBannerUp = hooks.banner("Your last click is still being picked up. One moment.", "info");
      redraw();
      return false;
    }
    if (!res.ok) throw new Error(String(res.status));
    board.settled.clear();
    board.panel = null;
    board.create = null;
    board.sweep = null;
    // The next result answers this click; commitForm() sets it again for a commit.
    board.sent = null;
    // The Save form is left as it is, whatever the click: settleSent() clears it once a commit landed.
    page.pendingResult = true;
    page.local.gitSentAt = Date.now();
    saveNow();
    // The draw after this persists it with the rest of the board.
    board.repickAt = page.local.gitSentAt;
    redraw();
    return true;
  } catch {
    hooks.banner("That did not go through. Nothing was lost; try again.", "warn");
    return false;
  }
}

// The Save form as it stands: what they changed over the suggestion and the defaults.
const formView = () => saveForm(page.S.git, { board: page.S.board, form: board.form, ticks: board.ticks, ignore: board.ignore });

const gitResult = () => {
  const r = byId("git-result");
  return r && r.kind === "notice" ? r : null;
};

// The Save form's press: one action, the form kept until the commit landed.
async function commitForm({ push = false } = {}) {
  if (gitLocked()) return;
  const git = page.S.git;
  const view = formView();
  const { op, fields, problem } = commitAction(git, view, { push });
  if (problem) return;
  const result = resultText(gitResult());
  if (!(await sendGit(op, fields))) return;
  // What went out, accepted parts included: a failure's post may drop the
  // suggestion, and after a branch step the defaults are others. A blank
  // message stays open to the one the agent drafts, unless they emptied a suggested one.
  Object.assign(board.form, {
    where: view.where,
    subject: fields.subject ?? (view.suggestion ? board.form.subject : null),
    accepted: !view.subjectTyped,
    emptiedOver: view.suggestion && view.subjectTyped && !fields.subject ? view.suggestion.subject : null,
    ...(view.where === "new" ? { branchName: view.branchName } : {}),
    ...(view.where === "other" ? { otherBranch: view.otherBranch } : {}),
  });
  board.ticks = new Set(view.ticks);
  board.ignore = new Set(view.ignore);
  board.sent = { at: page.local.gitSentAt, result };
  persistBoard();
}

const clearForm = () => {
  board.form = blankForm();
  board.ticks = null;
  board.ignore = new Set();
};

// With no commit of the form's on its way, a form whose files are all committed
// (Commit first, from a card) is cleared too, or its old message would win over
// the next suggestion. Once the agent has answered a commit: a landed one
// clears the form, so it takes the next suggestion; a failed one leaves it as
// it was sent. An agent gone quiet mid-commit (a slow hook) unlocks the board
// with no answer yet, so nothing is decided until it posts one.
function settleSent() {
  if (!board.sent) {
    if (!gitLocked() && formSpent(page.S.git, board.ticks, formView())) clearForm();
    return;
  }
  if (gitLocked() || !(Date.parse(page.S.updatedAt) > board.sent.at)) return;
  const landed = commitLanded(board.sent, gitResult());
  if (!landed && agentWorking()) return;
  if (landed) clearForm();
  // The agent writes .gitignore before it commits. An ignored path git no longer
  // lists says it did, so the file goes with the second press; a press stopped
  // before that leaves its tick alone.
  else if (page.S.git.changes && formView().ignore.size < board.ignore.size) board.ticks = new Set([...(board.ticks || []), ".gitignore"]);
  board.sent = null;
}

// What the view may ask of the page. Built once: every handler reads the
// board and state.git at the moment of the click, not at the draw.
const gitOn = {
  send: sendGit,
  redraw: () => redraw(),
  // Typing keeps its place without a redraw; a pick asks for one itself.
  setForm: (fields) => {
    Object.assign(board.form, fields, "subject" in fields ? { accepted: false, emptiedOver: null } : {});
    persistBoard();
  },
  setPicks: ({ ticks, ignore }) => {
    board.ticks = ticks;
    board.ignore = ignore;
    persistBoard();
    redraw();
  },
  commit: (opts) => commitForm(opts),
  pickTab: (id) => {
    board.tab = id;
    board.tools = true;
    persistBoard();
    redraw();
  },
  toggleTools: () => {
    board.tools = !board.tools;
    persistBoard();
    redraw();
  },
  openPanel: (name, opts) => openPanel(name, opts),
  closePanel: () => closePanel(),
  pickPrHost: (host, kind) => pickPrHost(host, kind),
  persist: () => persistBoard(),
  openDiff: (path) => openDiff(path),
};

// The diff window (git-diff-window.js) is loaded on the first click on a
// file's name, and once: `diffLoad` is its promise, `diffWindow` the module.
let diffLoad = null;
let diffWindow = null;

// The window can outlive the board: the session ends, or moves to another skill.
const onBoard = () => Boolean(isGitBoard()) && !finish();

/** The page was redrawn: an open diff window follows, whatever the page now shows. */
export const refreshOpenDiff = () => diffWindow?.refreshDiffWindow();

// What the window may ask of the board, read at the moment it asks.
const diffHost = {
  // The files with a button, in the order drawn.
  files: () => !onBoard() ? [] : formView().groups.flatMap((group) => group.rows.filter(opensDiff).map((row) => row.path)),
  // The file's commit tick as the list has it, and why it is off.
  tick: (path) => {
    if (!onBoard()) return { checked: false, enabled: false, why: "The Git page is no longer open." };
    const view = formView();
    const listed = view.groups.some((group) => group.rows.some((row) => row.path === path));
    const why = !listed
      ? "This file is no longer in the list."
      : agentClosed()
        ? AGENT_CLOSED_WHY
        : gitLocked()
          ? "Plan2Code is working; the tick waits."
          : page.S.git.inProgress
            ? "An operation is stopped part-way, so the tick is off."
            : "";
    return { checked: view.ticks.has(path), enabled: !why, why };
  },
  setTick: (path, on) => {
    const view = formView();
    const next = { ticks: new Set(view.ticks), ignore: new Set(view.ignore) };
    next.ignore.delete(path);
    if (on) next.ticks.add(path);
    else next.ticks.delete(path);
    gitOn.setPicks(next);
  },
  // Compared, never looked up by a selector: a path can hold any character.
  returnFocus: (path) => {
    const main = $("main");
    const name = [...main.querySelectorAll(".git-open")].find((b) => b.dataset.path === path);
    (name || main).focus();
  },
};

async function openDiff(path) {
  try {
    diffLoad ??= import("../git-diff-window.js");
    diffWindow = await diffLoad;
  } catch {
    diffLoad = null;
    hooks.banner("The changes could not be opened. Click the file to try again.", "warn");
    return;
  }
  diffWindow.openDiffWindow(diffHost, path);
}

// The tab drawn last, which the scroll listener files the column's place under.
let gitTabDrawn = null;

// FR-9: their own click that landed (an agent post after it went out) and
// arriving at the board go to the next step's tab; a reload and a change they
// did not click for keep the tab they had. A frame with no updatedAt has not
// landed: never re-pick on a guess.
function resolveGitTab(step) {
  const before = board.tab;
  let reason = "background";
  if (board.repickAt && page.S.updatedAt && Date.parse(page.S.updatedAt) > board.repickAt) {
    reason = "landed";
    board.repickAt = null;
  } else if (board.tab == null) reason = "arrival";
  else if (boardReloaded) reason = "reload";
  boardReloaded = false;
  board.tab = pickTab({ current: board.tab, stepTab: step.tab, reason });
  if (board.tab !== before || reason === "landed") persistBoard();
}

export function renderGitBoard(main, card = null, pager = null) {
  if (!boardHydrated) hydrateBoard();
  const git = page.S.git;
  const step = nextStep(git);
  resolveGitTab(step);
  settleSent();
  const { node, cardSlot } = drawGitBoard({
    git,
    board,
    form: formView(),
    now: Date.now(),
    mode: gitMode(),
    offlineReason: page.gone ? "gone" : agentClosed() ? "closed" : page.pendingResult ? "pending" : null,
    step,
    badges: tabBadges(git),
    notice: gitResult(),
    activity: activity(),
    hasCard: Boolean(card),
    h: { el, md, copyButton },
    on: gitOn,
  });
  if (card) cardSlot.appendChild(card);
  if (pager) cardSlot.appendChild(pager);
  const tabs = node.querySelector(".git-tabs");
  if (tabs) tabs.addEventListener("keydown", gitTabKeys);
  // The column scrolls, not the board, and every redraw rebuilds the board,
  // so the column would land back at the top. Each tab keeps its own place,
  // so a tab switch opens where that tab was left.
  const tab = activeTab({ board, step });
  gitTabDrawn = tab;
  main.addEventListener("scroll", rememberGitTabScroll, { passive: true });
  main.appendChild(node);
  main.scrollTop = board.scroll[tab] || 0;
  persistBoard();
}

// The scroll listener on `main` for each tab's place, kept as a named function
// because renderGitBoard re-adds it on every redraw: adding the same listener
// twice is a no-op, where a fresh closure would pile up.
function rememberGitTabScroll() {
  const main = $("main");
  if (!gitTabDrawn || !main || !main.querySelector(":scope > .git-board")) return;
  board.scroll[gitTabDrawn] = main.scrollTop;
}

// Arrow keys, Home and End move between the tabs, as in the Help dialog. The
// board is redrawn, so focus goes to the new tab after the render.
function gitTabKeys(e) {
  const index = GIT_TABS.findIndex((t) => t.id === gitTabDrawn);
  const to = helpKeyTarget(e.key, Math.max(0, index), GIT_TABS.length);
  if (to < 0) return;
  e.preventDefault();
  board.tab = GIT_TABS[to].id;
  persistBoard();
  redraw();
  $(`git-tab-${board.tab}`)?.focus();
}

// The host is remembered for every project by the server (pr-hosts.json);
// the action that follows has the agent re-read, which rebuilds the link.
async function pickPrHost(host, kind) {
  if (gitLocked()) return;
  const res = await postJson("pr-host", { host, kind });
  if (res.status !== 200) {
    hooks.banner("That could not be saved. Try again in a moment.", "warn");
    return;
  }
  // The save is durable; a state frame that landed mid-POST still wins.
  if (gitLocked()) return;
  sendGit("pr-host", { host, kind });
}

// Opening a panel moves to the tab that draws it, and opens the tools when
// that tab lives there, so a panel is never open out of sight. "commit" is the
// held-back .gitignore offer: the Save form with `opts.ignore` set to be
// ignored and `opts.ticks` (none) ticked, committed on the branch they are on.
// On a Save stop the form is in the task card, so the tools stay as they are.
function openPanel(name, opts = {}) {
  if (gitLocked()) return;
  const git = page.S.git;
  if (name === "commit") {
    board.tab = "changes";
    if (!cardShowsFiles(git, nextStep(git))) board.tools = true;
    board.panel = null;
    board.create = null;
    board.form.where = "here";
    board.ticks = new Set(opts.ticks);
    board.ignore = new Set(opts.ignore);
    persistBoard();
    return redraw();
  }
  if (name === "create") {
    board.tab = "branches";
    board.tools = true;
    return openCreate(git);
  }
  if (name === "cleanup") {
    board.tab = "branches";
    board.tools = true;
    return openCleanup(git);
  }
}

const closePanel = () => {
  board.panel = null;
  board.create = null;
  redraw();
};

function openCreate(git) {
  if (gitLocked()) return;
  // The agent's description is of the changes waiting: with none left (they
  // were committed since), it describes nothing on this tree.
  const pending = Number(page.S.git && page.S.git.changes && page.S.git.changes.count) || 0;
  const describe = pending && page.S.board && typeof page.S.board.describe === "string" ? page.S.board.describe : "";
  board.create = {
    from: createSources(git).preset,
    type: BRANCH_TYPES[0],
    description: describe,
    name: null,
  };
  board.panel = "create";
  redraw();
  $("git-new-desc")?.focus();
}

function openCleanup(git) {
  if (gitLocked()) return;
  if (board.panel === "cleanup") return closePanel();
  const { merged, gone } = cleanupGroups(git);
  board.sweep = new Set([...merged, ...gone].map((b) => b.name));
  board.panel = "cleanup";
  board.create = null;
  redraw();
}
