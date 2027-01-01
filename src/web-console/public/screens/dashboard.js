// Plan2Code Web Console - the dashboard: cards, the spec picker, handoff chips, delete, and the first-open wake-up; defines only.

import {
  agentClosed,
  selHandoff,
  scan,
  selSpec,
  agentWorking,
  specList,
  handoffList,
  loadOverview,
  finish,
  loopDriving,
  learningBusyNow,
  LEARNING_BUSY_MS,
  learningBusyLimit,
  lessonsWorking,
  LESSONS_WORKING,
  pressMark,
} from "../selectors.js";
import { AGENT_CLOSED_WHY, whenTitle, whenWords } from "../labels.js";
import { hooks, page, redraw, saveNow } from "../state.js";
import { postJson } from "../net.js";
import { el, approvalTip, mdInto, releasesLink, copyButton, lightDismiss, icon, SVG_NS } from "../render.js";
import { needsRoleNudge, ROLE_NOT_SET } from "../starters.js";
import { looks, saveLooks } from "../looks.js";
import { RED_BANNER, RED_BANNER_IN_APP } from "../meter.js";
import { steadyColumns } from "../card-rows.js";
import { newSessionButton } from "../continue-button.js";
import {
  dashNoteKind,
  defaultSpec,
  onInitialPick,
  cardPresentation,
  CATALOG_GROUPS,
  SKILL_CATALOG,
  catalogEntry,
  loopFor,
  loopBoxState,
  launchVariant,
  SPEC_STATE_LABELS,
  chipDetail,
  isDeletableSpecDir,
  handoffAge,
  handoffCopyText,
  pickupAction,
  pickupReply,
  launchTarget,
  cardAvailability,
  launchReply,
  LOCAL_GROUP,
  localSkillCards,
  localLaunchReply,
  deleteSummary,
  deleteHandoffAction,
  deleteHandoffReply,
  deleteAction,
  deleteReply,
  learningAction,
  learningReply,
  learningBannerText,
  learningNearCapText,
  noteSwitchShows,
  noteTabEmpty,
  defaultNoteTicks,
  toggleNoteTick,
  formatBytes,
  NOTE_LONG_BYTES,
  MAX_ATTACHMENTS,
} from "../answers.js";
import { stateFor } from "../spec-states.js";
import { sound, soundOn, fadeSound, dropSounds } from "../sound.js";
import { playWake } from "../boot.js";
import { skyStars } from "../art.js";

const $ = (id) => document.getElementById(id);

// The dashboard's first-open wake-up itself is page.wake (state.js). Once per
// page, whatever storage allows: a re-render mid-run must never start a
// second one.
let wakeTried = false;

// True when a wake-up is waiting on the first click: the page load's opening
// chime then gives way to the boot-up sound, played as he powers on.
export let wakeHoldsChime = false;

// His snore while he sleeps (an Audio on loop), or null. Usually silent until
// the waking click, since browsers refuse sound before one.
let snore = null;

// The role is asked once; closing Preferences without one, or Not now, counts
// as asked and ends the line (Help says so).
function roleAsked() {
  if (looks.role === undefined) {
    looks.role = ROLE_NOT_SET;
    saveLooks();
    redraw();
  }
}

// After the first launch: one quiet line for the two optional extras, a role
// (starter templates ordered for you) and Learning. Until then both are held,
// so the first dashboard offers a card and nothing else.
function extrasLine() {
  const line = el("p", "dash-extras");
  // Learning is only on offer while it is Not set up; the role is always there
  // (the line shows only while the role is unasked).
  const learning = scan() && scan().learning;
  const withLearning = Boolean(learning && learning.state === "not-set-up");
  line.appendChild(document.createTextNode(withLearning ? "Two optional extras: " : "One optional extra: "));
  const role = el("button", "dash-extras-link", "set your role");
  role.type = "button";
  role.addEventListener("click", () => {
    $("looks-modal").addEventListener("close", roleAsked, { once: true });
    hooks.openPrefs("appearance");
  });
  line.appendChild(role);
  if (withLearning) {
    line.appendChild(document.createTextNode(", "));
    const learn = el("button", "dash-extras-link", "switch on Learning");
    learn.type = "button";
    learn.addEventListener("click", () => {
      const row = $("main").querySelector(".learn-row");
      if (!row) return;
      row.scrollIntoView({ block: "center" });
      const go = row.querySelector("button");
      if (go) go.focus();
    });
    line.appendChild(learn);
  }
  line.appendChild(document.createTextNode("."));
  const notNow = el("button", "btn xs soft", "Not now");
  notNow.type = "button";
  notNow.addEventListener("click", () => {
    looks.role = ROLE_NOT_SET;
    saveLooks();
    redraw();
  });
  line.appendChild(notNow);
  return line;
}

// × on the update banner hides it for this console session only, and only
// for the release it named. Blocked storage means "not dismissed".
function updateDismissKey() {
  try {
    return "p2c-update-dismissed:" + page.S.sid;
  } catch {
    return "p2c-update-dismissed:";
  }
}

function updateDismissed() {
  try {
    return sessionStorage.getItem(updateDismissKey()) === page.updateFrame.latest;
  } catch {
    return false;
  }
}

const UPDATE_COMMAND = "plan2code update";

// For a machine without the plan2code command: the full installer, menu and all.
const UPDATE_FALLBACK_COMMAND = "npx --allow-git=all git+https://github.com/jparkerweb/plan2code.git#release";

function openUpdateModal() {
  if (!page.updateFrame) return;
  const versions = $("update-versions");
  versions.replaceChildren(
    document.createTextNode("Version "),
    releasesLink("v" + page.updateFrame.latest),
    document.createTextNode(" is out, you have "),
    el("code", null, page.updateFrame.installed),
    document.createTextNode(".")
  );
  const row = $("update-command");
  const code = el("code", null, UPDATE_COMMAND);
  row.replaceChildren(code, copyButton(UPDATE_COMMAND, "btn sm ghost handoff-copy", code));
  const fallbackRow = $("update-fallback");
  const fallback = el("code", null, UPDATE_FALLBACK_COMMAND);
  fallbackRow.replaceChildren(fallback, copyButton(UPDATE_FALLBACK_COMMAND, "btn sm ghost handoff-copy", fallback));
  // Under the app, the bar's Update and restart does all of it in one click;
  // the command is the fallback, and its terminal panel runs the agent, so
  // it goes in a terminal outside the app.
  $("update-step-run").replaceChildren(
    ...(page.inApp
      ? ["Press ", el("strong", null, "Update and restart"), " in the app's top bar. Or run this in a terminal outside the app (not in its terminal panel, which runs your agent):"]
      : ["Run this in your terminal (not in this page or your agent):"])
  );
  $("update-step-restart").replaceChildren(
    ...(page.inApp
      ? ["Update and restart reopens the app by itself. After the command, close the app and open it again."]
      : ["When it finishes, close this console and start ", el("code", null, "plan2code"), " again."])
  );
  $("update-modal").showModal();
}

