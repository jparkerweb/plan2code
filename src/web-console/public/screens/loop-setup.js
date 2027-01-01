// Plan2Code Web Console - the Implementation Loop's setup screen, drawn by the page from the console's saved setup and the app's facts; defines only.
//
// The Loop box on Implement's confirm pane, or on the preview of a handoff that
// starts Implement, opens this in place of an ordinary launch. Nothing here runs an agent: Start saves the setup through
// POST /loop-setup, then asks the desktop app (`loop-start { spec, handoff? }`), which
// reads the setup itself and confirms in its own window. The quick check is
// typed text the page never runs or sends to the app.

import { el } from "../render.js";
import { hooks, page, redraw, saveNow } from "../state.js";
import { SKILL_CATALOG } from "../answers.js";
import { postJson } from "../net.js";
import { tellApp, wireLoopMessages } from "../app-bridge.js";
import { AGENT_CLOSED_WHY } from "../labels.js";
import { agentClosed } from "../selectors.js";
import { DEFAULT_NOTIFY_PARAM, MATCH_SESSION, NOTIFY_KINDS, STRENGTH_WORDS, boardsPendingLine, field, hasMapping, notifyFields, notifyProblem, radios, select, silenceField, toggle } from "../loop-parts.js";

let justPicked = ""; // the strength node picked a moment ago, which alone plays its grow
// Suggest for me was pressed and has just come back (answer, time-out or failed
// send): the next draw puts focus back on the button the busy redraw replaced.
let refocusSuggest = false;

const LEVELS = [
  ["critical", "Critical"],
  ["warning", "Warning"],
  ["suggestion", "Suggestion"],
];

const ON_QUESTION = [
  ["guess", "Take the agent's best guess", "The agent picks the likeliest answer and records the assumption."],
  ["pause", "Pause and wait for me", "The loop holds and calls you; nothing is lost while you are away."],
  ["stop", "Stop the loop", "The loop ends at that phase and tells you what it asked."],
];

const AFTER_LAST = [
  ["offer-finalize", "Stop and offer Finalize", "You press Finalize when you have looked it over."],
  ["run-finalize", "Run Finalize automatically", "Finalize starts by itself once every phase is built."],
];

// How long Suggest for me waits on the dashboard agent before it gives the field back.
export const SUGGEST_WAIT_MS = 120000;

const SMART_DETAIL = "A fresh agent reads the review's findings and fixes the ones worth fixing. A skipped Critical stops the phase.";

/** Called by the page's start-up: hear the app's answers to the loop's requests. */
export function wireLoopSetup() {
  wireLoopMessages(page, redraw);
}

/**
 * Open the setup screen for `spec` (the picker's selected spec object). The
 * saved setup and the read-only facts come from the console; the agent, model
 * and permission facts come from the app. `handoff` is the id of the handoff
 * whose preview opened it: the app marks it picked up once the loop has started.
 */
export async function openLoopSetup(spec, handoff = "") {
  if (!spec || !spec.dir || page.gone || page.pendingResult || page.local.launching) return;
  const dir = spec.dir;
  page.loopStart = null;
  page.loopNotifyTest = null;
  page.loopSetup = { spec: dir, handoff, loaded: false, failed: false, form: null, facts: null, problems: [], starting: false, resolvedFor: undefined, suggest: null, why: {}, suggestNote: "" };
  tellApp("loop-facts");
  redraw();
  const mine = page.loopSetup;
  let res;
  try {
    res = await fetch("loop-setup?spec=" + encodeURIComponent(dir), { cache: "no-store" });
  } catch {
    res = null;
  }
  if (page.loopSetup !== mine) return;
  if (!res || !res.ok) {
    mine.failed = true;
    redraw();
    return;
  }
  const answer = await res.json().catch(() => null);
  if (page.loopSetup !== mine) return;
  if (!answer) {
    mine.failed = true;
    redraw();
    return;
  }
  const { phasesLeft, branch, pending, boardsPending, suggestedQuickCheck, remembered, saved, picks, resolved, ...setup } = answer;
  mine.form = {
    review: setup.review !== false,
    reviewRounds: Number.isInteger(setup.reviewRounds) && setup.reviewRounds >= 0 && setup.reviewRounds <= 6 ? setup.reviewRounds : 2,
    fixMode: setup.fixMode === "levels" ? "levels" : "smart",
    fix: Array.isArray(setup.fix) ? [...setup.fix] : LEVELS.map(([k]) => k),
    commit: setup.commit !== false,
    onQuestion: setup.onQuestion || "guess",
    afterLast: setup.afterLast || "offer-finalize",
    quickCheck: typeof setup.quickCheck === "string" ? setup.quickCheck : "",
    retryOnce: setup.retryOnce !== false,
    silenceMinutes: Number.isInteger(setup.silenceMinutes) ? setup.silenceMinutes : 20,
    notifyKind: NOTIFY_KINDS.some((k) => k.id === setup.notifyKind) ? setup.notifyKind : "query",
    notifyUrl: typeof setup.notifyUrl === "string" ? setup.notifyUrl : "",
    notifyParam: setup.notifyParam || DEFAULT_NOTIFY_PARAM,
    notifyPhases: setup.notifyPhases === true,
    phaseStrength: setup.phaseStrength === true,
    pushChecks: setup.commit !== false && setup.pushChecks === true,
    checksMinutes: Number.isInteger(setup.checksMinutes) ? setup.checksMinutes : 60,
    // Every spec's picks, as saved; only this spec's key is changed here.
    strengths: setup.strengths && typeof setup.strengths === "object" && !Array.isArray(setup.strengths) ? structuredClone(setup.strengths) : {},
  };
  if (Array.isArray(picks)) mine.form.strengths[dir] = structuredClone(picks);
  // A first visit with nothing typed starts from the project's own check.
  if (!remembered && !mine.form.quickCheck && suggestedQuickCheck) mine.form.quickCheck = suggestedQuickCheck;
  mine.facts = {
    spec: dir,
    phasesLeft: Array.isArray(phasesLeft) ? phasesLeft : [],
    branch: typeof branch === "string" ? branch : "",
    pending: Number.isInteger(pending) ? pending : null,
    boardsPending: Number.isInteger(boardsPending) ? boardsPending : 0,
    // The loop agent's strengths: undefined until the app has named the agent
    // and the console has answered, then null (no such agent) or { word: { model, effort? } }.
    resolved: undefined,
  };
  mine.loaded = true;
  redraw();
}

