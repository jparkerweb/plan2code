// Plan2Code Web Console - the git board's Save form: the message, where it is committed, the buttons and the files.
//
// The one place that draws a commit form. The task card shows it on a Save
// stop and the Changes tab when only held-back files are left. What it shows
// is saveForm()'s result (ctx.form), what a press sends is commitAction()'s,
// both in git-board.js; a change goes out through ctx.on (setForm, setPicks,
// commit) and the host keeps it.
//
// The same rules as git-board-view.js (its header comment): no DOM access,
// only that node API, and every control through control(), handed in as an
// argument so the two files never import each other.

import { SUBJECT_MAX, commitAction, controlAllowed, newNameProblem, nameStatus, saveNotes, subjectProblem } from "./git-board.js";

const list = (v) => (Array.isArray(v) ? v : []);
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// A line saying what the agent is doing, with the console's small ring in
// front so a wait reads as work under way.
export function activityLine(ctx, tag, text) {
  const line = ctx.h.el(tag, "git-activity");
  line.appendChild(ctx.h.el("span", "spinner tiny"));
  line.appendChild(ctx.h.el("span", null, text));
  return line;
}

/** The whole form as one node: message, branch choice, buttons, files. */
export function drawSaveForm(ctx, control) {
  const box = ctx.h.el("div", "git-save");
  // What typing changes, ahead of the next draw: a keystroke never redraws.
  const live = { ...ctx.form };
  const parts = [];
  const refresh = () => parts.forEach((fn) => fn());
  box.appendChild(messageField(ctx, control, live, parts, refresh));
  if (live.choices.length) box.appendChild(branchChoice(ctx, control, live, parts, refresh));
  box.appendChild(ctx.mode === "running" ? activityLine(ctx, "p", ctx.activity || "Plan2Code is working on it.") : buttons(ctx, control, live, parts));
  box.appendChild(fileTable(ctx, control));
  refresh();
  return box;
}

/* ------------------------------------------------------------- message */

function messageField(ctx, control, live, parts, refresh) {
  const { h, on } = ctx;
  const field = h.el("div", "git-save-field");
  const label = h.el("label", "git-save-label", "Commit message");
  label.setAttribute("for", "git-subject");
  field.appendChild(label);
  const input = control(ctx, "input", null, null, {
    onInput: () => {
      live.subject = input.value;
      live.subjectTyped = true;
      on.setForm({ subject: input.value });
      refresh();
    },
  });
  input.type = "text";
  input.id = "git-subject";
  input.placeholder = "Leave empty and Plan2Code suggests one";
  input.value = live.subject;
  input.setAttribute("autocomplete", "off");
  input.setAttribute("aria-describedby", "git-subject-note");
  field.appendChild(input);

  const under = h.el("div", "git-save-under");
  const note = h.el("p", "git-save-note");
  note.id = "git-subject-note";
  note.setAttribute("aria-live", "polite");
  const count = h.el("span", "git-save-count");
  under.append(note, count);
  field.appendChild(under);

  const s = live.suggestion;
  const from = "suggested for these files. Edit it freely.";
  const hint = !s ? "" : s.of > 1 ? `Commit ${s.part} of ${s.of}, ${from}` : from.replace(/^s/, "S");
  parts.push(() => {
    const problem = subjectProblem(live.subject);
    say(note, problem || hint);
    note.classList.toggle("is-problem", Boolean(problem));
    if (problem) input.setAttribute("aria-invalid", "true");
    else input.removeAttribute("aria-invalid");
    count.textContent = `${live.subject.trim().length} of ${SUBJECT_MAX}`;
  });
  return field;
}

// A live line is read aloud whenever its text is set, so only a change sets it.
const say = (node, text) => {
  if (node.textContent !== text) node.textContent = text;
};

/* -------------------------------------------------------------- branch */

