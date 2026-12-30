#!/usr/bin/env node
// specs.mjs: where every spec under specs/ stands, read from its files.
//
// The pipeline skills (plan, document, implement, revise-plan, finalize,
// review, handoff) all need the same filesystem facts: which specs exist, what
// a spec's PLAN-DRAFT says, which phases are open, how many tasks are done.
// Those have one correct answer, so this script computes them instead of each
// prompt re-deriving them by hand. It also performs the mechanical writes
// (a Phase Checklist marker, a task the user confirmed, the archive move, the
// next slice's brief), with --dry-run.
//
// Shell listing only matters to people: specs/ is gitignored, so editor search
// tools skip it. This script reads the disk directly and does not care.

import fs from "node:fs";
import path from "node:path";
import { EXIT, fail, out, parseArgs, run, readText, isDir, rel, eol, consoleModule, isoDate, compactDate, LOOP_TOKENS, scrapeHits } from "./common.mjs";

const USAGE = `
specs.mjs: spec state for the Plan2Code pipeline skills. JSON on stdout.

  node specs.mjs list [--root <dir>]
      Every active spec under specs/ (never specs--completed/), newest first:
      state, detail, PLAN-DRAFT files with their **Status:** line, overview,
      phase count. Also the names already archived in specs--completed/.

  node specs.mjs status <spec> [--root <dir>]
      One spec in full: its dashboard state (state, stateDetail,
      finalizeReady; null before Document), the overview's Phase Checklist, Parallel Execution
      Groups, per-phase task counts by marker, task-numbering problems,
      completion, the implement phase-selection verdict ("next": choose,
      ask-resume, auto-start, checkoff or none), the pending
      phases, and consistency checks. <spec> is specs/<name>, <name>, or a path
      to its overview.md.

  node specs.mjs check <spec> [--root <dir>]
      Fail on a malformed spec: status's error and warn checks, plus every
      checkbox under ## Tasks being a "- [ ] **Task N.M:**" line, no loop
      completion token and no bare metric word (outside a METRICS_JSON
      comment) in overview.md or a phase file. An indented "  - Test:"
      sub-bullet is fine. The format rules (a phase file with no Status
      line, a checkbox under Notes, a task pointing at a line number, a [!]
      task with no reason) are errors when overview.md carries
      "<!-- plan2code-format: 2 -->" and warnings otherwise. Exit 4 with the
      problems when any is an error.

  node specs.mjs check-draft <file|spec> [--root <dir>]
      Fail on a malformed PLAN-DRAFT (a path, or a spec's newest non-archived
      draft): its **Status:** line; for a Complete draft, the sections
      Document reads, a ### Phase heading in section 5 and a parseable
      METRICS_JSON comment (warns when no phase names an FR- item); always no
      loop completion token and no bare metric word (Plan's own Confidence
      header line is allowed; a pathfinder-written draft has none). A
      present ### 2.5 Interruptions (optional) needs a table with the columns
      What interrupts | At which step | Then | What the person sees | Sure?,
      each Then carries on, waits or ends (a note may follow a colon), each
      Sure? yes, you or ask, and in a Complete draft no row at ask. Exit 4 on
      any error.

  node specs.mjs metrics <spec> --step document|finalize [--set key=value ...]
      The METRICS_JSON comment for that step, countable fields computed from
      the files; judgment fields come from --set (numbers only).
      document: total_tasks, tasks_per_phase, phase_count,
                parallel_groups_identified computed; pass
                --set verification_items_added=N (your Verification Summary's
                Added total; the VERIFICATION comments are reported as a check).
      finalize: completion_rate_at_audit, tasks_completed, tasks_total; pass
                --set verification_failures_found=N
                --set documentation_updates_needed=N.

  node specs.mjs mark <spec> --phase <N> --to open|in-progress|done [--dry-run]
      Set phase N's Phase Checklist marker in overview.md ([ ], [/], [x]).
      done also sets the phase file's Status line (**Status:**, **Status**:
      or Status:) to Complete (and warns if tasks are unfinished);
      in-progress sets it to In Progress, and so does open on a Complete
      phase. Warns when the phase file has no
      Status line. Refuses a phase with duplicate checklist rows, and refuses
      in-progress -> open (started work stays marked).

  node specs.mjs tick <spec> --task <N.M> [--dry-run]
      Check off one task the user confirmed is done: its marker becomes [x]
      and a "> Confirmed done by the user on <date>." line goes under it.
      Prints the tasks still open under approved phases ("remaining") and the
      new phase-selection verdict ("next"). For the manual steps that
      status's "checkoff" verdict lists.

  node specs.mjs archive <spec> [--dry-run]
      Move specs/<name>/ to specs--completed/<name>/. Refuses if the target
      exists, or if <spec> is not a folder directly under specs/. When the
      move has to copy, the source is removed only after every file name
      and size at the target matches it.

  node specs.mjs next-slice <spec> [--name <folder>] [--dry-run]
      Write what a finished slice left for later as the next slice's brief:
      specs/<feature>-slice-<N>/NEXT-SLICE-<YYYYMMDD>.md, with the full wording
      of every requirement on the Later slices list in overview.md (else the
      newest PLAN-DRAFT). <spec> may be archived. Prints folder, from, groups,
      missing (ids whose wording was not found), mentionedOnly (ids only the
      prose around the list names), startedFrom (the slice this one came from)
      and written, or already when the brief was made before. No list: groups
      is empty and nothing is written. A folder taken by something else is
      refused (exit 5); --name picks another. --dry-run writes nothing and adds
      the brief as text and whether the folder is taken.

Markers: [ ] pending · [/] in progress · [x] complete · [!] blocked · [?] assumed.
Exit: 0 ok · 2 bad arguments · 3 spec not found · 4 cannot parse / check
failed · 5 refused.
`;

/* ------------------------------------------------------------- resolving */

function realOrResolved(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

const samePath = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

// Read-only commands (status, metrics) accept an archived spec, because
// Finalize reads its own spec after Step 6 moved it, and so does next-slice, which
// only reads it and writes a new folder under specs/. Writes to a spec never do.
function resolveSpec(root, arg, { allowArchived = false } = {}) {
  if (!arg) fail(EXIT.USAGE, "missing-spec", "Name the spec: specs/<name>, <name>, or its overview.md path.", "Run `specs.mjs list` to see the active specs.");
  let p = arg.replace(/\\/g, "/").replace(/\/+$/, "");
  if (/\/overview\.md$/i.test(p) || /\/phase-[^/]*\.md$/i.test(p)) p = p.replace(/\/[^/]+$/, "");
  const abs = path.isAbsolute(p) ? p : p.includes("/") ? path.join(root, p) : path.join(root, "specs", p);
  const relPath = rel(root, abs);
  if (!allowArchived && /(^|\/)specs--completed(\/|$)/.test(relPath)) {
    fail(EXIT.REFUSED, "archived-spec", `${relPath} is archived; the pipeline only changes active specs under specs/.`, "Pick an active spec from `specs.mjs list`.");
  }
  // A spec is a folder directly under specs/ (or specs--completed/ for a read).
  // Without this, `archive .` would move all of specs/ and `archive ./src` a
  // source folder.
  const homes = [path.join(root, "specs"), ...(allowArchived ? [path.join(root, "specs--completed")] : [])].map(realOrResolved);
  const parent = realOrResolved(path.dirname(path.resolve(abs)));
  if (!homes.some((h) => samePath(h, parent))) {
    fail(EXIT.REFUSED, "not-a-spec", `${relPath} is not a spec folder: a spec sits directly under specs/${allowArchived ? " (or specs--completed/)" : ""}.`, "Pass specs/<name> or <name>; run `specs.mjs list` to see the active specs.");
  }
  if (!isDir(abs)) {
    fail(EXIT.NOT_FOUND, "spec-not-found", `No spec folder at ${relPath}.`, "Run `specs.mjs list` from the project root (or pass --root) to see the active specs.");
  }
  return { dir: abs, rel: relPath, name: path.basename(abs) };
}

/* -------------------------------------------------------------- parsing */

// The task markers, the task-line (TASK_RE: marker, phase, task, sub-task
// suffix), checkbox and Status-line patterns, statusOf(), the phase-file pick
// and deriveSpecState() come from the web console's spec-files.mjs, so this
// script and the dashboard read a spec, and name its state, the same way.
// run() binds them once before any command, so the synchronous readers below
// keep using them as plain module bindings.
let MARKERS, TASK_RE, CHECKBOX_RE, STATUS_RE, statusOf, pickPhaseFiles, deriveSpecState, BLOCK_REASON_RE, fencedLines, laterSlices, requirementIds;

/** A spec folder's phase files by number (Map, with `extra`), as the dashboard picks them. */
function phaseFiles(dir) {
  return pickPhaseFiles(fs.readdirSync(dir));
}

/** A markdown section's lines: from its heading to the next heading of the same or higher level. */
function section(text, headingRe) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^#{1,6}\s/.test(l) && headingRe.test(l));
  if (start === -1) return null;
  const level = lines[start].match(/^#+/)[0].length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = lines[i].match(/^(#+)\s/);
    if (m && m[1].length <= level) {
      end = i;
      break;
    }
  }
  return { start, end, lines: lines.slice(start + 1, end) };
}