const loopAgent = () => (page.loopFacts && typeof page.loopFacts.agent === "string" ? page.loopFacts.agent : "");

/**
 * Read the loop agent's strengths once the app has said which agent it is. The
 * setup and the app answer in either order, so every draw asks (cheaply) whether
 * the agent changed since the last read.
 */
function ensureResolved(s) {
  if (!page.loopFacts || s.resolvedFor === loopAgent()) return;
  const agent = loopAgent();
  s.resolvedFor = agent;
  if (!agent) {
    s.facts.resolved = null;
    return;
  }
  fetch("loop-setup?spec=" + encodeURIComponent(s.spec) + "&agent=" + encodeURIComponent(agent), { cache: "no-store" })
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null)
    .then((answer) => {
      if (page.loopSetup !== s || s.resolvedFor !== agent) return;
      s.facts.resolved = answer && answer.resolved && typeof answer.resolved === "object" ? answer.resolved : null;
      redraw();
    });
}

/** This spec's saved word for a phase, or "" for Match my session. */
function pickOf(form, spec, phase) {
  const list = form.strengths && form.strengths[spec];
  const hit = Array.isArray(list) ? list.find((p) => p.n === phase.n && p.name === phase.name) : null;
  return hit ? hit.strength : "";
}

function setPick(form, spec, phase, word) {
  const rest = (form.strengths[spec] || []).filter((p) => p.n !== phase.n);
  if (word) rest.push({ n: phase.n, name: phase.name, strength: word });
  rest.sort((a, b) => a.n - b.n);
  form.strengths[spec] = rest;
}

/** The phases left whose saved pick is not mapped for the loop's agent. */
function unmappedPicks(form, facts, spec) {
  const resolved = facts.resolved;
  return facts.phasesLeft.filter((p) => {
    const word = pickOf(form, spec, p);
    return word && !(resolved && resolved[word]);
  });
}

/** "sonnet, low": what a pick becomes. Match my session shows the launch choice. */
export function pickModelText(resolved, word, appFacts) {
  if (!word) {
    if (!appFacts) return "";
    return [appFacts.model || "default model", appFacts.effort].filter(Boolean).join(", ");
  }
  const row = resolved && resolved[word];
  return row ? [row.model, row.effort].filter(Boolean).join(", ") : "";
}

function close() {
  stopWatchingLine();
  if (page.loopSetup && page.loopSetup.suggest) clearTimeout(page.loopSetup.suggest.timer);
  page.loopSetup = null;
  page.loopStart = null;
  redraw();
}

/** Why the branch cannot be pushed, or "": only with Commit each phase and Push and wait for checks both on. */
function pushBlock(form, facts) {
  if (!form.commit || !form.pushChecks || !["main", "master", ""].includes(facts.branch)) return "";
  return `Push and wait for checks never pushes ${facts.branch || "a detached HEAD"}: switch to a feature branch, or untick it.`;
}