function branchChoice(ctx, control, live, parts, refresh) {
  const { git, h, on } = ctx;
  const head = git.head || {};
  const set = h.el("fieldset", "git-save-where");
  set.appendChild(h.el("legend", "git-save-label", "Commit to"));

  // `body` is the radio's words; picking it redraws, so its fields open under it.
  const choice = (where, body, fields = {}) => {
    const label = h.el("label", "git-save-pick");
    const radio = control(ctx, "input", null, null, {
      onChange: () => {
        on.setForm({ where, ...fields });
        on.redraw();
      },
    });
    radio.type = "radio";
    radio.id = `git-where-${where}`;
    radio.setAttribute("name", "git-where");
    radio.checked = live.where === where;
    label.append(radio, body);
    set.appendChild(label);
  };

  const draw = {
    new: () => {
      // Named after the branch they are on, it would count as made already: ask for a name.
      choice("new", h.el("span", null, "A new branch"), live.branchName === head.branch ? { branchName: "" } : {});
      if (live.where === "new") set.appendChild(newBranch(ctx, control, live, parts, refresh));
    },
    here: () => {
      const words = h.el("span");
      words.append(h.el("code", "md-code", head.branch), h.el("span", null, ", the branch you are on"));
      choice("here", words);
    },
    other: () => {
      choice("other", h.el("span", null, "Another branch"), { otherBranch: live.otherBranch });
      if (live.where !== "other") return;
      const pick = control(ctx, "select", "git-save-sub", null, {
        onChange: () => {
          on.setForm({ where: "other", otherBranch: pick.value });
          on.redraw();
        },
      });
      pick.id = "git-save-other";
      pick.setAttribute("aria-label", "Branch to commit to");
      for (const name of live.others) {
        const o = h.el("option", null, name);
        o.value = name;
        pick.appendChild(o);
      }
      pick.value = live.otherBranch;
      set.appendChild(pick);
    },
  };
  // The likely answer first: a new branch from the default one, else the branch they are on.
  const newFirst = !head.branch || head.branch === git.defaultBranch;
  const order = newFirst ? ["new", "here", "other"] : ["here", "new", "other"];
  for (const where of order) if (live.choices.includes(where)) draw[where]();
  return set;
}

function newBranch(ctx, control, live, parts, refresh) {
  const { git, h, on } = ctx;
  const box = h.el("div", "git-save-sub");
  const name = control(ctx, "input", "git-new-name", null, {
    onInput: () => {
      live.branchName = name.value;
      on.setForm({ branchName: name.value });
      refresh();
    },
  });
  name.type = "text";
  name.id = "git-save-name";
  name.value = live.branchName;
  name.setAttribute("aria-label", "New branch name");
  name.setAttribute("autocomplete", "off");
  name.setAttribute("spellcheck", "false");
  name.setAttribute("aria-describedby", "git-save-name-note");
  box.appendChild(name);

  const under = h.el("div", "git-save-under");
  const line = h.el("p");
  line.id = "git-save-name-note";
  line.setAttribute("aria-live", "polite");
  under.append(line, h.el("span", null, `Starts from ${live.from}, your changes come along`));
  box.appendChild(under);

  let drawn = null;
  parts.push(() => {
    const st = nameStatus(live.branchName, git);
    const problem = newNameProblem(live.branchName, git);
    // A local branch can be committed to instead, where the form offers that (not on a detached HEAD).
    const target = st.kind !== "local" ? null : st.branch === (git.head || {}).branch ? "here" : "other";
    const canPick = live.choices.includes(target);
    const taken = st.kind === "remote" || st.kind === "local";
    const words = !problem ? "That name is free." : taken && !canPick ? `${problem} Pick another name.` : problem;
    // As say(): the same words are not read aloud again. They name the branch, so the button is the same too.
    if (drawn === words) return;
    drawn = words;
    line.replaceChildren();
    line.className = `git-name-status is-${st.kind}`;
    line.appendChild(h.el("span", null, words));
    if (problem && st.kind !== "empty") name.setAttribute("aria-invalid", "true");
    else name.removeAttribute("aria-invalid");
    if (!canPick) return;
    line.appendChild(
      control(ctx, "button", "btn sm", "Commit to it", {
        onClick: () => {
          on.setForm(target === "here" ? { where: "here" } : { where: "other", otherBranch: st.branch });
          on.redraw();
        },
      })
    );
  });
  return box;
}

/* ------------------------------------------------------------- buttons */

