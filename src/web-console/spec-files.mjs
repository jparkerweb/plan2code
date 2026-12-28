// Plan2Code Web Console - how a spec's markdown files are read.
//
// The task markers and the task-line, checkbox and Status-line patterns, in
// one place, so every reader of a spec counts and names its tasks the same
// way, and deriveSpecState(), the one rule for a documented spec's state.
// Imported by scan.mjs (the dashboard's spec states), patches.mjs (a doc
// block's `select: "tasks"`) and src/skill-scripts/specs.mjs (through
// consoleModule(), so the installed skill reads with this same copy). No
// imports and nothing runs at load but building the patterns.

// What each checkbox marker means on a task line.
export const MARKERS = Object.freeze({ " ": "pending", "/": "in-progress", x: "complete", X: "complete", "!": "blocked", "?": "assumed" });

// A phase file's task line (`- [ ] **Task 1.2:**`, `* [x] **Task 1.2:**` or
// `1. [/] **Task 1.2:**`). The scan counts by it, and patches.mjs keeps only
// these lines for a doc block's `select: "tasks"`. Same line shape as
// TASK_ID_RE and CHECKBOX_RE (one space before the box, a capital Task), so a
// line the scan counts is one specs.mjs counts too.
export const TASK_LINE_RE = /^\s*(?:[-*]|\d+\.) \[.\]\s+\*\*Task\s/;

// A task line taken apart: the marker, the phase number, the task (2.3, a
// lettered sub-task 3.6a, or a named one such as a testing task 1.T) and the
// sub-task suffix.
export const TASK_ID_RE = /^\s*(?:[-*]|\d+\.) \[(.)\]\s+\*\*Task\s+(\d+)\.(\d+|[A-Za-z]+)([a-z]*)\b/;

// Any checkbox list item, task or not; group 1 is the marker.
export const CHECKBOX_RE = /^\s*(?:[-*]|\d+\.) \[(.)\]/;

// The Status line in any of the forms people write it: **Status:**, **Status**:
// or a plain Status:, optionally as a list item. Groups: everything up to the
// value (kept as written when the value is rewritten), the value, trailing
// blanks. A CRLF file's `\r` is never in the value: a multiline `$` stops
// before it.
export const STATUS_RE = /^([ \t]*(?:[-*][ \t]*)?(?:\*\*Status:\*\*|\*\*Status\*\*:|Status:)[ \t]*)(.+?)([ \t]*)$/m;

/** A spec file's Status line value, or null when it has none. */
export function statusOf(text) {
  const m = (text || "").match(STATUS_RE);
  return m ? m[2] : null;
}

/**
 * The Phase Checklist rows of an overview.md as `[{ number, marker, name }]`
 * (the first "Phase N" on each checkbox line names the phase), in file order;
 * empty when there is no checklist. Read-only facts for the loop's setup
 * screen: the scripts that write the marks stay src/skill-scripts/specs.mjs.
 */