/**
 * Why Start is grayed, or "" when it can go (FR-5), in the spec's order.
 * Exported for the page's unit tests.
 */
export function startBlock(form, facts, appFacts) {
  if (!form || !facts) return "Loading the setup...";
  if (form.commit && facts.pending !== null && facts.pending > 0) {
    return `Commit each phase needs a clean tree: ${facts.pending} uncommitted ${facts.pending === 1 ? "change" : "changes"}.`;
  }
  const push = pushBlock(form, facts);
  if (push) return push;
  if (!appFacts) return "Asking the app...";
  if (appFacts.permissionMode === "checked") return "The loop needs permission checks off. Start a New Session with checks off first.";
  if (appFacts.promptSupport === false) return "This agent cannot be started with a first prompt.";
  if (!facts.phasesLeft.length) return "Nothing left to build in this spec.";
  // A saved pick the agent no longer maps holds Start until it is changed (FR-14).
  // An agent with nothing mapped grays the section instead, and its picks do not count.
  if (form.phaseStrength && facts.resolved === undefined) return "Asking the app...";
  if (form.phaseStrength && hasMapping(facts.resolved)) {
    const bad = unmappedPicks(form, facts, facts.spec);
    if (bad.length) return `Pick a new strength for ${bad.map((p) => `Phase ${p.n}`).join(", ")}: not mapped for this agent.`;
  }
  return "";
}

function factRow(list, label, value) {
  const row = el("div", "loop-fact");
  row.appendChild(el("dt", null, label));
  row.appendChild(el("dd", null, value));
  list.appendChild(row);
}

function agentLine(facts, doing) {
  if (!facts) return "Asking the app...";
  const bits = [facts.agentLabel || facts.agent || "the app's agent"];
  bits.push(facts.model ? `model ${facts.model}` : "default model");
  bits.push(facts.effort ? `effort ${facts.effort}` : "default effort");
  return `${bits.join(", ")} (the app's launch choice, for ${doing})`;
}

export function renderLoopSetup(main) {
  const s = page.loopSetup;
  const pane = el("div", "dash-confirm loop-setup");
  pane.appendChild(el("p", "card-kicker", "Step 3 · Implementation Loop"));
  pane.appendChild(el("h2", "dash-title", "Set up the loop"));
  const specLine = el("p", "confirm-spec");
  specLine.append(el("span", null, "for "), el("code", null, s.spec));
  pane.appendChild(specLine);

  if (s.failed) {
    pane.appendChild(el("p", "loop-error", "The setup could not be read. Go back and try again."));
  } else if (!s.loaded) {
    const wait = el("p", "dash-working");
    wait.append(el("span", "spinner tiny"), el("span", null, "Loading the setup..."));
    pane.appendChild(wait);
  } else {
    drawBody(pane, s);
  }

  const actions = el("div", "confirm-actions");
  const back = el("button", "btn ghost", "Back");
  back.type = "button";
  back.addEventListener("click", close);
  actions.appendChild(back);
  const help = el("button", "linky loop-help", "How the loop works");
  help.type = "button";
  help.addEventListener("click", () => hooks.openHelpOn("loop"));
  actions.appendChild(help);
  pane.appendChild(actions);
  main.appendChild(pane);
}

/**
 * The rising-bar badge the Subagents settings and tab wear for a strength level: bars up to
 * `level` (1 to 3) are on. Level 0 (Match my session) has no rank, so it draws
 * three flat bars with the middle one lighter. `text` adds the name after the bars.
 */
export function strengthBadge(level, text) {
  const chip = el("span", `sa-badge lvl-${level}`);
  chip.appendChild(strengthBars(level));
  if (text) chip.appendChild(document.createTextNode(text));
  return chip;
}

function strengthBars(level) {
  const bars = el("span", level ? "sa-bars" : "sa-bars is-flat");
  bars.setAttribute("aria-hidden", "true");
  for (let i = 1; i <= 3; i++) bars.appendChild(el("i", level && i <= level ? "on" : null));
  return bars;
}

const SVG_NS = "http://www.w3.org/2000/svg";
let lineGrid = null;
let lineWatching = false;
// The grid can change width with no window resize (Preferences' page width): watch the grid itself too.
const lineObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => redrawLine()) : null;

function svgPart(name, attrs) {
  const part = document.createElementNS(SVG_NS, name);
  for (const [k, v] of Object.entries(attrs)) part.setAttribute(k, String(v));
  return part;
}

/**
 * Draw the strength line into the grid's SVG from where the checked nodes sit:
 * a dashed column line per strength, then a square-step path from each row's
 * picked node to the next. Derived from the DOM on every call, so it cannot
 * disagree with the radios.
 */
