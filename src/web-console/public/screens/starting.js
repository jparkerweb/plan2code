// Plan2Code Web Console - the launching, starting and waiting screens, with Planny's poses; defines only.

import { page, redraw } from "../state.js";
import { el, approvalTip } from "../render.js";
import { startPose, startingHint, staleLaunchFeedback, workflowTitle } from "../answers.js";
import { continueButton, newSessionButton } from "../continue-button.js";
import { isGeneric, skillByName } from "../skills.js";
import { agentAdrift, agentClosed, doingNow, docs, loopDriving } from "../selectors.js";
import { skyStars } from "../art.js";

const $ = (id) => document.getElementById(id);

const LAUNCH_QUIPS = [
  "Passing Planny the baton…",
  "Reading the manual…",
  "Polishing the star…",
  "Warming up the engines…",
  "Laying out the good pens…",
  "Consulting the map…",
  "Putting the kettle on…",
  "Rolling out the checklist…",
  "Tying Planny's laces…",
  "Winding up the star…",
  "Sharpening the pencils…",
  "Untangling the fairy lights…",
  "Bribing the progress bar…",
  "Warming up the ink…",
  "Aligning the stars…",
  "Blowing the dust off the plans…",
  "Locating the missing semicolon…",
  "Feeding the hamster…",
  "Buttering the toast…",
  "Spinning up the idea mill…",
  "Plumping the cushions…",
  "Turning the whimsy dial…",
  "Oiling the gears…",
  "Counting the paperclips…",
  "Practicing the victory wave…",
  "Rolling a fresh D20…",
  "Peeling the shrink-wrap…",
  "Summoning the right incantation…",
  "Rounding up the ideas…",
  "Stretching before the sprint…",
  "Packing a tiny lunch…",
  "Fluffing the checklist…",
];

let launchTicker = null;

// Planny flies center stage: the same drawing as the dock's, cloned so the
// markup stays the single source of him, and the same sky the dock fills.
function flightStage() {
  const stage = el("div", "launch-stage");
  const sky = el("div", "sky launch-sky");
  sky.append(...skyStars({ count: 30, hotEvery: 6, dur: [3, 9], y: [2, 98], size: [1.2, 2.6] }));
  stage.appendChild(sky);
  const bot = $("planny").cloneNode(true);
  bot.removeAttribute("id");
  bot.setAttribute("class", "planny is-work v1 launch-planny");
  stage.appendChild(bot);
  return stage;
}

// A skill's own Planny, acting out the skill while it starts and works: the
// pose is cloned from its <template> in index.html, so the drawing stays
// markup and the motion stays in app.css. A skill with none keeps the flight.
function startStage(workflow) {
  const pose = startPose(workflow);
  const art = pose && $("start-poses")?.content.querySelector(`[data-pose="${pose}"]`);
  if (!art) return flightStage();
  const stage = el("div", "launch-stage pose-stage");
  stage.appendChild(art.cloneNode(true));
  return stage;
}

// The pane Planny's stage sits in, for the launching, starting and waiting
// screens alike. A render empties the column, and a stage taken off the page
// restarts every animation in it, which a build posting every few seconds
// (and the heartbeat pulling what it missed) would turn into a stutter. So
// the pane already on screen is reused when the next screen shows the same
// pose: its words are rebuilt around a stage that never leaves the page.
// That is also what carries him from "Starting…" into the work unbroken.
function posePane(main, cls, workflow) {
  const pose = startPose(workflow) || "flight";
  const held = page.heldPose;
  page.heldPose = null;
  if (held && held.dataset.pose === pose) {
    held.className = cls;
    for (const child of [...held.children]) if (!child.classList.contains("launch-stage")) child.remove();
    return held;
  }
  const pane = el("div", cls);
  pane.dataset.pose = pose;
  pane.appendChild(startStage(workflow));
  // The old pane (another pose) is replaced, not left beside the new one.
  if (held && held.parentNode === main) held.replaceWith(pane);
  else main.appendChild(pane);
  return pane;
}

// The getting-ready screen. The pick is sent and the dashboard agent is
// turning it into a live skill: it resumes this session under the skill's
// workflow, which flips `S.workflow` off "dashboard" and ends this screen
// (adopt() clears `local.launching` on exactly that change).
//
// It is deliberately fun rather than a spinner with a shrug: a launch takes
// a few honest seconds (the skill file is read, the session resumed, the
// first payload composed) and a dead-quiet wait is when people wonder
// whether the click worked. Planny flies, the quips rotate, and after a
// while the hint points at the terminal, which narrates the same hand-off.
export function renderLaunching(main) {
  const l = page.local.launching || {};
  // A local skill's name may match a built-in's; its pose is the generic one.
  const pane = posePane(main, "launching", l.local ? "local-skill" : l.skill && skillByName(l.skill)?.workflow);

  const stale = staleLaunchFeedback(l.title, agentAdrift(), page.inApp, agentClosed(), !page.pendingResult);
  pane.appendChild(el("p", "card-kicker", stale ? stale.kicker : "On it"));
  pane.appendChild(el("h2", "launch-title", stale ? stale.title : `Waking up ${l.title || "the next skill"}`));
  pane.appendChild(el("p", "launch-quip", stale ? stale.quip : LAUNCH_QUIPS[0]));
  pane.appendChild(
    el(
      "p",
      "launch-hint",
      stale ? stale.hint : "This page turns into its home the moment it answers. No need to touch anything."
    )
  );
  // Under the app a saved pick no agent collects gets a button that types
  // continue in the terminal; the ticker shows and hides it with the hint.
  if (page.inApp) {
    const row = el("div", "launch-reconnect");
    row.hidden = !stale;
    row.appendChild(agentClosed() ? newSessionButton("btn primary") : continueButton("Reconnect to agent", "btn primary"));
    pane.appendChild(row);
  }
  startLaunchTicker();
}

