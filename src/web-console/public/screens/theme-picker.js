// Plan2Code Web Console - the Theme section of User Preferences,
// Appearance: one card per theme (Built-in, then Yours), a click that applies
// and saves with Undo, the selected card's actions (Make a copy, Delete), the
// broken and warning lines, and the ways back to Default (the Use Default
// button, the key core.js wires and the console's `theme default` command),
// whose button and note are drawn in fixed colors no theme can restyle.
// Make a theme, Import, Export and Fix it start the Themes skill in this
// session, asking first when another skill is running (FR-32).

import { activeThemeInfo, applyLooks, effectiveTheme, looks, reloadLooks, renderSwatches, saveLooks, setThemeLink } from "../looks.js";
import { dropPreview } from "../draft-tiles.js";
import { DEFAULT_ACCENT } from "../palette.js";
import { groupThemes, switchedNote } from "../themes.js";
import { themeCardNode, wireThemeCardKeys } from "../theme-cards.js";
import { RESET_UNDO_MS } from "../prefs.js";
import { el } from "../render.js";
import { launchReply, workflowTitle } from "../answers.js";
import { skillByName } from "../skills.js";
import { AGENT_CLOSED_WHY } from "../labels.js";
import { agentClosed, pressMark } from "../selectors.js";
import { bootData, page, redraw, saveNow } from "../state.js";
import { lessonsWorking, LESSONS_WORKING } from "../selectors.js";

const $ = (id) => document.getElementById(id);

export const DEFAULT_THEME_ID = "builtin/default";

// The last /themes answer ({ active, themes }), the card the person selected
// (it may be broken, so not applied), and the theme whose Delete is asking.
let listed = null;
let selectedId = null;
let confirmingDelete = null;
let loadError = "";
let loadSeq = 0;
// The highlight the list's card colors were built with (a theme using the
// person's highlight bakes it in): a different one means reading it again.
let listedAccent = null;
// What the detail area says after an action (a failed copy or delete).
let detailError = "";
// A Themes launch waiting on "Go ahead?" ({ task, theme }), while another
// skill is mid-run.
let launchAsk = null;

// The theme in use: the server's word once it has given it, else the saved id.
const activeId = () => (activeThemeInfo && activeThemeInfo.id) || (listed && listed.active) || looks.themeId || DEFAULT_THEME_ID;

const entryOf = (id) => (listed ? listed.themes.find((t) => t.id === id) : null) || null;

// Read the list again (each time Appearance opens) and draw it.
export async function loadThemePicker() {
  const seq = ++loadSeq;
  launchAsk = null;
  launchError = "";
  try {
    const res = await fetch("themes");
    if (!res.ok) throw new Error(String(res.status));
    const data = await res.json();
    if (seq !== loadSeq) return;
    listed = { active: data.active, themes: Array.isArray(data.themes) ? data.themes : [] };
    listedAccent = looks.accent;
    loadError = "";
  } catch {
    if (seq !== loadSeq) return;
    loadError = "The themes could not be read. Use Default still works.";
  }
  if (!selectedId || !entryOf(selectedId)) selectedId = activeId();
  drawPicker();
}

// The picker follows a theme change made anywhere (a card, Undo, Use Default,
// the key, the console command): looks.js calls this once the server answered.
// Mode, the system's light or dark and the highlight call it too, since a
// card draws the half on screen in the person's highlight.
export function themeChanged() {
  if (!listed) return;
  if (looks.accent !== listedAccent) loadThemePicker();
  else drawPicker();
}

/* -------------------------------------------------------------- the cards */

function cardFor(entry, active) {
  return themeCardNode(entry, { selected: entry.id === selectedId, active: entry.id === active, mode: effectiveTheme(), onPick: pickCard });
}