export function renderDashboard(main) {
  maybeWake();
  // The menu is up, so the confirm pane was left: its Notebook switch starts
  // off again, with nothing picked, the next time a card is opened.
  note = null;
  // First, so nothing below reads a pick whose handoff has left the scan, and
  // a delete the agent's rescan has finished stops holding the buttons.
  selHandoff();
  settleDeleting();
  const menu = (page.S && page.S.menu) || {};
  const wrap = el("div", "dash");
  const firstRun = looks.skillLaunched !== true;
  // Advice only: words, never a button, and nothing is blocked.
  if (page.meterFrame && page.meterFrame.level === "red") {
    const warn = el("div", "callout is-warn dash-nudge meter-banner", page.inApp ? RED_BANNER_IN_APP : RED_BANNER);
    warn.setAttribute("role", "status");
    wrap.appendChild(warn);
  }
  // Built here only, so no other workflow's page ever shows it. It shows under
  // the app too, beside the app bar's own "Update available": the app cannot
  // replace itself, so a new release is the same terminal command either way
  // (the bar's one-click Update skills only levels skills to the app's own
  // version), and the modal words its steps for the app.
  if (page.updateFrame && !updateDismissed()) {
    const notice = el("div", "callout is-info dash-nudge update-banner");
    notice.setAttribute("role", "status");
    const open = el("button", "update-banner-open", "Update available · v" + page.updateFrame.latest);
    open.type = "button";
    open.addEventListener("click", openUpdateModal);
    const dismiss = el("button", "update-banner-dismiss");
    dismiss.appendChild(icon("close"));
    dismiss.type = "button";
    dismiss.setAttribute("aria-label", "Dismiss until next time");
    dismiss.addEventListener("click", () => {
      try {
        sessionStorage.setItem(updateDismissKey(), page.updateFrame.latest);
      } catch {}
      redraw();
    });
    notice.append(open, dismiss);
    wrap.appendChild(notice);
  }
  // Lessons waiting for review: last of the banners, so it sits nearest the
  // title (the others are more urgent). Hidden while paused or off.
  const learnBanner = learningBanner(scan());
  if (learnBanner) wrap.appendChild(learnBanner);
  if (!firstRun && needsRoleNudge(looks)) wrap.appendChild(extrasLine());
  wrap.appendChild(el("p", "card-kicker", "Plan2Code"));
  wrap.appendChild(el("h2", "dash-title", "What are we doing today?"));
  // The agent's note reads the spec the picker opened on (the same "initial"
  // test cardPresentation uses): another pick, or Start from scratch, gets
  // the neutral line rather than context about a spec no longer shown.
  const first = defaultSpec(scan() && scan().specs);
  const picked = selSpec();
  const noteKind = dashNoteKind({ menu, hasMenu: Boolean(page.S.menu), onInitial: onInitialPick(first, picked), working: agentWorking() });
  if (noteKind === "agent") {
    wrap.appendChild(el("p", "dash-note", menu.note));
  } else if (noteKind === "looking") {
    // The cards work from the first paint; the agent's read of the
    // project arrives a moment later, and this says so meanwhile.
    const note = el("p", "dash-note");
    note.appendChild(document.createTextNode("Pick what to do next. "));
    const working = el("span", "dash-working");
    working.appendChild(el("span", "spinner tiny"));
    working.appendChild(
      el(
        "span",
        null,
        "Plan2Code is still looking over the project and will flag where it would start when it is done."
      )
    );
    note.appendChild(working);
    wrap.appendChild(note);
  } else {
    wrap.appendChild(
      el("p", "dash-note", "Pick what to do next. It starts right here, and this page becomes its home.")
    );
  }

  const specs = specList();
  if (specs.length || handoffList().length) wrap.appendChild(renderSpecPicker(specs));
  const handoff = selHandoff();
  if (handoff) {
    // A handoff is picked up, not launched: its skill and spec come from its
    // own record, so the skill cards and their toggle have nothing to say.
    if (!page.local.launching && !page.launchScoping && page.scopeMine !== "") hooks.syncWorkspaceScope();
    wrap.appendChild(renderHandoffPreview(handoff));
    main.appendChild(wrap);
    queueMicrotask(hooks.maybeWelcome);
    return;
  }
  wrap.appendChild(hideUnavailableToggle());
  // Learning while it needs the person (not set up, off, paused): under the
  // picker. Never while a handoff preview shows (returned above).
  const learnTop = hooks.renderLearningRow(scan(), "top");
  if (learnTop) wrap.appendChild(learnTop);
  // Only when this tab's own pick moved: another tab changing the scope
  // sends a frame here too, and re-asserting this tab's pick on every render
  // had two dashboards trade the workspace back and forth without end.
  const wantScope = (selSpec() && selSpec().dir) || "";
  if (!page.local.launching && !page.launchScoping && wantScope !== page.scopeMine) hooks.syncWorkspaceScope();

  // "Unavailable" is the scan's verdict for the selected spec, not the
  // momentary graying while a launch is in flight or the server is away, so
  // cards never blink out of the menu mid-handoff.
  const hide = looks.hideUnavailable;
  const sel = selSpec();
  const available = (e) => cardPresentation(e, scan(), sel, menu).on;
  let shown = 0;
  for (const g of CATALOG_GROUPS) {
    const entries = SKILL_CATALOG.filter((e) => e.group === g.id && (!hide || available(e)));
    if (!entries.length) continue;
    shown += entries.length;
    const section = el("section", "dash-group");
    section.appendChild(el("h3", "dash-group-title", g.title));
    const grid = el("div", "dash-grid");
    for (const e of entries) grid.appendChild(dashCard(e, menu));
    section.appendChild(grid);
    wrap.appendChild(section);
  }
  // The repository's own skills, last, after the built-in groups: always
  // available, since the scan that lists them is their availability.
  const locals = localSkillCards(scan());
  if (locals.length) {
    shown += locals.length;
    const section = el("section", "dash-group");
    section.appendChild(el("h3", "dash-group-title", LOCAL_GROUP.title));
    section.appendChild(el("p", "dash-local-note", "Skills this repository keeps in .claude/skills and .agents/skills."));
    const grid = el("div", "dash-grid");
    for (const e of locals) grid.appendChild(localCard(e));
    section.appendChild(grid);
    wrap.appendChild(section);
  }
  if (!shown) {
    wrap.appendChild(
      el("p", "empty", "Nothing fits this pick right now. Turn off the toggle above to see every skill.")
    );
  }
  // Learning while on: after the last card group, before the approval tip.
  const learnBottom = hooks.renderLearningRow(scan(), "bottom");
  if (learnBottom) wrap.appendChild(learnBottom);
  wrap.appendChild(approvalTip());
  // Mid wake-up: the groups wait hidden until the glide lets them rise in,
  // and the note shows only as far as it has been typed. Once the entrance
  // has played, a re-render draws the menu plainly, never replaying it.
  if (page.wake && !page.wake.entered) wrap.classList.add("waking", ...(page.wake.cards ? ["is-in"] : []));
  if (page.wake && page.wake.typed != null) {
    const note = wrap.querySelector(".dash-note");
    if (note) revealNote(note, page.wake.typed);
  }
  main.appendChild(wrap);
  fitCardRows(wrap);
  watchCardRows(wrap);
  // Deferred: this runs inside render(), and the dialog is not part of it.
  queueMicrotask(hooks.maybeWelcome);
}

// Each group's cards share one width, in as many columns as leave no card
// alone on a row (card-rows.js). Measured from the grid's own width, so the
// Card width setting and the window both count; only a change is written.
function fitCardRows(root) {
  for (const grid of root.querySelectorAll(".dash-grid")) {
    const { cols } = steadyColumns(grid.children.length, grid.clientWidth);
    if (grid.style.getPropertyValue("--dash-cols") !== String(cols)) grid.style.setProperty("--dash-cols", String(cols));
  }
}

// One watcher, on the menu drawn last: a resize refits its groups. Fitting
// changes the menu's height, which usually refits to the same columns. It can
// feed itself only when that height change adds or removes the main column's
// scrollbar and the grid's width sits within a scrollbar's width of a column
// break; then the count may swap back and forth.
const rowsObserver = typeof ResizeObserver === "function" ? new ResizeObserver((entries) => entries.forEach((e) => fitCardRows(e.target))) : null;
function watchCardRows(wrap) {
  if (!rowsObserver) return;
  rowsObserver.disconnect();
  rowsObserver.observe(wrap);
}

const WAKE_TYPE_DELAY_MS = 350;

const WAKE_TYPE_EVERY_MS = 14;

const WAKE_ENTRANCE_MS = 900;

// One snore, for a nudge with no sound to time it (sounds off, or refused).
const SNORE_MS = 2600;

// The longest a nudge waits on the snore ending: a hidden tab may never say.
const SNORE_MAX_MS = 6000;

const BOOTUP_FADE_MS = 500;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Only a newly opened dashboard carries `wake` (console.mjs deletes it on
// every resume), and only the first page load in this tab plays it.
function maybeWake() {
  if (wakeTried || page.S.wake !== true || finish()) return;
  wakeTried = true;
  if (looks.skipIntro === true) return;
  const key = "p2c-console:woke:" + page.S.sid;
  try {
    if (sessionStorage.getItem(key)) return;
    sessionStorage.setItem(key, "1");
  } catch {
    // Blocked storage only costs the reload guard.
  }
  const stage = $("wake");
  const pilot = $("planny").closest(".pilot");
  page.wake = { cards: false, entered: false, typed: 0, timers: [], abort: new AbortController() };
  wakeHoldsChime = !matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (wakeHoldsChime && soundOn("snore")) {
    snore = new Audio("sleeping.mp3");
    snore.loop = true;
    snore.play().catch(() => {});
  }
  pilot.classList.add("is-waking");
  // No Skip button until the Welcome has been seen, so a new person watches the
  // intro once before being offered a way past it. Escape still skips.
  stage.querySelector(".wake-skip").hidden = looks.welcomeSeen !== true;
  playWake({
    stage,
    bot: stage.querySelector(".wake-bot"),
    skipEl: stage.querySelector(".wake-skip"),
    target: $("planny"),
    stir: stirWake,
    onStart: () => sound("bootup"),
    onGlide: wakeGlide,
    onSkip: skipWakeSounds,
    signal: page.wake.abort.signal,
  }).then(({ skipped }) => {
    stopSnore();
    fadeSound("bootup", BOOTUP_FADE_MS);
    pilot.classList.remove("is-waking");
    // An abort or reduced motion jumps straight to the finished
    // dashboard. A run that reached its end leaves the note typing on.
    if (skipped || (page.wake && !page.wake.cards)) finishWake();
  });
}

// The nudge: one whole snore from the top, however far the loop had got (or
// the first one heard, since the loop is usually refused until this click).
// Called inside the click, so the browser lets it play. Settles when it ends,
// and never rejects: a refused or silent snore just takes one snore's time.
function stirWake() {
  if (!snore) return delay(SNORE_MS);
  const heard = new Promise((resolve) => snore.addEventListener("ended", resolve, { once: true }));
  snore.loop = false;
  snore.currentTime = 0;
  return snore.play().then(
    () => Promise.race([heard, delay(SNORE_MAX_MS)]),
    () => delay(SNORE_MS)
  );
}

function stopSnore() {
  if (!snore) return;
  snore.pause();
  snore = null;
}

// The Skip button: silence anything the intro already queued or started. The
// promise's .then does the snore and the bootup fade; this only clears cues
// still waiting to play.
function skipWakeSounds() {
  dropSounds();
}

// The glide: the menu rises in and the note starts typing. On a skip the run
// is already ending and its promise settles everything, so nothing here.
function wakeGlide({ instant }) {
  if (!page.wake) return;
  page.wake.cards = true;
  if (instant) return;
  page.wake.timers.push(
    setTimeout(() => {
      page.wake.entered = true;
      settleWake();
    }, WAKE_ENTRANCE_MS),
    setTimeout(typeNote, WAKE_TYPE_DELAY_MS)
  );
  redraw();
}

// One more character of the note on the live element. Whatever the note says
// right now is what gets typed, so a `menu` note that lands mid-way simply
// carries on from the same count.
function typeNote() {
  if (!page.wake || page.wake.typed == null) return;
  page.wake.typed += 1;
  const note = $("main").querySelector(":scope > .dash .dash-note");
  if (!note || page.wake.typed >= revealNote(note, page.wake.typed)) {
    page.wake.typed = null;
    if (note) revealNote(note, Infinity);
    return settleWake();
  }
  page.wake.timers.push(setTimeout(typeNote, WAKE_TYPE_EVERY_MS));
}

// Done once the entrance has played and the note is all there. Nothing to
// redraw: what is on screen already is the finished dashboard.
function settleWake() {
  if (page.wake && page.wake.entered && page.wake.typed == null) {
    page.wake = null;
    hooks.maybeWelcome();
  }
}

function finishWake() {
  if (!page.wake) return;
  for (const t of page.wake.timers) clearTimeout(t);
  page.wake = null;
  redraw();
}

// Shows the first `count` characters of a note's text, across its text nodes,
// and returns how many there are in all. The full text is kept per node the
// first time it is cut, so later calls can grow it back. An element the
// typing has not reached yet (the "still looking" pill and its spinner) is
// kept out of sight, rather than showing as an empty box.
const noteFullText = new WeakMap();

function revealNote(note, count) {
  const walker = document.createTreeWalker(note, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  let total = 0;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeType === Node.ELEMENT_NODE) {
      n.classList.toggle("is-untyped", total >= count);
      continue;
    }
    if (!noteFullText.has(n)) noteFullText.set(n, n.data);
    const full = noteFullText.get(n);
    n.data = full.slice(0, Math.max(0, count - total));
    total += full.length;
  }
  return total;
}