export function drawStrengthLine(grid) {
  const svg = grid && grid.querySelector(".loop-strength-line");
  if (!svg) return;
  svg.replaceChildren();
  const gr = grid.getBoundingClientRect();
  const nodes = [...grid.querySelectorAll(".loop-strength-row input:checked + .loop-strength-node")];
  if (nodes.length < 2 || !gr.width) return;
  svg.setAttribute("viewBox", `0 0 ${gr.width} ${gr.height}`);
  const pts = nodes.map((n) => {
    const b = n.getBoundingClientRect();
    return { x: b.left - gr.left + b.width / 2, y: b.top - gr.top + b.height / 2 };
  });
  const top = grid.querySelector(".loop-strength-row").getBoundingClientRect().top - gr.top;
  grid.querySelectorAll(".loop-strength-head .loop-strength-chip").forEach((chip, k) => {
    const b = chip.getBoundingClientRect();
    const x = b.left - gr.left + b.width / 2;
    svg.appendChild(svgPart("line", { class: `col lvl-${k}`, x1: x, x2: x, y1: top, y2: gr.height }));
  });
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const p = pts[i];
    // The run across sits at the top of the next node's cell, so it stays clear of a phase name above the cells.
    const m = nodes[i].parentElement.getBoundingClientRect().top - gr.top;
    let d = `M${a.x} ${a.y}V${p.y}`;
    if (a.x !== p.x) {
      const r = Math.min(8, Math.abs(p.x - a.x) / 2);
      const dir = p.x > a.x ? 1 : -1;
      d = `M${a.x} ${a.y}V${m - r}Q${a.x} ${m} ${a.x + dir * r} ${m}H${p.x - dir * r}Q${p.x} ${m} ${p.x} ${m + r}V${p.y}`;
    }
    svg.appendChild(svgPart("path", { class: "step", d }));
  }
}

function redrawLine() {
  if (lineGrid && lineGrid.isConnected) drawStrengthLine(lineGrid);
  else stopWatchingLine();
}

function stopWatchingLine() {
  lineGrid = null;
  if (lineWatching) window.removeEventListener("resize", redrawLine);
  if (lineObserver) lineObserver.disconnect();
  lineWatching = false;
}

/** Draw once layout exists, and again on resize (the window's or the grid's) and when fonts load; stop once the grid is gone. */
function watchStrengthLine(grid) {
  lineGrid = grid;
  if (!lineWatching) window.addEventListener("resize", redrawLine);
  lineWatching = true;
  if (lineObserver) lineObserver.observe(grid);
  requestAnimationFrame(redrawLine);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(redrawLine);
}

/**
 * Suggest for me: ask the dashboard's agent to pick a strength per phase left.
 * It goes as a `__loopSuggest` send (no hop: the agent stays the dashboard),
 * carrying the phases and the words this agent has mapped; the agent reads the
 * phase files and posts `loopSuggest` back, which applySuggestion() fills in.
 */
async function askForSuggestion(s, words) {
  if (s.suggest || page.pendingResult || page.gone || agentClosed()) return;
  const id = "ls-" + Date.now().toString(36);
  const mine = { id, timer: 0 };
  s.suggest = mine;
  s.suggestNote = "";
  mine.timer = setTimeout(() => {
    if (s.suggest !== mine) return;
    s.suggest = null;
    refocusSuggest = true;
    s.suggestNote = "The agent did not answer in time. Your picks are as they were.";
    redraw();
  }, SUGGEST_WAIT_MS);
  redraw();
  const action = {
    i: "__loopSuggest",
    type: "loopSuggest",
    id,
    spec: s.spec,
    phases: s.facts.phasesLeft.map((p) => ({ n: p.n, name: p.name })),
    strengths: words,
  };
  try {
    const res = await fetch("submit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actions: [action], reply: `Suggest a strength for each phase left in ${s.spec}.` }),
    });
    if (!res.ok) throw new Error(String(res.status));
    page.pendingResult = true;
    saveNow();
  } catch {
    if (s.suggest !== mine) return;
    clearTimeout(mine.timer);
    s.suggest = null;
    refocusSuggest = true;
    s.suggestNote = "The agent could not be asked just now. Try again in a moment.";
    redraw();
  }
}

/** Fill in the agent's answer to this screen's own request: mapped words only, a reason per row. */
function applySuggestion(s, answer, resolved) {
  clearTimeout(s.suggest.timer);
  s.suggest = null;
  refocusSuggest = true;
  s.why = {};
  const picks = Array.isArray(answer.picks) ? answer.picks : [];
  for (const p of s.facts.phasesLeft) {
    const hit = picks.find((x) => x && x.n === p.n);
    if (!hit || typeof hit.strength !== "string") continue;
    if (hit.strength && !(resolved && resolved[hit.strength])) continue;
    setPick(s.form, s.spec, p, hit.strength);
    if (typeof hit.why === "string" && hit.why.trim()) s.why[p.n] = hit.why.trim();
  }
  s.problems = [];
}

