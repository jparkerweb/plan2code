// Plan2Code Web Console - whether Send is available, and what its button says; defines only.

import { NOT_CONNECTED } from "./labels.js";
import {
  finish,
  stranded,
  agentWorking,
  myTurn,
  stagedCount,
  workingMs,
  patience,
  WORKING_GRACE_MS,
  openItems,
  agentAdrift,
  agentClosed,
  loopDriving,
  loopWaiting,
  sessionEnded,
  isDashboard,
} from "./selectors.js";
import { finishPaused, noteAwaiting } from "./answers.js";
import { page } from "./state.js";
import { heldNotes, pendingNotes } from "./uploads.js";

// `hasPayload` says whether there is something to send; left out, it is what
// the main Send would carry. The suggestion chip passes `true`: its request is
// the payload.
export function sendState(hasPayload = stagedCount() || pendingNotes().length > 0) {
  const state = sendStateFor(hasPayload);
  // A view with nothing to send, ever: a finished session, or the git board
  // with no card open and nothing staged. The button goes (`hide`), and the
  // footer keeps its status words, so the bar says why rather than showing a
  // dead button.
  const finished = Boolean(finish());
  const idleGit = page.S && page.S.workflow === "git" && !hasPayload && openItems().length === 0;
  return finished || idleGit ? { ...state, hide: true } : state;
}

function sendStateFor(hasPayload) {
  // Before `gone`, and before the grace period that can re-enable a send. A
  // finished session has nobody left to send to, whatever the socket says.
  if (finish())
    return finishPaused(finish())
      ? { disabled: true, why: "This session is stopped.", short: "Session stopped" }
      : { disabled: true, why: "This session is finished.", short: "Session finished" };
  // An ended session (a send that raced the end can learn it before the
  // finish arrives) has nobody left to send to either.
  if (sessionEnded()) return { disabled: true, why: "This session has ended.", short: "Session ended" };
  if (page.gone) return { disabled: true, why: NOT_CONNECTED, short: "Not connected" };
  // A New Session starts on a session of its own, so a send made now would
  // never be read.
  if (agentClosed()) {
    return { disabled: true, why: "The agent has closed, so nothing would read this. Start a New Session to carry on.", short: "The agent has closed" };
  }
  // The Implementation Loop answers for the agent: nothing to send until it
  // stops to ask the person something (FR-15, FR-14).
  if (loopDriving() && !loopWaiting()) {
    return { disabled: true, why: "The loop is building. Cards unlock when it needs you.", short: "The loop is building" };
  }
  // A send is still being collected. Blocking here is what keeps someone from
  // writing over answers nobody has read yet.
  if (page.pendingResult) {
    // The server refuses a second submit while one is uncollected, so this
    // stays disabled either way. Only the reason changes, and "one moment" is
    // a promise the page cannot keep once nothing is coming to collect them.
    return stranded()
      ? { disabled: true, why: "Saved, and waiting for Plan2Code to come back for them.", short: "Saved, not picked up" }
      : { disabled: true, why: "Your last answers are on their way. One moment.", short: "" };
  }
  if (agentWorking()) {
    // A question the agent left open while still working is still a question,
    // and its answer has nowhere better to wait than the server, which holds
    // a send until the agent next looks. The contract says to switch to
    // "waiting" before asking, but an agent that asks and carries on ("while
    // you decide") must not lock the person out of answering for up to an
    // hour of quietMinutes.
    if (myTurn().length && hasPayload) {
      return {
        disabled: false,
        why: "Plan2Code is still working. Your answers wait for it to look.",
        short: "Still working · it reads this next",
      };
    }
    const ms = workingMs();
    if (ms > patience(WORKING_GRACE_MS)) {
      // A stuck agent must not lock someone out of their own session, so the
      // hatch stays open -- but only once there is something to push through
      // it. Enabled with an empty payload, Send clicks as a no-op, and the
      // loud styling on a dead button reads as broken rather than available.
      // "A while", not the clock: the footer only redraws on events, so a
      // duration printed here freezes between them, and a frozen number
      // beside "is it stuck?" makes the page look like the thing it is
      // warning about. The exact time already ticks away in the dock.
      if (hasPayload) {
        return { disabled: false, why: "Plan2Code has been busy a while. You can send anyway.", short: "Busy · send anyway" };
      }
      return openItems().length
        ? {
            disabled: true,
            why: "Plan2Code has been busy a while. Answer something or add a note, and you can send anyway.",
            short: "Busy · a note unlocks Send",
          }
        : { disabled: true, why: "Plan2Code has been busy a while.", short: "Busy a while" };
    }
    return { disabled: true, why: "Wait for Plan2Code to finish.", short: agentAdrift() ? "Gone quiet" : "" };
  }
  if (!hasPayload) return { disabled: true, why: "" };
  return { disabled: false, why: "" };
}

// Whether the Ask for suggestions chip on `item` can fire, and why not. One
// request for suggestions waits at a time per card; otherwise it follows Send.
export function suggestState(item) {
  const note = noteAwaiting(item);
  if (note && note.suggest === true) return { disabled: true, why: "Plan2Code has your request for suggestions on this one." };
  const { disabled, why } = sendState(true);
  return { disabled, why: why || (disabled ? "" : "Ask Plan2Code what it would pick here, and why.") };
}

// The cards with options to pick from, where asking what Plan2Code would pick
// makes sense: the Notes panel shows Ask for suggestions on these (ask.js).
export const SUGGEST_KINDS = Object.freeze(["choice", "multi", "confirm", "lessons", "sort"]);

// Whether suggestions were already asked for on `item`, by hand or by the
// auto run: a request waiting, or one in its thread. A reply from the agent
// in the thread counts too: an agent that gave its suggestion unasked has
// already answered, and asking again only repeats it. The thread is the
// server's record, so a reload never asks a card twice.
export function askedForSuggestions(item) {
  const n = item && item.sentNote;
  if (n && typeof n === "object" && n.suggest === true) return true;
  const thread = item && Array.isArray(item.thread) ? item.thread : [];
  return thread.some((m) => m && (m.suggest === true || m.who === "agent"));
}

// The card Ask for suggestions automatically should ask next, or null: an
// open card whose Ask for suggestions is drawn and live, never asked before
// and not in `tried` (the ids this page already fired). In a skill that is
// the Notes panel's chip; on the dashboard only the lessons dialog has one,
// and only while the dialog is up. Never while a loop drives or has stopped,
// and never while a request for suggestions on any card still waits for its
// reply, so the requests go one at a time. A card with a note being typed (or
// held for an upload) waits too: a manual press sends that note along, an
// unasked one must not, so it is asked once the note is sent or cleared.
export function autoSuggestTarget(tried = new Set()) {
  if (!page.S || finish() || loopDriving() || page.S.loopEnd) return null;
  const dash = isDashboard();
  if (dash && (page.local.launching || page.loopSetup || page.reviewLoopSetup || page.dashPick)) return null;
  const open = openItems();
  if (open.some((i) => noteAwaiting(i)?.suggest === true)) return null;
  const noted = new Set([...pendingNotes(), ...heldNotes()].map((n) => n.id));
  for (const item of open) {
    if (!SUGGEST_KINDS.includes(item.kind) || (dash && item.kind !== "lessons")) continue;
    if (tried.has(item.id) || askedForSuggestions(item) || item.submitted || noted.has(item.id)) continue;
    if (page.local.sent && page.local.sent[item.id]?.value) continue;
    if (suggestState(item).disabled) continue;
    return item;
  }
  return null;
}
