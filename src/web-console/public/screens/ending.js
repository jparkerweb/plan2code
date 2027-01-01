// Plan2Code Web Console - how a session ends: the finished screen, its offers, Stop and the way home; defines only.

import { AGENT_CLOSED_WHY, NOT_CONNECTED } from "../labels.js";
import { el, md, copyButton, copyText, selectContents, textWithCode, SVG_NS } from "../render.js";
import {
  finishPaused,
  reviewOffer,
  commitOffer,
  changelogOffer,
  continueOffer,
  continueReply,
  nextSliceOffer,
  handoffShape,
  ALL_DONE_LEAD,
  SLICE_DONE_LEAD,
  ALL_DONE_REST,
  ALL_DONE_REST_IN_APP,
  handoffText,
  DASHBOARD_COMMAND,
  resumeCommand,
  afterFinishButton,
  DASHBOARD_NOTE,
  DASHBOARD_NOTE_IN_APP,
  turnGate,
  homeButtonState,
  HOME_REPLY,
  stopAction,
  STOP_HANDOFF_REPLY,
  STOP_REPLY,
  REVIEW_REPLY,
  DONE_REPLY,
  DASHBOARD_REPLY,
  COMMIT_REPLY,
  CHANGELOG_REPLY,
  loopLessonsLine,
  ENDED_LINE,
  ENDED_LINE_IN_APP,
} from "../answers.js";
import { hooks, page, saveNow, redraw } from "../state.js";

const $ = (id) => document.getElementById(id);
import {
  unsentCount,
  dashboardLive,
  reviewPending,
  docs,
  finish,
  finishKey,
  pressStranded,
  sessionEnded,
  markEnded,
  agentAdrift,
  agentClosed,
  agentDiedSince,
  agentGeneration,
  PRESS_DIED_LINE,
  PRESS_LOOP_MS,
  PRESS_PAGE_MS,
  PRESS_QUIET_LINE,
  pressMark,
  agentWorking,
  awaitingReply,
  isDashboard,
  loopDriving,
} from "../selectors.js";

// What the session buttons say while the Implementation Loop drives: its own
// strip in the app's top bar stops it, not this page.
const LOOP_LOCK_TITLE = "The loop is building. Stop it from the banner at the top of the window.";
import { docSavedNote, downloadDoc } from "../doc-files.js";
import { startNewSession, tellApp } from "../app-bridge.js";
import { pendingNotes } from "../uploads.js";
import { renderReviewLoopEnd, NOT_PROOF, reviewEndHome, reviewPressQuiet } from "../review-loop-end.js";
import { boardsLeftLine } from "../loop-parts.js";

// The end of the session, and the only screen in this page whose job is to
// send someone somewhere else.
//
// It reads in three beats, because that is the order the questions arrive in:
// what just happened, the one thing to run, and where to run it. The command
// is the whole point, so its Copy button is always on show -- the one on a
// fenced code block only appears on hover, which is right for a sample buried
// in prose and useless for the single action a screen exists to offer. A
// finish with nothing left to run skips the last two beats: it gets a quiet
// pointer at the dashboard instead of a Next step block.
// "Before you close this": the three things someone looking at a finished
// screen wonders. Every finish shape gets it; a pause says where the place is
// kept, and a session with nothing left to run points at the dashboard alone.
const GUIDE_ICONS = {
  safe: ["M5 12.5 10 17.5 19 7"],
  fresh: ["M19.5 12a7.5 7.5 0 1 1-2.4-5.5", "M19.5 4v4.5H15"],
  carry: ["M5 12h13", "M13 6.5 18.5 12 13 17.5"],
};

function guideIcon(kind) {
  const wrap = el("span", `handoff-guide-icon is-${kind}`);
  wrap.setAttribute("aria-hidden", "true");
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  for (const d of GUIDE_ICONS[kind]) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.appendChild(path);
  }
  wrap.appendChild(svg);
  return wrap;
}

function renderCloseGuide(shape, fin = {}) {
  // A command that is not a skill (a finish's git commit) runs in a terminal,
  // not "in the new session".
  const shell = typeof fin.command === "string" && Boolean(fin.command.trim()) && !fin.command.trim().startsWith("/");
  const panel = el("section", "handoff-guide");
  panel.setAttribute("aria-labelledby", "handoff-guide-title");
  const title = el("h3", "handoff-guide-title", "Before you close this");
  title.id = "handoff-guide-title";
  panel.appendChild(title);
  // Under the app this reads differently: there is one window, not a tab, and
  // the app's own New Session button already starts the agent fresh in one
  // click, so nothing here asks anyone to close a session or open another.
  const rows = [
    [
      "safe",
      "Safe to close",
      page.inApp
        ? "This window is only a view: whatever this session wrote is safely on disk, so you're free to go."
        : "This tab is only a window: whatever this session wrote is safely on disk, so you're free to go.",
    ],
    [
      "fresh",
      "Start fresh",
      page.inApp
        ? "Press New Session at the top of the window to start the agent fresh."
        : shape === "paused"
          ? stopWarning()
            ? "Restart your agent window, or close the old session and start a new one. The command above starts it again."
            : "Restart your agent window, or close the old session and start a new one. Your saved place is picked up by the resume command above."
          : "Restart your agent window, or close the old session and start a new one. A new session starts from clean context. This one is full of this step's instructions, so continuing in it is slower and can confuse the next step.",
    ],
    [
      "carry",
      "Carry on",
      // The app's terminal panel runs the agent itself, so a slash command
      // still goes there, not into some other "new session" or "new
      // conversation" that does not exist under the app.
      shape === "all-done"
        ? page.inApp
          ? `In the terminal panel, start from the dashboard with \`${DASHBOARD_COMMAND}\`.`
          : `In the new session, start from the dashboard with \`${DASHBOARD_COMMAND}\`.`
        : shell
          ? `Run the command above in your terminal, then start the next step from the dashboard with \`${DASHBOARD_COMMAND}\`.`
          : page.inApp
            ? `Paste the command above into the terminal panel, or start from the dashboard with \`${DASHBOARD_COMMAND}\`.`
            : `Paste the command above in the new session, or start from the dashboard with \`${DASHBOARD_COMMAND}\`.`,
    ],
  ];
  const list = el("ul", "handoff-guide-rows");
  for (const [kind, label, text] of rows) {
    const row = el("li", "handoff-guide-row");
    row.appendChild(guideIcon(kind));
    const body = el("div", "handoff-guide-text");
    body.appendChild(el("strong", "handoff-guide-label", label));
    body.appendChild(document.createTextNode(" "));
    body.appendChild(textWithCode("span", "handoff-guide-line", text));
    row.appendChild(body);
    list.appendChild(row);
  }
  panel.appendChild(list);
  return panel;
}

// A review, a commit in Git, the dashboard or the next step the person just asked for is starting
// here, so the page is about to carry on rather than end.
function closeGuideHeld() {
  if (page.gone || pressStranded()) return false;
  return ["review", "commit", "changelog", "dashboard", "launch"].includes(page.local.afterBuild) || reviewPending() === "asked";
}

// Which stop-screen button was pressed and is waiting on the app's answer, so a
// second press cannot send the same request twice.
let loopPressed = null;
// The ending that press was made on, so a later ending never inherits it.
let loopPressedKey = null;
// And the agent the app had started last when it was made (agentDiedSince).
let loopPressedGeneration = 0;
// And when, for a press whose page never comes (PRESS_PAGE_MS).
let loopPressedAt = 0;

const loopPressQuiet = () => Boolean(loopPressed) && Date.now() - loopPressedAt > (loopPressed === "loop-resume" ? PRESS_LOOP_MS : PRESS_PAGE_MS);

/** True once the press on the end screen that is up has waited too long for its page: the clock redraws on the flip. */
export const endPressQuiet = () => Boolean(page.S && page.S.loopEnd) && (page.S.loopEnd.kind === "review" ? reviewPressQuiet() : loopPressQuiet());

/** The loop's end screen is gone (the loop runs again): its press is over. */
export function forgetLoopEnd() {
  loopPressed = null;
  loopPressedKey = null;
}

// What a pressed stop-screen button says while its request is under way, and
// the line under it. The app's ok answer only means the request went out: the
// agent still takes seconds to start in its terminal, so the button stays busy.
const LOOP_BUSY = {
  resume: ["Continuing…", "Starting the loop again. This page updates when it is running."],
  fix: ["Opening…", "Opening a session on this phase. Watch the terminal; this page updates when it is ready."],
  finalize: ["Starting Finalize…", "Finalize is starting in the terminal. This can take a few seconds; this page updates when it is ready."],
  dashboard: ["Opening the dashboard…", "Leaving this screen. Your work stays as it is."],
};