function drawPicker() {
  const active = activeId();
  const { builtin, yours } = groupThemes(listed ? listed.themes : []);
  // The cards are drawn anew; a card that had focus keeps it in its new copy,
  // so a keyboard user stays where they were.
  const focused = document.activeElement && document.activeElement.closest ? document.activeElement.closest(".theme-card") : null;
  const focusedId = focused ? focused.dataset.themeId : null;
  $("theme-list-builtin").replaceChildren(...builtin.map((t) => cardFor(t, active)));
  $("theme-list-yours").replaceChildren(...yours.map((t) => cardFor(t, active)));
  $("theme-group-yours").hidden = !yours.length;
  drawDetail();
  if (focusedId) focusCard(focusedId);
}

/* ------------------------------------------------------------ applying */

// Apply a theme by id and save it: the server builds its stylesheet and
// looks.js swaps the link once it answers. A theme naming a default highlight
// starts the pick there; the swatches still change it after.
function applyTheme(id) {
  looks.themeId = id;
  const entry = entryOf(id);
  if (entry && entry.defaultAccent) looks.accent = entry.defaultAccent;
  return saveLooks();
}

// A click: a broken theme is selected and never applied; any other applies
// at once, with "Switched to <name>. Undo".
function pickCard(id) {
  const entry = entryOf(id);
  if (!entry) return;
  if (!entry.broken) dropPreview();
  selectedId = id;
  confirmingDelete = null;
  detailError = "";
  if (entry.broken || id === activeId()) {
    // The theme in use, picked while a Themes skill draft is up: back to it.
    // Its default accent lands too, so a deliberate pick gets an Undo.
    if (!entry.broken && draftShowing) {
      const beforeAccent = looks.accent;
      endDraft(id);
      if (looks.accent !== beforeAccent) {
        showWayBack(switchedNote(entry.name), () => {
          looks.accent = beforeAccent;
          saveLooks();
          drawPicker();
        });
      }
    }
    drawPicker();
    focusCard(id);
    return;
  }
  const before = { themeId: looks.themeId, accent: looks.accent };
  // Saving a themeId ends any Themes skill draft on preview (routes.mjs).
  draftShowing = false;
  applyTheme(id);
  drawPicker();
  focusCard(id);
  showWayBack(switchedNote(entry.name), () => {
    selectedId = before.themeId;
    // Back exactly as it was: the pick's accent comes back, not the old
    // theme's own default.
    looks.themeId = before.themeId;
    looks.accent = before.accent;
    saveLooks();
    drawPicker();
  });
}

function focusCard(id) {
  const card = $("theme-cards").querySelector(`.theme-card[data-theme-id="${CSS.escape(id)}"]`);
  if (card) card.focus();
}

// Use Default, the key and the console command all land here: Default at once,
// the theme left as it was in the picker, and Undo for a few seconds.
export function useDefault() {
  dropPreview();
  const before = { themeId: looks.themeId, accent: looks.accent };
  const onDraft = draftShowing;
  const changed = before.themeId !== DEFAULT_THEME_ID || activeId() !== DEFAULT_THEME_ID || onDraft;
  // Saved Default already, with a draft up: saving the same id posts nothing,
  // so the draft is ended by saying Default to the server directly.
  if (before.themeId === DEFAULT_THEME_ID && onDraft) endDraft(DEFAULT_THEME_ID);
  else if (changed) applyTheme(DEFAULT_THEME_ID);
  draftShowing = false;
  selectedId = DEFAULT_THEME_ID;
  confirmingDelete = null;
  if (listed) drawPicker();
  if (!changed) {
    showWayBack("Already on Default.", null);
    return;
  }
  showWayBack(
    switchedNote("Default"),
    wayBackChanged(before)
      ? () => {
          selectedId = before.themeId;
          looks.themeId = before.themeId;
          looks.accent = before.accent;
          saveLooks();
          if (listed) drawPicker();
        }
      : null
  );
}

// The accent a reset to Default writes (its theme's own default, ocean when
// the list has not loaded): an Undo is owed whenever the look actually moves.
const wayBackChanged = (before) =>
  before.themeId !== DEFAULT_THEME_ID ||
  before.accent !== ((entryOf(DEFAULT_THEME_ID) || {}).defaultAccent || DEFAULT_ACCENT);