// A page-wide preference, so it rides in `looks` (looks.json) and follows the
// person to every session and port rather than resetting per dashboard.
function hideUnavailableToggle() {
  const label = el("label", "dash-toggle");
  const box = el("input");
  box.type = "checkbox";
  // The id is what lets withFocus hand focus back after the rebuild.
  box.id = "dash-hide-unavailable";
  box.setAttribute("role", "switch");
  box.checked = looks.hideUnavailable;
  box.addEventListener("change", () => {
    looks.hideUnavailable = box.checked;
    saveLooks();
    redraw();
  });
  label.appendChild(box);
  label.appendChild(el("span", "dash-toggle-track"));
  label.appendChild(el("span", "dash-toggle-text", "Hide unavailable skills"));
  return label;
}

/* The spec picker: every spec the server found under specs/, plus "start
   from scratch". The selection decides which cards below are lit, and rides
   along on the launch of any card that takes a spec. Picking is page-local —
   no send — so it costs nothing to change your mind. */
function renderSpecPicker(specs) {
  const sel = selSpec();
  // Read once: every spec's delete locks while the Learning banner works.
  const locked = lessonsWorking();
  const handoffs = handoffList();
  const pickedHandoff = selHandoff();
  const box = el("section", "spec-pick");
  box.appendChild(
    el("h3", "dash-group-title", handoffs.length ? "Pick up a spec or a handoff, or start fresh" : "Pick up a spec, or start fresh")
  );
  const row = el("div", "spec-row");

  const scratchOn = !sel && !pickedHandoff;
  const scratch = el("button", "spec-chip" + (scratchOn ? " is-sel" : ""));
  scratch.type = "button";
  scratch.setAttribute("aria-current", String(scratchOn));
  scratch.appendChild(el("span", "spec-chip-name", "Start from scratch"));
  scratch.appendChild(el("span", "spec-chip-state", "a new idea"));
  scratch.addEventListener("click", () => {
    page.dashLoop = false;
    page.local.specSel = null;
    saveNow();
    redraw();
    loadOverview();
  });
  row.appendChild(scratch);

  for (const spec of specs) {
    const on = sel && sel.dir === spec.dir;
    // A finished spec (a fixed bug) is hidden while unavailable workflows
    // are, dimmed otherwise. A pick already on it stays visible, so it is
    // never lost.
    const fixed = Boolean(stateFor(spec.state)?.finished);
    if (fixed && looks.hideUnavailable && !on) continue;
    const deleting = Boolean(page.local.deleting && page.local.deleting.dir === spec.dir);
    const wrap = el("div", "spec-chip-wrap" + (deleting ? " is-deleting" : "") + (fixed ? " is-fixed" : ""));
    const b = el("button", "spec-chip" + (on ? " is-sel" : ""));
    b.type = "button";
    b.setAttribute("aria-current", String(Boolean(on)));
    b.appendChild(el("span", "spec-chip-name", spec.name));
    b.appendChild(el("span", "spec-chip-state", deleting ? "Deleting…" : SPEC_STATE_LABELS[spec.state] || spec.state));
    const detail = chipDetail(spec);
    if (detail) b.appendChild(el("span", "spec-chip-detail", detail));
    b.addEventListener("click", () => {
      page.dashLoop = false;
      page.local.specSel = spec.dir;
      saveNow();
      redraw();
      loadOverview();
    });
    wrap.appendChild(b);
    if (isDeletableSpecDir(spec.dir)) {
      // A fixed bug is done with, so its Delete is a visible button rather
      // than the hover ✕ every other spec has.
      const del = fixed ? el("button", "spec-chip-del-label", "Delete") : el("button", "spec-chip-del");
      if (!fixed) del.appendChild(icon("close"));
      del.type = "button";
      del.title = agentClosed() ? AGENT_CLOSED_WHY : `Delete ${spec.dir}/`;
      del.setAttribute("aria-label", `Delete the spec ${spec.name}`);
      del.disabled = deleting || Boolean(page.local.deleting) || page.gone || agentClosed() || page.pendingResult || Boolean(page.local.launching) || locked;
      if (locked) del.title = LESSONS_WORKING;
      del.addEventListener("click", () => openDeleteConfirm(spec));
      wrap.appendChild(del);
    }
    row.appendChild(wrap);
  }
  // Handoffs follow the specs: dashed chips, the state word is "Handoff".
  for (const h of handoffs) {
    const on = Boolean(pickedHandoff && pickedHandoff.id === h.id);
    const deleting = Boolean(page.local.deleting && page.local.deleting.dir === "handoff:" + h.id);
    const b = el("button", "spec-chip is-handoff" + (on ? " is-sel" : "") + (deleting ? " is-deleting" : ""));
    b.type = "button";
    b.setAttribute("aria-current", String(on));
    b.appendChild(el("span", "spec-chip-name", h.title || "Handoff"));
    b.appendChild(el("span", "spec-chip-state", deleting ? "Deleting…" : "Handoff"));
    b.appendChild(el("span", "spec-chip-detail", handoffAge(h.written)));
    b.addEventListener("click", () => {
      if (!on) page.dashLoop = false;
      page.local.specSel = "handoff:" + h.id;
      saveNow();
      redraw();
    });
    row.appendChild(b);
  }
  box.appendChild(row);
  return box;
}

// A delete in flight ends when the agent's rescan lands (a new scan), gone
// or refused: either way the picker is the truth again.
function settleDeleting() {
  const sc = scan();
  if (page.local.deleting && sc && sc.at !== page.local.deleting.scanAt) {
    page.local.deleting = null;
    saveNow();
  }
}

// The skill picking a handoff up starts: the one it names, which is not always
// the one that left it. One from the Handoff skill or a local skill goes to
// Quick task (pickupHop in cmd-post-wait.mjs).
function handoffSkill(h) {
  return h.workflow === "handoff" || h.workflow === "local-skill" ? "plan2code-quick-task" : h.skill;
}

// That skill by its card title; Implement + Review has no card of its own.
function handoffStarts(h) {
  const skill = handoffSkill(h);
  const entry = catalogEntry(skill);
  if (!entry) return h.skill;
  return entry.review === skill ? `${entry.title} + Review` : entry.title;
}