// The stop screen's Ask agent is up once the app answered a press of Ask a
// question: from then on the button opens the Ask tab, so it can never ask the
// app for a second agent. Keyed by the ending it was pressed on.
let askUpFor = null;

// The waiting-lessons line under a loop stop's reason (FR-13): fetched once per
// ending from /learning/state, then drawn; a failed fetch adds nothing.
let loopLessons = { key: null, line: "" };
function loopLessonsFor(key) {
  if (loopLessons.key === key) return loopLessons.line;
  loopLessons = { key, line: "" };
  fetch("learning/state", { cache: "no-store" })
    .then((res) => (res.ok ? res.json() : null))
    .then((learning) => {
      const line = loopLessonsLine(learning);
      if (loopLessons.key !== key || !line) return;
      loopLessons.line = line;
      redraw();
    })
    .catch(() => {});
  return "";
}

// Whether the stop screen's Details is open, kept across redraws (keyed like askUpFor).
let loopDetailsOpen = null;

const LOOP_BUTTONS = [
  ["ask", "loop-ask", "Ask a question"],
  ["resume", "loop-resume", "Continue building"],
  ["fix", "loop-fix", "Fix together with an agent"],
  ["finalize", "loop-finalize", "Finalize"],
  ["dashboard", "loop-dashboard", "Back to the dashboard"],
];

/** One plain sentence under each stop-screen button: what pressing it does. */
function loopButtonLine(key, phase, askUp) {
  const at = phase ? `Phase ${phase}` : "the stopped phase";
  switch (key) {
    case "ask":
      return askUp ? "The Ask agent is ready. Type your question in the Ask tab." : "Wake an agent that answers your questions in the Ask tab. It changes nothing.";
    case "resume":
      return phase ? `Carry on unattended from Phase ${phase}, the way the loop was running.` : "Carry on unattended from where it stopped, the way the loop was running.";
    case "fix":
      return `Open a normal session on ${at} to fix this together with an agent.`;
    case "finalize":
      return "Write the feature's summary and move its spec to specs--completed/.";
    case "dashboard":
      return "Leave this screen and pick another skill. Your work stays as it is.";
    default:
      return "";
  }
}

/** The one button drawn as primary: the app's pick when it offers it, else Continue building or Finalize. */
function loopRecommended(end, can) {
  if (typeof end.recommend === "string" && can.includes(end.recommend)) return end.recommend;
  return ["resume", "finalize"].find((k) => can.includes(k)) || null;
}

function shortHash(h) {
  return typeof h === "string" ? h.slice(0, 7) : "";
}

function loopEndKey(end) {
  return `${end.kind}|${end.line}|${end.reason || ""}`;
}

/** A phase's checks as a link to the run; blank for a phase without them. The page's own link handler opens it from the app. */
function checksCell(checks) {
  const cell = el("td");
  if (!checks) return cell;
  const a = el("a", null, checks.result);
  a.href = checks.url;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  cell.appendChild(a);
  return cell;
}

// How the press made on this ending stands: which button is waiting (on the
// app's answer, and then for an ok answer to anything but Ask on the page it
// opens), and whether the agent it started is gone or has opened no page.
function loopPress(key) {
  // The app asked first and the answer was no (`started: false`), so the press is over.
  const canceled = Boolean(page.loopAction && page.loopAction.ok && page.loopAction.started === false);
  const mine = loopPressedKey === key && !canceled ? loopPressed : null;
  // The press started an agent and that agent is gone: no page is coming.
  const went = Boolean(mine) && mine !== "loop-ask" && Boolean(page.loopAction && page.loopAction.ok);
  const died = went && agentDiedSince(loopPressedGeneration);
  // Or it is there and no page has come: the buttons come back, and a page that
  // opens after all still takes this screen's place.
  const quiet = went && !died && loopPressQuiet();
  const busyKey = LOOP_BUTTONS.map(([k, message]) => {
    const waiting = mine === message && !page.loopAction;
    const started = mine === message && k !== "ask" && !died && !quiet && page.loopAction && page.loopAction.ok && page.loopAction.kind === "loop-" + k + "-result";
    return waiting || started ? k : null;
  }).find(Boolean);
  return { died, quiet, busyKey };
}

// One press at a time: another button waits until this one's request fails.
const loopHeld = (k, busyKey) => Boolean(busyKey) && (busyKey === k || (busyKey !== "ask" && k !== "ask"));

function pressLoopEnd(message, key) {
  // Any press but Ask's own replaces the Ask agent, so its button must ask
  // again on the next stop, even one that reads the same.
  askUpFor = null;
  loopDetailsOpen = null;
  loopPressed = message;
  loopPressedKey = key;
  loopPressedGeneration = agentGeneration();
  loopPressedAt = Date.now();
  page.loopAction = null;
  tellApp(message);
  redraw();
}

// The loop's end screen when it is what the page shows, as paintMain() decides it.
const loopEndShown = () => (page.S && page.S.loopEnd && !finish() && !isDashboard() ? page.S.loopEnd : null);

// The top bar's Back to the dashboard on that screen does what the screen's own
// button does: the app opens the dashboard, since the loop's agent is gone.
// `why` is what holds it, `hidden` a screen with no such button.
function loopEndHome(end) {
  if (end.kind === "review") return reviewEndHome(end);
  if (!Array.isArray(end.can) || !end.can.includes("dashboard")) return { hidden: true };
  const key = loopEndKey(end);
  const { busyKey } = loopPress(key);
  const held = loopHeld("dashboard", busyKey);
  return {
    why: !held ? "" : busyKey === "dashboard" ? LOOP_BUSY.dashboard[0] : "Your choice on this page is on its way.",
    // On the end screen itself, which is where a refusal is said.
    press: () => {
      page.view = "questions";
      pressLoopEnd("loop-dashboard", key);
    },
  };
}

/**
 * How the Implementation Loop ended, drawn from the app's `loopEnd`: a stop
 * (why, what was committed, what is left uncommitted, what can be done next) or
 * a finish (every phase built, its commit, and a count of each kind of decision
 * its agent made; the report behind the button holds them all).
 */