// The console's `theme default` writes { theme: { reset } } into the session:
// once per new reset, read looks.json again (it already says Default) and say
// so, with Undo. The first state a page sees only sets the baseline.
let seenReset;
export function noticeThemeReset(theme, firstLoad) {
  const reset = theme && typeof theme.reset === "string" ? theme.reset : null;
  if (firstLoad || seenReset === undefined) {
    seenReset = reset;
    return;
  }
  if (!reset || reset === seenReset) return;
  seenReset = reset;
  dropPreview();
  const before = { themeId: looks.themeId, accent: looks.accent };
  reloadLooks().then((read) => {
    if (!read) return;
    selectedId = DEFAULT_THEME_ID;
    if (listed) drawPicker();
    showWayBack(
      switchedNote("Default"),
      wayBackChanged(before)
        ? () => {
            selectedId = before.themeId;
            looks.themeId = before.themeId;
            looks.accent = before.accent;
            saveLooks();
            if (listed) drawPicker();
          }
        : null
    );
  });
}

// Random theme each time the console opens: the page whose first paint the
// server rolled (boot data `randomRoll`, routes.mjs) names the theme once,
// with Undo back to the theme and highlight from before the roll. The roll is
// recorded against this session, so the Undo holds until the next one.
let rollNoticed = false;
export function noticeRandomRoll() {
  if (rollNoticed) return;
  rollNoticed = true;
  const boot = bootData();
  const roll = boot && boot.randomRoll;
  if (!roll || typeof roll.name !== "string" || !roll.from || typeof roll.from.themeId !== "string") return;
  const from = roll.from;
  showWayBack(`Opened in ${roll.name}, picked at random.`, () => {
    selectedId = from.themeId;
    looks.themeId = from.themeId;
    // Sent even when the roll left it alone, or the server would put the
    // restored theme's own default highlight in its place.
    if (typeof from.accent === "string") looks.accent = from.accent;
    saveLooks(typeof from.accent === "string" ? ["accent"] : []);
    if (listed) drawPicker();
  });
}

// A Themes skill draft on preview (`console.mjs theme --draft` writes
// state.theme.draft): each new draft name, or its end (null), swaps the theme
// link, so a draft goes up the moment the skill puts it there. GET /looks
// answers with the address of what /theme.css now serves (the draft, or the
// saved theme). The first state a page sees only sets the baseline, and the
// link the server wrote into the first paint already holds any draft.
let seenDraft;
let draftShowing = false;
export function noticeThemeDraft(theme, firstLoad) {
  const draft = theme && typeof theme.draft === "string" ? theme.draft : null;
  if (firstLoad || seenDraft === undefined) {
    seenDraft = draft;
    draftShowing = Boolean(draft);
    return;
  }
  if (draft === seenDraft) return;
  seenDraft = draft;
  draftShowing = Boolean(draft);
  relinkTheme(draft);
}

// Follow what /theme.css serves now. With no looks.json yet, GET /looks has
// nothing to say: a fresh address makes the browser ask for it.
function relinkTheme(draft) {
  reloadLooks().then((read) => {
    if (!read) setThemeLink(`theme.css?draft=${encodeURIComponent(draft || "none")}`);
  });
}

// End a draft's preview on the theme `id`: the server stops serving a draft
// once a themeId is saved through POST /looks, even the one already saved.
function endDraft(id) {
  draftShowing = false;
  const entry = entryOf(id);
  const set = entry && entry.defaultAccent ? { themeId: id, accent: entry.defaultAccent } : { themeId: id };
  // The page's accent follows what the file just got: a theme's own default.
  if (set.accent && set.accent !== looks.accent) {
    looks.accent = set.accent;
    applyLooks();
    renderSwatches();
  }
  fetch("looks", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ set }) })
    .catch(() => {})
    .finally(() => relinkTheme(null));
}

/* ------------------------------------------------- the selected card's detail */

const button = (text, cls, onClick) => {
  const b = el("button", cls, text);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
};