function plainText(s) {
  return s
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Phase Checklist rows: the first "Phase N" on each checkbox line names the phase. */
function parseChecklist(overview) {
  const sec = section(overview, /Phase Checklist/i);
  if (!sec) return { found: false, phases: [], unparsed: [] };
  const phases = [];
  const unparsed = [];
  sec.lines.forEach((line, i) => {
    const m = line.match(CHECKBOX_RE);
    if (!m) return;
    const text = plainText(line.replace(CHECKBOX_RE, ""));
    const num = text.match(/\bPhase\s+(\d+)\b/i);
    if (!num) {
      unparsed.push({ line: sec.start + 2 + i, text: line.trim() });
      return;
    }
    const after = text.slice(num.index + num[0].length).replace(/^\s*[:\-–—]\s*/, "");
    const name = after.split(/\s+[-–—]\s+|\s+\(|\s+_\(|:\s|\s+see\s+phase-/i)[0].replace(/\s*phase-\d+\.md\s*$/i, "").trim();
    phases.push({
      number: Number(num[1]),
      marker: m[1],
      state: MARKERS[m[1]] || "unknown",
      name: name.replace(/\s*\[Milestone[^\]]*\]\s*$/i, "") || `Phase ${num[1]}`,
      line: sec.start + 2 + i,
    });
  });
  return { found: true, phases, unparsed };
}

/** "2, 3", "2-4" and "2–4" (or an em dash) alike: ranges expand, so a group cell never loses a phase. */
function phaseList(cell) {
  const outList = [];
  for (const part of cell.match(/\d+\s*[-–\u2014]\s*\d+|\d+/g) || []) {
    const r = part.match(/^(\d+)\s*[-–\u2014]\s*(\d+)$/);
    if (r && Number(r[2]) >= Number(r[1]) && Number(r[2]) - Number(r[1]) < 100) {
      for (let n = Number(r[1]); n <= Number(r[2]); n++) outList.push(n);
    } else outList.push(...part.match(/\d+/g).map(Number));
  }
  return [...new Set(outList)];
}

/** Parallel Execution Groups table: real groups only (a named group with 2+ phases). */
function parseGroups(overview) {
  const sec = section(overview, /Parallel Execution Groups/i);
  if (!sec) return { found: false, groups: [] };
  const groups = [];
  const seen = new Set();
  for (const line of sec.lines) {
    if (!/^\s*\|/.test(line) || /^\s*\|[\s:|-]+\|\s*$/.test(line)) continue;
    const cells = line.split("|").slice(1, -1).map((c) => c.trim());
    if (cells.length < 2 || /^group$/i.test(cells[0])) continue;
    const id = plainText(cells[0]);
    const phases = phaseList(cells[1]);
    // "None", a dash, a single phase, a group its author labeled sequential
    // ("A (sequential)"), or a Phases cell written as a chain ("1 → 2") is not
    // a parallel group.
    if (!id || /^(none|-|–|—)$/i.test(id) || /\bsequential\b/i.test(id) || /→|->|\bthen\b/i.test(cells[1]) || phases.length < 2) continue;
    const key = `${id}:${phases.join(",")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    groups.push({ id, phases, reason: plainText(cells[2] || "") });
  }
  return { found: true, groups };
}

function firstSentence(text) {
  const t = plainText(text);
  const m = t.match(/^(.+?[.!?])(\s|$)/);
  return (m ? m[1] : t).slice(0, 240);
}

// The lines under a task (its file path, notes, a BLOCKED / User action
// blockquote), up to the next heading or checkbox: what a person needs to
// judge whether a task they are asked about is done. taskBody is the index
// just past its last non-blank line.
function taskBody(lines, i) {
  let end = i + 1;
  while (end < lines.length && !/^#{1,6}\s/.test(lines[end]) && !CHECKBOX_RE.test(lines[end])) end++;
  while (end > i + 1 && !lines[end - 1].trim()) end--;
  return end;
}

function taskDetail(lines, i) {
  return lines.slice(i + 1, taskBody(lines, i)).map((l) => l.trim()).filter(Boolean).join("\n").slice(0, 800);
}

function parsePhaseFile(file, number) {
  const text = readText(file) || "";
  const lines = text.split(/\r?\n/);
  const title = (lines.find((l) => /^#\s/.test(l)) || "").replace(/^#\s+/, "").trim();
  const status = statusOf(text);
  const counts = { pending: 0, "in-progress": 0, complete: 0, blocked: 0, assumed: 0, unknown: 0 };
  const tasks = [];
  const strayCheckboxes = [];
  const unmatchedTasks = [];
  let heading = "";
  lines.forEach((line, i) => {
    const h = line.match(/^#{1,6}\s+(.*)$/);
    if (h) heading = plainText(h[1]);
    const t = line.match(TASK_RE);
    if (t) {
      const state = MARKERS[t[1]] || "unknown";
      counts[state]++;
      const named = !/^\d+$/.test(t[3]);
      const said = plainText(line.slice(t[0].length)).replace(/^:\s*/, "").slice(0, 240);
      tasks.push({ id: `${t[2]}.${t[3]}${t[4]}`, phase: Number(t[2]), seq: named ? null : Number(t[3]), named, suffix: t[4], marker: t[1], state, line: i + 1, text: said, detail: taskDetail(lines, i) });
      return;
    }
    // A line that looks like a task but is not counted as one (Task 1.4A, a
    // non-bold "- [ ] Task 1.3") would make the audit undercount.
    if (/^\s*(?:[-*]|\d+\.)\s+\[.\].*\bTask\s+\d+\./i.test(line)) unmatchedTasks.push({ line: i + 1, text: line.trim().slice(0, 120) });
    if (CHECKBOX_RE.test(line)) strayCheckboxes.push({ line: i + 1, section: heading, text: line.trim().slice(0, 120) });
  });

  // Numbering: every task belongs to this phase, the base numbers run 1..n with
  // no gaps or repeats, and a lettered task (3.6a) sits after its base (3.6).
  // Named tasks (1.T) are outside the numeric sequence.
  const numbering = [];
  const bases = [];
  for (const t of tasks) {
    if (t.phase !== number) numbering.push(`Task ${t.id} is in phase-${number}.md but numbered for Phase ${t.phase}`);
    if (!t.suffix && !t.named) bases.push(t.seq);
  }
  const seenIds = new Set();
  for (const t of tasks) {
    if (seenIds.has(t.id)) numbering.push(`Task ${t.id} appears more than once`);
    seenIds.add(t.id);
    if (t.suffix && !t.named && !bases.includes(t.seq)) numbering.push(`Task ${t.id} has no base Task ${t.phase}.${t.seq}`);
  }
  bases.forEach((seq, i) => {
    if (seq !== i + 1 && !numbering.some((n) => n.startsWith("Task numbering"))) {
      numbering.push(`Task numbering is not sequential: expected ${number}.${i + 1}, found ${number}.${seq}`);
    }
  });

  const overviewSec = section(text, /^#{1,6}\s+Overview\b/i);
  const goalText = overviewSec ? overviewSec.lines.join("\n").split(/\n\s*\n/).map((p) => p.trim()).find((p) => p && !/^[-*|>]/.test(p)) : "";
  return {
    title,
    status,
    goal: goalText ? firstSentence(goalText) : null,
    total: tasks.length,
    counts,
    open: counts.pending + counts["in-progress"] + counts.blocked + counts.unknown,
    // Open work a phase cannot be approved over; blocked tasks may stand ([!] is allowed at sign-off).
    unfinished: counts.pending + counts["in-progress"] + counts.unknown,
    tasks,
    numbering,
    strayCheckboxes,
    unmatchedTasks,
  };
}

function planDrafts(dir) {
  return fs
    .readdirSync(dir)
    .filter((n) => /^PLAN-DRAFT.*\.md$/i.test(n))
    .sort()
    .map((file) => ({
      file,
      archived: /-prev\.md$/i.test(file),
      status: statusOf(readText(path.join(dir, file))),
    }));
}

/* ---------------------------------------------------------------- status */

function specStatus(spec) {
  const overviewPath = path.join(spec.dir, "overview.md");
  const overview = readText(overviewPath);
  const files = phaseFiles(spec.dir);
  // An empty overview.md still exists; only a missing one is "no overview".
  const hasOverview = overview !== null;
  const checklist = hasOverview ? parseChecklist(overview) : { found: false, phases: [], unparsed: [] };
  const groups = hasOverview ? parseGroups(overview) : { found: false, groups: [] };
  const checks = [];
  const check = (level, code, message) => checks.push({ level, code, message });
  for (const [n, names] of files.extra) {
    check("warn", "duplicate-phase-file", `Phase ${n} has more than one file: using ${files.get(n)}, ignoring ${names.join(", ")}`);
  }
  const rowsByNumber = new Map();
  for (const r of checklist.phases) rowsByNumber.set(r.number, [...(rowsByNumber.get(r.number) || []), r]);
  for (const [n, rows] of rowsByNumber) {
    if (rows.length > 1) check("error", "duplicate-checklist-row", `Phase ${n} has ${rows.length} rows in the Phase Checklist (overview.md lines ${rows.map((r) => r.line).join(", ")}); the first one is used`);
  }

  const phases = [];
  // Tasks still open under a phase the user already approved: the manual
  // steps an agent could not do (blocked [!]) or left unticked. Nothing is left
  // to build, but the spec is not built until someone checks them off.
  const leftovers = [];
  const numbers = new Set([...checklist.phases.map((p) => p.number), ...files.keys()]);
  for (const number of [...numbers].sort((a, b) => a - b)) {
    const row = checklist.phases.find((p) => p.number === number) || null;
    const file = files.get(number) || null;
    const parsed = file ? parsePhaseFile(path.join(spec.dir, file), number) : null;
    phases.push({
      number,
      name: row ? row.name : parsed ? parsed.title.replace(/^Phase\s+\d+\s*[:\-–—]?\s*/i, "") : `Phase ${number}`,
      checklist: row ? row.state : null,
      marker: row ? row.marker : null,
      file,
      status: parsed ? parsed.status : null,
      goal: parsed ? parsed.goal : null,
      tasks: parsed ? { total: parsed.total, open: parsed.open, ...parsed.counts } : null,
      blockedTasks: parsed ? parsed.tasks.filter((t) => t.state === "blocked").map((t) => t.id) : [],
      assumedTasks: parsed ? parsed.tasks.filter((t) => t.state === "assumed").map((t) => t.id) : [],
      openTasks: parsed ? parsed.tasks.filter((t) => ["pending", "in-progress", "blocked", "unknown"].includes(t.state)).map((t) => t.id) : [],
    });
    if (!row && hasOverview) check("error", "missing-checklist-row", `phase-${number}.md has no row in overview.md's Phase Checklist`);
    if (row && !file) check("error", "missing-phase-file", `Phase Checklist lists Phase ${number} but there is no phase-${number}.md`);
    if (parsed) {
      for (const n of parsed.numbering) check("error", "task-numbering", `phase-${number}.md: ${n}`);
      // Prerequisites and criteria are plain bullets by rule; other checkbox
      // blocks (a Phase Testing list) are the template's own and are not tasks.
      for (const s of parsed.strayCheckboxes.filter((c) => /prerequisite|criteria/i.test(c.section))) {
        check("warn", "criteria-checkbox", `phase-${number}.md:${s.line} is a checkbox under "${s.section}"; prerequisites and criteria use plain bullets`);
      }
      if (parsed.total === 0) check("warn", "no-tasks", `phase-${number}.md has no **Task ${number}.N:** checkbox lines`);
      for (const u of parsed.unmatchedTasks) {
        check("warn", "uncounted-task", `phase-${number}.md:${u.line} looks like a task but is not counted (a task line is "- [ ] **Task ${number}.N:**"): ${u.text}`);
      }
      const done = parsed.counts.complete + parsed.counts.assumed;
      const rowDone = row && (row.state === "complete" || row.state === "assumed");
      if (rowDone) {
        for (const t of parsed.tasks.filter((t) => ["pending", "in-progress", "blocked", "unknown"].includes(t.state))) {
          leftovers.push({ phase: number, id: t.id, marker: `[${t.marker}]`, state: t.state, file: `${spec.rel}/${file}`, line: t.line, text: t.text, detail: t.detail });
        }
      }
      // A phase may be approved with blocked [!] tasks left (Implementation
      // Mode's self-review allows "[x] or blocked [!]"); only unfinished work is an error.
      if (rowDone && parsed.unfinished > 0) {
        check("error", "checked-with-open-tasks", `Phase ${number} is [${row.marker}] in overview.md but ${parsed.unfinished} task(s) are not done (${phases.at(-1).openTasks.filter((id) => !phases.at(-1).blockedTasks.includes(id)).join(", ")})`);
      } else if (rowDone && parsed.counts.blocked > 0) {
        check("info", "approved-with-blocked", `Phase ${number} is [${row.marker}] with ${parsed.counts.blocked} blocked task(s) (${phases.at(-1).blockedTasks.join(", ")})`);
      }
      if (row && row.state === "pending" && parsed.total > 0 && done > 0) {
        // Done tasks under a [ ] phase with work still open is what a re-opened
        // phase looks like (revise-plan); with nothing open it is a missed mark.
        if (parsed.unfinished > 0) check("info", "partly-done-unchecked", `Phase ${number} is [ ] with ${done} task(s) done and ${parsed.unfinished} open (normal for a re-opened phase)`);
        else check("warn", "unchecked-with-done-tasks", `Phase ${number} is [ ] in overview.md but all ${done} unblocked task(s) are done`);
      }
      if (row && !rowDone && row.state !== "pending" && parsed.total > 0 && parsed.unfinished === 0) {
        check("info", "done-not-approved", `Phase ${number}: every task is done but overview.md still shows [${row.marker}] (normal until the user approves the phase)`);
      }
    }
  }
  if (!hasOverview) check("error", "no-overview", `${spec.rel} has no overview.md`);
  else if (!checklist.found) check("error", "no-checklist", "overview.md has no ## Phase Checklist section");
  for (const u of checklist.unparsed) check("warn", "unparsed-checklist-row", `overview.md:${u.line} is a checkbox in the Phase Checklist with no "Phase N" in it: ${u.text}`);
  for (const g of groups.groups) {
    for (const n of g.phases) if (!numbers.has(n)) check("error", "group-unknown-phase", `Parallel group ${g.id} names Phase ${n}, which does not exist`);
  }

  // Totals. Completed = [x] plus [?] (assumed complete); [?] is reported on its own too.
  // Incomplete = [ ] + [/] (+ unreadable markers); Blocked is its own column.
  const totals = { total: 0, complete: 0, assumed: 0, pending: 0, "in-progress": 0, blocked: 0, unknown: 0 };
  for (const p of phases) if (p.tasks) for (const k of Object.keys(totals)) totals[k] += p.tasks[k] || 0;
  const completed = totals.complete + totals.assumed;
  const completion = totals.total ? completed / totals.total : null;
  // The dashboard's state for this spec, from the same deriveSpecState() its
  // scan uses (null with no phase files: the scan reads earlier stages then).
  const derived = files.size ? deriveSpecState({ overview, phases: [...files.keys()].map((n) => ({ number: n, text: readText(path.join(spec.dir, files.get(n))) || "" })) }) : null;

  return {
    ok: true,
    spec: spec.rel,
    name: spec.name,
    overview: hasOverview ? "overview.md" : null,
    state: derived ? derived.state : null,
    stateDetail: derived ? derived.detail : null,
    finalizeReady: derived ? derived.finalizeReady : false,
    planDrafts: planDrafts(spec.dir),
    phases,
    parallelGroups: groups.groups,
    totals: { ...totals, completed, incomplete: totals.pending + totals["in-progress"] + totals.unknown },
    completion: completion === null ? null : Number(completion.toFixed(4)),
    completionPercent: completion === null ? null : Math.round(completion * 100),
    next: nextPhase(phases, groups.groups, checklist.found, leftovers),
    pending: phases
      .filter((p) => p.checklist && p.checklist !== "complete" && p.checklist !== "assumed")
      .map((p) => ({ number: p.number, name: p.name, state: p.checklist, tasks: p.tasks ? p.tasks.total : null, open: p.tasks ? p.tasks.open : null, goal: p.goal })),
    checks,
  };
}

/**
 * Implementation Mode's phase-selection table, applied mechanically.
 *   2+ workable phases in the same parallel group, consecutive -> choose (warn if all [/])
 *   a single [/] -> ask-resume · a single [ ] -> auto-start
 *   nothing workable, every phase approved, tasks still open in them -> checkoff
 *   nothing workable otherwise -> none
 */
function nextPhase(phases, groups, haveChecklist, leftovers = []) {
  if (!haveChecklist) return { action: "none", reason: "no Phase Checklist in overview.md" };
  const ordered = phases.filter((p) => p.checklist);
  const isDone = (p) => p.checklist === "complete" || p.checklist === "assumed";
  const workable = ordered.filter((p) => p.checklist === "pending" || p.checklist === "in-progress");
  if (!workable.length) {
    if (ordered.length && ordered.every(isDone) && leftovers.length) {
      const n = leftovers.length;
      return {
        action: "checkoff",
        reason: `every phase is approved, but ${n} task${n === 1 ? " is" : "s are"} still open in them (${leftovers.map((t) => t.id).join(", ")}); the spec is not built until ${n === 1 ? "it is" : "they are"} checked off`,
        tasks: leftovers,
      };
    }
    return { action: "none", reason: ordered.length && ordered.every(isDone) ? "every phase is complete" : "no [ ] or [/] phase in the Phase Checklist" };
  }
  const first = workable[0];
  const brief = (p) => ({ number: p.number, name: p.name, state: p.checklist, tasks: p.tasks ? p.tasks.total : null });
  // A blocked [!] phase ahead of the pick is skipped, but never silently.
  const skipped = ordered.slice(0, ordered.indexOf(first)).filter((p) => !isDone(p)).map(brief);
  const note = skipped.length ? { skipped, warning: `skipping ${skipped.map((p) => `Phase ${p.number} [${p.state}]`).join(", ")} ahead of it` } : {};
  const group = groups.find((g) => g.phases.includes(first.number));
  if (group) {
    // Consecutive same-group incomplete phases, in checklist order, starting at the first workable one.
    const run = [];
    for (const p of ordered.slice(ordered.indexOf(first))) {
      if (!group.phases.includes(p.number)) break;
      if (isDone(p)) continue;
      if (p.checklist === "pending" || p.checklist === "in-progress") run.push(p);
      else break;
    }
    if (run.length >= 2) {
      const allStarted = run.every((p) => p.checklist === "in-progress");
      const warnings = [
        ...(allStarted ? ["every option is already [/]: another agent may be working on it, so picking one risks duplicated work"] : []),
        ...(note.warning ? [note.warning] : []),
      ];
      return {
        action: "choose",
        group: group.id,
        options: run.map(brief),
        ...(note.skipped ? { skipped: note.skipped } : {}),
        ...(warnings.length ? { warning: warnings.join("; ") } : {}),
      };
    }
  }
  return { action: first.checklist === "in-progress" ? "ask-resume" : "auto-start", phase: brief(first), ...note };
}

/* --------------------------------------------------------------- commands */

async function cmdList(args) {
  const root = path.resolve(args.root || ".");
  const { scanProject } = await consoleModule("scan.mjs");
  const scan = scanProject(root);
  const specs = scan.specs.map((s) => {
    const dir = path.join(root, s.dir);
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {}
    return {
      dir: s.dir,
      name: s.name,
      state: s.state,
      detail: s.detail,
      ...(s.finalizeReady ? { finalizeReady: true } : {}),
      touched: s.touched ? new Date(s.touched).toISOString() : null,
      planDrafts: planDrafts(dir),
      overview: names.includes("overview.md"),
      phaseFiles: pickPhaseFiles(names).size,
      pathfinder: isDir(path.join(dir, "pathfinder")),
    };
  });
  let completed = [];
  try {
    completed = fs.readdirSync(path.join(root, "specs--completed")).filter((n) => isDir(path.join(root, "specs--completed", n))).sort();
  } catch {}
  out({
    ok: true,
    root,
    hasAgents: scan.hasAgents,
    specsDir: isDir(path.join(root, "specs")),
    specs,
    completed,
    ...(specs.length ? {} : { note: "No active specs under specs/." }),
  });
}

async function cmdStatus(args) {
  const root = path.resolve(args.root || ".");
  out(specStatus(resolveSpec(root, args._[1], { allowArchived: true })));
}

function countVerificationAdded(dir) {
  let n = 0;
  for (const name of fs.readdirSync(dir)) {
    if (!/\.md$/i.test(name) || /^PLAN-/i.test(name)) continue;
    n += ((readText(path.join(dir, name)) || "").match(/<!--\s*VERIFICATION:\s*Added\b/gi) || []).length;
  }
  return n;
}

async function cmdMetrics(args) {
  const root = path.resolve(args.root || ".");
  const spec = resolveSpec(root, args._[1], { allowArchived: true });
  const step = args.step;
  if (step !== "document" && step !== "finalize") fail(EXIT.USAGE, "bad-step", "--step must be document or finalize.", "Plan's METRICS_JSON is written by hand in its Phase 7.");
  const sets = {};
  for (const kv of args.set || []) {
    const m = kv.match(/^([a-z_]+)=(-?\d+(?:\.\d+)?)$/);
    if (!m) fail(EXIT.USAGE, "bad-set", `--set ${kv} is not key=number.`, "Example: --set verification_failures_found=1");
    sets[m[1]] = Number(m[2]);
  }
  // --set supplies the judgment fields only; the computed ones are never overridden.
  const SETTABLE = { document: ["verification_items_added"], finalize: ["verification_failures_found", "documentation_updates_needed"] };
  for (const k of Object.keys(sets)) {
    if (!SETTABLE[step].includes(k)) fail(EXIT.USAGE, "bad-set", `--set ${k} is not a field you supply for --step ${step}.`, `Only ${SETTABLE[step].join(", ")}; the rest is computed from the files.`);
  }
  const st = specStatus(spec);
  const withTasks = st.phases.filter((p) => p.tasks);
  let metrics;
  let hint;
  if (step === "document") {
    // verification_items_added is the Added total of the Verification Summary
    // you presented, not something the files record, so it comes from --set.
    // The <!-- VERIFICATION: Added --> comments are a cross-check only.
    if (!("verification_items_added" in sets)) fail(EXIT.USAGE, "missing-set", "document needs --set verification_items_added=N (the Added column total of your Verification Summary).", `The spec has ${countVerificationAdded(spec.dir)} <!-- VERIFICATION: Added --> comment(s), as a cross-check.`);
    metrics = {
      step: "document",
      total_tasks: st.totals.total,
      tasks_per_phase: withTasks.map((p) => p.tasks.total),
      phase_count: st.phases.length,
      parallel_groups_identified: st.parallelGroups.length,
      ...sets,
    };
    hint = { verificationCommentsFound: countVerificationAdded(spec.dir) };
  } else {
    const missing = ["verification_failures_found", "documentation_updates_needed"].filter((k) => !(k in sets));
    if (missing.length) fail(EXIT.USAGE, "missing-set", `finalize needs ${missing.map((k) => `--set ${k}=N`).join(" and ")}.`, "Those two counts are your judgment from Steps 2 and 4.");
    metrics = {
      step: "finalize",
      completion_rate_at_audit: st.completion === null ? 0 : Number(st.completion.toFixed(2)),
      tasks_completed: st.totals.completed,
      tasks_total: st.totals.total,
      ...sets,
    };
  }
  out({ ok: true, spec: spec.rel, metrics, comment: `<!-- METRICS_JSON ${spacedJson(metrics)} -->`, ...(hint || {}), checks: st.checks.filter((c) => c.level === "error") });
}

// The house style of every METRICS_JSON comment: {"key": value, "list": [1, 2]}.
function spacedJson(obj) {
  const v = (x) => (Array.isArray(x) ? `[${x.map(v).join(", ")}]` : x && typeof x === "object" ? spacedJson(x) : JSON.stringify(x));
  return `{${Object.entries(obj).map(([k, x]) => `${JSON.stringify(k)}: ${v(x)}`).join(", ")}}`;
}

const TO = { open: " ", "in-progress": "/", done: "x" };

async function cmdMark(args) {
  const root = path.resolve(args.root || ".");
  const spec = resolveSpec(root, args._[1]);
  const number = Number(args.phase);
  if (!Number.isInteger(number) || number < 0) fail(EXIT.USAGE, "bad-phase", "--phase needs a phase number.", "Example: --phase 2");
  if (!(args.to in TO)) fail(EXIT.USAGE, "bad-to", "--to must be open, in-progress or done.", "open = [ ], in-progress = [/], done = [x]");
  const overviewPath = path.join(spec.dir, "overview.md");
  const overview = readText(overviewPath);
  if (overview === null) fail(EXIT.NOT_FOUND, "no-overview", `${spec.rel} has no overview.md.`, "Run /plan2code-2-document first.");
  const checklist = parseChecklist(overview);
  const rows = checklist.phases.filter((p) => p.number === number);
  const row = rows[0];
  if (!row) fail(EXIT.NOT_FOUND, "no-row", `overview.md's Phase Checklist has no row for Phase ${number}.`, "Run `specs.mjs status` to see the phases it lists.");
  if (rows.length > 1) fail(EXIT.REFUSED, "duplicate-row", `Phase ${number} has ${rows.length} rows in the Phase Checklist (lines ${rows.map((r) => r.line).join(", ")}); marking one would be a guess.`, "Remove the duplicate row, then rerun.");
  const target = TO[args.to];
  if (row.marker === "/" && target === " ") {
    fail(EXIT.REFUSED, "no-reset", `Phase ${number} is [/]; started work is never reset to [ ].`, "Leave it [/] (a later session resumes it), or mark it done once approved.");
  }
  const changes = [];
  const lines = overview.split(/\r?\n/);
  const idx = row.line - 1;
  const next = lines[idx].replace(/\[(.)\]/, `[${target}]`);
  if (next !== lines[idx]) {
    lines[idx] = next;
    changes.push({ file: `${spec.rel}/overview.md`, line: row.line, from: `[${row.marker}]`, to: `[${target}]` });
  }
  // The phase file's Status line follows: done -> Complete; in-progress -> In
  // Progress (Implement claiming the phase); re-opening a Complete phase -> In
  // Progress (revise-plan), so the two files never disagree.
  let phaseText = null;
  let phasePath = null;
  let unfinished = [];
  const warnings = [];
  const file = phaseFiles(spec.dir).get(number);
  if (file) {
    phasePath = path.join(spec.dir, file);
    const text = readText(phasePath) || "";
    const parsed = parsePhaseFile(phasePath, number);
    unfinished = parsed.tasks.filter((t) => ["pending", "in-progress", "unknown"].includes(t.state)).map((t) => t.id);
    const status = statusOf(text);
    const want = target === "x" ? "Complete" : target === "/" ? "In Progress" : target === " " && status && /^complete$/i.test(status) ? "In Progress" : null;
    if (status && want && status !== want) {
      phaseText = text.replace(STATUS_RE, (_, before, _value, after) => before + want + after);
      changes.push({ file: `${spec.rel}/${file}`, field: "Status", from: status, to: want });
    }
    // Every mark keeps the Status line in step; with none to find, say so.
    if (!status) warnings.push(`${file} has no Status line, so only the Phase Checklist checkbox changed; add a "**Status:** <value>" line under its title.`);
  }
  if (!args["dry-run"]) {
    if (changes.some((c) => c.file.endsWith("overview.md"))) fs.writeFileSync(overviewPath, lines.join(eol(overview)));
    if (phaseText !== null) fs.writeFileSync(phasePath, phaseText);
  }
  const doneEarly = target === "x" && unfinished.length > 0;
  if (doneEarly) warnings.unshift(`Phase ${number} was marked done with ${unfinished.length} unfinished task(s): ${unfinished.join(", ")}. Mark only a phase the user approved.`);
  out({
    ok: true,
    spec: spec.rel,
    phase: number,
    name: row.name,
    dryRun: !!args["dry-run"],
    changed: changes.length > 0,
    changes,
    ...(warnings.length ? { warning: warnings.join(" ") } : {}),
    ...(doneEarly ? { unfinished } : {}),
  });
}

// Check off one task the user confirmed is done (a manual step left open under
// an approved phase). The marker changes, and one line under the task says who
// confirmed it, so the file never claims the agent verified it.
async function cmdTick(args) {
  const root = path.resolve(args.root || ".");
  const spec = resolveSpec(root, args._[1]);
  const id = String(args.task || "");
  const m = id.match(/^(\d+)\.(\d+|[A-Za-z]+)([a-z]*)$/);
  if (!m) fail(EXIT.USAGE, "bad-task", "--task needs a task id.", "Example: --task 2.3");
  const number = Number(m[1]);
  const file = phaseFiles(spec.dir).get(number);
  if (!file) fail(EXIT.NOT_FOUND, "no-phase-file", `${spec.rel} has no phase-${number}.md.`, "Run `specs.mjs status` to see the phases.");
  const phasePath = path.join(spec.dir, file);
  const text = readText(phasePath) || "";
  const hits = parsePhaseFile(phasePath, number).tasks.filter((t) => t.id === id);
  if (!hits.length) fail(EXIT.NOT_FOUND, "no-task", `${file} has no Task ${id}.`, "Use an id from `specs.mjs status` (next.tasks).");
  if (hits.length > 1) fail(EXIT.REFUSED, "duplicate-task", `Task ${id} appears ${hits.length} times in ${file} (lines ${hits.map((t) => t.line).join(", ")}); ticking one would be a guess.`, "Renumber the duplicate, then rerun.");
  const task = hits[0];
  const changes = [];
  if (task.state !== "complete") {
    const lines = text.split(/\r?\n/);
    const idx = task.line - 1;
    lines[idx] = lines[idx].replace(/\[(.)\]/, "[x]");
    const indent = `${(lines[idx].match(/^\s*/) || [""])[0]}  `;
    lines.splice(taskBody(lines, idx), 0, `${indent}> Confirmed done by the user on ${isoDate()}.`);
    changes.push({ file: `${spec.rel}/${file}`, line: task.line, from: `[${task.marker}]`, to: "[x]" });
    if (!args["dry-run"]) fs.writeFileSync(phasePath, lines.join(eol(text)));
  }
  const after = args["dry-run"] ? null : specStatus(spec);
  out({
    ok: true,
    spec: spec.rel,
    task: id,
    phase: number,
    dryRun: !!args["dry-run"],
    changed: changes.length > 0,
    changes,
    ...(after ? { remaining: after.next.action === "checkoff" ? after.next.tasks.map((t) => t.id) : [], next: after.next.action } : {}),
  });
}

function listRel(dir, base = dir) {
  const outList = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) outList.push(...listRel(p, base));
    else outList.push(rel(base, p));
  }
  return outList.sort();
}