export function renderLoopEnd(end) {
  if (end.kind === "review") return renderReviewLoopEnd(end);
  const card = el("article", "card handoff loop-end");
  const finished = end.kind === "finished";
  card.appendChild(el("p", "card-kicker", finished ? "Loop finished" : "Loop stopped"));
  // A stop leads with the app's short reason; the full line, which can run
  // long, goes under it rather than in the heading.
  const reason = !finished && typeof end.reason === "string" && end.reason ? end.reason : "";
  card.appendChild(el("h2", "loop-end-heading", finished ? "Every phase is built" : reason || end.line));
  // On a stop the full line is the colored reason, and the advice sits under it.
  if ((finished || reason) && end.line) card.appendChild(el("p", finished ? "loop-line" : "callout is-warn loop-line loop-why", end.line));
  if (finished) card.appendChild(el("p", "loop-line loop-not-proof", NOT_PROOF));
  if (!finished && typeof end.advice === "string" && end.advice) {
    const next = el("p", "callout is-info loop-advice");
    next.appendChild(el("strong", null, "What to do next: "));
    next.appendChild(document.createTextNode(end.advice));
    card.appendChild(next);
  }
  if (!finished) {
    const lessons = loopLessonsFor(loopEndKey(end));
    if (lessons) card.appendChild(el("p", "loop-line loop-lessons", lessons));
  }
  const boards = boardsLeftLine(end.boards);
  if (boards) card.appendChild(el("p", "loop-line", boards));

  const evidence = end.evidence && docs().find((d) => d.id === end.evidence);
  if (evidence) {
    const read = el("button", "btn sm", finished ? "Read the full report" : "Read why, and the report so far");
    read.type = "button";
    read.addEventListener("click", () => {
      page.view = "doc:" + evidence.id;
      redraw();
    });
    card.appendChild(read);
  }

  // The record (phases with their commits, files left uncommitted). On a stop
  // it sits under Details, below the choice, so the reason and the buttons come
  // first; the finish screen keeps its table open, since the counts are its point.
  const phases = Array.isArray(end.phases) ? end.phases : [];
  const files = Array.isArray(end.uncommitted) ? end.uncommitted : [];
  const record = [];
  if (phases.length) {
    const table = el("table", "loop-end-phases");
    const head = el("tr");
    const cols = finished ? ["Phase", "Commit", "Fixed", "Not fixed", "Left open", "Assumed", "Other decisions", "Retries"] : ["Phase", "Commit"];
    const checked = phases.some((ph) => ph.checks);
    if (checked) cols.push("Checks");
    for (const c of cols) head.appendChild(el("th", null, c));
    table.appendChild(head);
    for (const ph of phases) {
      const row = el("tr");
      row.appendChild(el("td", null, `Phase ${ph.n}: ${ph.name}`));
      const commit = el("td");
      if (ph.commit) commit.appendChild(el("code", null, shortHash(ph.commit)));
      else commit.textContent = "not committed";
      row.appendChild(commit);
      if (finished) {
        for (const count of [ph.fixed, ph.skipped, ph.left, ph.assumed, ph.decisions, ph.retries]) {
          row.appendChild(el("td", null, String(count ?? 0)));
        }
      }
      if (checked) row.appendChild(checksCell(ph.checks));
      table.appendChild(row);
    }
    record.push(table);
    // The last one only: a later phase's push takes an earlier spec commit with it.
    const local = phases.map((ph) => ph.localCommit).filter(Boolean).pop();
    if (local) record.push(el("p", "loop-line loop-local-commit", `The spec commit ${shortHash(local)} is on this computer only: it goes up with your next push.`));
  }
  if (files.length) {
    record.push(el("h3", null, "Uncommitted in this phase"));
    const list = el("ul", "loop-end-files");
    const fill = (items, into) => items.forEach((f) => into.appendChild(el("li", null, f)));
    fill(files.slice(0, 10), list);
    record.push(list);
    if (files.length > 10) {
      const more = el("details");
      more.appendChild(el("summary", null, `${files.length - 10} more files`));
      const rest = el("ul", "loop-end-files");
      fill(files.slice(10), rest);
      more.appendChild(rest);
      record.push(more);
    }
  }
  if (finished) record.forEach((node) => card.appendChild(node));

  const can = Array.isArray(end.can) ? end.can : [];
  const key = loopEndKey(end);
  if (page.loopAction && page.loopAction.kind === "loop-ask-result" && page.loopAction.ok) askUpFor = key;
  const askUp = askUpFor === key;
  const recommended = loopRecommended(end, can);
  // The phase Continue building starts on, as the app names it: the last row of
  // `phases` can be a phase the run never reached.
  const stoppedPhase = Number.isInteger(end.phase) && end.phase > 0 ? end.phase : null;

  // A stop never throws work away: the app only ends the agent and, at most,
  // takes files back out of the index.
  if (!finished && can.length) card.appendChild(el("p", "loop-end-safe", "Nothing is lost. Your work stays on disk."));

  const { died, quiet, busyKey } = loopPress(key);
  const actions = el("div", "loop-end-actions");
  for (const [k, message, label] of LOOP_BUTTONS) {
    if (!can.includes(k)) continue;
    const choice = el("div", "loop-end-choice" + (k === recommended ? " is-recommended" : ""));
    const asked = k === "ask" && askUp;
    const busy = busyKey === k && LOOP_BUSY[k];
    const b = el("button", "btn" + (k === recommended ? " primary" : "") + (busy ? " is-busy" : ""), asked ? "Open the Ask tab" : busy ? "" : label);
    b.type = "button";
    if (busy) {
      const spin = el("span", "spinner tiny");
      spin.setAttribute("aria-hidden", "true");
      b.append(spin, document.createTextNode(busy[0]));
      b.setAttribute("aria-busy", "true");
    }
    b.disabled = page.gone || (!asked && loopHeld(k, busyKey));
    b.addEventListener("click", () => {
      if (asked) {
        page.view = "ask";
        redraw();
        return;
      }
      pressLoopEnd(message, key);
    });
    choice.appendChild(b);
    const hint = el("p", "loop-end-hint", busy ? busy[1] : loopButtonLine(k, stoppedPhase, asked));
    if (busy) hint.setAttribute("role", "status");
    choice.appendChild(hint);
    actions.appendChild(choice);
  }
  if (actions.childElementCount) card.appendChild(actions);
  if (died) {
    card.appendChild(el("p", "loop-error", PRESS_DIED_LINE));
  } else if (quiet) {
    card.appendChild(el("p", "loop-error", PRESS_QUIET_LINE));
  } else if (page.loopAction && !page.loopAction.ok) {
    card.appendChild(el("p", "loop-error", page.loopAction.error));
  }

  if (!finished && record.length) {
    const details = el("details", "loop-end-details");
    details.open = loopDetailsOpen === key;
    details.addEventListener("toggle", () => {
      loopDetailsOpen = details.open ? key : null;
    });
    const parts = [];
    if (phases.length) parts.push(phases.length === 1 ? "1 phase" : `${phases.length} phases`);
    if (files.length) parts.push(files.length === 1 ? "1 uncommitted file" : `${files.length} uncommitted files`);
    details.appendChild(el("summary", null, `Details: ${parts.join(", ")}`));
    record.forEach((node) => details.appendChild(node));
    card.appendChild(details);
  }
  return card;
}

// The Markdown of Diagnose's saved write-up, or null: only a diagnose finish
// whose doc mirrors a file on disk (nothing is saved when the bug did not
// reproduce, and a doc living only on the page is no report yet).
function diagnosisReport(fin) {
  if (!page.S || page.S.workflow !== "diagnose") return null;
  const doc = docs().find((d) => d.id === fin.doc);
  if (!doc || !doc.saved) return null;
  const text = (doc.blocks || [])
    .map((b) => (typeof b.md === "string" ? b.md : ""))
    .filter((t) => t.trim())
    .join("\n\n");
  return text.trim() ? text : null;
}

function renderReport(text) {
  const box = el("section", "handoff-report");
  const head = el("div", "handoff-report-head");
  head.appendChild(el("p", "handoff-label", "Bug report"));
  const body = md(text, "md handoff-report-body");
  // It scrolls past a set height and holds nothing focusable, so it takes a
  // keyboard stop of its own to be read without a mouse.
  body.tabIndex = 0;
  body.setAttribute("role", "region");
  body.setAttribute("aria-label", "Bug report");
  const copy = el("button", "btn sm", "Copy report");
  copy.type = "button";
  // Word for word what the file holds, so it pastes into a ticket as Markdown.
  copy.addEventListener("click", () =>
    copyText(text, copy, "Copy report", () => {
      selectContents(body);
      copy.textContent = "Press Ctrl+C";
    })
  );
  head.appendChild(copy);
  box.appendChild(head);
  box.appendChild(body);
  return box;
}