// What a picked handoff shows: the step it starts and its Next task, the Review
// and Loop boxes of a step that has them, and the four things to do with it.
function renderHandoffPreview(h) {
  const box = el("section", "handoff-preview");
  box.appendChild(el("h3", "handoff-preview-title", h.title || "Handoff"));
  const meta = [
    "Written " + (h.written ? whenWords(h.written) || "at an unknown time" : "at an unknown time"),
    h.spec ? "spec " + h.spec.replace(/^specs\//, "") : "no spec",
    "for " + handoffStarts(h),
  ];
  const metaLine = el("p", "handoff-preview-meta", meta.join(" · "));
  if (h.written) metaLine.title = whenTitle(h.written);
  box.appendChild(metaLine);
  if (h.next) {
    box.appendChild(el("p", "handoff-preview-label", "Next task"));
    box.appendChild(el("p", "handoff-preview-next", h.next));
  }
  const working = lessonsWorking();
  const busy = Boolean(page.local.launching || page.local.deleting) || page.gone || page.pendingResult || working;
  // A closed agent cannot pick the handoff up, but the app starts a loop with
  // no agent at all, so the Loop box and its Set up stay usable.
  const closed = agentClosed();
  const actions = el("div", "handoff-preview-actions");
  const go = el("button", "btn primary", "Pick it up here");
  go.type = "button";
  go.disabled = busy || closed;
  if (working) go.title = LESSONS_WORKING;
  else if (closed) go.title = AGENT_CLOSED_WHY;
  const skill = handoffSkill(h);
  const entry = catalogEntry(skill);
  if (entry && (entry.review || entry.loop)) {
    const options = el("div", "handoff-preview-options");
    const held = page.handoffReview && page.handoffReview.id === h.id ? page.handoffReview.on : null;
    const spec = specList().find((s) => s.dir === h.spec) || null;
    const boxes = launchBoxes(options, entry, spec, {
      reviewOn: held === null ? skill === entry.review : held,
      setReview: (on) => (page.handoffReview = { id: h.id, on }),
      changed: () => show(),
      busy,
    });
    const note = el("p", "handoff-loop-note", "The loop works from the spec and the code, and does not read this handoff's notes. The handoff counts as picked up once the loop starts.");
    // Only the Review Loop can start without its spec (a branch needs none), so
    // say that the setup will not be for the one the preview names.
    if (h.spec && !spec) note.prepend(`${h.spec} is gone, so choose what to review on the setup screen. `);
    options.appendChild(note);
    const show = () => {
      note.hidden = !boxes.looping();
      go.textContent = boxes.looping() ? "Set up " + boxes.loopName : "Pick it up here";
      go.disabled = busy || (closed && !boxes.looping());
      go.title = working ? LESSONS_WORKING : closed && !boxes.looping() ? AGENT_CLOSED_WHY : "";
    };
    show();
    box.appendChild(options);
    go.addEventListener("click", () => (boxes.looping() ? boxes.setUp(h.id) : pickUpHandoff(h, boxes.reviewed())));
  } else {
    go.addEventListener("click", () => pickUpHandoff(h));
  }
  const read = el("button", "btn", "Read it all");
  read.type = "button";
  read.addEventListener("click", () => readHandoff(h));
  const copyLabel = page.inApp ? "Copy for another session" : "Copy for a new conversation";
  const shown = handoffCopied && handoffCopied.id === h.id && Date.now() < handoffCopied.until ? handoffCopied.word : copyLabel;
  const copy = el("button", "btn", shown);
  copy.type = "button";
  copy.dataset.handoffCopy = h.id;
  copy.addEventListener("click", () => {
    const dir = (scan() && scan().handoffsDir) || "";
    const sep = dir.includes("\\") ? "\\" : "/";
    const file = dir ? dir.replace(/[\\/]+$/, "") + sep + h.id + ".md" : h.id + ".md";
    copyHandoffText(handoffCopyText(file), h.id, copyLabel);
  });
  const del = el("button", "btn danger", "Delete");
  del.type = "button";
  del.disabled = busy || closed;
  if (working) del.title = LESSONS_WORKING;
  else if (closed) del.title = AGENT_CLOSED_WHY;
  del.addEventListener("click", () => openHandoffDelete(h));
  actions.append(go, read, copy, del);
  box.appendChild(actions);
  if (agentClosed()) box.appendChild(closedOffer());
  return box;
}

// The prompt that sends a new conversation to the handoff. A refused
// clipboard gets a plain word on the button instead of a silent nothing.
// A redraw while the clipboard answers rebuilds the button, so the word is
// kept in handoffCopied (which the rebuilt button reads) and put on whichever
// button is on the page when the answer comes.
let handoffCopied = null;
const handoffCopyButton = (id) => document.querySelector(`button[data-handoff-copy="${CSS.escape(id)}"]`);
async function copyHandoffText(text, id, label) {
  let word;
  try {
    await navigator.clipboard.writeText(text);
    word = "Copied";
  } catch {
    word = "Copy was refused";
  }
  const mark = { id, word, until: Date.now() + 1500 };
  handoffCopied = mark;
  const shown = handoffCopyButton(id);
  if (shown) shown.textContent = word;
  setTimeout(() => {
    if (handoffCopied !== mark) return;
    handoffCopied = null;
    const live = handoffCopyButton(id);
    if (live) live.textContent = label;
  }, 1500);
}

// Pick it up here: a hop like a card launch. The page sends only the id; the
// CLI reads the stored skill and spec, marks the handoff used and falls back
// to Quick Task if either is gone. `review` is the preview's Review box, where
// it has one: it picks Implement or Implement + Review.
async function pickUpHandoff(h, review) {
  if (page.gone || agentClosed() || page.pendingResult || page.local.launching || page.launchScoping || finish() || lessonsWorking()) return;
  const own = handoffSkill(h);
  const entry = catalogEntry(own);
  const starts = typeof review === "boolean" && entry ? launchVariant(entry, review) : null;
  page.launchScoping = true;
  await hooks.syncWorkspaceScope(h.spec || "");
  const mark = pressMark();
  try {
    const res = await fetch("submit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actions: [pickupAction(h, review)], reply: pickupReply(h, starts && starts.skill !== own ? starts.title : "") }),
    });
    if (res.status === 409) {
      page.launchScoping = false;
      page.pendingResult = true;
      hooks.banner("Your last pick is still being picked up. One moment.", "info");
      return;
    }
    if (!res.ok) throw new Error(String(res.status));
    sound("startSkill");
    page.local.launching = { skill: starts ? starts.skill : own, title: h.title || "the handoff", at: Date.now(), mark };
    page.launchScoping = false;
    page.pendingResult = true;
    saveNow();
    redraw();
  } catch {
    page.launchScoping = false;
    hooks.banner("That did not go through. Nothing was lost; try again.", "warn");
  }
}

// Read it all: the document, in a dialog, from /handoff?id= (served only for
// an id the dashboard's own scan listed).
async function readHandoff(h) {
  $("handoff-title").textContent = h.title || "Handoff";
  const body = $("handoff-body");
  body.replaceChildren(el("p", "md-p", "Reading…"));
  $("handoff-modal").showModal();
  try {
    const res = await fetch("handoff?id=" + encodeURIComponent(h.id), { cache: "no-store" });
    if (res.status !== 200) throw new Error(String(res.status));
    mdInto(body, await res.text());
  } catch {
    body.replaceChildren(el("p", "md-p", "This handoff could not be read."));
  }
}

function dashCard(entry, menu) {
  const presentation = cardPresentation(entry, scan(), selSpec(), menu);
  // The agent's `recommend` and detail describe the initially selected spec.
  // Other picker choices derive both from the scan, so stale context never
  // follows a person to a different spec or to "start from scratch". A grayed
  // recommendation also yields to the selected spec's actual next step.
  const launching = page.local.launching;
  const going = launching && !launching.local && (launching.skill === entry.skill || launching.skill === entry.review);
  const b = el(
    "button",
    "dash-card" + (presentation.recommended ? " is-suggested" : "") + (going ? " is-going" : "")
  );
  b.type = "button";
  const locked = lessonsWorking();
  b.disabled = Boolean(page.local.launching) || page.gone || page.pendingResult || loopDriving() || locked || !presentation.on;
  if (!presentation.on && presentation.reason) b.title = presentation.reason;
  else if (locked) b.title = LESSONS_WORKING;

  const head = el("span", "dash-card-head");
  head.appendChild(el("span", "pill is-neutral is-caps dash-chip", entry.chip));
  if (presentation.recommended) head.appendChild(el("span", "pill is-accent is-caps suggested", "Suggested"));
  b.appendChild(head);
  b.appendChild(cardTitle(entry));
  b.appendChild(el("span", "dash-card-blurb", entry.blurb));
  // A line only the desktop app shows (a card's `appNote`).
  if (entry.appNote && page.inApp) b.appendChild(el("span", "dash-card-detail", entry.appNote));
  if (presentation.detail) b.appendChild(el("span", "dash-card-detail", presentation.detail));
  if (!presentation.on && presentation.reason) b.appendChild(el("span", "dash-card-off", presentation.reason));

  const foot = el("span", "dash-card-foot");
  foot.appendChild(el("code", "dash-card-cmd", entry.command));
  foot.appendChild(el("span", "dash-card-go", going ? "…" : "→"));
  b.appendChild(foot);

  b.addEventListener("click", () => {
    page.dashPick = entry;
    page.dashLoop = false;
    redraw();
  });
  return b;
}

// A card's title line: its `ci-*` glyph from index.html's sheet, then the
// title as text.
function cardTitle(entry) {
  const title = el("span", "dash-card-title");
  if (entry.icon) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "dash-card-icon");
    svg.setAttribute("aria-hidden", "true");
    const use = document.createElementNS(SVG_NS, "use");
    use.setAttribute("href", "#ci-" + entry.icon);
    svg.appendChild(use);
    title.appendChild(svg);
  }
  title.appendChild(document.createTextNode(entry.title));
  return title;
}

// A local skill's card (localSkillCards): its name, the trimmed description
// (the whole one on hover), and its folder where a built-in card shows its
// command. Every string is the repository's, so all of it goes in as text.
function localCard(entry) {
  const going = Boolean(page.local.launching) && page.local.launching.local === entry.dir;
  const b = el("button", "dash-card" + (going ? " is-going" : ""));
  b.type = "button";
  const locked = lessonsWorking();
  b.disabled = Boolean(page.local.launching) || page.gone || page.pendingResult || loopDriving() || locked;
  if (locked) b.title = LESSONS_WORKING;
  else if (entry.fullBlurb) b.title = entry.fullBlurb;
  b.appendChild(cardTitle(entry));
  b.appendChild(el("span", "dash-card-blurb", entry.blurb));
  const foot = el("span", "dash-card-foot");
  foot.appendChild(el("code", "dash-card-cmd", entry.dir));
  foot.appendChild(el("span", "dash-card-go", going ? "…" : "→"));
  b.appendChild(foot);
  b.addEventListener("click", () => {
    page.dashPick = entry;
    page.dashLoop = false;
    redraw();
  });
  return b;
}

// The Start pane's input box for a local skill: which one has the focus and
// where its caret sits, so a state frame's rebuild of the pane hands both back.
let localFocus = null;

// A local skill's optional starting input as typed, kept in page.local by folder.
function localInput(dir) {
  const inputs = page.local.localInputs;
  return inputs && typeof inputs[dir] === "string" ? inputs[dir] : "";
}

// "Start with a note from your Notebook": the switch a lit card's confirm
// pane offers when noteSwitchShows() says so. The pane is rebuilt on every
// state frame, so what the person did lives here, keyed to the card and the
// picked spec it was done for: `on`, the tabs as read (`null` until then,
// each with its text and pictures once fetched), the picked tab and its
// ticked picture ids. `pick` is the pending pick Phase 2 reads at Start.
let note = null;

const noteKey = (entry) => entry.skill + "|" + ((selSpec() && selSpec().dir) || "");

function noteFor(entry) {
  const key = noteKey(entry);
  if (!note || note.key !== key) note = { key, on: false, tabs: null, failed: false, picked: null, ticked: [] };
  return note;
}

/**
 * The tab the confirm pane has picked for this card, as `{ tab, name, text,
 * images }` with only the ticked pictures, or null when the switch is off or
 * no tab is picked.
 */
export function pendingNotePick(entry) {
  if (!entry || !note || note.key !== noteKey(entry) || !note.on || !note.picked || !note.tabs) return null;
  const tab = note.tabs.find((t) => t.id === note.picked);
  if (!tab || !tab.read) return null;
  return {
    tab: tab.id,
    name: tab.name,
    text: tab.read.text,
    images: tab.read.images.filter((img) => note.ticked.includes(img.id)),
  };
}

