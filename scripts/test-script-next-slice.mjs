// Tests for `specs.mjs next-slice` and the readers behind it in spec-files.mjs:
// what a finished slice left for later becomes the next slice's brief.
//
// See skill-script-helpers.mjs for how these run. The fixtures in
// scripts/fixtures/next-slice/ are placed under specs/ in a throwaway project.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ROOT, runScript, tmp, write, read } from "./skill-script-helpers.mjs";
import { requirementIds, sliceGroups, laterSlices } from "../src/web-console/spec-files.mjs";

const FIXTURES = path.join(ROOT, "scripts", "fixtures", "next-slice");
const BRIEF = "NEXT-SLICE-20260803.md";

const run = (cwd, args, env) => runScript("plan2code-4-finalize", "specs.mjs", ["next-slice", ...args], { cwd, env });

/** A project holding one fixture as `<home>/<name>/`. */
function project(fixture, { home = "specs", name = fixture } = {}) {
  const root = tmp("next-slice");
  fs.cpSync(path.join(FIXTURES, fixture), path.join(root, home, name), { recursive: true });
  return root;
}

/** Every file under dir with its text, to show a run changed nothing. */
const snapshot = (dir) =>
  Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath || e.path, e.name)).sort().map((f) => [f, fs.readFileSync(f, "utf8")]));

const seq = (prefix, a, b) => Array.from({ length: b - a + 1 }, (_, i) => `${prefix}-${a + i}`);

/* =============================================================== readers */

test("requirementIds expands every written form of a range, and only within one prefix", () => {
  for (const form of ["FR-2 to FR-5", "FR-2 to 5", "FR-2 through FR-5", "FR-2 through 5", "FR-2-FR-5", "FR-2-5", "FR-2 \u2013 FR-5", "FR-2\u20135", "FR-2\u2014FR-5", "**FR-2** to **FR-5**", "FR-2 to\nFR-5"]) {
    assert.deepEqual(requirementIds(form), seq("FR", 2, 5), JSON.stringify(form));
  }
  assert.deepEqual(requirementIds("NFR-1 to NFR-3, FR-2, NFR-2"), ["NFR-1", "NFR-2", "NFR-3", "FR-2"]);
  assert.deepEqual(requirementIds("FR-2 to NFR-4"), ["FR-2", "NFR-4"]);
  assert.deepEqual(requirementIds("FR-2 - 9 cards at once"), ["FR-2"]);
  assert.deepEqual(requirementIds("FR-01 to FR-03"), ["FR-01", "FR-02", "FR-03"]);
});

test("requirementIds takes the two ends of a backward or very long range, and skips link targets", () => {
  assert.deepEqual(requirementIds("FR-9 to FR-2"), ["FR-9", "FR-2"]);
  assert.equal(requirementIds("FR-1 to FR-200").length, 200);
  assert.deepEqual(requirementIds("FR-1 to FR-201"), ["FR-1", "FR-201"]);
  assert.deepEqual(requirementIds("[the FR-3 answer](./questions/FR-7-(FR-8).md) and FR-4"), ["FR-3", "FR-4"]);
  assert.deepEqual(requirementIds("_FR-2_ and __NFR-3__, FR-4"), ["FR-2", "NFR-3", "FR-4"]);
  assert.deepEqual(requirementIds(null), []);
});