export function renderHandoff(fin) {
  if (page.S && page.S.loopEnd) return renderLoopEnd(page.S.loopEnd);
  const card = el("article", "card handoff");
  card.appendChild(el("p", "card-kicker", finishPaused(fin) ? "Session stopped" : "Session finished"));
  card.appendChild(el("h2", null, fin.headline));
  if (fin.body) card.appendChild(md(fin.body, "md prompt"));

  // A diagnosed bug often goes into another team's ticket system rather than
  // being fixed here, so the saved write-up is shown whole, above the hand-off.
  const report = diagnosisReport(fin);
  if (report) card.appendChild(renderReport(report));

  // An ended session (a Done press, or the agent's stop after a real finish)
  // has nobody to take a press: no offers, only the command for a new
  // conversation.
  const ended = sessionEnded();

  // Every press below is waiting on an agent that is gone: the way off this
  // page must not be one of them.
  if (pressStranded()) card.appendChild(renderStrandedEscape());

  // A finished build offers its review first, above the next step, because it
  // is the one thing on this screen that has to happen before they leave.
  const offer = reviewOffer(fin);
  if (offer && !ended && !["done", "dashboard", "commit", "changelog", "launch"].includes(page.local.afterBuild)) {
    card.appendChild(renderReviewOffer(offer));
  }

  // The commit, right after the review: one press starts Git's commit flow here.
  if (commitOffer(fin) && !ended && !page.gone && page.local.afterBuild !== "done" && page.local.afterBuild !== "dashboard") {
    card.appendChild(renderCommitOffer());
  }

  // Beside it: the CHANGELOG first, which hops into Changelog and on to Git.
  if (changelogOffer(fin) && !ended && !page.gone && page.local.afterBuild !== "done" && page.local.afterBuild !== "dashboard") {
    card.appendChild(renderChangelogOffer());
  }

  // The next slice, after the commit offers and before the next step. An ended
  // session keeps its own command first, so there it follows that instead.
  const slice = nextSliceOffer(fin);
  const sliceBox = slice && renderSliceOffer(slice, fin);
  if (sliceBox && !ended) card.appendChild(sliceBox);

  // Three shapes: a next step to run, a pause with its resume command, or a
  // session with nothing left to run, which gets a quiet pointer at the
  // dashboard instead of a Next step block.
  const shape = handoffShape(fin);
  // The quiet extras of a finish (a second way to start something else, and
  // "Before you close this") fold into one closed section at the foot.
  const folded = [];
  if (ended) {
    card.appendChild(renderEndedStep(fin));
    if (sliceBox) card.appendChild(sliceBox);
  } else if (shape === "all-done") {
    const done = el("div", "handoff-done");
    done.appendChild(md(`${slice ? SLICE_DONE_LEAD : ALL_DONE_LEAD} ${page.inApp ? ALL_DONE_REST_IN_APP : ALL_DONE_REST}`, "md handoff-done-text"));
    // The command still works under the app: its terminal panel runs the
    // agent itself, so pasting this there reaches the dashboard exactly as
    // it would in a plain terminal.
    const text = handoffText({ command: DASHBOARD_COMMAND });
    const row = el("div", "handoff-command");
    const code = el("code", "handoff-code", text);
    row.appendChild(code);
    row.appendChild(copyButton(text, "btn sm ghost handoff-copy", code));
    done.appendChild(row);
    // Once the server is gone, the row above already is the offer's fallback.
    if (dashboardLive(fin) && !page.gone) done.appendChild(renderDashboardOffer(true));
    card.appendChild(done);
  } else {
    // A pause always offers its resume command, even when the agent left it out.
    const command =
      String(fin.command || "").trim() || resumeCommand({ workflow: page.S.workflow, specDir: page.S.specDir });
    const step = el("div", "handoff-step");
    step.appendChild(el("p", "handoff-label", "Next step"));
    step.appendChild(
      el(
        "p",
        "handoff-where",
        fin.where ||
          (command.startsWith("/")
            ? page.inApp
              ? "Paste this into the terminal panel below:"
              : "Run this in the terminal where you started Plan2Code, in a new conversation:"
            : "Run this in your terminal:")
      )
    );

    // Shown exactly as copied. Nothing goes on the clipboard that they cannot
    // read first: it is about to be pasted into a program with their files.
    const text = handoffText({ ...fin, command });
    const row = el("div", "handoff-command");
    const code = el("code", "handoff-code", text);
    row.appendChild(code);
    row.appendChild(copyButton(text, "btn sm handoff-copy", code));
    step.appendChild(row);
    // Under the app a clean start is the bar's New Session: one press, with
    // the command already on the clipboard to paste into the new terminal.
    if (page.inApp && command.startsWith("/") && !page.gone && !pressStranded()) {
      const fresh = el("div", "handoff-newsession");
      const press = el("button", "btn sm", "Start a New Session");
      press.type = "button";
      press.addEventListener("click", () => startNewSession(text));
      fresh.appendChild(press);
      fresh.appendChild(el("p", "handoff-note", "The command above is copied first: paste it into the terminal panel once the new session opens."));
      step.appendChild(fresh);
    }
    const next = continueOffer(fin);
    if (next && continueLive()) step.appendChild(renderContinueOffer(next));
    if (text !== command) {
      step.appendChild(
        el(
          "p",
          "handoff-note",
          "The --web at the end asks Plan2Code to open this page again, so you carry on here rather than in the terminal."
        )
      );
    }
    card.appendChild(step);

    // A finished (never paused) screen always names the way to the dashboard
    // from a new conversation, unless the offer's own fallback already does.
    if (shape === "next") {
      const offerDash = dashboardLive(fin);
      if (offerDash) card.appendChild(renderDashboardOffer(false));
      // Under the app this paragraph never shows: renderCloseGuide's own
      // "carry" row already says the same thing ("Paste the command above
      // into the terminal panel, or start from the dashboard with
      // `/plan2code`"), right below this card, so repeating it here would
      // be the third mention of the one action on this screen.
      if (!page.inApp && !(offerDash && page.gone)) {
        folded.push(
          textWithCode(
            "p",
            "handoff-fresh",
            `To start something else, run \`${DASHBOARD_COMMAND}\` in a new conversation.`
          )
        );
        const freshText = handoffText({ command: DASHBOARD_COMMAND });
        const freshRow = el("div", "handoff-command handoff-fresh-row");
        const freshCode = el("code", "handoff-code", freshText);
        freshRow.appendChild(freshCode);
        freshRow.appendChild(copyButton(freshText, "btn sm ghost handoff-copy", freshCode));
        folded.push(freshRow);
      }
    }
  }

  // Not while a hand-off they just asked for is starting on this page: "Safe
  // to close" and "start a new one" would contradict the line above it. The
  // press re-renders the page, and so does the agent taking it up.
  // An ended session always gets it: nothing on it is starting any more.
  if (ended || !closeGuideHeld()) folded.push(renderCloseGuide(shape, fin));
  if (folded.length) card.appendChild(renderFoldedExtras(folded));

  card.appendChild(
    el(
      "p",
      "handoff-close",
      !ended && reviewPending() === "open"
        ? "The review is optional. Skip it if you like: you're all set here."
        : "That is everything on this page."
    )
  );

  // What they were working on is on disk, but only the agent's copy is. This
  // is the last moment anyone is looking at this page, so the way to take the
  // document with them belongs here and not only behind a tab they may never
  // open again — unless the doc is `saved`, in which case the file itself is
  // already on disk and a download would be a second copy of it.
  const keep = docs().find((d) => d.id === fin.doc) || docs()[0];
  if (keep && (keep.blocks || []).length) {
    const tools = el("div", "handoff-tools");
    if (keep.saved) {
      tools.appendChild(docSavedNote(keep));
    } else {
      const save = el("button", "btn sm", `Download ${keep.title || "the document"}`);
      save.type = "button";
      save.addEventListener("click", () => downloadDoc(keep));
      tools.appendChild(save);
    }
    card.appendChild(tools);
  }
  onePrimary(card);

  // Answers staged and never sent are lost the moment this page closes, and
  // this page's one promise is that nothing gets lost. Say so plainly rather
  // than letting them walk away from work they thought was safe.
  // A list card's own seed is no answer of theirs: it is left out.
  const stuck = unsentCount();
  if (stuck) {
    card.appendChild(
      el(
        "p",
        "callout is-stage handoff-unsent",
        `${stuck} answer${stuck === 1 ? "" : "s"} here ${stuck === 1 ? "was" : "were"} never sent, ` +
          `and Plan2Code has finished. If ${stuck === 1 ? "it" : "they"} still matter, say so in the ` +
          `next session: nothing on this page will reach it now.`
      )
    );
  }
  return card;
}

// Whether "Closing or starting fresh" is open, kept across redraws: a section
// that closes under a reader who just opened it is worse than one left open.
let foldedOpen = null;

// The fresh-session advice is what a red meter asks for, so it opens by itself
// there (until the person closes it).
function renderFoldedExtras(nodes) {
  const box = el("details", "handoff-more");
  const red = Boolean(page.meterFrame && page.meterFrame.level === "red");
  box.open = foldedOpen === null ? red : foldedOpen;
  box.appendChild(el("summary", "handoff-more-title", "Closing or starting fresh"));
  box.append(...nodes);
  box.addEventListener("toggle", () => {
    foldedOpen = box.open;
  });
  return box;
}

// Exactly one primary button per finish, by a fixed rule: the review when it is
// on offer, else the commit, else Plan the next slice (the main button when
// there is nothing to commit), else Continue here, else Back to the dashboard, else
// the stranded screen's New Session, else the next command's Copy button (a
// pause, a gone server: the one thing to do is take the command). The rest are
// plain buttons.
const PRIMARY_RULE = [".review-go", ".commit-go", ".slice-go", ".continue-go", ".dashboard-go", ".stranded-go", ".handoff-copy"];

function onePrimary(card) {
  // With the next slice shown as a command, its Copy yields to the next step's
  // own, though it may sit above it.
  const rule = card.querySelector(".slice-copy")
    ? [...PRIMARY_RULE.slice(0, -1), ".stranded-escape .handoff-copy", ".handoff-step .handoff-copy", ".slice-copy", ".handoff-copy"]
    : PRIMARY_RULE;
  const keep = rule.map((sel) => card.querySelector(sel)).find(Boolean) || null;
  for (const b of card.querySelectorAll("button.primary")) if (b !== keep) b.classList.remove("primary");
  if (keep) keep.classList.add("primary");
}