// Every file under dir with its size, by forward-slash relative path: what
// archive compares between the source and the target.
function manifest(dir) {
  return new Map(listRel(dir).map((f) => [f, fs.statSync(path.join(dir, f)).size]));
}

// The names and sizes in `want` that `got` lacks or holds at another size,
// and the names `got` has beyond them, as one line each (empty: they match).
function manifestDiff(want, got) {
  const lines = [];
  for (const [f, size] of want) {
    if (!got.has(f)) lines.push(`${f} is missing`);
    else if (got.get(f) !== size) lines.push(`${f} is ${got.get(f)} bytes, not ${size}`);
  }
  for (const f of got.keys()) if (!want.has(f)) lines.push(`${f} was not in the source`);
  return lines;
}

// PLAN2CODE_ARCHIVE_FAULT is a test seam: "copy" skips the rename so the copy
// path runs; "truncate" also cuts the first copied file short, the way a copy
// that failed part-way leaves it.
async function cmdArchive(args) {
  const root = path.resolve(args.root || ".");
  const spec = resolveSpec(root, args._[1]);
  const target = path.join(root, "specs--completed", spec.name);
  if (fs.existsSync(target)) {
    fail(EXIT.REFUSED, "target-exists", `specs--completed/${spec.name}/ already exists; nothing was moved.`, "Ask the user whether to merge by hand or archive under another name.");
  }
  const files = listRel(spec.dir);
  const before = manifest(spec.dir);
  const fault = process.env.PLAN2CODE_ARCHIVE_FAULT || "";
  if (!args["dry-run"]) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      if (fault) throw Object.assign(new Error("rename skipped (PLAN2CODE_ARCHIVE_FAULT)"), { code: "EXDEV" });
      fs.renameSync(spec.dir, target);
    } catch (err) {
      // A rename across volumes (or a locked file on Windows) fails; copy then remove.
      try {
        fs.cpSync(spec.dir, target, { recursive: true, errorOnExist: true, force: false });
      } catch (copyErr) {
        fail(EXIT.INVALID, "archive-failed", `Could not move or copy ${spec.rel} (${err.code || err.message}; copy: ${copyErr.code || copyErr.message}).`, `Close anything holding files in ${spec.rel} open, check specs--completed/${spec.name} for a partial copy, then rerun.`);
      }
      if (fault === "truncate" && files.length) fs.truncateSync(path.join(target, files[0]), Math.max(0, before.get(files[0]) - 1));
      // The source goes only once the copy holds every file at the same size:
      // specs--completed/ is gitignored, so a short copy would be all that is left.
      const short = manifestDiff(before, manifest(target));
      if (short.length) {
        fail(EXIT.INVALID, "copy-unverified", `The copy of ${spec.rel} to specs--completed/${spec.name}/ does not match it (${short.slice(0, 5).join("; ")}${short.length > 5 ? `; and ${short.length - 5} more` : ""}); ${spec.rel} was left in place.`, `Delete the partial specs--completed/${spec.name}/, then rerun archive.`);
      }
      try {
        fs.rmSync(spec.dir, { recursive: true, force: true });
      } catch (rmErr) {
        fail(EXIT.INVALID, "source-not-removed", `Copied to specs--completed/${spec.name}/ but could not remove ${spec.rel} (${rmErr.code || rmErr.message}); both copies now exist.`, `Close whatever holds files in ${spec.rel} open, then delete it by hand. The archive is complete.`);
      }
    }
  }
  const sourceGone = args["dry-run"] ? null : !fs.existsSync(spec.dir);
  const moved = args["dry-run"] ? null : listRel(target);
  const diff = args["dry-run"] ? [] : manifestDiff(before, manifest(target));
  if (!args["dry-run"] && !(sourceGone && !diff.length)) {
    fail(
      EXIT.INVALID,
      "archive-unverified",
      `The move of ${spec.rel} to specs--completed/${spec.name}/ did not verify: ${moved.length} of ${files.length} file(s) at the target${diff.length ? ` (${diff.slice(0, 5).join("; ")})` : ""}, and ${spec.rel} ${sourceGone ? "is gone" : "still exists"}.`,
      `Compare ${spec.rel} with specs--completed/${spec.name}/ and finish the move by hand; archive refuses to rerun while the target exists.`
    );
  }
  out({
    ok: true,
    dryRun: !!args["dry-run"],
    from: spec.rel,
    to: `specs--completed/${spec.name}`,
    files,
    ...(args["dry-run"] ? {} : { sourceRemoved: sourceGone, filesAtTarget: moved.length, archivedOn: isoDate() }),
  });
}

