// Plan2Code Web Console - the User Preferences dialog: its tabs, the one way
// to open and close it, the Saved mark, Back to default for the tab on screen
// and the prompt that stops an unsaved agent edit being lost.

import { looks, onSwatchSaved, renderSwatches, resetLooks, saveLooks } from "../looks.js";
import { dropPreview } from "../draft-tiles.js";
import { ROLE_NOT_SET } from "../starters.js";
import { PREFS_TABS, RESET_UNDO_MS, prefsOpenTab, prefsResetScope } from "../prefs.js";
import { wireTabs } from "../tabs.js";
import { el, lightDismiss } from "../render.js";
import { hooks, page, redraw } from "../state.js";
import { loopDriving } from "../selectors.js";
import { postJson } from "../net.js";
import { NOT_CONNECTED } from "../labels.js";
import { skillFor } from "../skills.js";
import { offered } from "../subagents.js";
import {
  askingSubagents, buildSetAll, buildSubagentsTable, closeSubagentsRow, confirmSubagentsDiscard, keepEditingSubagents, subagentsDirty,
} from "../subagents-table.js";

const $ = (id) => document.getElementById(id);

let prefsTabs = null;

// Reset this tab only where the tab has looks to reset.
function showResetFor(id) {
  $("looks-reset").hidden = prefsResetScope(id) === null;
}

// The small mark at the top right of a fieldset, level with its legend:
// "Saved", fading, or the error in its place, kept until that fieldset saves
// again. `result` is what saveLooks() resolves, or a Promise of it; a `text`
// in it replaces the word Saved.
const markTimers = new WeakMap();
// How many times each mark has shown a reset, so a save begun before one knows.
const markResets = new WeakMap();

function clearMark(mark) {
  clearTimeout(markTimers.get(mark));
  if (mark.classList.contains("is-saved")) mark.textContent = "";
}

export async function markSaved(fieldset, result) {
  if (!fieldset) return;
  let mark = fieldset.querySelector(":scope > .prefs-saved");
  if (!mark) {
    mark = el("span", "prefs-saved");
    mark.setAttribute("role", "status");
    // Gone after the fade, or after the same time when motion is reduced and
    // no animation runs to say so (the timer below).
    mark.addEventListener("animationend", () => clearMark(mark));
    fieldset.appendChild(mark);
  }
  const resets = markResets.get(mark);
  const { ok, error, text } = (await result) || { ok: true };
  // Reset this tab came while this save was on its way: its Undo keeps the mark.
  if (markResets.get(mark) !== resets) return;
  // A newer save owns the mark: an earlier one's timer must not blank it.
  clearTimeout(markTimers.get(mark));
  mark.classList.remove("is-saved", "error", "is-reset");
  // Restart the fade when the same fieldset saves twice in a row.
  void mark.offsetWidth;
  if (ok) {
    mark.textContent = text || "Saved";
    mark.classList.add("is-saved");
    markTimers.set(mark, setTimeout(() => clearMark(mark), 2200));
  } else {
    mark.textContent = error || "Could not save.";
    mark.classList.add("error");
  }
}

// "Reset. Undo" in the mark's place after Reset this tab: the same corner as
// Saved, for a few seconds (RESET_UNDO_MS), with a button that puts the tab's values back.
// `saved` is the reset's own save: refused, its error takes the mark.
function markReset(fieldset, saved, undo) {
  if (!fieldset) return;
  let mark = fieldset.querySelector(":scope > .prefs-saved");
  if (!mark) {
    mark = el("span", "prefs-saved");
    mark.setAttribute("role", "status");
    fieldset.appendChild(mark);
  }
  clearTimeout(markTimers.get(mark));
  const reset = (markResets.get(mark) || 0) + 1;
  markResets.set(mark, reset);
  mark.classList.remove("is-saved", "error");
  mark.classList.add("is-reset");
  const button = el("button", "linky prefs-undo", "Undo");
  button.type = "button";
  const end = () => {
    clearTimeout(markTimers.get(mark));
    mark.classList.remove("is-reset");
    mark.textContent = "";
  };
  button.addEventListener("click", () => {
    end();
    undo();
  });
  mark.replaceChildren(document.createTextNode("Reset. "), button);
  markTimers.set(mark, setTimeout(end, RESET_UNDO_MS));
  saved.then((result) => {
    if (!result.ok && markResets.get(mark) === reset) markSaved(fieldset, result);
  });
}

