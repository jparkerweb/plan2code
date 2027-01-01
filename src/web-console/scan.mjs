// Plan2Code Web Console - what the dashboard knows about the repo: AGENTS.md, and each spec's state.

import fs from "node:fs";
import path from "node:path";

import { isDeletableSpecDir } from "./public/answers.js";
import { SPEC_STATES as STATE_TABLE } from "./public/spec-states.js";
import { nowIso, readText } from "./files.mjs";
import { countBoards } from "./git-repo.mjs";
import { insideGitRepo, pendingFiles } from "./sessions.mjs";
import { briefLeft, deriveSpecState, laterSlices, pickPhaseFiles, statusOf } from "./spec-files.mjs";

// The task-line pattern lives in spec-files.mjs; re-exported for any importer
// that still takes it from here.
export { TASK_LINE_RE } from "./spec-files.mjs";

/* ---------------------------------------------------------- project scan */

// What the dashboard needs to know about the repo it was opened in: whether
// AGENTS.md exists, and where every spec under specs/ sits in the pipeline.
// These are filesystem facts, not agent judgment, so the console computes
// them itself on every `open` (and every resume back to the dashboard) and
// puts them on the session state. The page lights the right cards straight
// from it; the agent keeps only the opinion (note / recommend / details).

// Where a spec folder stands, named after the step its files are ready for.
// "unrecognized" is a folder with files but no pipeline shape: it launches
// Pathfinder or Plan (the files may be reference docs) but unlocks nothing
// else, exactly like picking no spec at all. "diagnosed" is a bug Diagnose
// wrote up and nobody has fixed or planned yet: it lights Quick Task and Plan.
// "fixed" is that bug once Quick Task marked it Fixed: finished, so the
// dashboard never picks or suggests it, and Quick Task offers to archive it.
// "upgrade" is a dependency upgrade brief (UPGRADE-*.md) Update dependencies
// wrote for a ticked Warning: like "diagnosed", it lights Quick Task and Plan.
// "upgraded" is that brief once Quick Task marked it Done: finished, archived
// the same way as "fixed".
// "next-slice" is what an earlier slice of a large plan left for later
// (NEXT-SLICE-*.md, or the "-next" folder's later-slices.md), with nothing
// planned from it yet: it lights Pathfinder and Plan.
// The states themselves, with their labels and flags, are public/spec-states.js.
export const SPEC_STATES = new Set(Object.keys(STATE_TABLE));

// The newest mtime under dir. `tally.files` counts the files the same walk
// sees (within its depth and budget), for the dashboard's delete dialog.
function maxMtime(dir, depth = 4, budget = { n: 400 }, tally = null) {
  let best = 0;
  if (depth < 0 || budget.n <= 0) return best;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return best;
  }
  for (const e of entries) {
    if (budget.n-- <= 0) break;
    if (e.name.startsWith(".")) continue;
    const p = path.join(dir, e.name);
    try {
      if (e.isDirectory()) best = Math.max(best, maxMtime(p, depth - 1, budget, tally));
      else {
        best = Math.max(best, fs.statSync(p).mtimeMs);
        if (tally) tally.files++;
      }
    } catch {}
  }
  return best;
}

// A waiting Revise plan brief: a `**Plan change:**` line in a phase file's
// Notes. Applied or dropped, it reads `**Plan change (applied <date>):**` or
// `(dropped <date>)`, which this never matches.
const PLAN_CHANGE_RE = /^\s*\*\*Plan change:\*\*/m;