function drawDetail() {
  const box = $("theme-detail");
  const nodes = [];
  if (loadError) nodes.push(el("p", "theme-detail-line is-error", loadError));
  if (launchAsk) nodes.push(launchAskNode());
  if (launchError) nodes.push(el("p", "theme-detail-line is-error", launchError));
  const entry = entryOf(selectedId);
  if (entry) {
    if (entry.broken) {
      nodes.push(el("p", "theme-detail-line is-broken", `${entry.name} is broken: ${entry.broken}. The page keeps your last good look.`));
    } else if (entry.warnings && entry.warnings.length) {
      const list = el("ul", "theme-warnings");
      list.setAttribute("aria-label", `${entry.name} reads poorly in places`);
      for (const w of entry.warnings) list.append(el("li", null, w));
      nodes.push(list);
    }
    if (detailError) nodes.push(el("p", "theme-detail-line is-error", detailError));
    if (confirmingDelete === entry.id) {
      const ask = el("div", "theme-confirm");
      ask.setAttribute("role", "group");
      ask.setAttribute("aria-label", `Delete ${entry.name}?`);
      ask.append(
        el("p", "theme-detail-line", `Delete ${entry.name}? It moves to the hidden previous-versions folder, where the Themes skill can bring it back.`),
        button("Delete", "btn sm danger", () => deleteSelected(entry)),
        button("Keep it", "btn sm ghost", () => {
          confirmingDelete = null;
          drawDetail();
          focusCard(entry.id);
        })
      );
      nodes.push(ask);
    } else {
      const actions = el("div", "theme-actions");
      // Export and Fix it start the Themes skill on this theme.
      if (!entry.broken) actions.append(button("Export", "btn sm", () => startThemes("export", entry.id)));
      else if (entry.group !== "builtin") actions.append(button("Fix it with the Themes skill", "btn sm", () => startThemes("fix", entry.id)));
      if (entry.group === "builtin" && !entry.broken) actions.append(button("Make a copy", "btn sm", () => copySelected(entry)));
      if (entry.group !== "builtin") {
        actions.append(
          button("Delete", "btn sm ghost", () => {
            confirmingDelete = entry.id;
            detailError = "";
            drawDetail();
            const first = $("theme-detail").querySelector(".theme-confirm .btn");
            if (first) first.focus();
          })
        );
      }
      if ([...actions.children].some((b) => !b.hidden)) nodes.push(actions);
    }
  }
  box.replaceChildren(...nodes);
}

async function themeWrite(path, id) {
  try {
    const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }) });
    const reply = await res.json().catch(() => ({}));
    return res.ok ? reply : { error: reply.error || "failed" };
  } catch {
    return { error: "failed" };
  }
}

// Make a copy: a new theme in Yours, selected (not applied).
async function copySelected(entry) {
  const reply = await themeWrite("themes/copy", entry.id);
  if (reply.error) {
    detailError = `${entry.name} could not be copied.`;
    drawDetail();
    return;
  }
  selectedId = reply.id;
  detailError = "";
  await loadThemePicker();
  focusCard(reply.id);
}

// Delete one of Yours: the server moves the file aside, and switches looks.json
// to Default first when it was the theme in use; the page follows.
async function deleteSelected(entry) {
  const wasActive = entry.id === activeId() || entry.id === looks.themeId;
  const reply = await themeWrite("themes/delete", entry.id);
  confirmingDelete = null;
  if (reply.error) {
    detailError = `${entry.name} could not be deleted.`;
    drawDetail();
    return;
  }
  detailError = "";
  dropPreview();
  if (wasActive) {
    // The route already wrote Default; saving it here swaps the link and keeps
    // this tab's copy in step. No Undo: the theme it would go back to is gone.
    applyTheme(DEFAULT_THEME_ID);
    showWayBack(switchedNote("Default"), null);
  }
  selectedId = activeId() === entry.id ? DEFAULT_THEME_ID : activeId();
  await loadThemePicker();
  focusCard(selectedId);
}

/* ------------------------------------------------------------ the way back */

// "Switched to <name>. Undo", in the way back's fixed colors, for
// RESET_UNDO_MS. Inside Preferences it sits beside Use Default; anywhere else
// (the key, the console command) it shows over the page, in the top layer so
// no dialog hides it.
let noteTimer = null;