// Every tab, then each tab's text and pictures (the list shows an empty tab
// grayed, so each must be read). Read only: GET /notepad never writes.
async function readNoteTabs(state) {
  try {
    const res = await fetch("notepad", { cache: "no-store" });
    if (!res.ok) throw new Error(String(res.status));
    const body = await res.json();
    const tabs = Array.isArray(body.tabs) ? body.tabs : [];
    const read = await Promise.all(
      tabs.map(async (t) => {
        try {
          const r = await fetch("notepad?tab=" + encodeURIComponent(t.id), { cache: "no-store" });
          if (!r.ok) return null;
          const b = await r.json();
          return b && b.tab ? { text: typeof b.tab.text === "string" ? b.tab.text : "", images: Array.isArray(b.tab.images) ? b.tab.images : [] } : null;
        } catch {
          return null;
        }
      }),
    );
    state.tabs = tabs.map((t, i) => ({ id: t.id, name: t.name, sent: t.sent || null, read: read[i] }));
    state.failed = false;
  } catch {
    state.tabs = [];
    state.failed = true;
  }
}

// Read the tabs again (`fresh` shows "Reading…" meanwhile, for a first read).
// The pick survives only while its tab is still there with something in it,
// and its ticks only for pictures still in that tab, so what Start reads is
// never older than the last time the Notebook was closed.
async function refreshNoteTabs(state, fresh = false) {
  if (state.reading) return;
  state.reading = true;
  if (fresh) {
    state.tabs = null;
    redraw();
  }
  await readNoteTabs(state);
  state.reading = false;
  const tab = state.tabs.find((t) => t.id === state.picked);
  if (!tab || !tab.read || noteTabEmpty(tab.read)) {
    state.picked = null;
    state.ticked = [];
  } else {
    const ids = tab.read.images.map((img) => img.id);
    state.ticked = state.ticked.filter((id) => ids.includes(id));
  }
  // A state frame may have rebuilt the pane while the read was out, so the
  // whole page redraws rather than a (perhaps detached) box.
  if (note === state) redraw();
}

// The switch, the tab list and the preview, drawn into `box`; `cmdNote` is the
// command line's `+ note: <tab>` span. Each change redraws only this box, so
// the rest of the pane (and the focus on it) stays put.
function drawNoteBox(entry, box, cmdNote) {
  const state = noteFor(entry);
  const focusKey = document.activeElement && box.contains(document.activeElement) ? document.activeElement.dataset.noteFocus : null;
  const again = () => drawNoteBox(entry, box, cmdNote);
  box.replaceChildren();

  const label = el("label", "confirm-note-switch");
  const toggle = el("input");
  toggle.type = "checkbox";
  toggle.id = "confirm-note-switch";
  toggle.dataset.noteFocus = "switch";
  toggle.checked = state.on;
  toggle.addEventListener("change", () => {
    state.on = toggle.checked;
    again();
    if (state.on && (state.tabs === null || state.failed)) refreshNoteTabs(state, true);
  });
  label.append(toggle, el("span", "confirm-note-switch-text", "Start with a note from your Notebook"));
  // A callout row, so the switch stands out under the card's long text; the
  // hint sits outside the label to keep the checkbox's name short.
  const head = el("div", "callout is-info confirm-note-head" + (state.on ? " is-on" : ""));
  head.appendChild(label);
  if (!state.on) {
    const hint = el("span", "confirm-note-hint", "Hand it a tab you wrote earlier, with its pictures.");
    hint.id = "confirm-note-hint";
    toggle.setAttribute("aria-describedby", hint.id);
    head.appendChild(hint);
  }
  box.appendChild(head);

  const picked = state.on && state.tabs ? state.tabs.find((t) => t.id === state.picked && t.read) : null;
  cmdNote.textContent = picked ? " + note: " + picked.name : "";
  cmdNote.hidden = !picked;
  if (!state.on) return;

  const wrap = el("div", "confirm-note");
  if (state.tabs === null) {
    wrap.appendChild(el("p", "confirm-note-msg", "Reading your Notebook…"));
  } else if (state.failed) {
    wrap.appendChild(el("p", "confirm-note-msg", "Your Notebook could not be read."));
    const retry = el("button", "btn xs soft confirm-note-retry", "Try again");
    retry.type = "button";
    retry.dataset.noteFocus = "retry";
    retry.addEventListener("click", () => refreshNoteTabs(state, true));
    wrap.appendChild(retry);
  } else if (!state.tabs.length) {
    wrap.appendChild(el("p", "confirm-note-msg", "Your Notebook has no tabs yet. Open it from the top bar to write one."));
  } else {
    const list = el("div", "confirm-note-tabs");
    list.setAttribute("role", "group");
    list.setAttribute("aria-label", "Notebook tabs");
    for (const t of state.tabs) {
      const empty = !t.read || noteTabEmpty(t.read);
      const b = el("button", "confirm-note-tab" + (t.id === state.picked ? " is-picked" : ""));
      b.type = "button";
      b.dataset.noteFocus = "tab-" + t.id;
      b.disabled = empty;
      b.setAttribute("aria-pressed", String(t.id === state.picked));
      b.appendChild(el("span", "confirm-note-tab-name", t.name));
      if (t.sent) {
        const badge = el("span", "pill is-accent notepad-sent-badge", "previously sent");
        badge.setAttribute("aria-hidden", "true");
        b.appendChild(badge);
      }
      b.setAttribute("aria-label", t.name + (t.sent ? ", previously sent" : "") + (empty ? ", empty" : ""));
      if (empty) b.title = t.read ? "This tab has no text or pictures." : "This tab could not be read.";
      b.addEventListener("click", () => {
        if (state.picked === t.id) return;
        state.picked = t.id;
        state.ticked = defaultNoteTicks(t.read.images);
        again();
      });
      list.appendChild(b);
    }
    wrap.appendChild(list);
    wrap.appendChild(notePreview(picked, state, again));
  }
  box.appendChild(wrap);
  if (focusKey) {
    const back = box.querySelector(`[data-note-focus="${focusKey}"]`);
    if (back && !back.disabled) back.focus();
  }
}

// The picked tab in full: a "Long tab" note over NOTE_LONG_BYTES, its text as
// Markdown, and its pictures, each with a tick (at most MAX_ATTACHMENTS).
function notePreview(picked, state, again) {
  const pane = el("div", "confirm-note-preview");
  pane.setAttribute("role", "region");
  pane.setAttribute("aria-label", "Preview of the picked tab");
  if (!picked) {
    pane.appendChild(el("p", "confirm-note-msg", "Pick a tab to see it here."));
    return pane;
  }
  const bytes = new TextEncoder().encode(picked.read.text).length;
  if (bytes > NOTE_LONG_BYTES) pane.appendChild(el("p", "confirm-note-long", "Long tab: " + formatBytes(bytes)));
  const text = el("div", "confirm-note-text md");
  if (picked.read.text.trim()) mdInto(text, picked.read.text);
  else text.appendChild(el("p", "confirm-note-msg", "No text, only pictures."));
  pane.appendChild(text);
  const images = picked.read.images;
  if (images.length) {
    const full = state.ticked.length >= MAX_ATTACHMENTS;
    pane.appendChild(
      el(
        "p",
        "confirm-note-msg",
        images.length > MAX_ATTACHMENTS
          ? `Up to ${MAX_ATTACHMENTS} pictures go with it. Untick one to tick another.`
          : "Untick a picture to leave it out.",
      ),
    );
    const strip = el("ul", "confirm-note-pics");
    images.forEach((img, i) => {
      const li = el("li", "confirm-note-pic");
      const lab = el("label");
      const tick = el("input");
      tick.type = "checkbox";
      tick.dataset.noteFocus = "pic-" + img.id;
      tick.checked = state.ticked.includes(img.id);
      tick.disabled = !tick.checked && full;
      tick.setAttribute("aria-label", `Picture ${i + 1} of ${images.length}`);
      tick.addEventListener("change", () => {
        state.ticked = toggleNoteTick(state.ticked, img.id);
        again();
      });
      const pic = el("img");
      pic.src = img.thumb || img.url;
      pic.alt = "";
      pic.loading = "lazy";
      lab.append(tick, pic);
      li.appendChild(lab);
      strip.appendChild(li);
    });
    pane.appendChild(strip);
  }
  return pane;
}

// The Loop box's words on each confirm pane, before the loop's name.
const LOOP_BOX_TEXT = {
  "plan2code-loop": "Build every phase unattended",
  "plan2code-review-loop": "Review and fix in rounds",
};

/**
 * The Review and Loop checkboxes of a card, drawn into `into`: the confirm pane
 * and a handoff's preview share them. Implement's card reviews the phase before
 * sign-off unless Review is unticked; the Loop box opens the desktop app's
 * matching loop setup screen in place of a launch, and outside the app, or
 * while a loop runs, it shows grayed with the reason, so the feature can be
 * found. `reviewOn` is the Review box's opening tick, `setReview` keeps a
 * change to it, `changed` runs after either box moves. A ticked Loop box grays
 * Review: the loop setup has its own review choice.
 */