/** The "Strength per phase" field: the toggle, Set all to, and one row per phase left. */
export function strengthField(s, redo) {
  stopWatchingLine();
  const f = s.form;
  const resolved = s.facts.resolved;
  const box = field("Strength per phase");
  const mapped = hasMapping(resolved);
  const loading = resolved === undefined;
  const off = !loading && !mapped;
  const sw = toggle("loop-phase-strength", "Set strength per phase", f.phaseStrength && !off, (v) => ((f.phaseStrength = v), redo()));
  if (off) {
    sw.classList.add("is-gray");
    sw.querySelector("input").disabled = true;
  }
  box.appendChild(sw);
  if (off) {
    const line = el("p", "loop-hint loop-strength-none");
    line.append("This agent has no strengths mapped yet. ");
    const link = el("button", "linky", "Map them in Agents & models");
    link.type = "button";
    link.addEventListener("click", () => hooks.openPrefs("agents"));
    line.appendChild(link);
    box.appendChild(line);
    return box;
  }
  if (loading) {
    box.appendChild(el("p", "loop-hint", "Asking the app which agent this loop uses..."));
    return box;
  }
  if (!f.phaseStrength) return box;

  const answer = page.S && page.S.loopSuggest;
  if (s.suggest && answer && answer.id === s.suggest.id && answer.spec === s.spec) applySuggestion(s, answer, resolved);
  const busy = Boolean(s.suggest);
  if (busy) {
    box.classList.add("is-suggesting");
    box.setAttribute("aria-busy", "true");
    sw.querySelector("input").disabled = true;
  }

  // An unmapped word stays in the list, grayed, so a saved one is seen and changed.
  const options = [
    ["", MATCH_SESSION],
    ...STRENGTH_WORDS.map(([word, label]) => [word, resolved[word] ? label : label + " (not mapped)", !resolved[word]]),
  ];
  const all = el("div", "loop-strength-all");
  all.appendChild(el("label", "loop-strength-label", "Set all to"));
  all.firstChild.htmlFor = "loop-strength-all";
  const everyone = select("loop-strength-all", "Set all phases to", [["-", "Choose..."], ...options.map(([v, t, d]) => [v === "" ? "match" : v, t, d])], "-", (v) => {
    if (v === "-") return;
    for (const p of s.facts.phasesLeft) setPick(f, s.spec, p, v === "match" ? "" : v);
    s.why = {};
    redraw();
  });
  everyone.disabled = busy;
  all.appendChild(everyone);
  const words = STRENGTH_WORDS.map(([word]) => word).filter((word) => resolved[word]);
  const suggest = el("button", "btn loop-strength-suggest", "Suggest for me");
  suggest.type = "button";
  suggest.id = "loop-strength-suggest";
  suggest.dataset.keepFocus = "true"; // a redraw keeps its focus, as a field's (withFocus)
  suggest.title = agentClosed() ? AGENT_CLOSED_WHY : "The agent reads each phase and picks a strength for it";
  suggest.disabled = busy || page.pendingResult || page.gone || agentClosed() || !s.facts.phasesLeft.length;
  suggest.addEventListener("click", () => askForSuggestion(s, words));
  all.appendChild(suggest);
  if (refocusSuggest && !busy) {
    refocusSuggest = false;
    // Only when nothing else took focus meanwhile: the busy redraw dropped it on the body.
    requestAnimationFrame(() => {
      const a = document.activeElement;
      // Looked up now: another draw since then replaced this one's button.
      if (!a || a === document.body) document.getElementById(suggest.id)?.focus();
    });
  }
  box.appendChild(all);
  if (s.suggestNote && !busy) box.appendChild(el("p", "loop-hint loop-suggest-note", s.suggestNote));

  // One column per option, in rank order: level 0 is Match my session.
  const columns = [["", MATCH_SESSION], ...STRENGTH_WORDS].map(([value, label], level) => ({ value, label, level, mapped: value === "" || Boolean(resolved[value]) }));
  const grid = el("div", "loop-strength-grid");
  const line = svgPart("svg", { class: "loop-strength-line", "aria-hidden": "true", focusable: "false" });
  const head = el("div", "loop-strength-head");
  head.appendChild(el("span", "loop-strength-spacer"));
  for (const c of columns) {
    const chip = strengthBadge(c.level, c.mapped ? c.label : `${c.label} (not mapped)`);
    chip.classList.add("loop-strength-chip");
    if (!c.mapped) chip.classList.add("is-unmapped");
    head.appendChild(chip);
  }
  head.appendChild(el("span", "loop-strength-spacer"));
  grid.appendChild(head);

  const rows = el("div", "loop-strength-rows");
  for (const p of s.facts.phasesLeft) {
    const word = pickOf(f, s.spec, p);
    const row = el("div", "loop-strength-row");
    row.dataset.phase = String(p.n);
    row.setAttribute("role", "radiogroup");
    row.setAttribute("aria-label", `Phase ${p.n} strength`);
    row.appendChild(el("span", "loop-strength-phase", `Phase ${p.n}: ${p.name}`));
    for (const c of columns) {
      const cell = el("label", `loop-strength-cell lvl-${c.level}${c.mapped ? "" : " is-unmapped"}`);
      const input = el("input");
      input.type = "radio";
      input.name = `loop-strength-${p.n}`;
      input.id = `loop-strength-${p.n}-${c.value || "match"}`;
      input.value = c.value;
      input.checked = word === c.value;
      input.disabled = !c.mapped || busy;
      input.setAttribute("aria-label", `Phase ${p.n} ${c.label}`);
      input.addEventListener("change", () => {
        if (!input.checked) return;
        setPick(f, s.spec, p, c.value);
        delete s.why[p.n];
        s.problems = [];
        justPicked = input.id; // only this redraw plays the grow
        redraw();
        justPicked = "";
      });
      const node = el("span", "loop-strength-node" + (input.id === justPicked ? " is-picked" : ""));
      node.appendChild(strengthBars(c.level));
      cell.append(input, node);
      row.appendChild(cell);
    }
    row.appendChild(el("span", "loop-strength-model", pickModelText(resolved, word, page.loopFacts)));
    if (s.why[p.n]) row.appendChild(el("span", "loop-strength-why", s.why[p.n]));
    rows.appendChild(row);
  }
  grid.appendChild(rows);
  if (s.facts.phasesLeft.length >= 2) {
    grid.prepend(line);
    watchStrengthLine(grid);
  }
  box.appendChild(grid);
  if (busy) {
    const veil = el("div", "loop-suggest-overlay");
    veil.setAttribute("role", "status");
    veil.append(el("span", "spinner"), el("span", null, "The agent is reading each phase and picking a strength..."));
    box.appendChild(veil);
  }
  return box;
}