/* The starting screen: a session is open but the agent has not put anything
   on it yet. It is what the person looks at while the skill reads the
   project, finds its files and composes the first questions, so it gets the
   same flight as a launch rather than a bare spinner, and says which skill
   is on its way. */
const START_QUIPS = [
  "Reading the project…",
  "Checking what is already written down…",
  "Lining up the first questions…",
  "Polishing the star…",
  "Laying out the good pens…",
  "Consulting the map…",
  "Skimming the table of contents…",
  "Following the paper trail…",
  "Reading the footnotes first…",
  "Taking attendance of the files…",
  "Decoding the ancient scrolls…",
  "Listening for plot holes…",
  "Sharpening the highlighters…",
  "Counting the moving parts…",
  "Making friends with the codebase…",
  "Checking under the hood…",
  "Peeking behind the curtain…",
  "Dusting the shelves…",
  "Cross-referencing the references…",
  "Interviewing the git history…",
  "Warming up the magnifying glass…",
  "Lacing up the walking boots…",
  "Consulting the elder scrolls…",
  "Unrolling the blueprints…",
  "Sniffing out the good bits…",
  "Asking the comments what they meant…",
];

function startingElapsed() {
  const since = page.S && page.S.agent ? Date.parse(page.S.agent.since) : NaN;
  return Number.isFinite(since) ? Date.now() - since : 0;
}

// A start that nothing is behind any more: no quips, no promise to fill in by
// itself. The status line beside Planny says the same (core.js renderStatus).
function renderStartingStuck(main) {
  const title = workflowTitle(page.S.workflow);
  // A local skill's card carries the skill's own name, which this page never heard.
  const card = isGeneric(page.S.workflow) ? "it" : title;
  const closed = agentClosed();
  const pane = posePane(main, "launching start-stuck", page.S.workflow);
  pane.appendChild(el("p", "card-kicker", page.gone ? "Not connected" : closed ? "The agent has closed" : "Taking longer than usual"));
  pane.appendChild(el("h2", "launch-title", `${title} has not started`));
  pane.appendChild(
    el(
      "p",
      "launch-hint",
      page.gone
        ? "This page cannot reach Plan2Code, so nothing new can appear here."
        : closed
          ? `The agent ended before it put anything here. Start a new session, then pick ${card} again.`
          : "The agent has not checked in. Look at its terminal: it may be waiting on a sign-in, a trust question or a permission approval, or it may have stopped."
    )
  );
  if (page.gone || !(closed || page.inApp)) return;
  const row = el("div", "launch-reconnect");
  row.appendChild(closed ? newSessionButton("btn primary") : continueButton("Reconnect to agent", "btn primary"));
  pane.appendChild(row);
}

function renderStarting(main) {
  if (!loopDriving() && (page.gone || agentAdrift())) return renderStartingStuck(main);
  const elapsed = startingElapsed();
  const pane = posePane(main, "launching starting", page.S.workflow);
  pane.appendChild(el("p", "card-kicker", "Starting up"));
  const looping = loopDriving();
  pane.appendChild(el("h2", "launch-title", looping ? "The loop is starting this phase" : `Starting ${workflowTitle(page.S.workflow)}`));
  pane.appendChild(el("p", "launch-quip", START_QUIPS[Math.floor(elapsed / 2600) % START_QUIPS.length]));
  pane.appendChild(el("p", "launch-hint", startingHint(elapsed)));
  // A loop runs with permission checks off, so no approval will come.
  if (!looping) pane.appendChild(approvalTip());
  startLaunchTicker();
}