/* ------------------------------------------------------- the Subagents tab */

const SUBAGENTS_ERRORS = {
  max: "Pick a number from 1 to 20.",
  "too-long": "The instruction is over 2,000 characters.",
  strength: "That strength is not one of the four choices.",
  "not-offered": "This skill does not use subagents.",
};

async function saveSubagents(body) {
  const res = await postJson("subagents", body);
  if (res.status === 200) return { ok: true, rows: res.body.rows };
  const lost = res.status === 403 || res.status === 0;
  return { ok: false, error: lost ? `${NOT_CONNECTED} Try again once it is back.` : SUBAGENTS_ERRORS[res.body.error] || "That did not save. Try again." };
}

// Read from the server each time the tab shows, so a change made in another
// window shows. `row` is the skill to open for editing. Only the newest load draws.
let subagentsLoad = 0;

async function loadSubagents(row) {
  const mine = ++subagentsLoad;
  let got = null;
  try {
    const res = await fetch("subagents");
    if (res.ok) got = await res.json();
  } catch {}
  // Left behind by a newer load, by another tab, or by a row opened meanwhile.
  if (mine !== subagentsLoad || prefsTabs.current() !== "subagents" || subagentsDirty()) return;
  closeSubagentsRow();
  const rows = (got && got.rows) || [];
  const locked = loopDriving();
  $("subagents-project").textContent = rows.length ? `Project: ${got.project}` : "";
  const note = $("subagents-note");
  note.hidden = rows.length > 0 && !locked;
  note.textContent = rows.length
    ? "The loop is running, so these cannot change until it ends."
    : "Subagents are set per project. Open Plan2Code in a project to change them.";
  $("subagents-all").replaceChildren();
  $("subagents-table").replaceChildren();
  if (!rows.length) return;

  const current = offered(page.S && page.S.workflow) ? page.S.workflow : null;
  const labels = Object.fromEntries(rows.map((r) => [r.workflow, skillFor(r.workflow).name]));
  const drawTable = (list) =>
    $("subagents-table").replaceChildren(buildSubagentsTable({ rows: list, current, labels, onSave: saveSubagents, locked }));
  drawTable(rows);
  const applyAll = async (body) => {
    const res = await saveSubagents(body);
    if (res.ok) {
      closeSubagentsRow();
      drawTable(res.rows);
    }
    return res;
  };
  $("subagents-all").replaceChildren(buildSetAll({ start: rows.find((r) => r.workflow === current) || rows[0], onSave: applyAll, locked }));
  if (row) $("subagents-table").querySelector(`[data-workflow="${CSS.escape(row)}"] .subs-edit`)?.click();
}

/* --------------------------------------------------------------- open, close */

// What had focus when the dialog opened, by id: a redraw behind the dialog
// may replace the element itself, and then the browser cannot hand focus back.
let openedFrom = "";