function drawBody(pane, s) {
  const f = s.form;
  ensureResolved(s);
  const redo = () => {
    s.problems = [];
    redraw();
  };

  // What the app will do, in three plain lines (FR-3).
  const lines = el("div", "loop-lines");
  for (const text of [
    "The app builds each remaining phase in a fresh agent session, one after another, while you are away.",
    "After each phase it checks the work, marks it done and, if you chose, commits it to this branch. " + (f.pushChecks ? "It pushes only for tasks with a Loop: line." : "It never pushes."),
    "You can watch, play an Activity or stop it at any time from the banner at the top of the window.",
  ]) {
    lines.appendChild(el("p", "loop-line", text));
  }
  pane.appendChild(lines);

  // The read-only facts (FR-3).
  const facts = el("dl", "loop-facts");
  const left = s.facts.phasesLeft;
  factRow(facts, "Phases left", left.length ? left.map((p) => `Phase ${p.n}: ${p.name}`).join("\n") : "None");
  factRow(facts, "Building", agentLine(page.loopFacts, "building"));
  factRow(facts, "Reviewing", f.review ? agentLine(page.loopFacts, "reviewing") : "Review is off");
  factRow(facts, "Branch", s.facts.branch || "unknown");
  factRow(facts, "Uncommitted changes", s.facts.pending === null ? "unknown" : String(s.facts.pending));
  pane.appendChild(facts);
  const boards = boardsPendingLine(s.facts.boardsPending);
  if (boards) pane.appendChild(el("p", "loop-line", boards));

  // The fields (FR-2, FR-4).
  const form = el("div", "loop-form");

  form.appendChild(strengthField(s, redo));

  const review = field("Review");
  review.appendChild(toggle("loop-review", "Review each phase with a fresh agent before it counts", f.review, (v) => ((f.review = v), redo())));
  review.appendChild(roundsField(f));
  form.appendChild(review);

  if (f.review) {
    const fix = field("Fix findings");
    fix.appendChild(
      radios(
        "fixmode",
        [
          ["smart", "Smart pick", SMART_DETAIL],
          ["levels", "By level", "The agent fixes every finding at the levels you tick."],
        ],
        f.fixMode,
        (v) => ((f.fixMode = v), redo())
      )
    );
    if (f.fixMode === "levels") {
      const row = el("div", "loop-ticks");
      for (const [key, text] of LEVELS) {
        row.appendChild(
          toggle(`loop-fix-${key}`, text, f.fix.includes(key), (on) => {
            f.fix = LEVELS.map(([k]) => k).filter((k) => (k === key ? on : f.fix.includes(k)));
            redo();
          })
        );
      }
      fix.appendChild(row);
    }
    form.appendChild(fix);
  }

  const ask = field("When a phase asks something");
  ask.appendChild(radios("onquestion", ON_QUESTION, f.onQuestion, (v) => ((f.onQuestion = v), redo())));
  form.appendChild(ask);

  const after = field("After the last phase");
  after.appendChild(radios("afterlast", AFTER_LAST, f.afterLast, (v) => ((f.afterLast = v), redo())));
  form.appendChild(after);

  form.appendChild(notifyFields(s, f, { onTest: () => sendTest(s) }));

  const check = field("Quick check", "A command the app runs after each phase, such as npm run build. The page never runs it.");
  const checkInput = el("input", "is-compact loop-text");
  checkInput.type = "text";
  checkInput.id = "loop-quickcheck";
  checkInput.value = f.quickCheck;
  checkInput.placeholder = "npm run build";
  checkInput.maxLength = 500;
  checkInput.setAttribute("aria-label", "Quick check command");
  const checkWarn = el("p", "loop-warn", "No check runs after each phase.");
  checkWarn.hidden = f.quickCheck.trim() !== "";
  checkInput.addEventListener("input", () => {
    f.quickCheck = checkInput.value.replace(/[\r\n]+/g, " ");
    checkWarn.hidden = f.quickCheck.trim() !== "";
  });
  check.append(checkInput, checkWarn);
  form.appendChild(check);

  const retry = field("If a phase crashes or goes quiet");
  retry.appendChild(toggle("loop-retry", "Retry it once", f.retryOnce, (v) => ((f.retryOnce = v), redo())));
  retry.appendChild(silenceField(f));
  retry.appendChild(el("p", "loop-hint", "No activity means no file changes, in the project or the agent's session, so allow for your slowest build or test run. Waiting on your answer does not count."));
  form.appendChild(retry);

  const commit = field("Commit");
  commit.appendChild(
    toggle("loop-commit", "Commit each phase to the current branch", f.commit, (v) => {
      f.commit = v;
      if (!v) f.pushChecks = false;
      redo();
    })
  );
  pushParts(commit, f, redo);
  form.appendChild(commit);

  pane.appendChild(form);

  // Start and the one line saying why it is grayed (FR-5).
  const block = startBlock(f, s.facts, page.loopFacts);
  const gated = Boolean(block);
  const foot = el("div", "loop-start");
  if (gated) {
    const why = el("p", "loop-why", block);
    why.setAttribute("role", "status");
    foot.appendChild(why);
    if ((f.commit && s.facts.pending > 0) || block === pushBlock(f, s.facts)) foot.appendChild(gitButton());
  }
  if (s.problems.length) {
    const bad = el("ul", "loop-problems");
    for (const p of s.problems) bad.appendChild(el("li", null, p));
    foot.appendChild(bad);
  }
  const waiting = s.starting && !page.loopStart;
  if (waiting) foot.appendChild(el("p", "loop-why", "Waiting for the app's confirm..."));
  if (page.loopStart && !page.loopStart.ok) foot.appendChild(el("p", "loop-error", page.loopStart.error));
  if (page.loopStart && page.loopStart.ok) foot.appendChild(el("p", "loop-why", "The loop is starting..."));
  const start = el("button", "btn primary", "Start the loop");
  start.type = "button";
  start.id = "loop-start";
  start.disabled = gated || waiting || page.gone || page.pendingResult || Boolean(page.loopStart && page.loopStart.ok);
  start.addEventListener("click", () => startLoop(s));
  foot.appendChild(start);
  pane.appendChild(foot);
}