test("a sub-numbered id is its own requirement, never its parent", () => {
  assert.deepEqual(requirementIds("FR-2.1, FR-2.2, FR-2a and FR-2. Then FR-3 to FR-4.5, FR-6 to 7."), ["FR-2.1", "FR-2.2", "FR-2a", "FR-2", "FR-3", "FR-4", "FR-4.5", "FR-6", "FR-7"]);
  for (const [text, ids] of [
    ["FR-2A, FR-2B", ["FR-2A", "FR-2B"]],
    ["FR-2.1 to FR-2.3", ["FR-2.1", "FR-2.2", "FR-2.3"]],
    ["FR-2.1 to 2.3.", ["FR-2.1", "FR-2.2", "FR-2.3"]],
    ["FR-2a to FR-2c", ["FR-2a", "FR-2b", "FR-2c"]],
    ["FR-2a-c", ["FR-2a", "FR-2b", "FR-2c"]],
    ["FR-2 to FR-4a", ["FR-2", "FR-3", "FR-4", "FR-4a"]],
    ["FR-2 to FR-2.2", ["FR-2", "FR-2.1", "FR-2.2"]],
    ["FR-2.1 to FR-4", ["FR-2.1", "FR-3", "FR-4"]],
    ["FR-2 to 3rd place", ["FR-2"]],
    ["FR-2-a side note", ["FR-2"]],
  ]) assert.deepEqual(requirementIds(text), ids, text);
  const root = tmp("next-slice");
  write(root, "specs/a/PLAN-DRAFT-20260101.md", "# A\n\n## Requirements\n\n- [ ] **FR-2:** parent\n- [ ] **FR-2.1:** first\n- [ ] **FR-2.2:** second\n\n## Later slices\n\n- **G.** FR-2.1, FR-2.2, FR-2a\n");
  const r = run(root, ["a"]);
  assert.deepEqual(r.json.missing, [{ id: "FR-2a", group: "G" }]);
  assert.match(read(root, r.json.written), /- \[ \] \*\*FR-2\.1:\*\* first\n- \[ \] \*\*FR-2\.2:\*\* second\n/);
});

test("sliceGroups names a group by its bold text, the words after its ids, or its place", () => {
  const { groups, intro, outro } = sliceGroups("Some order:\n\n1. **Keeping.** FR-2 (the Keep line of FR-37)\n   Rests on the map.\n\n   - a nested point, FR-5\n2. FR-12 to FR-14: results by email. Later on.\n- Something in words\n* **Bold:** no ids\nwrapped line\n\nThe advice, FR-90.\n");
  assert.deepEqual(groups.map((g) => g.name), ["Keeping", "results by email", "Group 3", "Bold"]);
  assert.deepEqual(groups.map((g) => g.ids), [["FR-2", "FR-37", "FR-5"], ["FR-12", "FR-13", "FR-14"], [], []]);
  assert.equal(groups[0].text, "**Keeping.** FR-2 (the Keep line of FR-37)\n   Rests on the map.\n\n   - a nested point, FR-5");
  assert.equal(groups[3].text, "**Bold:** no ids\nwrapped line");
  assert.equal(intro, "Some order:");
  assert.equal(outro, "The advice, FR-90.");
});

test("sliceGroups reads ids with no list as one group, and keeps prose between items", () => {
  assert.deepEqual(sliceGroups("FR-2 and FR-3 wait."), { groups: [{ name: "Left for later", ids: ["FR-2", "FR-3"], text: "FR-2 and FR-3 wait." }], intro: "", outro: "" });
  assert.deepEqual(sliceGroups("Nothing."), { groups: [], intro: "Nothing.", outro: "" });
  const between = sliceGroups("- FR-1\n\nA word between.\n\n- FR-2\n\nA word after.");
  assert.equal(between.groups.length, 2);
  assert.equal(between.outro, "A word between.\n\nA word after.");
  for (const line of ["---", "* * *", "- - -"]) assert.equal(sliceGroups(`- **G.** FR-1\n\n${line}\n`).groups.length, 1, line);
});

test("laterSlices finds the heading at any level and case, never in a code block, and stops at the next one", () => {
  const list = "\n\n- **A.** FR-1\n\n#### Order\n\nA first.\n";
  assert.deepEqual(laterSlices(`# P\n\n### LATER slices${list}\n### Next\n\n- **B.** FR-2\n`).groups.map((g) => g.name), ["A"]);
  assert.match(laterSlices(`# P\r\n\r\n## Later slices\r\n\r\n- **A.** FR-1\r\n`).groups[0].text, /^\*\*A\.\*\* FR-1$/);
  for (const h of ["## Later slices - left out", "## Later slices, in order", "## **Later slices**", "## __Later slices__", "## Later slices, how they work\n\nIn order.\n\n## Later slices", "### 5.3 Later slices (not planned)"]) assert.ok(laterSlices(`# P\n\n${h}${list}`), h);
  assert.equal(laterSlices(`# P\n\n\`\`\`md\n## Later slices${list}\`\`\`\n`), null);
  assert.equal(laterSlices("# P\n\n## Later slices\n\nNone.\n"), null);
  assert.equal(laterSlices("# P\n\nLater slices are listed elsewhere: FR-1\n"), null);
  assert.equal(laterSlices(null), null);
});