// Every way in: the gear, the dashboard's Set up preferences, the Subagents
// tab's Change, or a caller naming the tab it wants (and, on Subagents, the
// skill's `row` to open). Agents and models load each time it opens.
export function openPrefs(tab, { row } = {}) {
  openedFrom = document.activeElement ? document.activeElement.id : "";
  // A Random roll's line belongs to the visit it was rolled in.
  $("looks-random-note").hidden = true;
  // Space held under the pointer on the last visit (looks.js).
  $("looks-theme-section").style.removeProperty("--theme-hold");
  renderSwatches();
  hooks.loadAgentsView();
  prefsTabs.select(prefsOpenTab(tab));
  // The theme list is read each time Appearance opens, so a theme saved
  // meanwhile (by the Themes skill, or by hand) shows.
  if (prefsTabs.current() === "appearance") hooks.loadThemePicker();
  if (prefsTabs.current() === "subagents") loadSubagents(row);
  $("looks-modal").showModal();
  $("prefs-tab-" + prefsTabs.current()).focus();
}

// The unsaved prompt on screen: { resolve, promise, from }, or null. `from`
// is what had focus when it asked (the tab, Close, another agent's row, a field).
let asking = null;

// Everything in the dialog but the prompt, kept out of reach while it asks.
const behindPrompt = () => [$("looks-title"), $("prefs-lead"), $("looks-modal").querySelector(".prefs-body"), $("looks-modal").querySelector(".modal-actions")];

function endAsking(go) {
  $("prefs-unsaved").hidden = true;
  for (const node of behindPrompt()) node.inert = false;
  const { resolve, from } = asking;
  asking = null;
  // Keep editing (or a failed Save) goes back into the form; going on hands
  // focus back to what asked, so the action it carries on with owns it.
  if (!go) hooks.focusOpen();
  else if (from && from.isConnected && !from.closest("[hidden]")) from.focus();
  resolve(go);
}

// Before anything leaves an agent form with an unsaved edit (Close, Esc, a
// backdrop click, another tab, another agent's row): Keep editing, Discard or
// Save, asked inside the dialog, in the Lessons prompt's order (learning-row.js)
// and with focus on the safe choice. Resolves true when it may go on.
export function confirmUnsaved() {
  if (!hooks.hasUnsaved()) return Promise.resolve(true);
  if (asking) return asking.promise;
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  asking = { resolve, promise, from: document.activeElement };
  $("prefs-unsaved-name").textContent = hooks.unsavedName();
  for (const node of behindPrompt()) node.inert = true;
  $("prefs-unsaved").hidden = false;
  $("prefs-unsaved-save").disabled = false;
  $("prefs-unsaved-keep").focus();
  return promise;
}

// Plain true while nothing is unsaved, so a tab switch or a close happens in
// this same tick. An edited Subagents row asks its own question.
const guard = () => {
  if (askingSubagents() || subagentsDirty()) return confirmSubagentsDiscard();
  return hooks.hasUnsaved() || asking ? confirmUnsaved() : true;
};

async function closePrefs() {
  if (await guard()) $("looks-modal").close();
}

function wireUnsaved() {
  const box = el("div", "prefs-unsaved");
  box.id = "prefs-unsaved";
  box.hidden = true;
  box.setAttribute("role", "alertdialog");
  box.setAttribute("aria-labelledby", "prefs-unsaved-title");
  box.setAttribute("aria-describedby", "prefs-unsaved-text");
  const inner = el("div", "prefs-unsaved-box");
  const title = el("h3", null, "Unsaved changes");
  title.id = "prefs-unsaved-title";
  const text = el("p");
  text.id = "prefs-unsaved-text";
  const name = el("strong");
  name.id = "prefs-unsaved-name";
  text.append("You have unsaved changes to ", name, ".");
  const save = el("button", "btn sm primary", "Save");
  save.type = "button";
  save.id = "prefs-unsaved-save";
  const discard = el("button", "btn sm ghost", "Discard");
  discard.type = "button";
  const keep = el("button", "btn sm ghost", "Keep editing");
  keep.type = "button";
  keep.id = "prefs-unsaved-keep";
  save.addEventListener("click", async () => {
    save.disabled = true;
    const ok = await hooks.saveOpen();
    save.disabled = false;
    if (asking) endAsking(ok);
  });
  discard.addEventListener("click", () => {
    hooks.discardOpen();
    endAsking(true);
  });
  keep.addEventListener("click", () => endAsking(false));
  const actions = el("div", "prefs-unsaved-actions");
  actions.append(keep, discard, save);
  inner.append(title, text, actions);
  box.append(inner);
  $("looks-modal").append(box);
}