export function phaseChecklist(overview) {
  const lines = (overview || "").split(/\r?\n/);
  const at = lines.findIndex((l) => /^#{1,6}\s+.*Phase Checklist/i.test(l));
  if (at < 0) return [];
  // The section runs to the next heading of the same or a higher level, so a
  // sub-heading inside the checklist does not cut it short.
  const level = lines[at].match(/^#+/)[0].length;
  const rows = [];
  for (let i = at + 1; i < lines.length; i++) {
    const heading = lines[i].match(/^(#+)\s/);
    if (heading && heading[1].length <= level) break;
    const box = lines[i].match(CHECKBOX_RE);
    if (!box) continue;
    const text = lines[i]
      .replace(CHECKBOX_RE, "")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[*_`]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    const num = text.match(/\bPhase\s+(\d+)\b/i);
    if (!num) continue;
    const after = text.slice(num.index + num[0].length).replace(/^\s*[:\-–—]\s*/, "");
    const name = after.split(/\s+[-–—]\s+|\s+\(|\s+_\(|:\s|\s+see\s+phase-/i)[0].replace(/\s*phase-\d+\.md\s*$/i, "").trim();
    rows.push({ number: Number(num[1]), marker: box[1], name: name.replace(/\s*\[Milestone[^\]]*\]\s*$/i, "") || `Phase ${num[1]}` });
  }
  return rows;
}

/**
 * A spec folder's phase files by phase number, from its file names: the
 * `phase-<N>...md` files, one per number. When a number has several files
 * the exact `phase-<N>.md` wins, else the first by name; the rest are listed
 * in the map's `extra` (number -> names). The one rule for which files are a
 * spec's phases, shared by the dashboard scan and specs.mjs.
 */
export function pickPhaseFiles(names) {
  const files = new Map();
  const extra = new Map();
  for (const name of [...(names || [])].sort()) {
    const m = name.match(/^phase-(\d+)\b[^/]*\.md$/i);
    if (!m) continue;
    const n = Number(m[1]);
    const exact = new RegExp(`^phase-0*${n}\\.md$`, "i").test(name);
    if (!files.has(n)) files.set(n, name);
    else if (exact) {
      (extra.get(n) || extra.set(n, []).get(n)).push(files.get(n));
      files.set(n, name);
    } else (extra.get(n) || extra.set(n, []).get(n)).push(name);
  }
  files.extra = extra;
  return files;
}

// A written reason on a blocked task: "BLOCKED: <why>" (Implementation
// Mode's blocker format) or "Reason: <why>", on the task line or under it.
export const BLOCK_REASON_RE = /\b(?:blocked|reason)\s*:\s*\S/i;

/**
 * A phase file's tasks by where they stand. The task lines when the file has
 * them, so an Acceptance Criteria checkbox is not counted as a task; every
 * checkbox in a file written before that format. `[?]` (assumed done) is
 * counted apart from `[x]`, `[!]` (blocked) apart from the open ones, and an
 * unknown marker (`[~]`) is open: it is not done. `bare` counts the blocked
 * tasks with no written reason (BLOCK_REASON_RE) on their line or under it.
 */
export function countTasks(text) {
  const lines = (text || "").split(/\r?\n/);
  const hasTasks = lines.some((l) => TASK_LINE_RE.test(l));
  let done = 0;
  let assumed = 0;
  let open = 0;
  let blocked = 0;
  let bare = 0;
  lines.forEach((line, i) => {
    if (hasTasks && !TASK_LINE_RE.test(line)) return;
    const m = line.match(CHECKBOX_RE);
    if (!m) return;
    if (m[1] === "x" || m[1] === "X") done++;
    else if (m[1] === "?") assumed++;
    else if (m[1] === "!") {
      blocked++;
      // The task's body runs to the next heading or checkbox.
      let end = i + 1;
      while (end < lines.length && !/^#{1,6}\s/.test(lines[end]) && !CHECKBOX_RE.test(lines[end])) end++;
      if (!BLOCK_REASON_RE.test(line.replace(CHECKBOX_RE, "")) && !BLOCK_REASON_RE.test(lines.slice(i + 1, end).join("\n"))) bare++;
    } else open++;
  });
  return { done, assumed, open, blocked, bare, total: done + assumed + open + blocked };
}

/**
 * A documented spec's state, from its overview.md text (or null) and its
 * phase files' texts (`[{ number, text }]`, one per phase number, as
 * pickPhaseFiles() picks them). The one derivation the dashboard scan and
 * specs.mjs both use, so they cannot drift:
 *
 * - `built`: no task is open or blocked, at least one is done, and every
 *   phase the Phase Checklist lists as not yet approved has a phase file with
 *   tasks in it.
 * - `building`: some task is done but the spec is not built. Blocked tasks
 *   are named in `detail`; when they are all that is left and each carries a
 *   written reason, `finalizeReady` is true (the dashboard lights Finalize).
 * - `documented`: nothing done yet.
 *
 * Returns { state, detail, done, assumed, open, blocked, bare, total,
 * unwritten, finalizeReady }, where `unwritten` lists the phase numbers the
 * checklist names as open with no phase file, or with a phase file holding
 * no tasks.
 */
export function deriveSpecState({ overview = null, phases = [] } = {}) {
  const rows = overview == null ? [] : phaseChecklist(overview);
  const approved = (n) => rows.some((r) => r.number === n && (r.marker === "x" || r.marker === "X" || r.marker === "?"));
  const sum = { done: 0, assumed: 0, open: 0, blocked: 0, bare: 0, total: 0 };
  const unwritten = [];
  const numbers = new Set();
  for (const p of phases) {
    numbers.add(p.number);
    const n = countTasks(p.text);
    for (const k of Object.keys(sum)) sum[k] += n[k];
    if (n.total === 0 && !approved(p.number)) unwritten.push(p.number);
  }
  for (const r of rows) if (!numbers.has(r.number) && !approved(r.number) && !unwritten.includes(r.number)) unwritten.push(r.number);
  unwritten.sort((a, b) => a - b);
  const finished = sum.done + sum.assumed;
  const assumedNote = sum.assumed > 0 ? `, ${sum.assumed} assumed` : "";
  const blockedNote = sum.blocked > 0 ? `, ${sum.blocked} blocked` : "";
  const unwrittenNote = unwritten.length ? `, Phase ${unwritten.join(", ")} not written up` : "";
  const base = { ...sum, unwritten, finalizeReady: false };
  if (finished > 0 && sum.open === 0 && sum.blocked === 0 && !unwritten.length) {
    return { ...base, state: "built", detail: `all tasks done${assumedNote}` };
  }
  if (finished > 0) {
    const finalizeReady = sum.open === 0 && sum.blocked > 0 && sum.bare === 0 && !unwritten.length;
    return { ...base, finalizeReady, state: "building", detail: `${finished} of ${sum.total} tasks done${assumedNote}${blockedNote}${unwrittenNote}` };
  }
  const count = phases.length;
  return { ...base, state: "documented", detail: `${count} phase${count === 1 ? "" : "s"}, ${sum.total || "?"} tasks ready` };
}

/* ---------------------------------------------------------- later slices */

// A Markdown link's target, one level of parentheses inside it allowed.
const LINK_TARGET_RE = /\]\((?:[^()]|\([^()]*\))*\)/g;

// One requirement id, or a range of one prefix: "FR-2 to FR-9", "FR-2 to 9",
// "FR-2 through FR-9", "FR-2-FR-9" (a hyphen, en dash or em dash). A bare end
// after a dash needs the dash tight, so "FR-2 - 9 cards" is one id. A
// sub-numbered id (FR-2.1, FR-2a) is an id of its own, never FR-2.
const ID_NUMBER = String.raw`\d+(?:\.\d+)*[A-Za-z]?(?!\w)`;
const ID_RANGE_RE = new RegExp(
  String.raw`\b(N?FR)-(${ID_NUMBER}|\d+)(?:(?:\s+(?:to|through)\s+|\s*[-\u2013\u2014]\s*)\1-(${ID_NUMBER})|(?:\s+(?:to|through)\s+|[-\u2013\u2014])(${ID_NUMBER})|[-\u2013\u2014]([A-Za-z])(?!\w))?`,
  "g"
);
const MAX_ID_RANGE = 200;

/** The numbers strictly between a range's two ends; none when it runs backward or is too long. */
function numbersBetween(first, last) {
  const span = (from, to, name) => (to > from && to - from < MAX_ID_RANGE ? Array.from({ length: to - from - 1 }, (_, i) => name(from + 1 + i)) : []);
  const cut = (n) => n.match(/^(.*?)(\d+|[A-Za-z])$/).slice(1);
  const [stem, end] = cut(last);
  const letters = /\D/.test(end);
  // "2.1 to 2.4" and "2a to 2d" share a stem; "2 to 2.4" and "2 to 2d" start just before its first.
  const [own, start] = stem && stem.replace(/\.$/, "") === first ? [stem, letters ? (end < "a" ? "@" : "`") : "0"] : cut(first);
  if (own === stem && letters === /\D/.test(start)) {
    if (letters) return span(start.charCodeAt(0), end.charCodeAt(0), (c) => stem + String.fromCharCode(c));
    // Zero-padded ids (FR-01 to FR-05) keep their width.
    return span(Number(start), Number(end), (n) => stem + String(n).padStart(start.length, "0"));
  }
  // Ends of different depth ("2 to 4a"): the whole numbers on the way, the last end's own included.
  const to = parseInt(last, 10);
  return span(parseInt(first, 10), to + (String(to) === last ? 0 : 1), String);
}

/**
 * The FR-<n> and NFR-<n> ids in a text (FR-2.1 and FR-2a too), in order, each
 * once, ranges expanded. A range that runs backward or spans more than
 * MAX_ID_RANGE numbers counts as its two ends. Link targets are skipped, so a
 * file name never adds an id.
 */
export function requirementIds(text) {
  const plain = (text || "").replace(LINK_TARGET_RE, "").replace(/[*_`[\]]/g, "");
  const ids = new Set();
  for (const [, prefix, first, second, bare, letter] of plain.matchAll(ID_RANGE_RE)) {
    // "FR-2a-d": a bare letter ends a range only when the first id has one.
    const last = second || bare || (letter && /[A-Za-z]$/.test(first) ? first.slice(0, -1) + letter : null);
    for (const n of last ? [first, ...numbersBetween(first, last), last] : [first]) ids.add(`${prefix}-${n}`);
  }
  return [...ids];
}

/** For each line, whether it belongs to a fenced code block (its fences included). */
export function fencedLines(lines) {
  let open = null;
  return lines.map((line) => {
    const m = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (open) {
      if (m && m[1][0] === open[0] && m[1].length >= open.length && !m[2].trim()) open = null;
      return true;
    }
    if (m && !(m[1][0] === "`" && m[2].includes("`"))) open = m[1];
    return !!open;
  });
}

const HEADING_RE = /^(#{1,6})\s/;
const GROUP_ITEM_RE = /^(?:[-*]|\d+\.)\s+(?:\[.\]\s+)?(?=\S)/;

// A divider ("---", "* * *") is never a list item or an item's text.
const DIVIDER_RE = /^[ \t]*([-*_])[ \t]*(?:\1[ \t]*){2,}$/;

const trimBlankLines = (lines) => lines.join("\n").replace(/^(?:[ \t]*\n)+/, "").trimEnd();

// What groupName() and sliceGroups() call a group whose list gives it no name.
const STAND_IN_RE = /^(?:Group \d+|Left for later)$/;

function groupName(text, n) {
  const tidy = (s) => s.replace(LINK_TARGET_RE, "").replace(/[*`[\]]/g, "").replace(/\s+/g, " ").trim().replace(/[.:\s]+$/, "");
  const bold = text.match(/^\*\*([\s\S]+?)\*\*/);
  if (bold && tidy(bold[1])) return tidy(bold[1]);
  // "FR-12 to FR-31: results by email": the first sentence after the ids' colon.
  const after = tidy(text).match(/^[^:]*\bN?FR-\d[^:]*:\s*(.+)$/);
  return (after && tidy(after[1].split(/[.;]\s/)[0])) || `Group ${n}`;
}

/**
 * A list of requirement groups, read from text with no heading of its own (a
 * `Later slices` section's body, or an old later-slices.md):
 * `{ groups: [{ name, ids, text }], intro, outro }`. A group is a list item at
 * the left margin with its continuation, `text` as written without the bullet.
 * Text naming ids with no list is one group. `intro` and `outro` are the prose
 * around the list; prose between two items is kept in `outro`, so nothing the
 * list says is lost.
 */
export function sliceGroups(text) {
  const lines = (text || "").split(/\r?\n/);
  const fenced = fencedLines(lines);
  const items = [];
  const intro = [];
  const outro = [];
  let item = null;
  lines.forEach((line, i) => {
    const marker = fenced[i] || DIVIDER_RE.test(line) ? null : line.match(GROUP_ITEM_RE);
    if (marker) {
      item = [line.slice(marker[0].length)];
      items.push(item);
      return;
    }
    // An item runs on through blank and indented lines, and through a wrapped
    // line at the margin that follows its text directly.
    const wrapped = item && !fenced[i] && !HEADING_RE.test(line) && !DIVIDER_RE.test(line) && lines[i - 1].trim();
    if (item && (!line.trim() || /^\s/.test(line) || wrapped)) item.push(line);
    else {
      item = null;
      (items.length ? outro : intro).push(line);
    }
  });
  const groups = items.map((own, i) => {
    const body = trimBlankLines(own);
    return { name: groupName(body, i + 1), ids: requirementIds(body), text: body };
  });
  if (groups.length) return { groups, intro: trimBlankLines(intro), outro: trimBlankLines(outro) };
  const whole = trimBlankLines(lines);
  const ids = requirementIds(whole);
  if (ids.length) return { groups: [{ name: "Left for later", ids, text: whole }], intro: "", outro: "" };
  return { groups: [], intro: whole, outro: "" };
}

/**
 * The groups under a `Later slices` heading, at any level (`##` in overview.md,
 * `###` in a PLAN-DRAFT) and never inside a fenced code block, as sliceGroups()
 * returns them (the first such section that holds a group); null when none does.
 */
export function laterSlices(text) {
  const lines = (text || "").split(/\r?\n/);
  const fenced = fencedLines(lines);
  const level = (i) => (fenced[i] ? 0 : (lines[i].match(HEADING_RE) || ["", ""])[1].length);
  for (let start = 0; start < lines.length; start++) {
    if (!level(start) || !/^#+\s+(?:\d+(?:\.\d+)*\.?\s+)?[*_]*Later slices(?![A-Za-z0-9])/i.test(lines[start])) continue;
    let end = start + 1;
    while (end < lines.length && !(level(end) && level(end) <= level(start))) end++;
    const found = sliceGroups(lines.slice(start + 1, end).join("\n"));
    if (found.groups.length) return found;
  }
  return null;
}

/**
 * One line saying what a next-slice folder still holds, from its brief (the
 * `###` names under `## What is left`) or from an old later-slices.md (the
 * names sliceGroups() reads): "left: A, B and 1 more".
 */
export function briefLeft(text) {
  const lines = (text || "").split(/\r?\n/);
  const fenced = fencedLines(lines);
  const at = lines.findIndex((line, i) => !fenced[i] && /^##\s+What is left\b/i.test(line));
  let names = [];
  if (at < 0) names = sliceGroups(text).groups.map((g) => g.name);
  else {
    for (let i = at + 1; i < lines.length; i++) {
      if (fenced[i]) continue;
      if (/^#{1,2}\s/.test(lines[i])) break;
      const group = lines[i].match(/^###\s+(.*\S)/);
      if (group) names.push(group[1]);
    }
  }
  // The stand-ins sliceGroups() gives a group with no name say nothing on a chip.
  const named = names.filter((n) => !STAND_IN_RE.test(n));
  if (!named.length) return "more of the plan is left";
  const shown = named.slice(0, 2);
  const more = names.length - shown.length;
  return `left: ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}