// The finish of an ended session: the one thing left is the command to run in
// a new conversation (the finish's own, or the dashboard's when it has none),
// with nothing on the page to press but its Copy button.
function renderEndedStep(fin) {
  const command = String(fin.command || "").trim() || DASHBOARD_COMMAND;
  const step = el("div", "handoff-step");
  step.appendChild(el("p", "handoff-label", "Next step"));
  step.appendChild(el("p", "handoff-where handoff-ended", page.inApp ? ENDED_LINE_IN_APP : ENDED_LINE));
  const text = handoffText({ ...fin, command });
  const row = el("div", "handoff-command");
  const code = el("code", "handoff-code", text);
  row.appendChild(code);
  row.appendChild(copyButton(text, "btn sm handoff-copy", code));
  step.appendChild(row);
  return step;
}

// The escape hatch of a finished screen whose press nothing collects (the
// agent's turn ended while the page waited). Always enabled: under the app a
// New Session, with the dashboard command copied first; in a browser the
// command itself to run in a new conversation.
function renderStrandedEscape() {
  const box = el("section", "review-offer stranded-escape");
  box.appendChild(el("p", "handoff-label", "Nothing is answering"));
  const text = handoffText({ command: DASHBOARD_COMMAND });
  if (page.inApp) {
    box.appendChild(
      el(
        "p",
        "review-offer-text",
        "The buttons here cannot reach Plan2Code any more. Start a new session to carry on; the dashboard command is copied first, so paste it into the terminal panel once the new session opens."
      )
    );
    const row = el("div", "btn-row");
    const go = el("button", "btn primary stranded-go", "Start a New Session");
    go.type = "button";
    go.addEventListener("click", () => startNewSession(text));
    row.appendChild(go);
    box.appendChild(row);
    return box;
  }
  box.appendChild(
    el(
      "p",
      "review-offer-text",
      "The buttons here cannot reach Plan2Code any more. To carry on, run this in a new conversation:"
    )
  );
  const row = el("div", "handoff-command");
  const code = el("code", "handoff-code", text);
  row.appendChild(code);
  row.appendChild(copyButton(text, "btn sm handoff-copy", code));
  box.appendChild(row);
  return box;
}

// The review button, on the hand-off of a finished build (a finished quick
// task; an implementation phase gets its review offer earlier, as a verdict
// on the sign-off card).
//
// It is a request, not a command: the page cannot run a review, it asks the
// agent that is still sitting in its wait loop, the same way "Write a brief"
// does. So it is only offered while there is a server to carry the press, and
// once there is not, it turns into the command that does the same thing from
// the terminal instead of a button that would go nowhere.
function renderReviewOffer(offer) {
  const box = el("section", "review-offer");
  box.appendChild(el("p", "handoff-label", "Before you go"));
  box.appendChild(el("h3", "review-offer-title", offer.label));
  const { asked, disabled } = finishOffer("review");

  if (page.gone) {
    box.appendChild(
      el(
        "p",
        "review-offer-text",
        page.inApp
          ? asked
            ? "The session closed before the review could start. To run it now, paste this into the terminal panel:"
            : "This session has closed, so the review cannot start from here any more. To run it, paste this into the terminal panel:"
          : asked
            ? "The session closed before the review could start. To run it now, use this in the terminal, in a new conversation:"
            : "This session has closed, so the review cannot start from here any more. To run it, use this in the terminal, in a new conversation:"
      )
    );
    const text = "/plan2code-review";
    const row = el("div", "handoff-command");
    const code = el("code", "handoff-code", text);
    row.appendChild(code);
    row.appendChild(copyButton(text, "btn sm handoff-copy", code));
    box.appendChild(row);
    return box;
  }

  box.appendChild(
    el(
      "p",
      "review-offer-text",
      "A careful review of the files this session changed: bugs, gaps against what was asked for, and anything risky. " +
        "The findings come back on this page and you choose which ones get fixed. Nothing changes until you do."
    )
  );
  const row = el("div", "btn-row");
  const go = el("button", "btn primary review-go", asked ? "Review requested…" : "Review it now");
  go.type = "button";
  go.disabled = disabled;
  go.addEventListener("click", () => sendAfterBuild("review"));
  row.appendChild(go);
  if (!asked) {
    const no = el("button", "btn ghost", "No thanks, I am done");
    no.type = "button";
    no.disabled = finishOffer("done").disabled;
    no.addEventListener("click", () => sendAfterBuild("done"));
    row.appendChild(no);
  }
  box.appendChild(row);
  return box;
}

// Commit what was just built without leaving the page. Like the review button
// it is a request to an agent still in its wait loop, so it is only drawn
// while the server is there; the command printed below stays for the terminal.
function renderCommitOffer() {
  const box = el("section", "review-offer");
  box.appendChild(el("p", "handoff-label", "Commit it"));
  box.appendChild(
    el(
      "p",
      "review-offer-text",
      "Git reads what changed, drafts the message and asks before it commits. It opens right here, on the git board."
    )
  );
  const { asked, disabled } = finishOffer("commit");
  const row = el("div", "btn-row");
  const go = el("button", "btn primary commit-go", asked ? "Opening Git…" : "Commit it now");
  go.type = "button";
  go.disabled = disabled;
  go.addEventListener("click", () => sendAfterBuild("commit"));
  row.appendChild(go);
  box.appendChild(row);
  return box;
}

// Continue here shows while there is a server to carry the press, the person
// has not already answered the finish another way, and the session is not red:
// at red the agent may start missing things, so the fresh-session advice stands
// alone (and this stays true to the meter pill, which reads the same frame).
function continueLive() {
  if (page.gone || ["done", "dashboard"].includes(page.local.afterBuild)) return false;
  return !(page.meterFrame && page.meterFrame.level === "red");
}

// Start the next step right here, as a dashboard click would: the same
// session, resumed under that skill. The command above stays for a new
// conversation.
function renderContinueOffer(next) {
  const box = el("div", "continue-offer");
  const { asked, disabled } = finishOffer("launch");
  const go = el("button", "btn primary continue-go", asked ? "Starting the next skill…" : "Continue here");
  go.type = "button";
  go.disabled = disabled;
  go.addEventListener("click", () => sendAfterBuild("launch", next));
  box.appendChild(go);
  box.appendChild(
    el("p", "handoff-note", "Starts this step in the same conversation, so it carries everything said here.")
  );
  return box;
}

// The next slice a finalize saved. A press starts Plan on its folder here, as
// Continue here does; where Continue here would be hidden (no server, an ended
// session, a red meter) it is the command to copy instead. Nothing once they
// have asked for the dashboard or said they are done.
function renderSliceOffer(offer, fin) {
  const ended = sessionEnded();
  const live = !ended && continueLive();
  if (!live && !ended && ["done", "dashboard"].includes(page.local.afterBuild)) return null;
  const box = el("section", "review-offer");
  box.appendChild(el("p", "handoff-label", "Next slice"));
  box.appendChild(
    textWithCode(
      "p",
      "review-offer-text",
      `The next slice is saved in \`${offer.spec}\` and waits on the dashboard, so using this slice for real first is fine.`
    )
  );
  if (!live) {
    box.appendChild(
      el(
        "p",
        "review-offer-text",
        page.inApp
          ? "To plan it, press New Session, then paste this into the terminal panel:"
          : "To plan it, run this in the terminal, in a new conversation:"
      )
    );
    const text = handoffText({ ...fin, command: `/plan2code-1-plan ${offer.spec}` });
    const row = el("div", "handoff-command");
    const code = el("code", "handoff-code", text);
    row.appendChild(code);
    row.appendChild(copyButton(text, "btn sm handoff-copy slice-copy", code));
    box.appendChild(row);
    return box;
  }
  const { asked, disabled } = afterFinishButton(page.local.afterBuild, "launch", page.pendingResult, ended);
  const row = el("div", "btn-row");
  const go = el("button", "btn primary slice-go", asked ? "Starting the next skill…" : "Plan the next slice");
  go.type = "button";
  go.disabled = disabled;
  go.addEventListener("click", () => sendAfterBuild("launch", offer));
  row.appendChild(go);
  box.appendChild(row);
  return box;
}

// Update the CHANGELOG before committing: like Commit it now, a request to an
// agent still in its wait loop, so only drawn while the server is there.
function renderChangelogOffer() {
  const box = el("section", "review-offer");
  box.appendChild(el("p", "handoff-label", "Update CHANGELOG first"));
  box.appendChild(
    el(
      "p",
      "review-offer-text",
      "Changelog works out the version and the entries for this change, then offers to commit. It opens right here."
    )
  );
  const { asked, disabled } = finishOffer("changelog");
  const row = el("div", "btn-row");
  const go = el("button", "btn", asked ? "Opening Changelog…" : "Update CHANGELOG first");
  go.type = "button";
  go.disabled = disabled;
  go.addEventListener("click", () => sendAfterBuild("changelog"));
  row.appendChild(go);
  box.appendChild(row);
  return box;
}

