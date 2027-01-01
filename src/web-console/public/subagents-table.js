// Plan2Code Web Console - User Preferences' Subagents tab: the table of
// skills, the Set all row above it, and the one row open for editing.
//
// Draws what it is given and hands a save to its caller: `onSave(body)`
// resolves to { ok, rows } or { ok: false, error }. The edit form is cloned
// from index.html's <template id="subagents-row-fields">.

import { destroyFields, makeMdField } from "./md-field.js";
import { el } from "./render.js";
import { hooks } from "./state.js";
import {
  CHECKIN_LINE,
  DEFAULT_STRENGTH,
  INSTRUCTION_MAX_CHARS,
  MAX_MAX,
  MAX_MIN,
  PATHFINDER_RESEARCH_LINE,
  STRENGTHS,
  STRENGTH_HELP,
  STRENGTH_LABELS,
  defaultInstruction,
} from "./subagents.js";

const $ = (id) => document.getElementById(id);

// The row open for editing, or null:
//   { workflow, line, detail, form, instruction, loaded, save }
// `loaded` is what its fields held when it opened, to tell an edit from none.
let open = null;

/* ------------------------------------------------------------- the table */

const COLUMNS = ["Skill", "Subagents", "At once", "Strength"];

function fillLine(line, row) {
  const cells = line.querySelectorAll(".subs-value");
  cells[0].textContent = row.on ? "On" : "Off";
  cells[1].textContent = row.on ? String(row.max) : "-";
  cells[2].textContent = row.on ? STRENGTH_LABELS[row.strength] : "-";
}

/**
 * One line per skill, the one the session is in first and marked. `rows` is
 * what GET /subagents sends, `labels` each workflow's display name, and
 * `locked` keeps every Edit off (the loop is running).
 */
export function buildSubagentsTable({ rows, current, labels, onSave, locked = false }) {
  const table = el("table", "subs-table");
  const head = el("tr");
  for (const name of COLUMNS) {
    const th = el("th", null, name);
    th.scope = "col";
    head.appendChild(th);
  }
  head.appendChild(el("td"));
  const thead = el("thead");
  thead.appendChild(head);
  const body = el("tbody");
  const ordered = [...rows.filter((r) => r.workflow === current), ...rows.filter((r) => r.workflow !== current)];
  for (const row of ordered) {
    const name = labels[row.workflow] || row.workflow;
    const line = el("tr", "subs-line");
    line.dataset.workflow = row.workflow;
    const skill = el("th", "subs-skill", name);
    skill.scope = "row";
    if (row.workflow === current) skill.appendChild(el("span", "subs-now", " (now)"));
    line.appendChild(skill);
    for (let i = 0; i < 3; i++) line.appendChild(el("td", "subs-value"));
    fillLine(line, row);
    const edit = el("button", "btn sm ghost subs-edit", "Edit");
    edit.type = "button";
    edit.disabled = locked;
    edit.setAttribute("aria-label", `Edit ${name}`);
    edit.setAttribute("aria-expanded", "false");
    edit.addEventListener("click", async () => {
      const wasOpen = Boolean(open && open.line === line);
      if (!(await confirmSubagentsDiscard())) return;
      closeSubagentsRow();
      if (!wasOpen) openRow(line, row, onSave);
    });
    const cell = el("td", "subs-act");
    cell.appendChild(edit);
    line.appendChild(cell);
    body.appendChild(line);
  }
  table.append(thead, body);
  return table;
}

/* --------------------------------------------------------- the open row */

const picked = (form, name) => form.querySelector(`input[name="${name}"]:checked`)?.value;

function fieldsNow({ form, instruction }) {
  return {
    on: picked(form, "subagents-on") === "on",
    max: form.querySelector(".subagents-max").value,
    strength: picked(form, "subagents-strength") || DEFAULT_STRENGTH,
    instruction: instruction.value.trim(),
  };
}