/** "Push and wait for checks" under Commit each phase, grayed without it, with the wait only while ticked. */
function pushParts(box, f, redo) {
  const sw = toggle("loop-push-checks", "Push and wait for checks", f.commit && f.pushChecks, (v) => ((f.pushChecks = v), redo()));
  if (!f.commit) {
    sw.classList.add("is-gray");
    sw.querySelector("input").disabled = true;
  }
  box.appendChild(sw);
  const hint = f.commit
    ? "For tasks with a Loop: line: push this branch, start the workflow the task names, wait for the checks, note the run in the phase's Notes and tick the task. Never main, never a force push."
    : "Needs Commit each phase: there is no phase commit to push.";
  box.appendChild(el("p", "loop-hint", hint));
  if (!f.commit || !f.pushChecks) return;
  const wait = el("label", "loop-number");
  wait.appendChild(el("span", null, "Wait for checks up to"));
  const input = el("input", "is-compact loop-text loop-narrow");
  input.type = "number";
  input.id = "loop-checks-minutes";
  input.min = "5";
  input.max = "240";
  input.step = "1";
  input.value = String(f.checksMinutes);
  input.addEventListener("input", () => {
    f.checksMinutes = Number(input.value);
  });
  wait.append(input, el("span", null, "minutes"));
  box.appendChild(wait);
}