// The way back to the dashboard, on a finished screen whose agent opted in
// with `finish.dashboard`. Like the review button it is a request to an agent
// still in its wait loop, so once the server is gone it turns into the
// command that opens the dashboard from a new conversation instead.
function renderDashboardOffer(primary) {
  const box = el("section", "dashboard-offer");
  if (page.gone) {
    if (page.inApp) {
      // The app's own bar already notices a dead console and offers to
      // reconnect it (its next-step slot, "Reconnect the console"); nothing here
      // is a command for anyone to run themselves.
      box.appendChild(
        el(
          "p",
          null,
          "This session has closed. Plan2Code will try to reconnect the console on its own; if it cannot, the app's bar offers Reconnect the console."
        )
      );
      return box;
    }
    box.appendChild(
      el(
        "p",
        null,
        "This session has closed, so the button cannot reach Plan2Code any more. To open the dashboard, run this in a new conversation:"
      )
    );
    const text = handoffText({ command: DASHBOARD_COMMAND });
    const row = el("div", "handoff-command");
    const code = el("code", "handoff-code", text);
    row.appendChild(code);
    row.appendChild(copyButton(text, "btn sm handoff-copy", code));
    box.appendChild(row);
    return box;
  }
  const { asked, disabled } = finishOffer("dashboard");
  const go = el(
    "button",
    primary ? "btn primary dashboard-go" : "btn dashboard-go",
    asked ? "Opening the dashboard…" : "Back to the dashboard"
  );
  go.type = "button";
  go.disabled = disabled;
  go.addEventListener("click", () => sendAfterBuild("dashboard"));
  box.appendChild(go);
  box.appendChild(textWithCode("p", "dashboard-note", page.inApp ? DASHBOARD_NOTE_IN_APP : DASHBOARD_NOTE));
  return box;
}

// Any answer to a finished session's offers, as one send through the ordinary
// submit. Like a brief, it names no question: `__review`, `__commit`, `__done`
// and `__dashboard` are about the session. Continue here sends the dashboard's
// own `__launch` (`launch`: { skill, workflow, spec }), which already makes the
// server hand the agent a `resume`.
const AFTER_FINISH_REPLIES = { review: REVIEW_REPLY, done: DONE_REPLY, dashboard: DASHBOARD_REPLY, commit: COMMIT_REPLY, changelog: CHANGELOG_REPLY };

// How one of those offers stands. Off once the agent has closed, all but the
// plain "done", which the console records by itself.
const finishOffer = (kind) => afterFinishButton(page.local.afterBuild, kind, page.pendingResult, sessionEnded() || (agentClosed() && kind !== "done"));

async function sendAfterBuild(kind, launch = null) {
  if (page.gone || page.pendingResult || page.local.afterBuild || (agentClosed() && kind !== "done")) return;
  const mark = pressMark();
  try {
    const res = await fetch("submit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        actions: [launch ? { i: "__launch", type: "launch", ...launch } : { i: `__${kind}`, type: kind }],
        reply: launch ? continueReply(launch) : AFTER_FINISH_REPLIES[kind],
      }),
    });
    if (res.status === 409) {
      // The session ended just before this press: nobody is left to take it,
      // so the finish turns read-only rather than claiming it is pending.
      const body = await res.json().catch(() => null);
      if (body && body.error === "ended") {
        markEnded();
        return;
      }
      page.pendingResult = true;
      hooks.banner("Your last answers are still being picked up. Try again in a moment.", "info");
      return;
    }
    if (!res.ok) throw new Error(String(res.status));
    page.local.afterBuild = kind;
    page.local.afterBuildFinish = finishKey(finish());
    page.local.afterBuildMark = mark;
    page.pendingResult = true;
    saveNow();
    const started = {
      review: "Review requested. It starts here in a moment.",
      dashboard: "Opening the dashboard. It appears here in a moment.",
      commit: "Opening Git. It appears here in a moment.",
      changelog: "Opening Changelog. It appears here in a moment.",
      launch: "Starting the next skill. It appears here in a moment.",
    }[kind];
    if (started) {
      const startedBanner = hooks.banner(started, "good");
      setTimeout(() => hooks.clearBanner(startedBanner), 5000);
    }
  } catch {
    hooks.banner("That did not go through. Nothing was lost; try again.", "warn");
  } finally {
    redraw();
  }
}

let stoppingHidden = false;
// The wrapping-up dialog stays up once the stop has landed, saying it is done,
// until it is closed: someone who pressed Stop and stepped away comes back to
// an answer rather than to a dialog that quietly went away.
let stopDoneShown = false;

// A stop is under way if this browser sent one, or if the server is holding
// one nobody has collected: the second covers a reload on a resumed session,
// a second tab, another machine.
export function stopInProgress() {
  return page.local.stopping || (page.pendingStop ? { at: 0, answers: 0 } : null);
}

export function renderStopButton() {
  const b = $("btn-stop");
  const mark = $("stop-mark");
  const fin = page.S && finish();
  // The slot is hidden before the first state and on an agent-less page
  // (agentlessChrome() in core.js runs after this), so every other render
  // shows it again.
  // A loop's end screen has no session left to stop: its own buttons are the way on.
  const ended = loopEndShown();
  $("stop-slot").hidden = !page.S || Boolean(ended);
  // A finished session shows a quiet marker in Stop's place: "Stopped" for a
  // pause, "Finished" otherwise. It shares Stop's cell, so nothing slides.
  mark.hidden = !fin;
  // Written only on a change: it is a live region, and a rewrite on every
  // redraw can have a screen reader say the word again.
  if (fin) {
    const word = finishPaused(fin) ? "Stopped" : "Finished";
    if (mark.textContent !== word) mark.textContent = word;
  }
  if (!page.S || fin || ended) {
    b.hidden = true;
    return;
  }
  b.hidden = false;
  if (stopInProgress()) {
    b.textContent = "Stopping…";
    b.disabled = false;
    b.title = "Show how the stop is going";
    setLocked(b, "");
    return;
  }
  b.textContent = "Stop";
  // Only on the person's turn, unless nothing is coming (see turnGate).
  const gate = turnGate({ gone: page.gone, pendingResult: page.pendingResult, waiting: agentHasTheBall() });
  // A way home in flight holds Stop back too, unless the agent went quiet
  // after collecting it: Stop's resume screen is then the only way out.
  // Locked with aria-disabled, never disabled: a press still lands and says why.
  // On a dashboard with no agent nothing has started, and a stop nobody
  // collects would hold back the loop the app can still run from there.
  const nobody = isDashboard() && agentClosed();
  const locked = nobody || Boolean(gate) || (Boolean(page.local.homeward) && !agentAdrift()) || loopDriving();
  b.title = loopDriving() ? LOOP_LOCK_TITLE : nobody ? AGENT_CLOSED_WHY : {
    gone: NOT_CONNECTED,
    pending: "Your last answers are still being picked up. You can stop once they have been.",
    waiting: "Plan2Code is working on your answers. You can stop once it replies.",
  }[gate] || (stopWarning() ? "End this session. Work since the last save is not kept." : "Save your place and end this session. You get a command to pick it up later.");
  setLocked(b, locked ? lockWhy("Stop", gate, b.title) : "");
}

// What a locked Stop or Back says when pressed. While Plan2Code is mid-task the
// lock lifts at its next check-in, and the way to interrupt it is the terminal.
function lockWhy(what, gate, fallback) {
  if (loopDriving()) return LOOP_LOCK_TITLE;
  if (gate === "waiting") {
    const where = page.inApp ? "the terminal panel" : "the terminal";
    return `Plan2Code is mid-task, so ${what} unlocks at its next check-in. To interrupt it now, press Esc in ${where}.`;
  }
  return fallback;
}

function setLocked(b, why) {
  if (why) {
    b.setAttribute("aria-disabled", "true");
    b.dataset.why = why;
  } else {
    b.removeAttribute("aria-disabled");
    delete b.dataset.why;
  }
  b.classList.toggle("is-locked", Boolean(why));
}

// The small note a press on a locked button opens, under that button. It goes
// on the next press anywhere, on Escape, or after a few seconds.
let lockPop = null;
let lockPopTimer = null;

function closeLockPop() {
  clearTimeout(lockPopTimer);
  if (lockPop) lockPop.remove();
  lockPop = null;
}