function launchBoxes(into, entry, spec, { reviewOn, setReview, changed, busy = false }) {
  const loopEntry = entry.loop ? loopFor(entry) : null;
  let review = null;
  let loop = null;
  const looping = () => Boolean(loop) && !loop.disabled && loop.checked;
  const settle = () => {
    if (review) review.disabled = busy || looping();
  };
  if (entry.review) {
    const label = el("label", "confirm-review");
    review = el("input");
    review.type = "checkbox";
    review.checked = reviewOn;
    review.addEventListener("change", () => {
      setReview(review.checked);
      changed();
    });
    label.append(review, icon("review"), el("span", null, "Review each phase with a fresh agent before sign-off"));
    into.appendChild(label);
  }
  if (loopEntry) {
    const box = loopBoxState(entry, scan(), spec, { inApp: page.inApp, driving: loopDriving() });
    const label = el("label", "confirm-review confirm-loop" + (box.on ? "" : " is-off"));
    loop = el("input");
    loop.type = "checkbox";
    loop.disabled = busy || !box.on;
    loop.checked = box.on && page.dashLoop === true;
    loop.addEventListener("change", () => {
      page.dashLoop = loop.checked;
      settle();
      changed();
    });
    label.append(loop, icon("loop"), el("span", null, `${LOOP_BOX_TEXT[loopEntry.skill] || "Run unattended"} (${loopEntry.name})`));
    into.appendChild(label);
    if (!box.on && box.reason) into.appendChild(el("p", "confirm-loop-off", box.reason));
  }
  settle();
  return {
    loopName: loopEntry ? loopEntry.name : "",
    looping,
    // The Review box's tick, or undefined on a card without one.
    reviewed: () => (review ? review.checked : undefined),
    // Opens the setup screen the ticked Loop box stands for.
    setUp: (handoff) => (entry.loop === "plan2code-loop" ? hooks.openLoopSetup(spec, handoff) : hooks.openReviewLoopSetup(spec, handoff)),
  };
}

// The confirm pane. A card or rail click lands here rather than launching
// straight away: picking a skill is the one irreversible-feeling click on the
// dashboard, and it deserves a beat: what it is, what it will do, and a
// START that means it. Planny turns up leaning (his "this way" pose) in a
// small sky, because a bare paragraph with two buttons is a dialog, not a
// moment. BACK returns to the menu; Escape does the same (see the global
// keydown in core.js).
export function renderConfirm(main, entry) {
  const menu = (page.S && page.S.menu) || {};
  const presentation = cardPresentation(entry, scan(), selSpec(), menu);
  const pane = el("div", "dash-confirm");

  const stage = el("div", "launch-stage confirm-stage");
  const sky = el("div", "sky launch-sky");
  sky.append(...skyStars({ count: 16, hotEvery: 5, dur: [4, 10], y: [2, 98], size: [1.2, 2.4] }));
  stage.appendChild(sky);
  const bot = $("planny").cloneNode(true);
  bot.removeAttribute("id");
  bot.setAttribute("class", "planny is-point v0 confirm-planny");
  stage.appendChild(bot);
  pane.appendChild(stage);

  const head = el("div", "confirm-head");
  if (entry.chip) head.appendChild(el("span", "pill is-neutral is-caps dash-chip", entry.chip));
  if (presentation.recommended) head.appendChild(el("span", "pill is-accent is-caps suggested", "Suggested"));
  pane.appendChild(head);
  pane.appendChild(el("h2", "dash-title", entry.title));
  pane.appendChild(el("p", "confirm-about", entry.local ? entry.fullBlurb || entry.blurb : entry.about || entry.blurb));

  if (presentation.detail) pane.appendChild(el("p", "confirm-detail", presentation.detail));

  // A local skill names its folder and takes no spec, review, loop or
  // Notebook: only the optional starting input.
  let input = null;
  if (entry.local) {
    const folder = el("p", "confirm-spec");
    folder.appendChild(el("span", null, "from "));
    folder.appendChild(el("code", null, entry.dir));
    pane.appendChild(folder);
    input = localInputBox(entry);
    pane.appendChild(input.box);
  }

  // A card that takes a spec names the one the picker is holding, so START
  // reads as "build THIS spec", not the skill in the abstract.
  const target = entry.local ? null : launchTarget(entry, selSpec());
  if (target) {
    const specLine = el("p", "confirm-spec");
    specLine.appendChild(el("span", null, "for "));
    specLine.appendChild(el("code", null, target.dir));
    specLine.appendChild(el("span", null, ` · ${SPEC_STATE_LABELS[target.state] || target.state}`));
    pane.appendChild(specLine);
  }

  // The Review and Loop boxes, on the cards that have them (launchBoxes).
  if (entry.review || entry.loop) pane.appendChild(el("hr", "confirm-rule"));
  const boxes = launchBoxes(pane, entry, selSpec(), {
    reviewOn: page.dashReview !== false,
    setReview: (on) => (page.dashReview = on),
    changed: () => showLoop(),
  });
  const variant = () => launchVariant(entry, boxes.reviewed() === true);

  // The Notebook switch, on the cards and specs noteSwitchShows() names.
  const cmdNote = el("span", "confirm-cmd-note");
  cmdNote.hidden = true;
  if (!entry.local && noteSwitchShows(entry, scan(), selSpec())) {
    const box = el("div", "confirm-note-box");
    // Which control in the box has the focus, so a rebuild of the whole pane
    // can hand it back (see the end of this function).
    box.addEventListener("focusin", (e) => (noteFor(entry).focus = e.target.dataset.noteFocus || null));
    box.addEventListener("focusout", (e) => {
      if (e.relatedTarget && !box.contains(e.relatedTarget)) noteFor(entry).focus = null;
    });
    drawNoteBox(entry, box, cmdNote);
    pane.appendChild(box);
  }

  // The command line and the buttons ride in one bar (.confirm-tail) pinned
  // to the pane's bottom edge: however tall the Notebook box makes this pane,
  // START stays in view.
  const tail = el("div", "confirm-tail");
  const cmd = el("p", "confirm-cmd");
  const cmdCode = el("code", null, variant().command);
  cmd.appendChild(cmdCode);
  cmd.appendChild(cmdNote);
  // A local skill has no command to show: its folder is named above.
  if (!entry.local) tail.appendChild(cmd);

  const actions = el("div", "confirm-actions");
  const start = el("button", "btn primary", "Start " + entry.title);
  start.type = "button";
  const locked = lessonsWorking();
  if (locked) start.title = LESSONS_WORKING;
  start.addEventListener("click", () => {
    if (boxes.looping()) boxes.setUp();
    else launchSkill(variant());
  });
  const back = el("button", "btn ghost", "Back");
  back.type = "button";
  back.addEventListener("click", () => {
    page.dashPick = null;
    page.dashLoop = false;
    redraw();
  });
  actions.appendChild(back);
  actions.appendChild(start);
  // Off with no agent to take the pick; a loop is the app's own to start.
  const offer = agentClosed() ? closedOffer() : null;
  if (offer) tail.appendChild(offer);
  tail.appendChild(actions);
  pane.appendChild(tail);
  // A ticked Loop box hands Start to the loop's setup screen: the command and
  // Start name the loop. Run once here so a re-render keeps the tick's look.
  function showLoop() {
    start.disabled = page.gone || page.pendingResult || locked || (Boolean(offer) && !boxes.looping());
    if (offer) offer.hidden = boxes.looping();
    cmdCode.textContent = boxes.looping() ? "Desktop app only" : variant().command;
    start.textContent = boxes.looping() ? "Set up " + boxes.loopName : "Start " + entry.title;
  }
  showLoop();

  main.appendChild(pane);
  // Focus lands on START after a pick (the clicked control was rebuilt away,
  // leaving focus on <body>), but never yanked back from a deliberate click
  // elsewhere: a state frame can re-render this pane at any time. A control
  // in the Notebook box gets its focus back instead.
  if (document.activeElement === document.body) {
    if (input && localFocus && localFocus.dir === entry.dir) {
      input.area.focus();
      input.area.setSelectionRange(localFocus.start, localFocus.end);
      return;
    }
    const held = note && note.key === noteKey(entry) && note.focus ? pane.querySelector(`[data-note-focus="${note.focus}"]`) : null;
    (held && !held.disabled ? held : start.disabled ? back : start).focus();
  }
}

// In place of a press that only the agent could act on, once it has closed.
function closedOffer() {
  const line = el("p", "confirm-closed");
  line.setAttribute("role", "status");
  line.append("The agent has closed, so nothing would act on this. Press ", newSessionButton(), " for a fresh one.");
  return line;
}

// A local skill's "Starting input (optional)" box: up to 2,000 characters,
// the skill's argument-hint as its placeholder, the text kept in page.local
// by folder so a redraw (or a reload) keeps it.
function localInputBox(entry) {
  const box = el("label", "confirm-local-input");
  box.appendChild(el("span", "confirm-local-label", "Starting input (optional)"));
  const area = el("textarea", "confirm-local-text");
  area.maxLength = 2000;
  area.rows = 3;
  area.placeholder = entry.hint ? entry.hint : "What should it work on? Leave empty to start it plain.";
  area.value = localInput(entry.dir);
  const mark = () => {
    localFocus = { dir: entry.dir, start: area.selectionStart, end: area.selectionEnd };
  };
  area.addEventListener("input", () => {
    page.local.localInputs = { ...(page.local.localInputs || {}), [entry.dir]: area.value };
    mark();
    saveNow();
  });
  for (const type of ["focus", "select", "keyup", "click"]) area.addEventListener(type, mark);
  // Focus moved on to another control: a later rebuild leaves it there.
  area.addEventListener("blur", (e) => {
    if (e.relatedTarget) localFocus = null;
  });
  box.appendChild(area);
  return { box, area };
}