export function wirePrefs() {
  const dlg = $("looks-modal");
  wireUnsaved();
  lightDismiss(dlg, guard);
  $("looks-done").addEventListener("click", closePrefs);
  // Esc: held while a form has an unsaved edit, and Keep editing while the prompt asks.
  dlg.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (asking || askingSubagents()) {
      e.preventDefault();
      if (asking) endAsking(false);
      else keepEditingSubagents();
    } else if (hooks.hasUnsaved() || subagentsDirty()) {
      e.preventDefault();
      closePrefs();
    }
  });
  dlg.addEventListener("cancel", (e) => {
    const prompt = asking || askingSubagents();
    if (!prompt && !hooks.hasUnsaved() && !subagentsDirty()) return;
    e.preventDefault();
    if (!prompt) closePrefs();
  });
  dlg.addEventListener("close", () => {
    if (askingSubagents()) keepEditingSubagents();
    closeSubagentsRow();
    const held = document.activeElement;
    if (openedFrom && (held === document.body || dlg.contains(held))) $(openedFrom)?.focus();
  });
  hooks.wireAgentsView();
  prefsTabs = wireTabs({
    tabs: PREFS_TABS,
    list: $("prefs-tabs"),
    panels: $("prefs-panels"),
    prefix: "prefs",
    tabClass: "prefs-tab",
    beforeSelect: () => guard(),
    // The hint describes the tab rather than naming it, so a screen reader's
    // tab name stays the label, at any width.
    renderTab: (t, btn) => {
      const hint = el("span", "prefs-tab-hint", t.hint);
      hint.id = "prefs-hint-" + t.id;
      hint.setAttribute("aria-hidden", "true");
      btn.append(el("span", "prefs-tab-label", t.label), hint);
      btn.setAttribute("aria-describedby", hint.id);
    },
    onSelect: (id) => {
      showResetFor(id);
      if (id === "appearance" && $("looks-modal").open) hooks.loadThemePicker();
      if (id !== "subagents") closeSubagentsRow();
      else if ($("looks-modal").open) loadSubagents();
      $("looks-modal").querySelector(".prefs-body").scrollTop = 0;
    },
  });
  $("btn-looks").addEventListener("click", () => openPrefs());
  // Appearance's Run the guided setup: the Welcome's Make it yours steps
  // again, from Light or dark, in place of this dialog (as What's New's Pick
  // a theme opens them).
  $("looks-setup").addEventListener("click", async () => {
    if (!(await guard())) return;
    $("looks-modal").close();
    hooks.openWelcome({ offerSetup: true, at: "mode" });
  });
  $("looks-reset").addEventListener("click", () => {
    const tab = prefsTabs.current();
    const keys = prefsResetScope(tab);
    if (!keys) return;
    if (keys.includes("themeId")) dropPreview();
    // What the tab held before, so Undo can put it back. A role never chosen
    // comes back as Not set: the server's file cannot un-have a key.
    const before = Object.fromEntries(keys.map((k) => [k, k === "role" ? (looks.role ?? ROLE_NOT_SET) : looks[k]]));
    resetLooks(keys);
    const saved = saveLooks();
    redraw();
    markReset($("prefs-panel-" + tab).querySelector("fieldset"), saved, () => {
      for (const [k, v] of Object.entries(before)) looks[k] = v;
      const restored = saveLooks();
      redraw();
      markSaved($("prefs-panel-" + tab).querySelector("fieldset"), restored);
    });
  });
  onSwatchSaved((saved) => markSaved($("looks-swatches").closest("fieldset"), saved));
}