function showLockPop(b) {
  closeLockPop();
  const pop = el("div", "lock-pop", b.dataset.why || "");
  pop.setAttribute("role", "status");
  document.body.appendChild(pop);
  const at = b.getBoundingClientRect();
  pop.style.top = `${Math.round(at.bottom + 6)}px`;
  // Anchored by its left edge (Stop and Back sit at the left of the bar), kept
  // inside the window; right-anchoring squeezed the note into a narrow strip.
  pop.style.left = `${Math.max(8, Math.min(Math.round(at.left), window.innerWidth - pop.offsetWidth - 8))}px`;
  lockPop = pop;
  lockPopTimer = setTimeout(closeLockPop, 8000);
  const away = (e) => {
    if (e.type === "keydown" && e.key !== "Escape") return;
    if (e.type === "click" && b.contains(e.target)) return;
    closeLockPop();
    document.removeEventListener("click", away, true);
    document.removeEventListener("keydown", away, true);
  };
  document.addEventListener("click", away, true);
  document.addEventListener("keydown", away, true);
}

// A locked button answers a press with its reason instead of acting.
function whenOpen(b, act) {
  return () => {
    if (b.getAttribute("aria-disabled") === "true") showLockPop(b);
    else act();
  };
}

// Plan2Code has the ball: it is working, or owes a reply to a send, and has
// not gone quiet. What both session buttons wait out.
function agentHasTheBall() {
  return (agentWorking() || awaitingReply().length > 0) && !agentAdrift();
}

// The Dashboard button left of Stop. Mid-workflow it is a stop that lands on
// the menu instead of a finish: the same staged answers ride along, the agent
// saves its place the same way, then resumes the session as the dashboard.
// On a finished screen it stays where it was and is the finish's own way home,
// the same offer as the card's and the footer's buttons: one press of any of
// them locks all three (afterFinishButton).
export function renderHomeButton() {
  const b = $("btn-home");
  const loopEnd = loopEndShown();
  if (loopEnd) {
    const home = loopEndHome(loopEnd);
    b.hidden = Boolean(home.hidden);
    const why = page.gone ? NOT_CONNECTED : home.why;
    b.title = why || "Back to the dashboard. Your work stays as it is.";
    setLocked(b, why || "");
    return;
  }
  const fin = page.S && finish();
  const st = homeButtonState({
    workflow: page.S && page.S.workflow,
    ended: sessionEnded(),
    finished: Boolean(fin),
    offered: Boolean(fin) && dashboardLive(fin),
    paused: Boolean(fin) && finishPaused(fin),
    inApp: Boolean(page.inApp),
    stopping: Boolean(page.S && stopInProgress()),
    homeward: Boolean(page.local.homeward),
    adrift: Boolean(page.S) && agentAdrift(),
    gone: page.gone,
    pendingResult: page.pendingResult,
    waiting: Boolean(page.S) && agentHasTheBall(),
    warned: Boolean(page.S) && Boolean(stopWarning()),
  });
  b.hidden = st.hidden;
  // Nobody is left to save the place or open the dashboard from here.
  if (agentClosed()) {
    b.title = AGENT_CLOSED_WHY;
    setLocked(b, AGENT_CLOSED_WHY);
    return;
  }
  if (fin) {
    const { asked, disabled } = finishOffer("dashboard");
    // This page's own press also reads as a pending send, so it is named first:
    // "your last answers are still being picked up" would be about nothing.
    const answered = Boolean(page.local.afterBuild) && !page.gone && dashboardLive(fin);
    const title = !answered
      ? st.title
      : asked
        ? "Opening the dashboard…"
        : "Your choice on this page is on its way. It opens here in a moment.";
    b.title = loopDriving() ? LOOP_LOCK_TITLE : title;
    setLocked(b, st.disabled || disabled || loopDriving() ? b.title : "");
    return;
  }
  b.title = loopDriving() ? LOOP_LOCK_TITLE : st.title;
  const gate = turnGate({ gone: page.gone, pendingResult: page.pendingResult, waiting: Boolean(page.S) && agentHasTheBall() });
  // Already on its way home, or a stop under way: say so, never "mid-task,
  // press Esc", which would invite interrupting what the person just asked for.
  const settling = ((page.local.homeward && !agentAdrift()) || Boolean(page.S && stopInProgress())) && !loopDriving();
  setLocked(b, st.disabled || loopDriving() ? (settling ? st.title : lockWhy("Back to the dashboard", gate, b.title)) : "");
}

function openHomeConfirm() {
  const n = Object.keys(page.local.staged).length + pendingNotes().length;
  const warn = stopWarning();
  // With a warning, "your place is saved" is the one thing not true: the
  // warning says what is lost, and the button says the choice is theirs.
  $("home-blurb").textContent =
    (n === 1 ? "The answer you have ready goes with it. " : n ? `The ${n} answers you have ready go with it. ` : "") +
    (warn ? "Plan2Code takes you back to the dashboard." : "Your place is saved; you can resume it from the dashboard.");
  $("home-go").textContent = warn ? "Leave anyway" : "Back to the dashboard";
  $("home-warn").hidden = !warn;
  $("home-warn").textContent = warn;
  $("home-modal").showModal();
}

async function goHome() {
  // It closed with this dialog open.
  if (agentClosed()) {
    $("home-modal").close();
    hooks.banner(AGENT_CLOSED_WHY, "warn");
    return;
  }
  const go = $("home-go");
  go.disabled = true;
  const payload = hooks.stagedPayload();
  payload.actions.push({ i: "__dashboard", type: "dashboard" });
  const mark = pressMark();
  try {
    const res = await fetch("submit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actions: payload.actions, reply: [...payload.replyLines, HOME_REPLY].join("\n") }),
    });
    if (res.status === 409) throw Object.assign(new Error("pending"), { pending: true });
    if (!res.ok) throw new Error(String(res.status));
    hooks.markSent(payload);
    page.local.homeward = { at: Date.now(), mark };
    saveNow();
    $("home-modal").close();
  } catch (err) {
    $("home-modal").close();
    // The server is holding an uncollected result: Send, Home and Stop all
    // need to read as busy until the frame or the ping says otherwise, same
    // as send() and sendAfterBuild() do on a 409.
    if (err && err.pending) page.pendingResult = true;
    hooks.banner(
      err && err.pending
        ? "Your last answers are still being picked up, so that could not go yet. Try again in a moment."
        : "That did not go through. Nothing was lost; try again.",
      "warn"
    );
  } finally {
    go.disabled = false;
    redraw();
  }
}

// Stopping now can lose answers: Planning writes nothing until its plan is
// done, and Pathfinder nothing until its map exists. The agent knows where it
// is and says so in `stopWarning`; Planning is assumed to lose answers unless
// the agent says otherwise, because that is true of most of it.
export function stopWarning() {
  if (typeof page.S.stopWarning === "string") return page.S.stopWarning.trim();
  if (page.S.workflow === "plan") {
    return "Planning only saves at set points along the way. Answers since the last save will not be kept, though you can go over them again next time.";
  }
  return "";
}

function openStopConfirm() {
  if (stopInProgress()) {
    stoppingHidden = false;
    return renderStopping();
  }
  const n = Object.keys(page.local.staged).length + pendingNotes().length;
  const warn = stopWarning();
  const dash = isDashboard();
  $("stop-blurb").textContent =
    (n === 1 ? "The answer you have ready goes with it. " : n ? `The ${n} answers you have ready go with it. ` : "") +
    (dash ? "Nothing has started yet, so there is nothing to save: this just ends the console session." : "");
  $("stop-blurb").hidden = !$("stop-blurb").textContent;
  $("stop-warn").hidden = !warn;
  $("stop-warn").textContent = warn;
  // The dashboard has nothing to hand off: one plain Stop. Elsewhere both
  // choices show, and "Just stop and save" turns into "Stop anyway" where
  // nothing is saved yet.
  $("stop-handoff").hidden = dash;
  const title = $("stop-go").querySelector(".stop-choice-title");
  const detail = $("stop-go").querySelector(".stop-choice-detail");
  if (dash) {
    title.textContent = "Stop";
    detail.textContent = "Ends the console session.";
  } else if (warn) {
    title.textContent = "Stop anyway";
    detail.textContent = "Ends the session now. What the warning above names is not kept.";
  } else {
    title.textContent = "Just stop and save";
    detail.textContent = "Saves what this step keeps on disk and gives you a command to resume. What we talked about is not kept.";
  }
  $("stop-modal").showModal();
}