/* =============================================================== command */

const CANVAS_GROUPS = [
  { name: "Keeping", ids: [...seq("FR", 2, 9), "FR-33", "NFR-4", "FR-37", "FR-40", ...seq("FR", 68, 70)] },
  { name: "Live project files", ids: [...seq("FR", 27, 32), "FR-35", "FR-38", "NFR-5", "FR-19"] },
  { name: "Finding and leading", ids: ["FR-25", "FR-41", "FR-42", ...seq("FR", 74, 80)] },
];

test("the canvas plan: every group and requirement reaches the brief word for word", () => {
  const root = project("canvas");
  const before = snapshot(root);
  const r = run(root, ["specs/canvas"]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json, { ok: true, folder: "specs/canvas-slice-2", from: "canvas", groups: CANVAS_GROUPS, missing: [], mentionedOnly: [], startedFrom: null, written: `specs/canvas-slice-2/${BRIEF}` });
  const brief = read(root, r.json.written);
  const plan = read(root, "specs/canvas/PLAN-DRAFT-20261227.md").split("\n");
  for (const id of CANVAS_GROUPS.flatMap((g) => g.ids)) {
    const line = plan.find((l) => l.startsWith(`- [ ] **${id}:** `));
    assert.ok(line && brief.split("\n").includes(line), id);
  }
  assert.match(brief, /the Keep line of FR-37/);
  assert.deepEqual(brief.match(/^#{1,3} .*$/gm), ["# Next slice of canvas", "## Where the earlier work is", "## Notes from the plan", "## What is left", "### Keeping", "### Live project files", "### Finding and leading"]);
  assert.match(brief, /^# Next slice of canvas\n\n\*\*Status:\*\* Ready\n\*\*From:\*\* canvas\n\*\*Finished:\*\* 2026-08-03\n/);
  assert.match(brief, /How a later slice is built:/);

  // A second run writes nothing; a deleted folder comes back the same.
  const again = run(root, ["specs/canvas"]);
  assert.equal(again.code, 0);
  assert.equal(again.json.already, "specs/canvas-slice-2");
  assert.equal(again.json.written, undefined);
  fs.rmSync(path.join(root, "specs", "canvas-slice-2"), { recursive: true });
  assert.deepEqual(snapshot(root), before, "the finished slice is untouched");
  run(root, ["specs/canvas"]);
  assert.equal(read(root, `specs/canvas-slice-2/${BRIEF}`), brief);
});

test("an archived slice writes its brief under specs/, and names the plan, conversation and map it has", () => {
  const root = project("canvas", { home: "specs--completed" });
  write(root, "specs--completed/canvas/PLAN-CONVERSATION-20261227.md", "# Log\n");
  write(root, "specs--completed/canvas/pathfinder/map.md", "# Map\n");
  const r = run(root, ["specs--completed/canvas"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.written, `specs/canvas-slice-2/${BRIEF}`);
  const brief = read(root, r.json.written);
  for (const f of ["PLAN-DRAFT-20261227.md", "PLAN-CONVERSATION-20261227.md", "pathfinder/map.md", "specs--completed/canvas/"]) assert.ok(brief.includes(`\`${f}\``), f);
  // Once that slice is archived as well, it is still known as made.
  fs.mkdirSync(path.join(root, "specs--completed"), { recursive: true });
  fs.renameSync(path.join(root, "specs", "canvas-slice-2"), path.join(root, "specs--completed", "canvas-slice-2"));
  assert.equal(run(root, ["specs--completed/canvas"]).json.already, "specs--completed/canvas-slice-2");
});

test("a third slice takes the wording from the brief the second one started from, numbers unchanged", () => {
  const root = project("canvas");
  const second = read(root, run(root, ["canvas"]).json.written);
  write(root, "specs/canvas-slice-2/PLAN-DRAFT-20260810.md", "# P\n\n**Status:** Complete\n\n## 2. Requirements\n\n### 2.1 Functional Requirements\n\n- [ ] **FR-2:** Keep, as planned\n\n### Later slices\n\n1. **Finding and leading.** FR-25, FR-41, FR-42, FR-74 to FR-80: the rest\n");
  const r = run(root, ["canvas-slice-2"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.written, `specs/canvas-slice-3/${BRIEF}`);
  assert.equal(r.json.startedFrom, "canvas");
  assert.deepEqual(r.json.missing, []);
  const third = read(root, r.json.written).split("\n");
  for (const id of CANVAS_GROUPS[2].ids) assert.ok(third.includes(second.split("\n").find((l) => l.startsWith(`- [ ] **${id}:** `))), id);
  assert.match(third.join("\n"), /^\*\*From:\*\* canvas-slice-2$/m);

  // Everything taken: nothing left to write, and where the slice started from.
  write(root, "specs/canvas-slice-3/PLAN-DRAFT-20260901.md", "# P\n\n**Status:** Complete\n");
  assert.deepEqual(run(root, ["canvas-slice-3"]).json, { ok: true, from: "canvas-slice-3", groups: [], startedFrom: "canvas-slice-2" });
  assert.equal(fs.existsSync(path.join(root, "specs", "canvas-slice-4")), false);
});

test("older requirement forms are read whole, and one that cannot be read is named", () => {
  const root = project("older");
  const r = run(root, ["older"]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json.groups.map((g) => g.name), ["Sending", "reading on small screens"]);
  assert.deepEqual(r.json.missing, [{ id: "FR-13", group: "Sending" }, { id: "FR-8", group: "reading on small screens" }]);
  const brief = read(root, r.json.written);
  assert.ok(brief.includes("- [ ] **FR-2:** A report can be sent by hand\n  - to one person\n  - to a whole team\n\n  The sent copy is kept.\n- [ ] **FR-3:** A report names who asked for it\n- [ ] **FR-4:** Pack the report (`report.js`): one file\n"));
  assert.ok(brief.includes("- [ ] **FR-7:** Stilt Boots: a tall report scrolls\n  inside its own box\n- [ ] **FR-9:** **Testing defaults.** Tests use a made-up clock\n- [ ] **NFR-1:** A report opens in a second\n"));
  assert.match(brief, /## Wording not found\n\n.*\n\n- FR-13 \(Sending\)\n- FR-8 \(reading on small screens\)\n$/);
  assert.doesNotMatch(brief, /Notes from the plan/);
});

test("a line about several requirements is never taken as one requirement's wording", () => {
  const root = tmp("next-slice");
  write(root, "specs/a/PLAN-DRAFT-20260101.md", "# A\n\n## 2. Requirements\n\n### 2.1 Functional Requirements\n\n**FR-1** and **FR-2** share a rule: x\nFR-1 to FR-3: the core\n**FR-3**, FR-1: more\n- [ ] **FR-1:** the real one\n  - [ ] FR-2 still works after it\n\n### 2.3 Out of Scope\n\n- FR-2: not this\n\n### Later slices\n\nFR-7 is nearly done.\n\n- FR-1, FR-2\n\n---\n\n<!-- end -->\n");
  const r = run(root, ["a"]);
  assert.deepEqual(r.json.missing, [{ id: "FR-2", group: "Group 1" }]);
  assert.deepEqual(r.json.mentionedOnly, ["FR-7"]);
  const brief = read(root, r.json.written);
  assert.match(brief, /^- \[ \] \*\*FR-1:\*\* the real one\n  - \[ \] FR-2 still works after it$/m);
  assert.match(brief, /## Notes from the plan\n\nFR-7 is nearly done\.\n\n## What is left/, "a divider and a comment are not notes");
});

test("no Later slices list: exit 0, no groups, nothing written", () => {
  const root = tmp("next-slice");
  write(root, "specs/plain/overview.md", "# Plain\n\n## Phase Checklist\n\n- [x] Phase 1: A\n");
  const before = snapshot(root);
  const r = run(root, ["plain"]);
  assert.equal(r.code, 0);
  assert.deepEqual(r.json, { ok: true, from: "plain", groups: [], startedFrom: null });
  assert.deepEqual(snapshot(root), before);
});

test("--dry-run gives the brief's text, writes nothing, and says when the folder is taken", () => {
  const root = project("canvas");
  const before = snapshot(root);
  const free = run(root, ["canvas", "--dry-run"]);
  assert.equal(free.json.taken, false);
  assert.equal(free.json.written, undefined);
  assert.deepEqual(snapshot(root), before);
  write(root, "specs/canvas-next/later-slices.md", "canvas\n");
  const taken = run(root, ["canvas", "--dry-run", "--name", "canvas-next"]);
  assert.equal(taken.code, 0, taken.stderr);
  assert.equal(taken.json.taken, true);
  assert.equal(taken.json.folder, "specs/canvas-next");
  assert.equal(taken.json.text, free.json.text);
  run(root, ["canvas"]);
  assert.equal(read(root, `specs/canvas-slice-2/${BRIEF}`), free.json.text);
});

test("a folder taken by something else, active or archived, is refused with --name as the way out", () => {
  for (const home of ["specs", "specs--completed"]) {
    const root = project("canvas");
    write(root, `${home}/canvas-slice-2/overview.md`, "# Mine\n");
    const before = snapshot(root);
    const r = run(root, ["canvas"]);
    assert.equal(r.code, 5, home);
    assert.equal(r.json.error, "target-exists");
    assert.match(r.json.next, /--name <folder>/);
    assert.deepEqual(snapshot(root), before);
    assert.equal(run(root, ["canvas", "--name", "canvas-keeping"]).json.written, `specs/canvas-keeping/${BRIEF}`);
  }
});

test("--name takes one kebab-case folder name only", () => {
  const root = project("canvas");
  for (const bad of ["../out", "a/b", "Canvas", "a--b", "-a", "", ".", "a b"]) {
    const r = run(root, ["canvas", `--name=${bad}`]);
    assert.equal(r.code, 2, JSON.stringify(bad));
    assert.equal(r.json.error, "bad-name");
  }
  assert.deepEqual(fs.readdirSync(path.join(root, "specs")), ["canvas"]);
});

test("the folder's number goes up from the finished slice's own, and -next counts as none", () => {
  for (const [from, to] of [["canvas", "canvas-slice-2"], ["canvas-slice-2", "canvas-slice-3"], ["canvas-slice-9", "canvas-slice-10"], ["canvas-next", "canvas-slice-2"]]) {
    const root = project("canvas", { name: from });
    const r = run(root, [from, "--dry-run"]);
    assert.equal(r.json.folder, `specs/${to}`, from);
    assert.match(r.json.text, /^# Next slice of canvas\n/);
  }
});

test("a failed write leaves no folder and no temporary file, and says what to run again", () => {
  const root = project("canvas", { home: "specs--completed" });
  const before = fs.readdirSync(root);
  const r = run(root, ["specs--completed/canvas", "--name", "canvas-keeping"], { PLAN2CODE_NEXT_SLICE_FAULT: "write" });
  assert.equal(r.code, 4);
  assert.equal(r.json.error, "write-failed");
  assert.match(r.json.message, /ENOSPC/);
  assert.match(r.json.next, /specs\.mjs next-slice specs--completed\/canvas --name canvas-keeping/);
  assert.deepEqual(fs.readdirSync(root), before, "specs/ was made by this run, so it goes too");

  // An empty folder, or one a killed run left with only its temporary file, is used and kept on failure.
  write(root, "specs/canvas-slice-2/.next-slice.tmp", "half");
  assert.equal(run(root, ["specs--completed/canvas"], { PLAN2CODE_NEXT_SLICE_FAULT: "write" }).code, 4);
  assert.deepEqual(fs.readdirSync(path.join(root, "specs", "canvas-slice-2")), []);
  assert.equal(run(root, ["specs--completed/canvas"]).code, 0);
  assert.deepEqual(fs.readdirSync(path.join(root, "specs", "canvas-slice-2")), [BRIEF]);
});

/* ================================================================ prompts */

// What the skills say about slices, read from the built skills/ tree.
const skill = (name, ...file) => fs.readFileSync(path.join(ROOT, "skills", name, ...(file.length ? file : ["SKILL.md"])), "utf8");
/** The part of a reference from one `##` heading up to the next one. */
const part = (text, heading) => {
  const at = text.indexOf(`\n## ${heading}\n`);
  assert.ok(at >= 0, `has a "${heading}" section`);
  const end = text.indexOf("\n## ", at + 1);
  return text.slice(at, end < 0 ? undefined : end);
};
const says = (text, ...phrases) => {
  for (const p of phrases) assert.ok(text.includes(p), `says: ${p}`);
};

const PLAN_REF = ["references", "interruptions-and-slices.md"];
const COMES_BACK = "This is one slice of the plan. The rest (<group names>) is saved and comes back as Next slice ready when this slice is finalized.";

test("Plan's offer says how the rest comes back, and is made once on a draft Plan picks up", () => {
  const offer = part(skill("plan2code-1-plan", ...PLAN_REF), "A first slice");
  says(offer, "The rest is saved. When this slice is finalized it comes back on the dashboard as Next slice ready, and you start Plan on it.", "First slice offered and declined", "stay in section 2 with their full wording and numbers");
  says(offer, "ask the slice question once", "Never ask when the draft holds a `Later slices` list");
  says(skill("plan2code-1-plan"), "A draft Plan picks up", COMES_BACK);
});

test("the group form Plan's reference shows is the one laterSlices() reads", () => {
  const offer = part(skill("plan2code-1-plan", ...PLAN_REF), "A first slice");
  const shown = offer.match(/```markdown\n([\s\S]*?)```/);
  assert.ok(shown, "the reference shows the form");
  assert.deepEqual(laterSlices(shown[1]).groups.map(({ name, ids }) => ({ name, ids })), [
    { name: "Keeping", ids: [...seq("FR", 2, 9), "NFR-4"] },
    { name: "Finding boards", ids: ["FR-25", "FR-41"] },
  ]);
});

test("Plan starts from a brief, an old later-slices.md or a finished slice", () => {
  const start = part(skill("plan2code-1-plan", ...PLAN_REF), "Starting from a next slice");
  says(start, "The earlier decisions could not be found, so I am working from the brief alone.", "`specs--completed/<From>/`", "Ask first what changed", "one `multi` card", "next free number of the whole plan (every earlier slice's", "Follow it back the same way to the first slice", "or the new words are lost", "2.3 Out of Scope", "Wording not found");
  says(start, "`later-slices.md`", "--dry-run --name", "next-slice <that path>");
  says(skill("plan2code-1-plan"), "`NEXT-SLICE-*.md`", "`later-slices.md`", "Starting from a next slice");
});

test("Finalize runs the script whatever the archive answer was, and never writes the old folder", () => {
  const slice = part(skill("plan2code-4-finalize", "references", "final-review.md"), "After a slice");
  says(slice, "or the folder holds an old `later-slices.md`", "specs.mjs\" next-slice", "whatever the answer was", "Exit 5", "Exit 4", "--name <folder>", "Wording not found", "finish.nextSlice", "/plan2code-1-plan specs/<folder>", "Everything in the original plan is built, or was dropped by you.");
  for (const file of [["SKILL.md"], ["references", "final-review.md"]]) {
    const text = skill("plan2code-4-finalize", ...file);
    assert.ok(!text.includes("<feature>-next"), `${file.at(-1)} still names <feature>-next`);
  }
  says(skill("plan2code-4-finalize"), "After a slice", "NEXT-SLICE-*.md", "Stopped after the archive", "next-slice specs--completed/<feature>");
});

test("Document, Pathfinder and the dashboard name what an earlier slice left", () => {
  says(skill("plan2code-2-document"), COMES_BACK, "A requirement on the `Later slices` list is not a gap", "leave out only that part");
  says(skill("plan2code-0-pathfinder"), "`NEXT-SLICE-*.md`", "`later-slices.md`", "with or without a map", "keep their numbers", "copy the full wording from the PLAN-DRAFT");
  says(skill("plan2code-0-pathfinder", "references", "handoff.md"), "`NEXT-SLICE-*.md`", "keep their numbers and wording", "next free number of the whole plan", "`### Later slices` after section 5", "Left for later again", "also written in full in section 2 when it is new");
  says(skill("plan2code-0-pathfinder", "references", "chart.md"), "Left for later again: <group>, <numbers>");
  says(skill("plan2code"), "\"Next slice ready\"", "`details` names the groups that are left", "NEXT-SLICE-<date>.md");
});