// A pick is a send like a brief or a stop: it names no question, so `__launch`
// marks the action as being about the session, and it reaches the agent
// through the same wait loop. The dashboard reads `skill` off it.
export async function launchSkill(entry) {
  if (page.gone || page.pendingResult || page.local.launching || page.launchScoping || finish() || lessonsWorking()) return;
  if (agentClosed()) {
    hooks.banner(AGENT_CLOSED_WHY, "warn");
    return;
  }
  const target = entry.local ? null : launchTarget(entry, selSpec());
  // The card was clickable, so this should never fire — but a spec picked in
  // one tab could have shifted the ground under a stale render in another.
  // A local skill's availability is the scan that listed it.
  if (!entry.local && !cardAvailability(entry, scan(), selSpec()).on) {
    hooks.banner("That skill is not available for the spec you picked.", "warn");
    redraw();
    return;
  }
  page.dashPick = null;
  page.dashLoop = false;
  const action = {
    i: "__launch",
    type: "launch",
    skill: entry.skill,
    workflow: entry.workflow,
    title: entry.title,
  };
  // A local skill names its folder (the hop resolves its SKILL.md from the
  // scan by that, never by name) and the starting input, when one was typed.
  const input = entry.local ? localInput(entry.dir).trim().slice(0, 2000) : "";
  if (entry.local) {
    action.local = entry.dir;
    if (input) action.input = input;
  }
  // The picker's spec goes to the skill being launched, not to the card:
  // cards that take no spec (utilities, setup) launch untargeted even while
  // a spec is selected, save Quick Task on a diagnosed bug, an upgrade brief
  // or a folder of saved prototypes (launchTarget).
  if (target) action.spec = target.dir;
  // Launched from a dashboard showing lessons waiting: the skill's Start reads
  // with --from-banner (shared-references/lessons.md).
  if (!entry.local && learningBannerText(scan() && scan().learning)) action.fromBanner = true;
  // A Notebook tab picked in the pane rides the hop in this page only, never
  // on the action: the launched skill's `fill: "note"` box is filled from it
  // (core.js), and the agent reads it only when that box is sent.
  // Set either way, so a pick left from a launch that never hopped cannot
  // fill this one.
  const pick = entry.local ? null : pendingNotePick(entry);
  page.local.noteSend = pick
    ? {
        tab: pick.tab,
        text: pick.text,
        pictures: pick.images.map((img) => img.id),
        workflow: entry.workflow,
        ...(target ? { spec: target.dir } : {}),
      }
    : null;
  saveNow();
  // The skill opens on the folders remembered for what it was launched for.
  // Held until the launch is in flight: the swap's own frame re-renders the
  // dashboard, which would otherwise sync back to the picker's spec.
  page.launchScoping = true;
  await hooks.syncWorkspaceScope(target ? target.dir : "");
  const mark = pressMark();
  try {
    const res = await fetch("submit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        actions: [action],
        reply: entry.local ? localLaunchReply(entry, input) : launchReply(entry, target),
      }),
    });
    if (res.status === 409) {
      page.launchScoping = false;
      dropNoteSend();
      page.pendingResult = true;
      hooks.banner("Your last pick is still being picked up. One moment.", "info");
      return;
    }
    if (!res.ok) throw new Error(String(res.status));
    sound("startSkill");
    // The first launch from this machine ends the first-run hold on the
    // optional extras (never cleared, not even by Back to default).
    if (looks.skillLaunched !== true) {
      looks.skillLaunched = true;
      saveLooks();
    }
    page.local.launching = { skill: entry.skill, title: entry.title, at: Date.now(), mark, ...(entry.local ? { local: entry.dir } : {}) };
    page.launchScoping = false;
    page.pendingResult = true;
    saveNow();
    redraw();
  } catch {
    page.launchScoping = false;
    dropNoteSend();
    hooks.banner("That did not go through. Nothing was lost; try again.", "warn");
  }
}

// A launch that did not go through takes no Notebook tab anywhere.
function dropNoteSend() {
  if (!page.local.noteSend) return;
  page.local.noteSend = null;
  saveNow();
}

// The picker's Delete: a dialog in two steps. The first says what goes and
// that it is for good; "Delete this spec…" then reveals the second, which
// enables the final button only once the spec's name is typed exactly. A
// fixed bug skips the second step: its first press sends the delete.
// Cancel, Escape or a click on Keep it at either step changes nothing.
let deleteTarget = null;

// The spec warning as index.html writes it, kept so a fixed bug's wording
// never sticks for the next spec.
let deleteWarnDefault = null;

// A handoff's Delete reuses the same dialog in one step: no name to type, and
// the warning says where the file lives instead of what git does not track.
function openHandoffDelete(h) {
  if (page.gone || agentClosed() || page.pendingResult || page.local.launching || page.local.deleting || lessonsWorking()) return;
  deleteTarget = { handoff: h };
  $("delete-title").textContent = "Delete this handoff?";
  $("delete-blurb").textContent = "This handoff will be deleted from ~/.plan2code/handoffs/.";
  $("delete-warn").hidden = true;
  $("delete-warn-handoff").hidden = false;
  const facts = $("delete-facts");
  facts.replaceChildren();
  const fact = (term, value, title) => {
    if (!value) return;
    facts.appendChild(el("dt", "", term));
    const dd = el("dd", "", value);
    if (title) dd.title = title;
    facts.appendChild(dd);
  };
  fact("Handoff", h.title || h.id);
  fact("Written", h.written ? whenWords(h.written) : "", h.written ? whenTitle(h.written) : "");
  fact("Spec", h.spec ? h.spec.replace(/^specs\//, "") : "");
  fact("Starts", handoffStarts(h));
  $("delete-confirm").hidden = true;
  const go = $("delete-go");
  go.textContent = "Delete it";
  go.classList.add("is-on");
  go.disabled = false;
  $("delete-modal").showModal();
}

function openDeleteConfirm(spec) {
  if (!isDeletableSpecDir(spec.dir) || page.gone || agentClosed() || page.pendingResult || page.local.launching || page.local.deleting || lessonsWorking()) return;
  deleteTarget = spec;
  // A finished spec (a fixed bug, a done upgrade): one confirm, and a warning that says so.
  const fixed = Boolean(stateFor(spec.state)?.finished);
  const done = spec.state === "upgraded" ? "The upgrade is done, so this only clears the brief. " : "The bug is fixed, so this only clears the write-up. ";
  $("delete-title").textContent = "Delete this spec?";
  const warn = $("delete-warn");
  if (!deleteWarnDefault) deleteWarnDefault = [...warn.childNodes].map((n) => n.cloneNode(true));
  warn.replaceChildren(
    ...(fixed
      ? [done, el("code", "", "specs/"), " is not tracked by git, so it cannot be brought back."]
      : deleteWarnDefault.map((n) => n.cloneNode(true)))
  );
  warn.hidden = false;
  $("delete-warn-handoff").hidden = true;
  const sum = deleteSummary(spec);
  $("delete-blurb").textContent = `Everything in ${sum.folder} will be deleted from this project.`;
  const facts = $("delete-facts");
  facts.replaceChildren();
  const fact = (term, value, title) => {
    if (!value) return;
    facts.appendChild(el("dt", "", term));
    const dd = el("dd", "", value);
    if (title) dd.title = title;
    facts.appendChild(dd);
  };
  fact("Spec", spec.name);
  facts.appendChild(el("dt", "", "Folder"));
  facts.appendChild(specFolderFact(spec.dir, sum.folder));
  fact("Stage", sum.stage);
  fact("Files", sum.files);
  fact("Last changed", sum.touched ? whenWords(sum.touched) : "", sum.touched ? whenTitle(sum.touched) : "");
  $("delete-name-hint").textContent = spec.name;
  $("delete-name").value = "";
  $("delete-confirm").hidden = true;
  const go = $("delete-go");
  go.textContent = fixed ? "Delete it" : "Delete this spec…";
  go.classList.toggle("is-on", fixed);
  go.disabled = false;
  $("delete-modal").showModal();
}

// Why a spec folder did not open, by the route's 404 reason.
const SPEC_FOLDER_REFUSED = {
  missing: "This folder could not open: it is no longer on disk.",
  "no-opener": "This folder could not open: the console is not on this computer's screen.",
  unknown: "This folder could not open: the dashboard no longer lists it.",
};

// The Delete dialog's Folder value: a link that shows the folder in File
// Explorer, Finder or the file manager (POST /open-spec-folder, by spec dir,
// as the Workspace dialog's Open folder does by id), with what happened under
// it. Plain text when the session looks remote, where Open folder is hidden.
function specFolderFact(dir, label) {
  const dd = el("dd", "");
  if (page.wsFrame && page.wsFrame.remote) {
    dd.textContent = label;
    return dd;
  }
  const link = el("button", "delete-folder-link", label);
  link.type = "button";
  link.title = "Show this folder in File Explorer, Finder or your file manager";
  // A live region from the start (empty, so it takes no room), so a screen
  // reader hears Opened or the reason when it fills.
  const said = el("span", "delete-folder-said");
  said.setAttribute("role", "status");
  // The Opened line's clear-up: canceled by every later line, so a quick
  // second press that fails keeps its reason.
  let clearing = null;
  const say = (text, issue) => {
    clearTimeout(clearing);
    clearing = null;
    said.textContent = text;
    said.classList.toggle("is-issue", Boolean(issue));
  };
  // Busy by aria-disabled, not disabled: a disabled button drops the keyboard
  // focus, and the link keeps it through the request.
  let busy = false;
  link.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    link.setAttribute("aria-disabled", "true");
    say("", false);
    const { status, body } = await postJson("open-spec-folder", { spec: dir });
    busy = false;
    link.removeAttribute("aria-disabled");
    if (status === 200 && body && body.ok !== false) {
      say("Opened", false);
      clearing = setTimeout(() => say("", false), 2000);
    } else if (status === 200 && body) {
      const why = String(body.reason || "nothing opened it.");
      say(`This folder could not open: ${why.charAt(0).toLowerCase() + why.slice(1)} It is at ${body.path || label}.`, true);
    } else say(SPEC_FOLDER_REFUSED[body && body.reason] || "This folder could not open. Try again.", true);
  });
  dd.append(link, said);
  return dd;
}

function deleteStep() {
  const go = $("delete-go");
  if (!deleteTarget) return;
  // It closed with this dialog open.
  if (agentClosed()) {
    deleteTarget = null;
    $("delete-modal").close();
    hooks.banner(AGENT_CLOSED_WHY, "warn");
    return;
  }
  if (deleteTarget.handoff) return sendDeleteHandoff(deleteTarget.handoff);
  if (stateFor(deleteTarget.state)?.finished) return sendDelete(deleteTarget);
  if ($("delete-confirm").hidden) {
    $("delete-confirm").hidden = false;
    go.textContent = "Delete for good";
    go.classList.add("is-on");
    go.disabled = true;
    $("delete-name").focus();
    return;
  }
  if ($("delete-name").value.trim() !== deleteTarget.name) return;
  sendDelete(deleteTarget);
}