/* ------------------------------------------------------------ next slice */

const REQUIREMENT_RE = /^([ \t]*)((?:[-*+]|\d+[.)])[ \t]+)?(\[.\][ \t]+)?(\*\*)?(N?FR-\d+(?:\.\d+)*[A-Za-z]?)(?!\w)(.*)$/;
// What follows the id when the line is about several ("FR-1 to FR-3", "**FR-1**, **FR-2** and").
const MORE_IDS_RE = /^[\s*,/&\-\u2013\u2014]*(?:(?:and|or|to|through)\b[\s*]*)?N?FR-\d/;

/** One line read as the start of a requirement, `{ id, indent, boxed, text }`, or null (`loose`: only its box says so). */
function requirementStart(line) {
  const m = line.match(REQUIREMENT_RE);
  if (!m || MORE_IDS_RE.test(m[6])) return null;
  const [, indent, , box, bold, id, rest] = m;
  const found = (text) => ({ id, indent: indent.length, boxed: !!box, text });
  if (bold) {
    const close = rest.indexOf("**");
    if (close === -1) return null;
    const inner = rest.slice(0, close);
    const after = rest.slice(close + 2);
    // **FR-1:** text, **FR-1** text, **FR-1**: text
    if (/^[:.]?\s*$/.test(inner)) return /^(?:$|[\s:])/.test(after) ? found(after.replace(/^:?\s*/, "")) : null;
    // **FR-9 Testing defaults.** text: the name stays, in bold as it was.
    return /^[\s:.]/.test(inner) ? found(`**${inner.replace(/^[:.]?\s*/, "")}**${after}`) : null;
  }
  // FR-1: text, "- [ ] FR-4 text" (the box marks it as a requirement), and
  // FR-7 Stilt Boots: text (a short capitalized name, not a sentence).
  if (rest.startsWith(":")) return found(rest.replace(/^:\s*/, ""));
  if (box && /^\s+\S/.test(rest)) return { ...found(rest.trimStart()), loose: true };
  return /^\s+[A-Z0-9][^\s:.;!?]*(?:\s+[^\s:.;!?]+){0,7}:\s/.test(rest) ? found(rest.trimStart()) : null;
}