function buttons(ctx, control, live, parts) {
  const { git, h, on } = ctx;
  const files = live.ticks.size;
  const ignore = live.ignore.size;
  const row = h.el("div", "git-step-actions");
  const label = !files && ignore ? `Add ${ignore} to .gitignore` : `Commit ${plural(files, "file", "files")}`;
  const all = [control(ctx, "button", "btn primary", label, { onClick: () => on.commit({ push: false }) })];
  if (live.canPush) all.push(control(ctx, "button", "btn", "Commit and push", { onClick: () => on.commit({ push: true }) }));
  row.append(...all);
  // The message and name lines say their own problem; only this one has no line.
  if (!files && !ignore) row.appendChild(h.el("span", "git-save-why", commitAction(git, live).problem));

  const notes = h.el("span", "git-save-why");
  notes.setAttribute("aria-live", "polite");
  row.appendChild(notes);
  parts.push(() => {
    const { problem } = commitAction(git, live);
    say(notes, saveNotes(git, live).join(" "));
    for (const b of all) {
      b.disabled = Boolean(problem) || !controlAllowed(ctx.mode, "action");
      b.title = problem || "";
      if (problem) b.setAttribute("data-own", "true");
      else b.removeAttribute("data-own");
    }
  });
  return row;
}

/* --------------------------------------------------------------- files */

/** Whether a changed file's name opens its diff. An untracked folder has no state, so never. */
export const opensDiff = (row) => row.state === "modified" || row.state === "renamed";

/**
 * The commit table: a heading row per group, then one row per changed file or
 * untracked folder with its tick and, where git does not track it, an Add to
 * .gitignore box. `frozen` grays every box (an operation stopped part-way);
 * a name that opens a diff only reads, so it stays live.
 */
export function fileTable(ctx, control, { frozen = false } = {}) {
  const { git, form, h, on } = ctx;
  const ch = git.changes || {};

  // One of the two boxes at most: ticking either clears the other.
  const toggle = (path, key, checked) => {
    const next = { ticks: new Set(form.ticks), ignore: new Set(form.ignore) };
    next[key === "ticks" ? "ignore" : "ticks"].delete(path);
    if (checked) next[key].add(path);
    else next[key].delete(path);
    on.setPicks(next);
  };
  const box = (id, path, key) => {
    const b = control(ctx, "input", null, null, { disabled: frozen, onChange: () => toggle(path, key, b.checked) });
    b.type = "checkbox";
    b.id = id;
    b.checked = form[key].has(path);
    return b;
  };

  const table = h.el("table", "git-table git-files");
  for (const group of form.groups) {
    const tbody = h.el("tbody");
    const head = h.el("tr", "git-files-group");
    const title = h.el("th", null, group.title);
    title.setAttribute("colspan", "3");
    title.setAttribute("scope", "rowgroup");
    head.appendChild(title);
    tbody.appendChild(head);
    for (const row of group.rows) {
      const dir = list(ch.untrackedDirs).indexOf(row);
      const key = dir < 0 ? `f${list(ch.files).indexOf(row)}` : `d${dir}`;
      const tr = h.el("tr", [row.risky ? "is-held" : "", form.ignore.has(row.path) ? "is-ignored" : ""].filter(Boolean).join(" "));

      const cell = h.el("td");
      const tick = box(`git-tick-${key}`, row.path, "ticks");
      tick.setAttribute("aria-label", `Commit ${row.path}`);
      cell.appendChild(tick);
      tr.appendChild(cell);
      const name = h.el("td", "git-path", opensDiff(row) ? null : row.path);
      if (opensDiff(row)) name.appendChild(openName(ctx, control, row.path, key));
      tr.appendChild(name);

      const state = h.el("td", "git-state", dir < 0 ? row.state || "" : `untracked folder · ${plural(row.files, "file", "files")}`);
      // Why it starts unticked: held back itself, or a folder with such a file inside.
      if (row.risky || row.held) state.appendChild(h.el("span", "pill is-stage is-caps badge git-badge is-held", row.risky ? "held back" : "has held-back files"));
      if (dir >= 0 || row.untracked) {
        const label = h.el("label", "git-ignore");
        const ign = box(`git-ignore-${key}`, row.path, "ignore");
        ign.setAttribute("aria-label", `Add to .gitignore: ${row.path}`);
        label.append(ign, h.el("span", null, " Add to .gitignore"));
        state.appendChild(label);
      }
      tr.appendChild(state);
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
  }
  return table;
}

// A file's name as the button that opens its changes. The host finds it again
// by data-path when the diff closes; the id keeps its focus across a redraw.
function openName(ctx, control, path, key) {
  const name = control(ctx, "button", "git-open", path, { role: "nav", onClick: () => ctx.on.openDiff(path) });
  name.id = `git-open-${key}`;
  name.setAttribute("aria-label", `Show changes in ${path}`);
  name.setAttribute("data-path", path);
  name.setAttribute("data-keep-focus", "true");
  return name;
}