// The Notes section of a phase file: from its `## Notes` heading to the next
// `## ` heading, or "" when it has none.
function notesOf(text) {
  const at = text.search(/^## Notes\b/m);
  if (at < 0) return "";
  const rest = text.slice(at).replace(/^## Notes[^\n]*\n?/, "");
  const end = rest.search(/^## /m);
  return end < 0 ? rest : rest.slice(0, end);
}

// Whether a phased spec has a brief waiting for Revise plan: in the phase file
// overview.md marks `[/]`, or in each phase file when none is marked.
function planChangeWaiting(dir, phases) {
  const marked = [...readText(path.join(dir, "overview.md")).matchAll(/^\s*-\s*\[\/\]\s*Phase\s+(\d+)\b/gim)].map((m) => Number(m[1]));
  const files = marked.length ? phases.filter((f) => marked.includes(Number((f.match(/^phase-0*(\d+)\.md$/i) || [])[1]))) : phases;
  return files.some((f) => PLAN_CHANGE_RE.test(notesOf(readText(path.join(dir, f)))));
}

// A spec folder's pipeline position and detail, with the count of its saved
// prototypes added to the detail and kept as `prototypes` (the dashboard
// hands a prototype-only folder to Quick Task as what to build from). A
// folder holding only prototypes stays `unrecognized` ("Files on disk"); its
// detail says how many it holds. A spec that is one slice of a larger plan
// says so first.
function classifySpec(dir, names) {
  const position = specPosition(dir, names);
  const result = moreToCome(dir, names, position.state) ? { ...position, detail: `${position.detail} · more slices to come` } : position;
  const count = prototypeCount(dir, names);
  if (!count) return { ...result, prototypes: 0 };
  const noun = count === 1 ? "prototype" : "prototypes";
  const detail = result.state === "unrecognized" ? `${count} ${noun} saved` : `${result.detail} · ${count} ${noun}`;
  return { ...result, detail, prototypes: count };
}

// The states of a spec whose own slice is still being planned or built.
const SLICE_STATES = new Set(["planned", "documented", "building", "built"]);

// Whether the plan behind a spec leaves slices for later: a Later slices list
// in overview.md, or in the live PLAN-DRAFT before there is an overview.
function moreToCome(dir, names, state) {
  if (!SLICE_STATES.has(state)) return false;
  const file = names.includes("overview.md") ? "overview.md" : liveDraftOf(names);
  return Boolean(file) && laterSlices(readText(path.join(dir, file))) !== null;
}

// The PLAN-DRAFT in use: the newest that is not a `-prev` copy, else any.
function liveDraftOf(names) {
  const drafts = names.filter((n) => /^PLAN-DRAFT.*\.md$/i.test(n));
  return drafts.filter((n) => !/-prev\.md$/i.test(n)).sort().reverse()[0] || drafts[0] || null;
}

// How many prototypes a spec has saved: the .html files directly inside its
// prototypes/ folder (each saved with a .md beside it).
function prototypeCount(dir, names) {
  if (!names.includes("prototypes")) return 0;
  try {
    return fs.readdirSync(path.join(dir, "prototypes"), { withFileTypes: true }).filter((e) => e.isFile() && /\.html$/i.test(e.name)).length;
  } catch {
    return 0;
  }
}

// A spec folder's pipeline position, from its files alone. Furthest artifact
// wins: an overview beats a draft beats a map, so a spec mid-way through two
// stages reports the later one.
function specPosition(dir, names) {
  const has = (re) => names.some((n) => re.test(n));
  const pfDir = path.join(dir, "pathfinder");
  const overview = names.includes("overview.md");
  const picked = pickPhaseFiles(names);
  const phases = [...picked.keys()].sort((a, b) => a - b).map((n) => picked.get(n));
  const planConv = has(/^PLAN-CONVERSATION.*\.md$/i);
  const liveDraft = liveDraftOf(names);
  const planDraft = liveDraft !== null;
  const draftStatus = liveDraft ? statusOf(readText(path.join(dir, liveDraft))) || "" : "";
  const resumeAt = draftStatus.match(/Resume at Phase\s*(\d+)/i);

  if (phases.length) {
    // deriveSpecState() is the one rule for a documented spec's state,
    // shared with specs.mjs (status), so the two never disagree.
    const derived = deriveSpecState({
      overview: overview ? readText(path.join(dir, "overview.md")) : null,
      phases: [...picked.keys()].map((n) => ({ number: n, text: readText(path.join(dir, picked.get(n))) })),
    });
    // Documented, building and built specs all land here: each says whether a
    // Revise plan brief is waiting, and only when one is. finalizeReady rides
    // along only when true (only blocked tasks left, each with a reason).
    const brief = planChangeWaiting(dir, phases) ? { planChange: true } : {};
    return { state: derived.state, detail: derived.detail, ...(derived.finalizeReady ? { finalizeReady: true } : {}), ...brief };
  }
  // An overview with no phase files means Document was interrupted mid-write;
  // its next step is the same as a finished plan's.
  if (overview) return { state: "planned", detail: "plan drafted" };
  // A draft Pathfinder (or an interrupted Plan) left mid-way says so in its
  // Status line: Plan still has phases to run before Document can start.
  if (resumeAt) return { state: "mapped", detail: `plan draft, resume at Phase ${resumeAt[1]}` };
  if (planDraft) return { state: "planned", detail: "plan drafted" };
  // A bug Diagnose wrote up, with nothing after it yet. A pathfinder map or a
  // plan conversation means planning has started, so the usual states win.
  // Quick Task marks the write-up Fixed once the bug is gone: then the bug is
  // done, and the folder waits only to be archived.
  const diagnosis = names.filter((n) => /^DIAGNOSIS-.*\.md$/i.test(n)).sort().reverse()[0];
  const diagnosisStatus = diagnosis ? (statusOf(readText(path.join(dir, diagnosis))) || "").replace(/\*+/g, "").trim() : "";
  if (diagnosis && !planConv && !fs.existsSync(path.join(pfDir, "map.md")))
    return /^fixed/i.test(diagnosisStatus)
      ? { state: "fixed", detail: "bug fixed" }
      : { state: "diagnosed", detail: "bug diagnosed, not fixed" };
  // An upgrade brief Update dependencies wrote, read the same way: planning
  // wins over it, and Quick Task marks it Done once the upgrade is applied.
  const upgrade = names.filter((n) => /^UPGRADE-.*\.md$/i.test(n)).sort().reverse()[0];
  const upgradeStatus = upgrade ? (statusOf(readText(path.join(dir, upgrade))) || "").replace(/\*+/g, "").trim() : "";
  if (upgrade && !planConv && !fs.existsSync(path.join(pfDir, "map.md")))
    return /^done/i.test(upgradeStatus) ? { state: "upgraded", detail: "upgrade done" } : { state: "upgrade", detail: "upgrade ready" };
  // What a finished slice left for later, not planned from yet: the brief
  // specs.mjs next-slice writes, or the list an earlier Finalize kept in a
  // "-next" folder. Planning wins over it, as above.
  const slice = names.filter((n) => /^NEXT-SLICE-.*\.md$/i.test(n)).sort().reverse()[0];
  if (!planConv && !fs.existsSync(path.join(pfDir, "map.md"))) {
    if (slice) return { state: "next-slice", detail: briefLeft(readText(path.join(dir, slice))) };
    const old = path.basename(dir).endsWith("-next") && names.includes("later-slices.md") ? readText(path.join(dir, "later-slices.md")) : "";
    if (old.trimStart().startsWith("Later slices of")) return { state: "next-slice", detail: briefLeft(old) };
  }
  if (isDir(pfDir)) {
    const mapText = readText(path.join(pfDir, "map.md"));
    const status = (statusOf(mapText) || "").replace(/\*+/g, "").trim();
    if (/^cleared/i.test(status)) return { state: "mapped", detail: "all decisions made" };
    let qTotal = 0;
    let qDone = 0;
    const qDir = path.join(pfDir, "questions");
    try {
      for (const q of fs.readdirSync(qDir)) {
        if (!q.endsWith(".md")) continue;
        qTotal++;
        if (/^State:\s*resolved/m.test(readText(path.join(qDir, q)))) qDone++;
      }
    } catch {}
    return {
      state: "exploring",
      detail: qTotal ? `${qDone} of ${qTotal} decisions made` : "getting started",
    };
  }
  // A conversation log with no draft is a plan session interrupted before it
  // wrote anything: Plan resumes it, same as a cleared map.
  if (planConv) return { state: "mapped", detail: "planning in progress" };
  return { state: "unrecognized", detail: "no pipeline files yet" };
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// Every spec folder under <root>/specs with the names in it, for the scan and
// for the canvas's board list.
function specFolders(root) {
  const specsDir = path.join(root, "specs");
  const folders = [];
  let names = [];
  try {
    names = fs.readdirSync(specsDir);
  } catch {}
  for (const name of names) {
    if (name.startsWith(".")) continue;
    const dir = path.join(specsDir, name);
    if (!isDir(dir)) continue;
    // A spec deleted mid-scan (or unreadable) must not kill `open`: the
    // picker just never shows it.
    try {
      folders.push({ name, dir, files: fs.readdirSync(dir) });
    } catch {}
  }
  return folders;
}

/** The names of the folders in specs--completed/, the features Finalize has put away. Names only. */
export function completedNames(root) {
  try {
    return fs.readdirSync(path.join(root, "specs--completed"), { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name);
  } catch {
    return [];
  }
}

/** Each spec folder's name and state alone, with no file dates and no git: cheap enough for a list read often. */
export function specStates(root) {
  return specFolders(root).map(({ name, dir, files }) => ({ name, state: classifySpec(dir, files).state }));
}

/**
 * Scan <root>/specs into picker entries, most recently touched first.
 * `touched` is the newest file mtime inside the folder — last write wins,
 * which is the honest reading of "the one you were working on".
 * `isGit` says whether `root` sits inside a git repository (no git process);
 * `pending` is how many paths a commit would take, boards left out, or null
 * when unknown; `boardsPending` is how many boards have uncommitted changes.
 */
export function scanProject(root) {
  const specs = [];
  for (const { name, dir, files } of specFolders(root)) {
    const tally = { files: 0 };
    specs.push({
      dir: `specs/${name}`,
      name,
      ...classifySpec(dir, files),
      touched: maxMtime(dir, 4, { n: 400 }, tally),
      files: tally.files,
    });
  }
  specs.sort((a, b) => b.touched - a.touched || a.name.localeCompare(b.name));
  const isGit = insideGitRepo(root);
  return {
    at: nowIso(),
    hasAgents: fs.existsSync(path.join(root, "AGENTS.md")),
    isGit,
    pending: isGit ? pendingFiles(root) : null,
    boardsPending: isGit ? countBoards(root) : 0,
    specs,
  };
}

/**
 * Delete one spec folder, for the dashboard's Delete button (`delete-spec`).
 * Only an existing `specs/<name>` folder, as isDeletableSpecDir() spells it,
 * whose real path sits directly in the worktree's own specs/: never a link to
 * somewhere else, never specs--completed/, never anything deeper. specs/ is
 * gitignored, so a mistake here cannot be undone; every refusal throws with
 * the reason, and nothing is touched.
 */
export function removeSpec(worktree, dir) {
  if (!isDeletableSpecDir(dir)) throw new Error(`"${dir}" is not a spec folder: only specs/<name> can be deleted`);
  const fold = (p) => (process.platform === "win32" || process.platform === "darwin" ? p.toLowerCase() : p);
  const root = path.resolve(worktree);
  const target = path.join(root, dir);
  let st;
  try {
    st = fs.lstatSync(target);
  } catch {
    throw new Error(`there is no ${dir} to delete`);
  }
  if (st.isSymbolicLink()) throw new Error(`${dir} is a link to another folder, so it is not deleted from here`);
  if (!st.isDirectory()) throw new Error(`${dir} is not a folder`);
  const real = fs.realpathSync.native(target);
  const realSpecs = fs.realpathSync.native(path.join(root, "specs"));
  const realRoot = fs.realpathSync.native(root);
  const rel = path.relative(fold(realRoot), fold(realSpecs));
  if (rel !== "specs" || fold(path.dirname(real)) !== fold(realSpecs)) {
    throw new Error(`${dir} resolves outside the project's specs/ folder, so it is not deleted`);
  }
  fs.rmSync(real, { recursive: true });
  return { ok: true, removed: dir };
}