function gitButton() {
  const b = el("button", "btn", "Open the Git board");
  b.type = "button";
  b.disabled = agentClosed();
  if (b.disabled) b.title = AGENT_CLOSED_WHY;
  b.addEventListener("click", () => {
    const entry = SKILL_CATALOG.find((e) => e.skill === "plan2code-git");
    if (entry) hooks.launchSkill(entry);
  });
  return b;
}

/** "Review rounds per phase": fresh reviewer rounds after a phase's own review, off with Review. */
function roundsField(f) {
  const box = el("label", "loop-number");
  box.appendChild(el("span", null, "Review rounds per phase"));
  const input = el("input", "is-compact loop-text loop-narrow");
  input.type = "number";
  input.id = "loop-review-rounds";
  input.min = "0";
  input.max = "6";
  input.step = "1";
  input.value = String(f.reviewRounds);
  input.disabled = !f.review;
  input.addEventListener("input", () => {
    f.reviewRounds = Number(input.value);
  });
  box.appendChild(input);
  const wrap = el("div", null);
  wrap.appendChild(box);
  wrap.appendChild(
    el("p", "loop-hint", f.review ? "When a phase's own review leaves a Critical or a Warning, fresh reviewers run up to this many more rounds before the phase is committed. 0 turns them off." : "Applies only with Review on")
  );
  return wrap;
}

/** The form as the console saves it (exported for the page tests). */
export function setupBody(f, s) {
  const body = { ...f, quickCheck: f.quickCheck.trim(), notifyUrl: f.notifyUrl.trim(), notifyParam: f.notifyParam.trim() || DEFAULT_NOTIFY_PARAM };
  // The wait field is hidden with the box off: a bad number left in it must not refuse the save.
  if (!f.pushChecks && !(Number.isInteger(f.checksMinutes) && f.checksMinutes >= 5 && f.checksMinutes <= 240)) body.checksMinutes = 60;
  // Only this spec's key changes: its rows that are not Match my session. With the
  // toggle off, or an agent with nothing mapped, the saved picks stay as they are
  // but the loop is told nothing about strengths (NFR-3).
  const strengths = structuredClone(f.strengths || {});
  const mine = (strengths[s.spec] || []).filter((p) => p.strength);
  if (mine.length) strengths[s.spec] = mine;
  else delete strengths[s.spec];
  body.strengths = strengths;
  body.phaseStrength = f.phaseStrength && hasMapping(s.facts.resolved);
  return body;
}

/**
 * Send a test: save, so the app can read what is on screen, then ask it. The
 * message names nothing: the app takes the address from the saved setup and
 * confirms it in its own dialog, as it does for Start.
 */
async function sendTest(s) {
  const f = s.form;
  if (!f.notifyUrl.trim() || notifyProblem(f.notifyUrl, f.notifyParam, f.notifyKind) || (page.loopNotifyTest && page.loopNotifyTest.waiting)) return;
  s.problems = [];
  page.loopNotifyTest = { waiting: true };
  redraw();
  const { status, body: answer } = await postJson("loop-setup", setupBody(f, s));
  if (page.loopSetup !== s) return;
  if (status !== 200 || !answer || answer.ok !== true) {
    page.loopNotifyTest = null;
    s.problems = Array.isArray(answer && answer.problems) && answer.problems.length ? answer.problems : ["The setup could not be saved. Try again."];
    redraw();
    return;
  }
  tellApp("loop-notify-test");
}

async function startLoop(s) {
  const f = s.form;
  if (startBlock(f, s.facts, page.loopFacts) || (s.starting && !page.loopStart)) return;
  s.problems = [];
  page.loopStart = null;
  s.starting = true;
  redraw();
  const { status, body: answer } = await postJson("loop-setup", setupBody(f, s));
  if (page.loopSetup !== s) return;
  if (status !== 200 || !answer || answer.ok !== true) {
    s.starting = false;
    s.problems = Array.isArray(answer && answer.problems) && answer.problems.length ? answer.problems : ["The setup could not be saved. Try again."];
    redraw();
    return;
  }
  tellApp("loop-start", { spec: s.spec, ...(s.handoff ? { handoff: s.handoff } : {}) });
  redraw();
}