function toastHost() {
  let toast = $("theme-toast");
  if (!toast) {
    toast = el("div", "theme-fixed theme-fixed-note theme-toast");
    toast.id = "theme-toast";
    toast.setAttribute("role", "status");
    toast.setAttribute("popover", "manual");
    toast.hidden = true;
    document.body.append(toast);
  }
  return toast;
}

// Whether a node is showing as a popover. An engine without the Popover API
// throws on the selector, and then nothing is ever showing.
function popoverOpen(node) {
  if (typeof node.hidePopover !== "function") return false;
  try {
    return node.matches(":popover-open");
  } catch {
    return false;
  }
}

function hideNote(node) {
  if (!node) return;
  node.replaceChildren();
  node.hidden = true;
  if (popoverOpen(node)) {
    try {
      node.hidePopover();
    } catch {}
  }
}

// Where the note goes: beside Use Default while the Appearance tab is on
// screen, otherwise the page toast, placed inside the topmost open dialog
// (a modal dialog makes everything outside it inert, so Undo would not click).
function noteHost() {
  const appearance = $("prefs-panel-appearance");
  if ($("looks-modal").open && appearance && !appearance.hidden) return $("theme-note");
  const toast = toastHost();
  const dialogs = [...document.querySelectorAll("dialog[open]")];
  const parent = dialogs.length ? dialogs[dialogs.length - 1] : document.body;
  if (toast.parentElement !== parent) {
    hideNote(toast);
    parent.append(toast);
  }
  return toast;
}

export function showWayBack(text, undo) {
  clearTimeout(noteTimer);
  const host = noteHost();
  const inPrefs = host.id === "theme-note";
  hideNote(inPrefs ? $("theme-toast") : $("theme-note"));
  const parts = [document.createTextNode(text)];
  if (undo) {
    const b = el("button", "theme-fixed-undo", "Undo");
    b.type = "button";
    b.addEventListener("click", () => {
      clearTimeout(noteTimer);
      try {
        hideNote(host);
      } finally {
        undo();
      }
    });
    parts.push(document.createTextNode(" "), b);
  }
  host.replaceChildren(...parts);
  host.hidden = false;
  if (!inPrefs && typeof host.showPopover === "function" && !popoverOpen(host)) {
    try {
      host.showPopover();
    } catch {}
  }
  noteTimer = setTimeout(() => hideNote(host), RESET_UNDO_MS);
}

// Appearance's Random: Light or Dark and any working theme but the one in
// use, applied and saved at once, the dialog left open (and focus on the
// button) so the person can roll again. The line beside it names the look
// and offers Undo back to just before this roll.
function rollRandom() {
  const choices = (listed ? listed.themes : []).filter((t) => !t.broken && t.id !== activeId() && t.id !== looks.themeId);
  if (!choices.length) {
    showRandomNote(loadError || "There is no other theme to roll.", null);
    return;
  }
  const entry = choices[Math.floor(Math.random() * choices.length)];
  const mode = Math.random() < 0.5 ? "light" : "dark";
  dropPreview();
  const before = { themeId: looks.themeId, accent: looks.accent, theme: looks.theme };
  selectedId = entry.id;
  confirmingDelete = null;
  detailError = "";
  // Saving a themeId ends any Themes skill draft on preview (routes.mjs).
  draftShowing = false;
  looks.theme = mode;
  applyTheme(entry.id);
  drawPicker();
  // A one-half theme keeps the page in its half whatever the mode says.
  const halves = Array.isArray(entry.halves) ? entry.halves : ["light", "dark"];
  const half = halves.length === 1 ? `${halves[0]} only` : mode;
  showRandomNote(`Rolled ${entry.name}, ${half}.`, () => {
    selectedId = before.themeId;
    Object.assign(looks, before);
    saveLooks();
    drawPicker();
  });
}

function showRandomNote(text, undo) {
  const note = $("looks-random-note");
  const parts = [document.createTextNode(text)];
  if (undo) {
    const b = el("button", "help-link", "Undo");
    b.type = "button";
    b.addEventListener("click", () => {
      note.hidden = true;
      note.replaceChildren();
      undo();
      $("looks-random").focus();
    });
    parts.push(document.createTextNode(" "), b);
  }
  note.replaceChildren(...parts);
  note.hidden = false;
}