async function sendDeleteHandoff(h) {
  const go = $("delete-go");
  go.disabled = true;
  const mark = pressMark();
  try {
    const res = await fetch("submit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actions: [deleteHandoffAction(h)], reply: deleteHandoffReply(h) }),
    });
    if (res.status === 409) throw Object.assign(new Error("pending"), { pending: true });
    if (!res.ok) throw new Error(String(res.status));
    const sc = scan();
    page.local.deleting = { dir: "handoff:" + h.id, scanAt: sc ? sc.at : null, mark };
    if (page.local.specSel === "handoff:" + h.id) delete page.local.specSel;
    page.pendingResult = true;
    saveNow();
    $("delete-modal").close();
  } catch (err) {
    $("delete-modal").close();
    if (err && err.pending) page.pendingResult = true;
    hooks.banner(
      err && err.pending
        ? "Your last pick is still being picked up, so that could not go yet. Nothing was deleted; try again in a moment."
        : "That did not go through. Nothing was deleted; try again.",
      "warn"
    );
  } finally {
    deleteTarget = null;
    redraw();
  }
}

async function sendDelete(spec) {
  const go = $("delete-go");
  go.disabled = true;
  const mark = pressMark();
  try {
    const res = await fetch("submit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actions: [deleteAction(spec)], reply: deleteReply(spec) }),
    });
    if (res.status === 409) throw Object.assign(new Error("pending"), { pending: true });
    if (!res.ok) throw new Error(String(res.status));
    const sc = scan();
    page.local.deleting = { dir: spec.dir, scanAt: sc ? sc.at : null, mark };
    // The selection must not outlive the folder: back to the default pick,
    // which the agent's fresh menu recommends for.
    if (page.local.specSel === spec.dir) delete page.local.specSel;
    page.pendingResult = true;
    saveNow();
    $("delete-modal").close();
  } catch (err) {
    $("delete-modal").close();
    if (err && err.pending) page.pendingResult = true;
    hooks.banner(
      err && err.pending
        ? "Your last pick is still being picked up, so that could not go yet. Nothing was deleted; try again in a moment."
        : "That did not go through. Nothing was deleted; try again.",
      "warn"
    );
  } finally {
    deleteTarget = null;
    redraw();
  }
}

// The Learning banner above the title, or null: only while lessons wait and
// Learning is on or not set up. Review sends the __learning action.
function learningBanner(sc) {
  const state = sc && sc.learning && sc.learning.state;
  const busy = learningBusyNow(state);
  // Review pressed, or the choices just saved: the banner says what the agent
  // is doing, in the same place, so the wait is never silent.
  const working = busy && (busy.what === "review" || busy.what === "decide" || busy.what === "tidy") ? busy : null;
  const text = learningBannerText(sc && sc.learning);
  const nudge = learningNearCapText(sc && sc.learning);
  if (!text && !nudge && !working) return null;
  const banner = el("div", "callout is-info dash-nudge learn-banner");
  banner.setAttribute("role", "status");
  if (working) {
    banner.classList.add("is-busy");
    banner.setAttribute("aria-busy", "true");
    const line = el("span", "dash-nudge-text learn-busy");
    line.append(el("span", "spinner tiny"), document.createTextNode(working.what === "review" ? "Opening lessons…" : working.what === "tidy" ? "Looking over your lessons…" : "Saving your lessons…"));
    banner.appendChild(line);
    if (working.what === "review") {
      const review = el("button", "btn sm primary", "Review");
      review.type = "button";
      review.disabled = true;
      banner.appendChild(review);
    }
    return banner;
  }
  const why = hooks.learningBlocked();
  // Each line is its own row with its own button: lessons waiting, and lessons near their limit.
  const row = (words, label, what, primary) => {
    const r = el("div", "learn-banner-row");
    r.appendChild(el("span", "dash-nudge-text", words));
    const b = el("button", "btn sm" + (primary ? " primary" : ""), label);
    b.type = "button";
    b.disabled = Boolean(why);
    if (why) b.title = why;
    b.addEventListener("click", () => sendLearning(what));
    r.appendChild(b);
    if (what === "tidy") {
      // Not now needs no agent: the server remembers it, on this machine only,
      // and the nudge stays hidden until the saved lessons change.
      const later = el("button", "btn sm", "Not now");
      later.type = "button";
      later.title = "Hide this until your lessons change.";
      later.addEventListener("click", () => quietTidyNudge());
      r.appendChild(later);
    }
    banner.appendChild(r);
  };
  if (text) row(text, "Review", "review", true);
  if (nudge) row(nudge, "Tidy up", "tidy", !text);
  return banner;
}

// Hide the tidy-up nudge until the saved lessons change (POST /learning/tidy-quiet;
// the server pushes the patched scan, so the banner redraws without it). Used by
// Not now and by a Tidy up that came back with nothing to propose. A failure is
// quiet: the nudge simply stays, as it did before.
async function quietTidyNudge() {
  try {
    await postJson("learning/tidy-quiet", {});
  } catch {}
  redraw();
}

// The agent finishing with nothing to show ends the wait early: a Review whose
// card never came (the banner was stale) says so at once instead of spinning
// to the limit, and a saved choice stops when the agent is back to waiting.
// `seen` waits for the send to be picked up first (or three seconds), so the
// gap before the agent collects it is not read as "finished".
function watchLearningBusy(busy) {
  const timer = setInterval(() => {
    if (page.learningBusy !== busy) return clearInterval(timer);
    if (Date.now() - busy.at > learningBusyLimit(busy)) {
      clearInterval(timer);
      page.learningBusy = null;
      redraw();
      return;
    }
    if (page.pendingResult || agentWorking()) {
      busy.seen = true;
      return;
    }
    // Idle and never seen busy: the agent was quicker than the page's poll
    // (or the send is a moment from being picked up), so give it three seconds.
    if (!busy.seen && Date.now() - busy.at < 3000) return;
    clearInterval(timer);
    page.learningBusy = null;
    if (busy.what === "review" || busy.what === "tidy") {
      // A tidy-up with nothing to propose is an answer: remember it, so the
      // nudge does not come straight back for the same lessons.
      if (busy.what === "tidy") quietTidyNudge();
      const none = hooks.banner(busy.what === "tidy" ? "Nothing to tidy up right now." : "No lessons are waiting any more.", "info");
      setTimeout(() => hooks.clearBanner(none), 4000);
    }
    redraw();
  }, 400);
}

/**
 * The lessons dialog's Save lessons went through: the banner's place says
 * "Saving your lessons…" until the agent is done with the choices.
 */
export function beginLearningSave() {
  const sc = scan();
  const busy = { what: "decide", from: sc && sc.learning && sc.learning.state, at: Date.now(), seen: false };
  page.learningBusy = busy;
  watchLearningBusy(busy);
  setTimeout(redraw, LEARNING_BUSY_MS + 500);
  redraw();
}

// A Learning control that changes the project: a __learning action to the
// dashboard agent, posted the way sendDelete() posts. No hop: the agent runs
// lessons.mjs, rescans and posts the menu again.
export async function sendLearning(what) {
  if (hooks.learningBlocked()) return;
  // Switching on or off, or opening Review, shows as working at once, before
  // the agent answers.
  const sc = scan();
  const from = sc && sc.learning && sc.learning.state;
  if ((what === "switch-on" || what === "switch-off" || what === "review" || what === "tidy") && from) {
    const busy = { what, from, at: Date.now(), seen: false };
    page.learningBusy = busy;
    redraw();
    // One redraw at the limit, so an action the agent never answers stops spinning.
    setTimeout(redraw, LEARNING_BUSY_MS + 500);
    if (what === "review" || what === "tidy") watchLearningBusy(busy);
  }
  try {
    const res = await fetch("submit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actions: [learningAction(what)], reply: learningReply(what) }),
    });
    if (res.status === 409) throw Object.assign(new Error("pending"), { pending: true });
    if (!res.ok) throw new Error(String(res.status));
    page.pendingResult = true;
    saveNow();
  } catch (err) {
    page.learningBusy = null;
    if (err && err.pending) page.pendingResult = true;
    hooks.banner(
      err && err.pending
        ? "Your last pick is still being picked up, so that could not go yet. Try again in a moment."
        : "That did not go through. Nothing changed; try again.",
      "warn"
    );
  } finally {
    redraw();
  }
}

// The dialogs' buttons, wired once at start-up: the update notice's Done, the
// handoff preview's close, and the delete dialog's Cancel, name box and go.
export function wireDashboard() {
  // Closing the Notebook over an open confirm pane with the switch on reads
  // the tabs again, so an edit or a delete made there shows in the preview.
  $("notepad-modal").addEventListener("close", () => {
    if (note && note.on && page.dashPick) refreshNoteTabs(note);
  });
  $("update-done").addEventListener("click", () => $("update-modal").close());
  $("delete-cancel").addEventListener("click", () => $("delete-modal").close());
  $("handoff-close").addEventListener("click", () => $("handoff-modal").close());
  lightDismiss($("handoff-modal"));
  $("delete-go").addEventListener("click", deleteStep);
  $("delete-name").addEventListener("input", () => {
    $("delete-go").disabled = !deleteTarget || $("delete-name").value.trim() !== deleteTarget.name;
  });
  $("delete-name").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (!$("delete-go").disabled) deleteStep();
    }
  });
  // `close` is queued, so it can land after the dialog was opened again for
  // another spec; that new target must survive it.
  $("delete-modal").addEventListener("close", () => {
    if (!$("delete-modal").open) deleteTarget = null;
  });
}