function openRow(line, row, onSave) {
  const detail = el("tr", "subs-detail");
  const cell = el("td");
  cell.colSpan = COLUMNS.length + 1;
  cell.appendChild($("subagents-row-fields").content.cloneNode(true));
  detail.appendChild(cell);
  const form = cell.querySelector(".subagents-form");
  const part = (name) => form.querySelector(".subagents-" + name);

  // Made here rather than at start-up, where it would pull CodeMirror into
  // every page load (md-field.js). A null instruction is the shipped default,
  // shown as its text so it can be edited.
  const instruction = makeMdField({
    className: "subagents-instruction",
    label: "Instruction",
    maxLength: INSTRUCTION_MAX_CHARS,
    value: row.instruction ?? defaultInstruction(row.workflow),
  });
  part("instruction-slot").appendChild(instruction.el);
  for (const radio of form.querySelectorAll('input[name="subagents-on"]')) radio.checked = radio.value === (row.on ? "on" : "off");
  for (const radio of form.querySelectorAll('input[name="subagents-strength"]')) radio.checked = radio.value === row.strength;
  const max = part("max");
  max.min = String(MAX_MIN);
  max.max = String(MAX_MAX);
  max.value = String(row.max);
  part("checkin").textContent = CHECKIN_LINE;
  part("research").textContent = PATHFINDER_RESEARCH_LINE;
  part("research").hidden = row.workflow !== "pathfinder";

  // Instruction, "at most" and strength only mean anything with subagents on,
  // so they are inert under Work alone (kept as picked, for when they go back on).
  const sync = () => {
    const off = picked(form, "subagents-on") !== "on";
    instruction.disabled = off;
    for (const n of [max, part("default"), ...form.querySelectorAll('input[name="subagents-strength"]')]) n.disabled = off;
    part("strength-help").textContent = STRENGTH_HELP[picked(form, "subagents-strength") || DEFAULT_STRENGTH];
  };
  form.addEventListener("change", sync);
  sync();

  const save = async () => {
    const now = fieldsNow(open);
    part("save").disabled = true;
    const mine = open;
    // Under Work alone the count cannot be edited, so a bad one left in it
    // must not refuse the save: the saved count stands.
    const count = Number(now.max);
    const usable = Number.isInteger(count) && count >= MAX_MIN && count <= MAX_MAX;
    const res = await onSave({
      workflow: row.workflow,
      on: now.on,
      max: now.on || usable ? count : row.max,
      strength: now.strength,
      // The shipped default is stored as null, so a later release's wording
      // reaches everyone who never changed it.
      instruction: now.instruction === defaultInstruction(row.workflow) ? null : now.instruction,
    });
    part("save").disabled = false;
    // The dialog closed meanwhile: there is no row left to mark.
    if (open !== mine) return res.ok;
    if (!res.ok) {
      if (focusLost()) part("save").focus();
      hooks.markSaved(part("actions"), res);
      return false;
    }
    Object.assign(row, res.rows.find((r) => r.workflow === row.workflow));
    closeSubagentsRow();
    fillLine(line, row);
    hooks.markSaved(line.querySelector(".subs-act"), res);
    return true;
  };
  part("default").addEventListener("click", () => (instruction.value = defaultInstruction(row.workflow)));
  part("save").addEventListener("click", save);
  part("cancel").addEventListener("click", async () => {
    if (await confirmSubagentsDiscard()) closeSubagentsRow();
  });

  line.after(detail);
  line.classList.add("is-open");
  line.querySelector(".subs-edit").setAttribute("aria-expanded", "true");
  open = { workflow: row.workflow, line, detail, form, instruction, save, loaded: null };
  open.loaded = fieldsNow(open);
  // As much of the form as fits, and its skill's name above it whatever happens.
  detail.scrollIntoView({ block: "nearest" });
  line.scrollIntoView({ block: "nearest" });
  focusForm();
}

function focusForm() {
  open?.form.querySelector('input[name="subagents-on"]:checked')?.focus({ preventScroll: true });
}

// A button that is disabled while it saves loses focus to the page itself.
const focusLost = () => document.activeElement === document.body;

// Closes the open row, dropping what it holds. Focus goes back to its Edit
// button unless it is already somewhere else.
export function closeSubagentsRow() {
  if (!open) return;
  const { line, detail } = open;
  const refocus = focusLost() || detail.contains(document.activeElement);
  open = null;
  destroyFields(detail);
  detail.remove();
  line.classList.remove("is-open");
  const edit = line.querySelector(".subs-edit");
  edit.setAttribute("aria-expanded", "false");
  if (refocus) edit.focus();
}