/**
 * Every requirement's full wording by id, from a PLAN-DRAFT's functional and
 * non-functional sections (the whole Requirements section when it has neither)
 * or a NEXT-SLICE brief's groups. The text is copied as written, its indented
 * lines with it; only the list marker and the id are left off. The first line
 * for an id wins.
 */
function requirementWording(text) {
  const left = section(text, /^#{1,6}\s+What is left\b/i);
  const parts = left
    ? [left]
    : [/^#{1,6}\s+(?:2\.1\b|(?:\d[\d.]*\s+)?Functional\b)/i, /^#{1,6}\s+(?:2\.2\b|(?:\d[\d.]*\s+)?Non-?functional\b)/i].map((re) => section(text, re)).filter(Boolean);
  if (!parts.length) parts.push(section(text, /^#{1,6}\s+(?:\d[\d.]*\s+)?Requirements\b/i) || { lines: [] });
  const wording = new Map();
  for (const { lines } of parts) {
    const fenced = fencedLines(lines);
    let own = null;
    let blanks = [];
    const close = () => {
      const full = own ? own.lines.join("\n").trimEnd() : "";
      if (full.trim() && !wording.has(own.id)) wording.set(own.id, full);
      own = null;
      blanks = [];
    };
    lines.forEach((line, i) => {
      const start = fenced[i] ? null : requirementStart(line);
      // A brief's own requirement lines are boxed at the margin; a group's
      // text above them may name an id in any other form. In a plan, a line
      // nested under a requirement is part of it unless it has its own box.
      if (start && (left ? start.boxed && !start.indent : !own || (start.boxed && !start.loose) || start.indent <= own.indent)) {
        close();
        own = { id: start.id, indent: start.indent, lines: [start.text] };
        return;
      }
      if (!own) return;
      if (!line.trim()) {
        blanks.push(line);
        return;
      }
      const nested = line.match(/^\s*/)[0].length > own.indent;
      // A wrapped line at the margin, directly under the text, is still its text.
      const wrapped = !blanks.length && !fenced[i] && !/^\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|[|>]|<!--)/.test(line);
      if (nested || wrapped) {
        own.lines.push(...blanks, line);
        blanks = [];
      } else close();
    });
    close();
  }
  return wording;
}

const FROM_RE = /^\*\*From:\*\*[ \t]*(.+?)[ \t]*$/m;

/** The newest file in dir whose name matches, or null. */
const newest = (dir, re) => fs.readdirSync(dir).filter((n) => re.test(n)).sort().at(-1) || null;

/** A folder's newest NEXT-SLICE brief, `{ text, from }`, or null. */
function nextSliceBrief(dir) {
  const file = isDir(dir) ? newest(dir, /^NEXT-SLICE-.*\.md$/i) : null;
  if (!file) return null;
  const text = readText(path.join(dir, file)) || "";
  const from = text.match(FROM_RE);
  return { text, from: from ? from[1] : null };
}

function sliceName(name) {
  const m = name.match(/^(.+)-(?:slice-(\d+)|next)$/);
  const base = m ? m[1] : name;
  return { base, next: `${base}-slice-${m && m[2] ? Number(m[2]) + 1 : 2}` };
}

/** The brief's text, in the order the dashboard and Plan read it. */
function briefText({ spec, feature, draft, slices, wording, missing }) {
  const conversation = newest(spec.dir, /^PLAN-CONVERSATION-.*\.md$/i);
  const map = fs.existsSync(path.join(spec.dir, "pathfinder", "map.md")) ? "pathfinder/map.md" : null;
  // A divider or a comment around the list is not a note.
  const says = (s) => s.replace(/<!--[\s\S]*?-->/g, "").replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, "").trim();
  const notes = [slices.intro, slices.outro].filter(says);
  const blocks = [
    `# Next slice of ${feature}`,
    `**Status:** Ready\n**From:** ${spec.name}\n**Finished:** ${isoDate()}`,
    "## Where the earlier work is",
    [
      `- The finished slice's folder: \`specs/${spec.name}/\`, or \`specs--completed/${spec.name}/\` once it is archived (look in both). The files below and the links in the groups start from that folder.`,
      ...(draft ? [`- Plan: \`${draft}\``] : []),
      ...(conversation ? [`- Conversation log: \`${conversation}\``] : []),
      ...(map ? [`- Pathfinder map: \`${map}\``] : []),
    ].join("\n"),
    ...(notes.length ? ["## Notes from the plan", ...notes] : []),
    "## What is left",
  ];
  for (const g of slices.groups) {
    blocks.push(`### ${g.name}`, g.text);
    const found = g.ids.filter((id) => wording.has(id)).map((id) => `- [ ] **${id}:** ${wording.get(id)}`);
    if (found.length) blocks.push(found.join("\n"));
  }
  if (missing.length) {
    blocks.push("## Wording not found", "The plan leaves these for later too, but their full wording could not be read from it.", missing.map((m) => `- ${m.id} (${m.group})`).join("\n"));
  }
  return `${blocks.join("\n\n")}\n`;
}

// The one name the brief has before it is renamed into place. A folder holding
// nothing else is what a run that was killed part-way left, so it counts as free.
const SLICE_TEMP = ".next-slice.tmp";
const holdsNothing = (dir) => isDir(dir) && fs.readdirSync(dir).every((n) => n === SLICE_TEMP);

/**
 * Write the brief in one step: a temporary file, then a rename. A failure
 * removes only what this run made. PLAN2CODE_NEXT_SLICE_FAULT is a test seam:
 * any value fails the write with the temporary file half written.
 */
function writeBrief(dir, file, text, rerun) {
  const temp = path.join(dir, SLICE_TEMP);
  // The slice's own folder, then specs/ when it is missing too (its spec is archived).
  const made = [dir, path.dirname(dir)].filter((d) => !fs.existsSync(d));
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (process.env.PLAN2CODE_NEXT_SLICE_FAULT) {
      fs.writeFileSync(temp, text.slice(0, text.length / 2));
      throw Object.assign(new Error("write failed (PLAN2CODE_NEXT_SLICE_FAULT)"), { code: "ENOSPC" });
    }
    fs.writeFileSync(temp, text);
    fs.renameSync(temp, path.join(dir, file));
  } catch (err) {
    try {
      fs.rmSync(temp, { force: true });
      for (const d of made) fs.rmdirSync(d);
    } catch {}
    fail(EXIT.INVALID, "write-failed", `Could not write the next slice's folder specs/${path.basename(dir)}/ (${err.code || err.message}).`, `Clear what stopped it (disk space, permissions), then run \`${rerun}\` again.`);
  }
}

async function cmdNextSlice(args) {
  const root = path.resolve(args.root || ".");
  const spec = resolveSpec(root, args._[1], { allowArchived: true });
  if (args.name !== undefined && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(args.name)) {
    fail(EXIT.USAGE, "bad-name", `--name ${args.name} is not one kebab-case folder name.`, "Use lowercase letters, numbers and single hyphens, such as --name canvas-keeping.");
  }
  const draft = planDrafts(spec.dir).filter((d) => !d.archived).at(-1);
  const draftText = (draft && readText(path.join(spec.dir, draft.file))) || "";
  const started = nextSliceBrief(spec.dir);
  const startedFrom = started ? started.from : null;
  const slices = laterSlices(readText(path.join(spec.dir, "overview.md"))) || laterSlices(draftText);
  if (!slices) {
    out({ ok: true, from: spec.name, groups: [], startedFrom });
    return;
  }

  const wording = new Map([...(started ? requirementWording(started.text) : []), ...requirementWording(draftText)]);
  const grouped = new Set(slices.groups.flatMap((g) => g.ids));
  const missing = slices.groups.flatMap((g) => g.ids.filter((id) => !wording.has(id)).map((id) => ({ id, group: g.name })));
  const { base, next } = sliceName(spec.name);
  const name = args.name || next;
  const report = {
    ok: true,
    folder: `specs/${name}`,
    from: spec.name,
    groups: slices.groups.map((g) => ({ name: g.name, ids: g.ids })),
    missing,
    mentionedOnly: requirementIds(`${slices.intro}\n${slices.outro}`).filter((id) => !grouped.has(id)),
    startedFrom,
  };
  const text = briefText({ spec, feature: base, draft: draft && draft.file, slices, wording, missing });
  const held = ["specs", "specs--completed"].map((home) => `${home}/${name}`).filter((p) => fs.existsSync(path.join(root, p)) && !holdsNothing(path.join(root, p)));
  if (args["dry-run"]) {
    out({ ...report, dryRun: true, taken: held.length > 0, text });
    return;
  }
  const same = held.find((p) => (nextSliceBrief(path.join(root, p)) || {}).from === spec.name);
  if (same) {
    out({ ...report, folder: same, already: same });
    return;
  }
  const command = `specs.mjs next-slice ${spec.rel}`;
  if (held.length) {
    fail(EXIT.REFUSED, "target-exists", `${held[0]}/ already exists and is not the next slice of ${spec.name}; nothing was written.`, `Ask the user for another folder name, then run \`${command} --name <folder>\`.`, { folder: held[0] });
  }
  const file = `NEXT-SLICE-${compactDate()}.md`;
  writeBrief(path.join(root, "specs", name), file, text, `${command}${args.name ? ` --name ${args.name}` : ""}`);
  out({ ...report, written: `specs/${name}/${file}` });
}

/* ---------------------------------------------------------------- checks */

// METRICS_JSON comments are the one place a metric word may sit beside a number.
const METRICS_COMMENT_RE = /<!--\s*METRICS_JSON[\s\S]*?-->/g;

// The collector's confidence patterns. Plan's draft header carries a
// "**Confidence:** NN%" line on purpose (the collector's fallback when
// METRICS_JSON is missing), so a Plan-written draft is exempt from these two.
const CONFIDENCE_HITS = ["overall confidence with %", "confidence table cell"];

function proseChecks(text, file, add, { allowConfidence = false } = {}) {
  const m = text.match(LOOP_TOKENS);
  if (m) add("error", file, "loop-token", `contains the loop completion token ${m[0]} (reserved; these never belong under specs/)`);
  for (const h of scrapeHits(text.replace(METRICS_COMMENT_RE, ""))) {
    if (allowConfidence && CONFIDENCE_HITS.some((name) => h.startsWith(`${name}:`))) continue;
    add("error", file, "metric-word", `metrics-scraper bait (${h}); hyphenate the label or reword`);
  }
}

// The lint-style report: ok with the problems when nothing is an error, else
// the failure shape (error, message, next, the same lines on stderr), written
// here rather than through fail(), which would drop the problems list.
function checkReport(command, base, problems) {
  const errors = problems.filter((p) => p.level === "error").length;
  const report = { ...base, errors, warnings: problems.length - errors, problems };
  if (!errors) {
    out({ ok: true, ...report });
    return;
  }
  const message = `${command} found ${errors} error${errors === 1 ? "" : "s"}.`;
  const next = `Fix each error in problems, then rerun ${command}.`;
  out({ ok: false, error: `${command}-failed`, message, next, ...report });
  process.stderr.write(`error: ${message}\nnext: ${next}\n`);
  process.exitCode = EXIT.INVALID;
}

async function cmdCheck(args) {
  const root = path.resolve(args.root || ".");
  const spec = resolveSpec(root, args._[1], { allowArchived: true });
  const problems = [];
  const add = (level, file, code, message) => problems.push({ level, file, code, message });
  const at = (name) => `${spec.rel}/${name}`;
  const files = phaseFiles(spec.dir);
  // status's own checks, each pinned to the phase file it opens with (by its
  // real name: status says phase-N.md even for a phase-1-setup.md), else
  // overview.md (a missing file or checklist row is fixed in the overview).
  for (const c of specStatus(spec).checks) {
    if (c.level !== "error" && c.level !== "warn") continue;
    const named = c.code !== "missing-checklist-row" && c.message.match(/^phase-(\d+)/i);
    add(c.level, at(named && files.has(Number(named[1])) ? files.get(Number(named[1])) : "overview.md"), c.code, c.message);
  }
  const names = [...(fs.existsSync(path.join(spec.dir, "overview.md")) ? ["overview.md"] : []), ...[...files.keys()].sort((a, b) => a - b).map((n) => files.get(n))];
  for (const name of names) {
    const text = readText(path.join(spec.dir, name)) || "";
    if (name !== "overview.md") {
      const tasks = section(text, /^#{1,6}\s+Tasks\b/i);
      for (const [i, line] of (tasks ? tasks.lines : []).entries()) {
        if (CHECKBOX_RE.test(line) && !TASK_RE.test(line)) {
          add("error", at(name), "bad-task-line", `${name}:${tasks.start + 2 + i} is a checkbox under Tasks that is not a task line ("- [ ] **Task N.M:**"): ${line.trim().slice(0, 120)}`);
        }
      }
    }
    proseChecks(text, at(name), add);
  }
  // The format rules: errors in a spec carrying Document's format marker,
  // warnings in one written before it, so specs people already have pass.
  const overviewText = readText(path.join(spec.dir, "overview.md")) || "";
  const marked = formatVersion(overviewText) >= FORMAT_VERSION;
  const level = marked ? "error" : "warn";
  for (const n of [...files.keys()].sort((a, b) => a - b)) formatChecks(path.join(spec.dir, files.get(n)), n, (code, message) => add(level, at(files.get(n)), code, message));
  checkReport("check", { spec: spec.rel, checked: names.map(at), format: marked ? FORMAT_VERSION : null }, problems);
}

// The format marker Document writes into overview.md: a spec carrying it (at
// FORMAT_VERSION or later) fails the format rules; one without it only warns.
const FORMAT_VERSION = 2;
const FORMAT_MARKER_RE = /^<!--\s*plan2code-format:\s*(\d+)\s*-->[ \t]*$/m;

function formatVersion(overview) {
  const m = (overview || "").match(FORMAT_MARKER_RE);
  return m ? Number(m[1]) : 0;
}

// A file:line or "line N" reference: the spec's rule is to name a function or
// symbol, since line numbers move. A `~` before the number marks it as
// approximate, which is allowed.
const LINE_REF_RE = /(?:\b[\w./-]+\.[A-Za-z][\w]{0,5}:\d+|\blines?\s+\d+)/i;

/** The format rules for one phase file, each reported through add(code, message). */
function formatChecks(file, number, add) {
  const name = path.basename(file);
  const text = readText(file) || "";
  if (statusOf(text) === null) add("no-status", `${name} has no Status line; add "**Status:** Not Started" under its title`);
  const notes = section(text, /^#{1,6}\s+Notes\b/i);
  for (const [i, line] of (notes ? notes.lines : []).entries()) {
    if (CHECKBOX_RE.test(line)) add("notes-checkbox", `${name}:${notes.start + 2 + i} is a checkbox under Notes; notes are plain text, and work belongs in Tasks`);
  }
  const parsed = parsePhaseFile(file, number);
  const lines = text.split(/\r?\n/);
  for (const t of parsed.tasks) {
    if (LINE_REF_RE.test(lines[t.line - 1].replace(TASK_RE, ""))) {
      add("line-reference", `${name}:${t.line} (Task ${t.id}) points at a line number; name the function or symbol instead (line numbers move), or mark the number approximate with ~`);
    }
    if (t.state === "blocked" && !BLOCK_REASON_RE.test(lines[t.line - 1].replace(CHECKBOX_RE, "")) && !BLOCK_REASON_RE.test(t.detail)) {
      add("bare-blocked", `${name}:${t.line} (Task ${t.id}) is [!] with no reason; add "> BLOCKED: <why>. User action: <what>" under it`);
    }
  }
}

const DRAFT_STATUSES = ["Draft", "Phase 3 Complete - Resume at Phase 4", "Escalated from Quick Task - Resume at Phase 2", "Escalated from Test - Resume at Phase 2", "Complete"];
// The headings Document reads out of a Complete draft.
const DRAFT_SECTIONS = [
  { name: "## 1. Executive Summary", re: /^##\s+1\.\s+Executive Summary\b/im },
  { name: "## 2. Requirements", re: /^##\s+2\.\s+Requirements\b/im },
  { name: "### 2.1", re: /^###\s+2\.1\b/m },
  { name: "### 2.4", re: /^###\s+2\.4\b/m },
  { name: "## 3. Tech Stack", re: /^##\s+3\.\s+Tech Stack\b/im },
  { name: "## 4. Architecture", re: /^##\s+4\.\s+Architecture\b/im },
  { name: "## 5. Implementation Phases", re: /^##\s+5\.\s+Implementation Phases\b/im },
  { name: "## 6. Risks and Mitigations", re: /^##\s+6\.\s+Risks and Mitigations\b/im },
  { name: "## 7. Success Criteria", re: /^##\s+7\.\s+Success Criteria\b/im },
  { name: "## 9. Assumptions", re: /^##\s+9\.\s+Assumptions\b/im },
];

const INTERRUPTION_COLUMNS = ["what interrupts", "at which step", "then", "what the person sees", "sure?"];
const INTERRUPTION_THEN_RE = /^(carries on|waits|ends)(:.*)?$/;

/** A present 2.5 Interruptions: its first table's columns, Then and Sure? words; `ask` only in a Complete draft. */
function checkInterruptions(text, shown, add, complete) {
  const sec = section(text, /^###\s+2\.5\b/);
  if (!sec) return;
  const cells = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((c) => plainText(c).toLowerCase());
  // The header is the line above the first separator row; the table runs to the first line with no pipe.
  const separator = (l) => l.includes("|") && /^[\s|:-]*-[\s|:-]*$/.test(l);
  const start = sec.lines.findIndex((l, i) => l.includes("|") && separator(sec.lines[i + 1] ?? ""));
  if (start === -1) return add("error", shown, "interruptions-empty", "section 2.5 Interruptions has a heading but no table");
  let end = start;
  while (end < sec.lines.length && sec.lines[end].includes("|")) end++;
  const header = cells(sec.lines[start]);
  if (header.length !== INTERRUPTION_COLUMNS.length || header.some((c, i) => c !== INTERRUPTION_COLUMNS[i])) {
    add("error", shown, "interruptions-columns", "section 2.5's table header must be: What interrupts | At which step | Then | What the person sees | Sure?");
  }
  const rows = sec.lines.slice(start + 1, end).filter((l) => !separator(l));
  if (!rows.length) add("error", shown, "interruptions-empty", "section 2.5 Interruptions has a table with no rows: write a row, or leave the section out");
  rows.forEach((line, i) => {
    const row = cells(line);
    const n = i + 1;
    const then = row[2] ?? "";
    const sure = row[4] ?? "";
    if (!INTERRUPTION_THEN_RE.test(then)) add("error", shown, "interruptions-then", `section 2.5 row ${n}: Then is "${then}", not carries on, waits or ends`);
    if (!["yes", "you", "ask"].includes(sure)) add("error", shown, "interruptions-sure", `section 2.5 row ${n}: Sure? is "${sure}", not yes, you or ask`);
    else if (sure === "ask" && complete) add("error", shown, "interruptions-ask", `section 2.5 row ${n} still says ask: ask the person, then write you`);
  });
}

/** A PLAN-DRAFT path, or a spec whose newest non-archived draft is used. */
function resolveDraft(root, arg) {
  if (arg && /\.md$/i.test(arg) && !/\/overview\.md$/i.test(arg.replace(/\\/g, "/"))) {
    const file = path.resolve(root, arg);
    if (!fs.existsSync(file)) fail(EXIT.NOT_FOUND, "draft-not-found", `No file at ${rel(root, file)}.`, "Pass a PLAN-DRAFT-*.md path, or the spec folder to check its newest draft.");
    return file;
  }
  const spec = resolveSpec(root, arg, { allowArchived: true });
  const live = planDrafts(spec.dir).filter((d) => !d.archived);
  if (!live.length) fail(EXIT.NOT_FOUND, "no-draft", `${spec.rel} has no PLAN-DRAFT-*.md.`, "Write the PLAN-DRAFT first (Plan's Phase 7), or pass its path.");
  return path.join(spec.dir, live.at(-1).file);
}

async function cmdCheckDraft(args) {
  const root = path.resolve(args.root || ".");
  const file = resolveDraft(root, args._[1]);
  const shown = rel(root, file);
  const text = readText(file) || "";
  const problems = [];
  const add = (level, f, code, message) => problems.push({ level, file: f, code, message });
  const status = statusOf(text);
  const value = status === null ? null : status.trim();
  if (value === null) add("error", shown, "bad-status", "has no **Status:** line");
  else if (!DRAFT_STATUSES.includes(value)) add("error", shown, "bad-status", `**Status:** "${value}" is not one of ${DRAFT_STATUSES.join(" | ")}`);
  // Only a Complete draft is read by Document; the others (a pathfinder draft
  // at Resume at Phase 4 has placeholder sections by design) get the light check.
  if (value === "Complete") {
    for (const s of DRAFT_SECTIONS) if (!s.re.test(text)) add("error", shown, "missing-section", `has no ${s.name} heading (Document reads it)`);
    const phasesSec = section(text, /^##\s+5\.\s+Implementation Phases\b/i);
    if (phasesSec && !phasesSec.lines.some((l) => /^###\s+Phase\b/i.test(l))) add("error", shown, "no-phases", "section 5 has no ### Phase heading");
    // Whitespace after METRICS_JSON, as the collector's own pattern requires.
    const metrics = text.match(/<!--\s*METRICS_JSON\s+(\{[\s\S]*?\})\s*-->/);
    let parsed = false;
    if (metrics) {
      try {
        JSON.parse(metrics[1]);
        parsed = true;
      } catch {}
    }
    if (!parsed) add("error", shown, "no-metrics", metrics ? "the METRICS_JSON comment does not parse as JSON" : "has no <!-- METRICS_JSON {...} --> comment (Plan's Phase 7 writes it)");
    const frSec = section(text, /^###\s+2\.1\b/);
    if (frSec && phasesSec && /\bFR-\d+/.test(frSec.lines.join("\n")) && !/\bFR-\d+/.test(phasesSec.lines.join("\n"))) {
      add("warn", shown, "untraced-requirements", "section 2.1 lists FR- items but no phase in section 5 names one");
    }
  }
  // Any status: a draft saved at the Large checkpoint may already hold 2.5.
  checkInterruptions(text, shown, add, value === "Complete");
  // A pathfinder-written draft (no METRICS_JSON yet) carries no confidence
  // line, as pathfinder.mjs lint already holds it to.
  const byPathfinder = /plan2code-0-pathfinder/.test(text) && !/METRICS_JSON/.test(text);
  proseChecks(text, shown, add, { allowConfidence: !byPathfinder });
  checkReport("check-draft", { checked: [shown], status: value }, problems);
}

run(USAGE, async (argv) => {
  const args = parseArgs(argv, { booleans: ["dry-run"], values: ["root", "step", "phase", "to", "task", "name"], lists: ["set"] });
  const cmd = args._[0];
  ({ MARKERS, TASK_ID_RE: TASK_RE, CHECKBOX_RE, STATUS_RE, statusOf, pickPhaseFiles, deriveSpecState, BLOCK_REASON_RE, fencedLines, laterSlices, requirementIds } = await consoleModule("spec-files.mjs"));
  const commands = { list: cmdList, status: cmdStatus, metrics: cmdMetrics, mark: cmdMark, tick: cmdTick, archive: cmdArchive, check: cmdCheck, "check-draft": cmdCheckDraft, "next-slice": cmdNextSlice };
  if (!commands[cmd]) fail(EXIT.USAGE, "unknown-command", cmd ? `Unknown command "${cmd}".` : "No command given.", "Commands: list, status, check, check-draft, metrics, mark, tick, archive, next-slice. Run with --help.");
  await commands[cmd](args);
});