export function wireThemePicker() {
  wireThemeCardKeys($("theme-cards"));
  $("looks-random").addEventListener("click", rollRandom);
  $("theme-use-default").addEventListener("click", useDefault);
  $("theme-make").addEventListener("click", () => startThemes("make", null));
  $("theme-import").addEventListener("click", () => startThemes("import", null));
}

/* ------------------------------------------------------- the Themes skill */

const THEMES_SKILL = "plan2code-themes";
// Why a launch could not go (a send still being picked up, no agent, a failed
// send), shown in the detail area until the next action.
let launchError = "";

// The skill a launch would stop: the session's workflow while it is a skill
// that has not finished (the dashboard and a finished skill stop nothing).
function runningSkill() {
  const S = page.S;
  if (!S || S.workflow === "dashboard" || S.finish) return null;
  return S.workflow || null;
}

// A picker button: from the dashboard (or a finished skill) the launch goes at
// once; with another skill mid-run, the detail area asks first.
function startThemes(task, theme) {
  launchError = "";
  if (runningSkill()) {
    launchAsk = { task, theme };
    drawDetail();
    const first = $("theme-detail").querySelector(".theme-launch-ask .btn");
    if (first) first.focus();
    return;
  }
  sendThemesLaunch(task, theme);
}

function launchAskNode() {
  const name = workflowTitle(runningSkill()) || "the skill that is running";
  const ask = el("div", "theme-confirm theme-launch-ask");
  ask.setAttribute("role", "group");
  ask.setAttribute("aria-label", "Start Themes?");
  const { task, theme } = launchAsk;
  ask.append(
    el("p", "theme-detail-line", `Themes starts in this session and stops ${name}. Go ahead?`),
    button("Go ahead", "btn sm", () => {
      launchAsk = null;
      sendThemesLaunch(task, theme);
    }),
    button("Not now", "btn sm ghost", () => {
      launchAsk = null;
      drawDetail();
    })
  );
  return ask;
}

// The same send a dashboard card makes (screens/dashboard.js launchSkill()):
// a __launch the agent turns into a resume as the Themes skill, plus `task`
// and, for Export and Fix it, `theme`, which the skill starts on.
async function sendThemesLaunch(task, theme) {
  const entry = skillByName(THEMES_SKILL);
  if (!entry) return;
  if (agentClosed()) {
    launchError = AGENT_CLOSED_WHY;
    drawDetail();
    return;
  }
  if (page.gone || page.pendingResult || page.local.launching) {
    launchError = "Your last send is still being picked up. Try again in a moment.";
    drawDetail();
    return;
  }
  // The dashboard's Learning banner is mid-job: a launch now would cut it off.
  // Said here rather than grayed, since the picker is not redrawn when it ends.
  if (lessonsWorking()) {
    launchError = `${LESSONS_WORKING} Try again once it is done.`;
    drawDetail();
    return;
  }
  const title = entry.card ? entry.card.title : entry.label;
  const action = { i: "__launch", type: "launch", skill: entry.skill, workflow: entry.workflow, title, task };
  if (theme) action.theme = theme;
  const what = theme ? `${task} ${theme}` : task;
  const mark = pressMark();
  try {
    const res = await fetch("submit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actions: [action], reply: `${launchReply({ title, command: entry.command }, null)} Task: ${what}.` }),
    });
    if (!res.ok) throw new Error(String(res.status));
  } catch {
    launchError = "Themes did not start. Nothing was lost; try again.";
    drawDetail();
    return;
  }
  // On the dashboard the page shows its "Waking up" line until the resume
  // lands, as a card's launch does; elsewhere the skill's own send is pending.
  if (page.S && page.S.workflow === "dashboard") page.local.launching = { skill: entry.skill, title, at: Date.now(), mark };
  page.pendingResult = true;
  saveNow();
  const dialog = $("looks-modal");
  if (dialog && dialog.open) dialog.close();
  redraw();
}