export function subagentsDirty() {
  if (!open) return false;
  const now = fieldsNow(open);
  return Object.keys(now).some((k) => now[k] !== open.loaded[k]);
}

/* ------------------------------------------------------ the unsaved prompt */

// Inside the dialog (never confirm()), in Preferences' order: Keep editing,
// Discard, Save, with focus on Keep editing. Resolves true when the row may go.
let asking = null;

export const askingSubagents = () => asking !== null;

export function keepEditingSubagents() {
  endAsking(false);
}

function endAsking(go) {
  const { box, behind, resolve, from, line } = asking;
  asking = null;
  box.remove();
  for (const n of behind) n.inert = false;
  if (go) {
    // Focus goes back to what asked, so the action it carries on with owns it.
    closeSubagentsRow();
    (from && from.isConnected ? from : line.querySelector(".subs-edit")).focus();
  } else focusForm();
  resolve(go);
}

export function confirmSubagentsDiscard() {
  if (asking) return asking.promise;
  if (!subagentsDirty()) return Promise.resolve(true);
  const dlg = open.line.closest("dialog");
  const box = el("div", "prefs-unsaved");
  box.id = "subagents-unsaved";
  box.setAttribute("role", "alertdialog");
  box.setAttribute("aria-labelledby", "subagents-unsaved-title");
  const inner = el("div", "prefs-unsaved-box");
  const title = el("h3", null, "Discard your changes?");
  title.id = "subagents-unsaved-title";
  const button = (label, className, onClick) => {
    const b = el("button", "btn sm " + className, label);
    b.type = "button";
    b.addEventListener("click", onClick);
    return b;
  };
  const keep = button("Keep editing", "ghost", () => endAsking(false));
  keep.id = "subagents-unsaved-keep";
  const discard = button("Discard", "ghost", () => endAsking(true));
  const save = button("Save", "primary", async () => {
    save.disabled = true;
    const saved = await open.save();
    if (asking) endAsking(saved);
  });
  const actions = el("div", "prefs-unsaved-actions");
  actions.append(keep, discard, save);
  inner.append(title, actions);
  box.appendChild(inner);

  let resolve;
  const promise = new Promise((r) => (resolve = r));
  const behind = [...dlg.children];
  asking = { box, behind, promise, resolve, from: document.activeElement, line: open.line };
  for (const n of behind) n.inert = true;
  dlg.appendChild(box);
  keep.focus();
  return promise;
}

/* ----------------------------------------------------------- the Set all row */

/**
 * The row that fills every skill at once: the switch, the count and the
 * strength, starting from `start` (one of the rows). It never touches an
 * instruction. `onSave` is given { all } and draws the table again itself.
 */
export function buildSetAll({ start, onSave, locked = false }) {
  const box = el("div", "subs-all");
  box.setAttribute("role", "group");
  box.setAttribute("aria-label", "Set all skills");
  const field = (label, control) => {
    const wrap = el("label", "subs-field");
    wrap.append(el("span", null, label), control);
    box.appendChild(wrap);
    return control;
  };
  const choice = (options, value) => {
    const s = el("select");
    for (const [v, text] of options) s.add(new Option(text, v));
    s.value = value;
    return s;
  };
  box.appendChild(el("strong", null, "Set all"));
  const on = field("Subagents", choice([["on", "On"], ["off", "Off"]], start.on ? "on" : "off"));
  const max = field("At once", el("input"));
  max.type = "number";
  max.min = String(MAX_MIN);
  max.max = String(MAX_MAX);
  max.value = String(start.max);
  const strength = field("Strength", choice(STRENGTHS.map((s) => [s, STRENGTH_LABELS[s]]), start.strength));
  const apply = el("button", "btn sm", "Apply to all skills");
  apply.type = "button";
  box.appendChild(apply);
  // The count and strength stay open under Off: Apply writes them to every
  // skill whatever the switch says.
  for (const n of [on, max, strength, apply]) n.disabled = locked;
  apply.addEventListener("click", async () => {
    // An edit in the open row would be lost when the table is drawn again.
    if (!(await confirmSubagentsDiscard())) return;
    apply.disabled = true;
    const res = await onSave({ all: { on: on.value === "on", max: Number(max.value), strength: strength.value } });
    apply.disabled = false;
    if (focusLost()) apply.focus();
    hooks.markSaved(box, res);
  });
  return box;
}