// The quips rotate on their own clock rather than on render: state frames
// arrive whenever the agent posts, and a waiting screen pinned to them
// would sit on one line for most of the wait. The interval looks the
// elements up fresh each tick, so it survives the screen being rebuilt,
// and it stops itself when neither screen is up any more.
function startLaunchTicker() {
  if (!launchTicker) {
    launchTicker = setInterval(() => {
      const kicker = document.querySelector(".launching .card-kicker");
      const title = document.querySelector(".launch-title");
      const q = document.querySelector(".launch-quip");
      const hint = document.querySelector(".launch-hint");
      const cur = page.local.launching;
      const starting = !cur && document.querySelector(".launching.starting");
      if ((!cur && !starting) || !q) {
        clearInterval(launchTicker);
        launchTicker = null;
        return;
      }
      if (starting) {
        const elapsed = startingElapsed();
        q.textContent = START_QUIPS[Math.floor(elapsed / 2600) % START_QUIPS.length];
        if (hint) hint.textContent = startingHint(elapsed);
        return;
      }
      const elapsed = Date.now() - cur.at;
      const stale = staleLaunchFeedback(cur.title, agentAdrift(), page.inApp, agentClosed(), !page.pendingResult);
      const reconnect = document.querySelector(".launch-reconnect");
      if (reconnect) reconnect.hidden = !stale;
      if (kicker) kicker.textContent = stale ? stale.kicker : "On it";
      if (title) title.textContent = stale ? stale.title : `Waking up ${cur.title || "the next skill"}`;
      q.textContent = stale ? stale.quip : LAUNCH_QUIPS[Math.floor(elapsed / 2600) % LAUNCH_QUIPS.length];
      if (hint) {
        hint.textContent = stale
          ? stale.hint
          : elapsed > 90000
            ? "Still getting ready. Your terminal has the play-by-play if you want to watch it there."
            : "This page turns into its home the moment it answers. No need to touch anything.";
      }
    }, 900);
  }
}

// A phase that has reported is not starting: the app is checking the report,
// running the quick check and committing, which can take minutes.
function renderLoopChecking(main) {
  const pane = posePane(main, "waiting-pane", page.S.workflow);
  pane.appendChild(el("h2", null, "The loop is checking this phase"));
  pane.appendChild(el("p", null, "The agent has reported. The app is checking that against the spec before it moves on, so you don't need to do anything."));
}

export function renderWaiting(main) {
  const doing = doingNow();
  if (!doing && loopDriving() && page.S.loopOutcome) return renderLoopChecking(main);
  // Nothing asked and nothing said yet: the session is still starting.
  if (!doing) return renderStarting(main);
  // The same Planny the session started with, still at it: the spinner that
  // stood here said less about what was going on than he does.
  const pane = posePane(main, "waiting-pane", page.S.workflow);
  // A build with nothing to ask yet. Say what is happening and where to
  // watch it, instead of promising questions that may not come for a while.
  const title = el("h2", null, (page.S.headline && page.S.headline.stage) || "Working on it");
  // Once the agent stops answering nothing is turning, so neither is the ring
  // (the adrift watcher redraws this pane on the flip).
  if (!agentAdrift() && !page.gone) {
    const spin = el("span", "spinner tiny waiting-spin");
    spin.setAttribute("aria-hidden", "true");
    title.prepend(spin);
  }
  pane.appendChild(title);
  if (agentClosed()) {
    pane.appendChild(el("p", null, `The agent has closed. The last thing it said it was doing: ${doing}`));
    return;
  }
  pane.appendChild(el("p", null, doing));
  const ask = loopDriving()
    ? "The loop is running this phase by itself, so you don't need to do anything. If it needs you, the question appears here."
    : "If Plan2Code needs you, the question appears here on its own.";
  if (!docs().length) {
    pane.appendChild(el("p", null, ask));
    return;
  }
  // "Task" and the tab's own name both open that tab, so the pointer is one
  // click from what it points at. A build posts `phasefile` ("phase-N.md"):
  // the whole phase file, task list included. An older agent may still post
  // a separate `phase` or `tasks` list, and a quick task ticks the steps of
  // its `plan` in place. A skill with no task list (Document, Plan) has
  // nothing live to follow, so it gets no pointer at all.
  const list =
    docs().find((d) => d.id === "phasefile") ||
    docs().find((d) => d.id === "phase") ||
    docs().find((d) => d.id === "tasks") ||
    (page.S.workflow === "quick-task" && docs().find((d) => d.id === "plan")) ||
    docs().find((d) => /\btasks\b/i.test(d.title || ""));
  if (!list) {
    pane.appendChild(el("p", null, "The tabs above fill in as it goes. " + ask));
    return;
  }
  const jump = (word) => {
    const b = el("button", "waiting-jump", word);
    b.type = "button";
    b.addEventListener("click", () => {
      page.view = "doc:" + list.id;
      redraw();
    });
    return b;
  };
  const p = el("p");
  p.append(
    "The tabs above fill in as it goes. You can follow along with live ",
    jump("Task"),
    " updates in the ",
    jump(list.title || "Phase tasks"),
    " tab. " + ask
  );
  pane.appendChild(p);
}

// The stars for Planny's flight, made at start-up and again when the theme
// changes. Each gets its place and pace as custom properties set through the
// CSSOM (art.js skyStars()): the CSP forbids style attributes in markup, and
// the stylesheet cannot roll dice. `sky` is the theme's sky description from
// the page's boot `theme` field ({ shapes, calm }): each star takes a shape
// class s1 to s3 in turn, and a calm sky's cycle runs 8 seconds or more.
// Without one, the theme in use as last described. Unless the theme keeps its
// sky up when idle, they sit still, invisible, until the dock is `is-flying`.
export function fillSky(sky) {
  $("dock-sky").replaceChildren(...skyStars({ count: 34, hotEvery: 7, dur: [4, 12], y: [3, 97], size: [1, 2.2] }, sky));
}