async function stopSession(handoff = false) {
  const buttons = [$("stop-handoff"), $("stop-go")];
  for (const b of buttons) b.disabled = true;
  const payload = hooks.stagedPayload();
  payload.actions.push(stopAction({ handoff }));
  const mark = pressMark();
  try {
    const res = await fetch("submit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actions: payload.actions, reply: [...payload.replyLines, handoff ? STOP_HANDOFF_REPLY : STOP_REPLY].join("\n") }),
    });
    if (res.status === 409) throw Object.assign(new Error("pending"), { pending: true });
    if (!res.ok) throw new Error(String(res.status));
    hooks.markSent(payload);
    page.local.stopping = { at: Date.now(), answers: payload.sentIds.size, mark };
    saveNow();
    $("stop-modal").close();
    stoppingHidden = false;
  } catch (err) {
    $("stop-modal").close();
    if (err && err.pending) page.pendingResult = true;
    hooks.banner(
      err && err.pending
        ? "Your last answers are still being picked up, so the stop could not go yet. Try again in a moment."
        : "The stop did not go through. Nothing was lost; try again.",
      "warn"
    );
  } finally {
    for (const b of buttons) b.disabled = false;
    redraw();
  }
}

// What the Stop dialog says when nobody is coming for the stop, above the
// command that carries on. The closed agent comes first: its console can go
// with it (as on Windows), and nothing is left in the terminal panel then. While
// the app's agent is there, the command run in its panel joins this session
// again, so the answers are read; a browser's new conversation never reads them.
function stuckStopNote(collected) {
  if (agentClosed()) {
    return "The agent has closed, so nothing new has been saved, and a new session does not read what you sent here. Note anything you want to keep, then press New Session in the app's bar and paste this into its terminal panel to carry on:";
  }
  if (page.inApp) {
    if (page.gone) {
      return "The session closed without saying how to pick it up. Your answers and the stop are saved, and the next session collects them. Paste this into the terminal panel below to carry on:";
    }
    return collected
      ? "Plan2Code picked up the stop, then stopped checking in, so your place may not be saved. If the terminal panel below is idle, type `continue web console` there to wake it, or paste this to carry on:"
      : "Plan2Code is not running right now, so nothing new has been saved yet. Your answers and the stop are held, and the next session collects them. Paste this into the terminal panel below to carry on:";
  }
  if (page.gone) {
    return "The session closed without saying how to pick it up. Your answers and the stop are saved with this session, and a new conversation does not read them, so note anything you want to keep. To carry on, run this in the terminal, in a new conversation (or alternatively run `/plan2code` to relaunch the dashboard):";
  }
  return collected
    ? "Plan2Code picked up the stop, then stopped checking in, so your place may not be saved. If its terminal is idle, type `continue web console` there to wake it. To carry on without it, run this in the terminal, in a new conversation (or alternatively run `/plan2code` to relaunch the dashboard):"
    : "Plan2Code is not running right now, so nothing new has been saved yet. Your answers and the stop are held for the agent in that terminal: type `continue web console` there if it is idle. A new conversation does not read them. To carry on without it, run this in the terminal, in a new conversation (or alternatively run `/plan2code` to relaunch the dashboard):";
}

// The wrapping-up screen, derived every render from what the page already
// tracks: whether the request is collected, whether anyone is listening, and
// whether the finish has landed.
export function renderStopping() {
  const dlg = $("stopping-modal");
  if (stopDoneShown) return;
  const stopping = page.S && stopInProgress();
  if (!stopping) {
    if (dlg.open) dlg.close();
    return;
  }
  // The finish is the end of it: the hand-off card on the page says the rest.
  // Shown, the dialog says so and waits to be closed; hidden, it stays hidden.
  if (finish()) {
    page.local.stopping = null;
    saveNow();
    if (dlg.open) showStopDone(stopping.answers);
    return;
  }
  setStoppingDone(false);

  const sent = stopping.answers;
  const collected = !page.pendingResult;
  // Nobody is coming: the server stopped with no finish, or the agent has not
  // checked in for minutes. The request and any answers are on disk either
  // way, for an agent that comes back to this session; a new one opens its own.
  const stuck = page.gone || agentAdrift();
  const steps = [
    { text: sent ? `Sent your ${sent === 1 ? "answer" : sent + " answers"} and the stop` : "Sent the stop", state: "done" },
    {
      text: collected ? "Plan2Code picked it up" : stuck ? "Plan2Code has not picked it up" : "Waiting for Plan2Code to pick it up",
      state: collected ? "done" : stuck ? "stuck" : "now",
    },
    { text: "Saving your place and writing the command to pick it up", state: collected ? (stuck ? "stuck" : "now") : "later" },
  ];
  drawStopSteps(steps);

  const extra = $("stop-extra");
  extra.replaceChildren();
  if (stuck) {
    extra.appendChild(
      textWithCode(
        "p",
        "stop-note",
        stuckStopNote(collected)
      )
    );
    const text = handoffText({ command: resumeCommand(page.S) });
    const row = el("div", "handoff-command");
    const code = el("code", "handoff-code", text);
    row.appendChild(code);
    row.appendChild(copyButton(text, "btn sm handoff-copy", code));
    extra.appendChild(row);
  } else {
    extra.appendChild(
      el(
        "p",
        "stop-note",
        agentWorking() && !collected
          ? "Plan2Code is in the middle of something. It stops as soon as that is done."
          : "This usually takes a moment."
      )
    );
  }

  if (!stoppingHidden && !dlg.open) dlg.showModal();
}

function drawStopSteps(steps) {
  $("stop-steps").replaceChildren(
    ...steps.map((s) => {
      const li = el("li", "is-" + s.state);
      li.appendChild(
        s.state === "now"
          ? el("span", "spinner tiny")
          : el("span", "stop-mark", s.state === "done" ? "✓" : s.state === "stuck" ? "!" : "·")
      );
      li.appendChild(el("span", null, s.text));
      return li;
    })
  );
}

// The title and the button, between wrapping up and done.
function setStoppingDone(done) {
  $("stopping-title").textContent = done ? "Done" : "Wrapping up";
  $("stopping-hide").textContent = done ? "Close" : "Back to the page";
}

// The stop has landed: every step ticked, and a line on where the rest is.
function showStopDone(sent) {
  stopDoneShown = true;
  setStoppingDone(true);
  drawStopSteps([
    { text: sent ? `Sent your ${sent === 1 ? "answer" : sent + " answers"} and the stop` : "Sent the stop", state: "done" },
    { text: "Plan2Code picked it up", state: "done" },
    { text: "Saved your place and wrote the command to pick it up", state: "done" },
  ]);
  $("stop-extra").replaceChildren(
    el("p", "stop-note stop-done-note", "The session is stopped. The page behind this shows what was saved and the command to pick it up.")
  );
}

// Closed by its button or Esc: done is read, so the next stop starts fresh.
function closeStopping() {
  stoppingHidden = true;
  stopDoneShown = false;
  setStoppingDone(false);
}

// The way back to the dashboard in the footer of a finished screen, where the
// finish card's own button may sit below the fold. Same offer, same press.
export function renderFooterDashboard() {
  const b = $("btn-dashboard");
  const fin = page.S && finish();
  b.hidden = !(fin && dashboardLive(fin) && !page.gone && !sessionEnded());
  if (b.hidden) return;
  const { asked, disabled } = finishOffer("dashboard");
  b.disabled = disabled;
  b.textContent = asked ? "Opening the dashboard…" : "Back to the dashboard";
}

// The top bar's way home and Stop, wired once at start-up.
export function wireEnding() {
  $("btn-dashboard").addEventListener("click", () => sendAfterBuild("dashboard"));
  // On a finished screen the press is the finish's own answer, with no confirm:
  // there is nothing left to save. Mid-workflow it asks first.
  $("btn-home").addEventListener(
    "click",
    whenOpen($("btn-home"), () => {
      const loopEnd = loopEndShown();
      if (loopEnd) loopEndHome(loopEnd).press();
      else if (page.S && finish()) sendAfterBuild("dashboard");
      else openHomeConfirm();
    })
  );
  $("home-cancel").addEventListener("click", () => $("home-modal").close());
  $("home-go").addEventListener("click", goHome);
  $("btn-stop").addEventListener("click", whenOpen($("btn-stop"), openStopConfirm));
  $("stop-cancel").addEventListener("click", () => $("stop-modal").close());
  $("stop-handoff").addEventListener("click", () => stopSession(true));
  $("stop-go").addEventListener("click", () => stopSession(false));
  $("stopping-hide").addEventListener("click", () => {
    closeStopping();
    $("stopping-modal").close();
  });
  // Esc on a native dialog closes it without our say; count that as hiding, or
  // the next render would open it straight back up.
  $("stopping-modal").addEventListener("cancel", closeStopping);
}

// The three stop-related controls, drawn again when the agent comes or goes.
export function renderStopControls() {
  renderStopButton();
  renderHomeButton();
  renderStopping();
}
