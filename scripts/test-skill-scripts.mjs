// Tests for the skill-script plumbing (installer) and the shared scripts in src/skill-scripts/.
//
// See skill-script-helpers.mjs for how these run.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ROOT, SKILLS, NOW, runScript, tmp, write, read, gitInit, phase } from "./skill-script-helpers.mjs";

// skills/ also holds _console, the shared console build: not a skill.
const skillNames = () => fs.readdirSync(SKILLS).filter((name) => !name.startsWith("_"));

/* ================================================================ install */

test("npm test and npm run test:games together run every scripts/test-*.mjs file once, games only in test:games", () => {
  const scripts = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).scripts;
  const files = (command) => [...String(command || "").matchAll(/scripts\/(test-[\w-]+\.mjs)/g)].map((m) => m[1]);
  // The Activities games are an add-on: their tests run only on request (npm run test:games), never in npm test.
  const isGame = (f) => /^test-web-console-(activities[\w-]*|page-activities)\.mjs$/.test(f);
  const main = files(scripts.test);
  const games = files(scripts["test:games"]);
  assert.deepEqual(main.filter(isGame), [], "npm test runs no game tests");
  assert.deepEqual(games.filter((f) => !isGame(f)), [], "test:games runs only game tests");
  // test-fast.mjs runs the fast lane (npm run test:fast); it is a runner, not a test file.
  const onDisk = fs.readdirSync(path.join(ROOT, "scripts")).filter((f) => /^test-[\w-]+\.mjs$/.test(f) && f !== "test-fast.mjs").sort();
  assert.deepEqual([...main, ...games].sort(), onDisk, "every test file is named once, in one of the two");
});

test("every skill with scripts ships common.mjs and version.json; the dashboard ships only Learning's", () => {
  const withScripts = skillNames().filter((s) => fs.existsSync(path.join(SKILLS, s, "scripts")));
  assert.ok(withScripts.length >= 11, `expected most skills to carry scripts, got ${withScripts.join(", ")}`);
  for (const s of withScripts) {
    for (const f of ["common.mjs", "version.json"]) assert.ok(fs.existsSync(path.join(SKILLS, s, "scripts", f)), `${s}/scripts/${f}`);
  }
  // The dashboard runs the approval step (lessons.mjs, with its secret list) and nothing else.
  assert.deepEqual(fs.readdirSync(path.join(SKILLS, "plan2code", "scripts")).sort(), ["common.mjs", "glob.mjs", "lessons.mjs", "secrets.mjs", "test-map.mjs", "version.json"]);
  const agentList = (...p) => fs.readFileSync(path.join(...p, "agents.json"), "utf8").replace(/\r\n/g, "\n");
  assert.equal(agentList(SKILLS, "plan2code-init-update", "scripts"), agentList(ROOT, "src", "launcher"), "the memory step ships the agent list as it is");
  const v = JSON.parse(fs.readFileSync(path.join(ROOT, "version.json"), "utf8")).version;
  assert.equal(JSON.parse(fs.readFileSync(path.join(SKILLS, "plan2code-4-finalize", "scripts", "version.json"), "utf8")).version, v);
});

test("only the dashboard lets a model start it; every other skill keeps disable-model-invocation", () => {
  // OpenCode 2 hides a flagged skill from the model and Gemini CLI starts skills only through it,
  // so the dashboard, the one skill started from outside, must stay unflagged and say when to run.
  for (const s of skillNames()) {
    const head = fs.readFileSync(path.join(SKILLS, s, "SKILL.md"), "utf8").split(/^---$/m)[1];
    const description = JSON.parse(head.match(/^description: (.*)$/m)[1]);
    const flagged = /^disable-model-invocation: true$/m.test(head);
    if (s === "plan2code") {
      assert.equal(flagged, false, "the dashboard has no disable-model-invocation");
      assert.match(description, /Use when the person asks to start, open or launch Plan2Code/);
      assert.doesNotMatch(description, /invoke autonomously/i);
    } else {
      assert.equal(flagged, true, `${s} keeps disable-model-invocation`);
      assert.match(description, /do not invoke autonomously/i, s);
    }
  }
});

test("the Handoff skill writes through the console's handoff new, with no folder or gitignore step", () => {
  const skill = fs.readFileSync(path.join(SKILLS, "plan2code-handoff", "SKILL.md"), "utf8");
  assert.match(skill, /console\.mjs" handoff new/);
  assert.doesNotMatch(skill, /handoff-path\.mjs/);
  assert.doesNotMatch(skill, /--dir temp/);
  assert.doesNotMatch(skill, /\.gitignore/);
  // handoff-path.mjs is retired: the build ships only the shared specs.mjs.
  assert.ok(!fs.existsSync(path.join(SKILLS, "plan2code-handoff", "scripts", "handoff-path.mjs")), "handoff-path.mjs is not shipped");
  assert.ok(fs.existsSync(path.join(SKILLS, "plan2code-handoff", "scripts", "specs.mjs")), "specs.mjs still is");
});

test("every script a SKILL.md (or a reference it ships) runs exists beside it, and answers --help", () => {
  for (const skill of skillNames()) {
    const dir = path.join(SKILLS, skill);
    const texts = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) {
          if (e.name !== "web-console" && e.name !== "scripts") walk(p);
        } else if (e.name.endsWith(".md")) texts.push(fs.readFileSync(p, "utf8"));
      }
    };
    walk(dir);
    const named = new Set();
    for (const t of texts) for (const m of t.matchAll(/<S>\/([a-z-]+\.mjs)/g)) named.add(m[1]);
    for (const script of named) {
      const p = path.join(dir, "scripts", script);
      assert.ok(fs.existsSync(p), `${skill} names <S>/${script} but scripts/${script} is not shipped`);
      const r = spawnSync(process.execPath, [p, "--help"], { encoding: "utf8" });
      assert.equal(r.status, 0, `${skill}/${script} --help`);
      assert.match(r.stdout, /Exit:/, `${skill}/${script} --help documents its exit codes`);
    }
  }
});

test("scripts are self-contained: built-ins and siblings only", () => {
  const shared = path.join(ROOT, "src", "skill-scripts");
  for (const dir of [shared, ...fs.readdirSync(path.join(ROOT, "src")).filter((n) => n.endsWith("-scripts")).map((n) => path.join(ROOT, "src", n))]) {
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".mjs"))) {
      const t = fs.readFileSync(path.join(dir, f), "utf8");
      for (const m of t.matchAll(/^import .* from "([^"]+)";$/gm)) {
        // A skill's own script may import a shared script too: the build lays
        // both in one scripts/ folder, and the check below holds the skill to
        // shipping it.
        // The agent lookup is one of its dataFiles, copied from the console.
        const sibling = /^\.\/[\w-]+\.mjs$/.test(m[1]) && (fs.existsSync(path.join(dir, m[1])) || fs.existsSync(path.join(shared, m[1])) || m[1] === "./agent-lookup.mjs");
        assert.ok(m[1].startsWith("node:") || m[1] === "./common.mjs" || sibling, `${f} imports ${m[1]}`);
      }
      assert.ok(!/[\u0000-\u0008]/.test(t), `${f} contains a control character (an escape lost in an edit?)`);
    }
  }
  // A sibling import ships with its importer: every skill that carries a
  // script also carries each ./x.mjs it imports.
  for (const skill of skillNames()) {
    const dir = path.join(SKILLS, skill, "scripts");
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".mjs"))) {
      for (const m of fs.readFileSync(path.join(dir, f), "utf8").matchAll(/^import .* from "(\.\/[^"]+)";$/gm)) {
        assert.ok(fs.existsSync(path.join(dir, m[1])), `${skill}/scripts/${f} imports ${m[1]}, which the skill does not ship`);
      }
    }
  }
});

/* ================================================================ specs.mjs */

const OVERVIEW = `# Lunch vote

## Phase Checklist

- [x] **[Phase 1: Data model](./phase-1.md)** - 3 tasks.
- [/] [Phase 2: API](./phase-2.md) _(2 tasks)_
- [ ] **Phase 3 — Web UI** — see [phase-3.md](./phase-3.md)
- [ ] [Phase 4: Docs](./phase-4.md): readme **[Milestone 1]**

## Parallel Execution Groups

| Group | Phases | Reason |
|-------|--------|--------|
| A | 3, 4 | Separate files |
| B (sequential) | 1, 2 | Not parallel |

## Quick Reference
`;

function specFixture() {
  const root = tmp("specs");
  write(root, "AGENTS.md", "# AGENTS.md\n");
  write(root, "specs/lunch-vote/overview.md", OVERVIEW);
  write(root, "specs/lunch-vote/PLAN-DRAFT-20260801.md", "# Plan\n\n**Status:** Complete\n");
  write(root, "specs/lunch-vote/phase-1.md", phase(1, "Complete", [["x", "1.1"], ["x", "1.2"], ["x", "1.T"]]));
  write(root, "specs/lunch-vote/phase-2.md", phase(2, "In Progress", [["x", "2.1"], [" ", "2.2"]]));
  write(root, "specs/lunch-vote/phase-3.md", phase(3, "Not Started", [[" ", "3.1"], [" ", "3.2"], [" ", "3.2a"], [" ", "3.4"]], "\n## Phase Testing\n\n- [ ] Run unit tests\n"));
  write(root, "specs/lunch-vote/phase-4.md", phase(4, "Not Started", [["!", "4.1"], ["?", "4.2"]]));
  write(root, "specs/idea-only/pathfinder/map.md", "# Map\n\n**Status:** Working\n");
  write(root, "specs--completed/old-one/overview.md", "# Old\n");
  return root;
}

test("specs list: active specs with state, drafts and archives, never specs--completed", () => {
  const root = specFixture();
  const r = runScript("plan2code-1-plan", "specs.mjs", ["list", "--root", root]);
  assert.equal(r.code, 0, r.stderr);
  const names = r.json.specs.map((s) => s.name).sort();
  assert.deepEqual(names, ["idea-only", "lunch-vote"]);
  const lv = r.json.specs.find((s) => s.name === "lunch-vote");
  assert.equal(lv.state, "building");
  assert.deepEqual(lv.planDrafts, [{ file: "PLAN-DRAFT-20260801.md", archived: false, status: "Complete" }]);
  assert.equal(lv.phaseFiles, 4);
  assert.deepEqual(r.json.completed, ["old-one"]);
  assert.equal(r.json.hasAgents, true);
});

test("specs list: a folder holding only Diagnose's write-up is diagnosed", () => {
  const root = specFixture();
  write(root, "specs/csv-drops-rows/DIAGNOSIS-20261016.md", "# Diagnosis: CSV drops rows\n\n**Status:** Diagnosed\n");
  const r = runScript("plan2code-diagnose", "specs.mjs", ["list", "--root", root]);
  assert.equal(r.code, 0, r.stderr);
  const bug = r.json.specs.find((s) => s.name === "csv-drops-rows");
  assert.equal(bug.state, "diagnosed");
  assert.equal(bug.detail, "bug diagnosed, not fixed");
  assert.equal(bug.phaseFiles, 0);
});

test("specs list: a diagnosis Quick Task marked Fixed is a fixed bug", () => {
  const root = specFixture();
  write(root, "specs/csv-drops-rows/DIAGNOSIS-20261016.md", "# Diagnosis: CSV drops rows\n\n**Status:** Fixed\n");
  const r = runScript("plan2code-quick-task", "specs.mjs", ["list", "--root", root]);
  assert.equal(r.code, 0, r.stderr);
  const bug = r.json.specs.find((s) => s.name === "csv-drops-rows");
  assert.equal(bug.state, "fixed");
  assert.equal(bug.detail, "bug fixed");
});

// The seven cases where the dashboard scan and specs.mjs once disagreed
// (recorded in the hardening spec's Phase 5 notes; the same cases are in
// test-web-console-spec-states.mjs). Each is a spec folder and the
// [state, detail, finalizeReady] both must now report.
const DESYNC_CHECKLIST = (...marks) => `# Overview\n\n## Phase Checklist\n\n${marks.map((m, i) => `- [${m}] [Phase ${i + 1}: Step ${i + 1}](./phase-${i + 1}.md)`).join("\n")}\n`;
const DESYNC_PHASE = (n, lines) => `# Phase ${n}: Step ${n}\n\n**Status:** In Progress\n\n## Tasks\n\n${lines.join("\n")}\n\n## Acceptance Criteria\n\n- It works\n`;
const DESYNC_CASES = {
  "blocked-reasoned": {
    files: { "overview.md": DESYNC_CHECKLIST("x"), "phase-1.md": DESYNC_PHASE(1, ["- [x] **Task 1.1:** One", "- [!] **Task 1.2:** Two", "  > BLOCKED: needs admin access. User action: create the app."]) },
    want: ["building", "1 of 2 tasks done, 1 blocked", true],
  },
  "unknown-marker": {
    files: { "overview.md": DESYNC_CHECKLIST("/"), "phase-1.md": DESYNC_PHASE(1, ["- [x] **Task 1.1:** One", "- [~] **Task 1.2:** Two"]) },
    want: ["building", "1 of 2 tasks done", false],
  },
  "row-without-file": {
    files: { "overview.md": DESYNC_CHECKLIST("x", " "), "phase-1.md": DESYNC_PHASE(1, ["- [x] **Task 1.1:** One", "- [x] **Task 1.2:** Two"]) },
    want: ["building", "2 of 2 tasks done, Phase 2 not written up", false],
  },
  "phase-without-tasks": {
    files: { "overview.md": DESYNC_CHECKLIST("x", " "), "phase-1.md": DESYNC_PHASE(1, ["- [x] **Task 1.1:** One"]), "phase-2.md": DESYNC_PHASE(2, ["To be written."]) },
    want: ["building", "1 of 1 tasks done, Phase 2 not written up", false],
  },
  "stale-duplicate": {
    files: { "overview.md": DESYNC_CHECKLIST("x"), "phase-1.md": DESYNC_PHASE(1, ["- [x] **Task 1.1:** One"]), "phase-1-old.md": DESYNC_PHASE(1, ["- [ ] **Task 1.1:** One", "- [ ] **Task 1.2:** Two"]) },
    want: ["built", "all tasks done", false],
  },
  "not-a-phase-file": {
    files: { "overview.md": DESYNC_CHECKLIST("x"), "phase-1.md": DESYNC_PHASE(1, ["- [x] **Task 1.1:** One"]), "phase-notes.md": "# Notes\n\n- [ ] Ask about colors\n" },
    want: ["built", "all tasks done", false],
  },
  "blocked-bare": {
    files: { "overview.md": DESYNC_CHECKLIST("x"), "phase-1.md": DESYNC_PHASE(1, ["- [x] **Task 1.1:** One", "- [!] **Task 1.2:** Two"]) },
    want: ["building", "1 of 2 tasks done, 1 blocked", false],
  },
};

test("specs: list and status agree with the dashboard scan on the seven desync cases", () => {
  const root = tmp("desync");
  for (const [name, c] of Object.entries(DESYNC_CASES)) for (const [file, text] of Object.entries(c.files)) write(root, `specs/${name}/${file}`, text);
  const S = (...a) => runScript("plan2code-3-implement", "specs.mjs", [...a, "--root", root]);
  const list = S("list");
  assert.equal(list.code, 0, list.stderr);
  for (const [name, c] of Object.entries(DESYNC_CASES)) {
    const row = list.json.specs.find((s) => s.name === name);
    const st = S("status", name);
    assert.equal(st.code, 0, st.stderr);
    assert.deepEqual([row.state, row.detail, Boolean(row.finalizeReady)], c.want, `${name}: specs.mjs list (the dashboard scan)`);
    assert.deepEqual([st.json.state, st.json.stateDetail, st.json.finalizeReady], c.want, `${name}: specs.mjs status`);
  }
});

test("specs status: checklist formats, groups, task markers, numbering, totals, checks", () => {
  const root = specFixture();
  const r = runScript("plan2code-3-implement", "specs.mjs", ["status", "specs/lunch-vote/overview.md", "--root", root]);
  assert.equal(r.code, 0, r.stderr);
  const j = r.json;
  assert.deepEqual(j.phases.map((p) => [p.number, p.name, p.checklist]), [
    [1, "Data model", "complete"],
    [2, "API", "in-progress"],
    [3, "Web UI", "pending"],
    [4, "Docs", "pending"],
  ]);
  assert.deepEqual(j.parallelGroups.map((g) => [g.id, g.phases]), [["A", [3, 4]]], "a group labeled sequential is not a parallel group");
  assert.deepEqual(j.totals, { total: 11, complete: 4, assumed: 1, pending: 5, "in-progress": 0, blocked: 1, unknown: 0, completed: 5, incomplete: 5 });
  assert.equal(j.completionPercent, 45);
  assert.equal(j.phases[0].tasks.total, 3, "a named testing task (1.T) counts");
  assert.equal(j.phases[0].goal, "Phase 1 builds the thing.");
  const codes = j.checks.map((c) => c.code);
  assert.ok(j.checks.some((c) => c.code === "task-numbering" && /expected 3\.3, found 3\.4/.test(c.message)), JSON.stringify(j.checks));
  assert.ok(!codes.includes("criteria-checkbox"), "a Phase Testing checkbox block is the template's own");
  assert.ok(j.checks.some((c) => c.code === "unchecked-with-done-tasks" && /Phase 4/.test(c.message)), "an assumed [?] task counts as done, so a [ ] phase holding one is flagged");
  assert.equal(j.next.action, "ask-resume");
  assert.equal(j.next.phase.number, 2);
  assert.deepEqual(j.pending.map((p) => p.number), [2, 3, 4]);
});

test("specs status: a plain `  - Test:` sub-bullet under a task is not counted or flagged", () => {
  const plain = specFixture();
  const withTests = specFixture();
  // The shape Document writes: a task line followed directly by a non-checkbox sub-bullet.
  for (const [n, ids] of [[2, ["2.1", "2.2"]], [3, ["3.1", "3.4"]]]) {
    const rel = `specs/lunch-vote/phase-${n}.md`;
    let text = read(withTests, rel);
    for (const id of ids) text = text.replace(`**Task ${id}:** Do ${id}\n`, `**Task ${id}:** Do ${id}\n  - Test: through \`POST /votes\`\n`);
    assert.match(text, /\n  - Test: through/);
    write(withTests, rel, text);
  }
  const status = (root) => runScript("plan2code-3-implement", "specs.mjs", ["status", "lunch-vote", "--root", root]).json;
  const a = status(plain);
  const b = status(withTests);
  assert.deepEqual(b.phases.map((p) => p.tasks), a.phases.map((p) => p.tasks));
  assert.deepEqual(b.totals, a.totals);
  assert.deepEqual(b.checks, a.checks);
});

test("specs status: a reviews/ folder of round records leaves the phases, list and check as they were", () => {
  const plain = cleanSpec(specFixture());
  const withReviews = cleanSpec(specFixture());
  const line = "Round 1 · 2026-12-24 · Implement + Review: 0 found (0 Critical, 0 Warning, 0 Suggestion), 0 common, 0 from fixes. Recommended: Stop. Chosen: Stop.\n";
  for (const spec of ["lunch-vote", "clean"]) {
    write(withReviews, `specs/${spec}/reviews/rounds.md`, line);
    write(withReviews, `specs/${spec}/reviews/round-01.md`, `${line}\n## Findings\n\nNone.\n`);
  }
  for (const spec of ["lunch-vote", "clean"]) {
    const status = (root) => runScript("plan2code-3-implement", "specs.mjs", ["status", spec, "--root", root]).json;
    const a = status(plain);
    const b = status(withReviews);
    assert.deepEqual(b.phases, a.phases, `${spec}: the same phases`);
    assert.deepEqual([b.state, b.stateDetail, b.totals, b.checks], [a.state, a.stateDetail, a.totals, a.checks], `${spec}: the same state and checks`);
  }
  const check = (root) => runScript("plan2code-2-document", "specs.mjs", ["check", "clean", "--root", root]).json;
  assert.deepEqual(check(withReviews).problems, check(plain).problems);
  const list = (root) => runScript("plan2code-1-plan", "specs.mjs", ["list", "--root", root]).json.specs.map(({ touched, ...s }) => s).sort((a, b) => a.name.localeCompare(b.name));
  assert.deepEqual(list(withReviews), list(plain));
  const archived = runScript("plan2code-4-finalize", "specs.mjs", ["archive", "lunch-vote", "--root", withReviews]);
  assert.equal(archived.code, 0, archived.stderr);
  assert.ok(["reviews/round-01.md", "reviews/rounds.md"].every((f) => archived.json.files.includes(f)), "archive moves the round records with the spec");
  assert.ok(fs.existsSync(path.join(withReviews, "specs--completed/lunch-vote/reviews/rounds.md")));
});

test("specs check and status: a `  - Loop: push and check, start app.yml, jobs: app` sub-bullet is not a task and is not flagged", () => {
  // The shape Document writes for a task that must push and get the host's checks green.
  const loopLine = "  - Loop: push and check, start app.yml, jobs: app";
  const root = cleanSpec(specFixture());
  write(root, "specs/clean/phase-1.md", read(root, "specs/clean/phase-1.md").replace("**Task 1.2:** Do 1.2\n", `**Task 1.2:** Do 1.2\n${loopLine}\n`));
  assert.match(read(root, "specs/clean/phase-1.md"), /\n  - Loop: push and check, start app\.yml, jobs: app\n/);
  const check = runScript("plan2code-2-document", "specs.mjs", ["check", "clean", "--root", root]);
  assert.equal(check.code, 0, check.stdout);
  assert.equal(check.json.errors, 0);
  assert.deepEqual(check.json.problems, []);
  const status = runScript("plan2code-3-implement", "specs.mjs", ["status", "clean", "--root", root]).json;
  const one = status.phases.find((p) => p.number === 1);
  assert.equal(one.tasks.total, 2, "the Loop sub-bullet adds no task: Task 1.1 and Task 1.2 are the only two");
  assert.ok(!status.checks.some((c) => /Loop/.test(c.message)), JSON.stringify(status.checks));
});

test("specs status: the implement selection table", () => {
  const root = specFixture();
  const ov = (m1, m2, m3, m4) => OVERVIEW.replace("- [x] **[Phase 1", `- [${m1}] **[Phase 1`).replace("- [/] [Phase 2", `- [${m2}] [Phase 2`).replace("- [ ] **Phase 3", `- [${m3}] **Phase 3`).replace("- [ ] [Phase 4", `- [${m4}] [Phase 4`);
  const next = (...m) => {
    write(root, "specs/lunch-vote/overview.md", ov(...m));
    return runScript("plan2code-3-implement", "specs.mjs", ["status", "lunch-vote", "--root", root]).json.next;
  };
  assert.deepEqual(next("x", "x", " ", " ").action, "choose");
  assert.deepEqual(next("x", "x", " ", " ").options.map((o) => o.number), [3, 4]);
  assert.ok(next("x", "x", "/", "/").warning, "all options already [/] warns about duplicated work");
  assert.equal(next("x", " ", " ", " ").action, "auto-start");
  assert.equal(next("x", "x", "x", " ").action, "auto-start");
  assert.equal(next("x", "x", "x", "x").action, "checkoff", "approved phases with open tasks are not finished");
  assert.deepEqual(next("x", "x", "x", "x").tasks.map((t) => t.id), ["2.2", "3.1", "3.2", "3.2a", "3.4", "4.1"]);
});

test("specs: open tasks under approved phases are a checkoff, and tick checks them off one at a time", () => {
  const root = specFixture();
  write(root, "specs/lunch-vote/overview.md", OVERVIEW.replace(/- \[[ /]\] /g, "- [x] "));
  write(root, "specs/lunch-vote/phase-2.md", phase(2, "Complete", [["x", "2.1"], ["x", "2.2"]]));
  write(root, "specs/lunch-vote/phase-3.md", phase(3, "Complete", [["x", "3.1"], ["x", "3.2"], ["x", "3.3"]]));
  write(
    root,
    "specs/lunch-vote/phase-4.md",
    phase(4, "Complete", [["!", "4.1"], [" ", "4.2"], ["x", "4.3"]]).replace("**Task 4.1:** Do 4.1", "**Task 4.1:** Create the Okta app\n  > BLOCKED: needs admin. User action: create it.\n")
  );
  const S = (...a) => runScript("plan2code-3-implement", "specs.mjs", [...a, "--root", root]);
  const j = S("status", "lunch-vote").json;
  assert.equal(j.next.action, "checkoff");
  assert.match(j.next.reason, /2 tasks are still open/);
  assert.deepEqual(j.next.tasks.map((t) => [t.id, t.marker]), [["4.1", "[!]"], ["4.2", "[ ]"]]);
  assert.equal(j.next.tasks[0].text, "Create the Okta app");
  assert.match(j.next.tasks[0].detail, /User action: create it/);
  assert.equal(S("list").json.specs.find((s) => s.name === "lunch-vote").state, "building", "the dashboard agrees: not built yet");

  assert.equal(S("tick", "lunch-vote", "--task", "4.1", "--dry-run").json.changed, true);
  assert.match(read(root, "specs/lunch-vote/phase-4.md"), /- \[!\] \*\*Task 4\.1/, "dry-run writes nothing");
  const one = S("tick", "lunch-vote", "--task", "4.1");
  assert.equal(one.code, 0, one.stderr);
  assert.deepEqual(one.json.remaining, ["4.2"]);
  assert.equal(one.json.next, "checkoff");
  const text = read(root, "specs/lunch-vote/phase-4.md");
  assert.match(text, /- \[x\] \*\*Task 4\.1:\*\* Create the Okta app\n  > BLOCKED: needs admin\. User action: create it\.\n  > Confirmed done by the user on \d{4}-\d{2}-\d{2}\.\n/);
  assert.equal(S("tick", "lunch-vote", "--task", "4.1").json.changed, false, "ticking a done task is a no-op");
  const last = S("tick", "lunch-vote", "--task", "4.2");
  assert.deepEqual(last.json.remaining, []);
  assert.equal(last.json.next, "none");
  assert.equal(S("status", "lunch-vote").json.next.reason, "every phase is complete");
  assert.equal(S("list").json.specs.find((s) => s.name === "lunch-vote").state, "built", "Finalize lights up on the dashboard");

  assert.equal(S("tick", "lunch-vote", "--task", "4.9").code, 3);
  assert.equal(S("tick", "lunch-vote", "--task", "nope").code, 2);
});

test("specs: numbered task lines are tasks, counted by status and ticked by tick", () => {
  const root = specFixture();
  // phase() writes "- [m]" lines; renumber phase 1 as a numbered list.
  write(root, "specs/lunch-vote/phase-1.md", phase(1, "In Progress", [["x", "1.1"], [" ", "1.2"]]).replace("- [x] **Task 1.1:**", "1. [x] **Task 1.1:**").replace("- [ ] **Task 1.2:**", "2. [ ] **Task 1.2:**"));
  assert.match(read(root, "specs/lunch-vote/phase-1.md"), /^1\. \[x\] \*\*Task 1\.1:\*\* Do 1\.1\n2\. \[ \] \*\*Task 1\.2:\*\* Do 1\.2$/m);
  const S = (...a) => runScript("plan2code-3-implement", "specs.mjs", [...a, "--root", root]);
  const st = S("status", "lunch-vote");
  assert.equal(st.code, 0, st.stderr);
  const p1 = st.json.phases.find((p) => p.number === 1);
  assert.equal(p1.tasks.total, 2);
  assert.equal(p1.tasks.complete, 1);
  assert.deepEqual(p1.openTasks, ["1.2"]);
  assert.ok(!st.json.checks.some((c) => c.code === "uncounted-task" && /phase-1/.test(c.message)), JSON.stringify(st.json.checks));

  const t = S("tick", "lunch-vote", "--task", "1.2");
  assert.equal(t.code, 0, t.stderr);
  assert.equal(t.json.changed, true);
  assert.match(read(root, "specs/lunch-vote/phase-1.md"), /^2\. \[x\] \*\*Task 1\.2:\*\* Do 1\.2\n  > Confirmed done by the user on \d{4}-\d{2}-\d{2}\.$/m);
  const after = S("status", "lunch-vote").json.phases.find((p) => p.number === 1);
  assert.equal(after.tasks.complete, 2);
  assert.deepEqual(after.openTasks, []);
});

test("specs status: drift between the checklist and the phase files is an error", () => {
  const root = specFixture();
  write(root, "specs/lunch-vote/overview.md", OVERVIEW.replace("- [/] [Phase 2", "- [x] [Phase 2"));
  write(root, "specs/lunch-vote/phase-5.md", phase(5, "Not Started", [[" ", "5.1"]]));
  const j = runScript("plan2code-1b-revise-plan", "specs.mjs", ["status", "lunch-vote", "--root", root]).json;
  assert.ok(j.checks.some((c) => c.code === "checked-with-open-tasks" && /Phase 2/.test(c.message)));
  assert.ok(j.checks.some((c) => c.code === "missing-checklist-row" && /phase-5/.test(c.message)));
});

test("specs status: errors are actionable and exit-coded", () => {
  const root = specFixture();
  const miss = runScript("plan2code-1-plan", "specs.mjs", ["status", "nope", "--root", root]);
  assert.equal(miss.code, 3);
  assert.equal(miss.json.error, "spec-not-found");
  assert.match(miss.json.next, /specs\.mjs list/);
  assert.equal(runScript("plan2code-1-plan", "specs.mjs", ["frobnicate"]).code, 2);
  assert.equal(runScript("plan2code-1-plan", "specs.mjs", ["status", "lunch-vote", "--bogus"]).code, 2);
  const archived = runScript("plan2code-4-finalize", "specs.mjs", ["mark", "specs--completed/old-one", "--phase", "1", "--to", "done", "--root", root]);
  assert.equal(archived.code, 5);
});

test("specs mark: transitions, the no-reset rule, dry-run and idempotence", () => {
  const root = specFixture();
  const S = (...a) => runScript("plan2code-3-implement", "specs.mjs", [...a, "--root", root]);
  const dry = S("mark", "lunch-vote", "--phase", "3", "--to", "in-progress", "--dry-run");
  assert.equal(dry.code, 0);
  assert.equal(dry.json.changed, true);
  assert.match(read(root, "specs/lunch-vote/overview.md"), /- \[ \] \*\*Phase 3/, "dry-run writes nothing");
  assert.equal(S("mark", "lunch-vote", "--phase", "3", "--to", "in-progress").code, 0);
  assert.match(read(root, "specs/lunch-vote/overview.md"), /- \[\/\] \*\*Phase 3 — Web UI\*\* — see/, "only the marker changes");
  assert.match(read(root, "specs/lunch-vote/phase-3.md"), /^\*\*Status:\*\* In Progress$/m, "in-progress writes the phase file's Status line too");
  assert.equal(S("mark", "lunch-vote", "--phase", "3", "--to", "in-progress").json.changed, false);
  const reset = S("mark", "lunch-vote", "--phase", "3", "--to", "open");
  assert.equal(reset.code, 5);
  assert.equal(reset.json.error, "no-reset");
  const done = S("mark", "lunch-vote", "--phase", "2", "--to", "done");
  assert.equal(done.code, 0);
  assert.match(read(root, "specs/lunch-vote/overview.md"), /- \[x\] \[Phase 2: API\]/);
  assert.match(read(root, "specs/lunch-vote/phase-2.md"), /^\*\*Status:\*\* Complete$/m);
  assert.equal(S("mark", "lunch-vote", "--phase", "9", "--to", "done").code, 3);
  assert.equal(S("mark", "lunch-vote", "--phase", "1", "--to", "open").code, 0, "re-opening a complete phase (revise-plan) is allowed");
});

test("specs metrics: document and finalize comments, judgment fields from --set", () => {
  const root = specFixture();
  const S = (...a) => runScript("plan2code-2-document", "specs.mjs", [...a, "--root", root]);
  assert.equal(S("metrics", "lunch-vote", "--step", "document").code, 2, "verification_items_added is the agent's number");
  write(root, "specs/lunch-vote/phase-3.md", read(root, "specs/lunch-vote/phase-3.md") + "\n<!-- VERIFICATION: Added (FR-2) -->\n");
  const doc = S("metrics", "lunch-vote", "--step", "document", "--set", "verification_items_added=1");
  assert.equal(doc.code, 0, doc.stderr);
  assert.equal(doc.json.comment, '<!-- METRICS_JSON {"step": "document", "total_tasks": 11, "tasks_per_phase": [3, 2, 4, 2], "phase_count": 4, "parallel_groups_identified": 1, "verification_items_added": 1} -->');
  assert.equal(doc.json.verificationCommentsFound, 1);
  assert.equal(S("metrics", "lunch-vote", "--step", "finalize").code, 2);
  const fin = S("metrics", "lunch-vote", "--step", "finalize", "--set", "verification_failures_found=1", "--set", "documentation_updates_needed=2");
  assert.equal(fin.json.comment, '<!-- METRICS_JSON {"step": "finalize", "completion_rate_at_audit": 0.45, "tasks_completed": 5, "tasks_total": 11, "verification_failures_found": 1, "documentation_updates_needed": 2} -->');
});

test("specs archive: dry-run, move, refuse to clobber", () => {
  const root = specFixture();
  const S = (...a) => runScript("plan2code-4-finalize", "specs.mjs", [...a, "--root", root]);
  const dry = S("archive", "lunch-vote", "--dry-run");
  assert.equal(dry.code, 0);
  assert.ok(dry.json.files.includes("overview.md"));
  assert.ok(fs.existsSync(path.join(root, "specs/lunch-vote")));
  const moved = S("archive", "lunch-vote");
  assert.equal(moved.code, 0, moved.stdout);
  assert.equal(moved.json.sourceRemoved, true);
  assert.equal(moved.json.filesAtTarget, dry.json.files.length);
  assert.ok(fs.existsSync(path.join(root, "specs--completed/lunch-vote/phase-4.md")));
  write(root, "specs/idea-only/x.md", "x");
  fs.mkdirSync(path.join(root, "specs--completed/idea-only"));
  const clash = S("archive", "idea-only");
  assert.equal(clash.code, 5);
  assert.ok(fs.existsSync(path.join(root, "specs/idea-only/x.md")), "nothing moved on refusal");
  const after = S("status", "specs--completed/lunch-vote");
  assert.equal(after.code, 0, "status reads an archived spec (Finalize after Step 6)");
});

/* ============================================================ commit-msg.mjs */

test("commit-msg: the two -m flags on any branch, subject rules", () => {
  const repo = tmp("commit");
  const g = gitInit(repo, "feature/ABC-10968-export-csv");
  write(repo, "a.txt", "a");
  g("add", "-A");
  g("commit", "-q", "-m", "init");
  const C = (...a) => runScript("plan2code-review", "commit-msg.mjs", a, { cwd: repo });
  const ok = C("--subject", "Add the export endpoint", "--files", "src/export.js");
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.json.ticket, undefined);
  assert.equal(ok.json.branch, undefined);
  assert.equal(ok.json.command, 'git add -- src/export.js && git commit -m "Add the export endpoint" -m "AI Assisted"');
  assert.equal(ok.json.message, "Add the export endpoint\n\nAI Assisted");
  assert.equal(C("--subject", "x".repeat(101)).code, 4);
  assert.equal(C("--subject", 'say "hi"').code, 4);
  assert.equal(C("--subject", "costs $5").code, 4);
  assert.equal(C().code, 2);
  assert.match(C("--subject", "Fix it", "--files", "src/a.ts", "--files", "my file.md").json.command, /^git add -- src\/a\.ts 'my file\.md' && git commit/);
  const fix = 'git commit -m "Fix it" -m "AI Assisted"';
  assert.equal(C("--subject", "Fix it").json.commit, fix, "ticket branch");
  g("checkout", "-q", "-b", "main");
  const onMain = C("--subject", "Fix it");
  assert.equal(onMain.json.commit, fix, "main");
  assert.equal(onMain.json.message, "Fix it\n\nAI Assisted");
  assert.equal(onMain.json.ticket, undefined);
  assert.equal(onMain.json.branch, undefined);
  const flag = C("--subject", "Fix it", "--ticket", "ABC-1");
  assert.equal(flag.code, 2, "--ticket is an unknown flag");
  assert.equal(flag.json.error, "unknown-flag");
  const notRepo = runScript("plan2code-review", "commit-msg.mjs", ["--subject", "x"], { cwd: tmp("norepo") });
  assert.equal(notRepo.code, 0, "no repository needed");
  assert.equal(notRepo.json.commit, 'git commit -m "x" -m "AI Assisted"');
});

/* ============================================================ agent-files.mjs */

test("agent-files: detect, apply only what was chosen, rules folders, idempotent", () => {
  const root = tmp("agentfiles");
  write(root, "AGENTS.md", "# AGENTS.md\n");
  write(root, "CLAUDE.md", Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n") + "\n");
  write(root, "GEMINI.md", "# Gemini\nshort\n");
  write(root, ".github/copilot-instructions.md", "copilot\n");
  write(root, ".cursor/rules/a.md", "a\n");
  write(root, ".cursor/rules/b.md", "b\n");
  const A = (...a) => runScript("plan2code-init", "agent-files.mjs", [...a, "--root", root]);
  const d = A("detect");
  assert.equal(d.code, 0);
  assert.deepEqual(d.json.found.map((f) => f.id), ["CLAUDE.md", "GEMINI.md", ".github/copilot-instructions.md", ".cursor/rules"]);
  assert.equal(d.json.found[0].lines, 12);
  assert.equal(d.json.found[0].custom, true);
  assert.equal(d.json.found[1].custom, false);
  assert.match(d.json.warnings[0], /CLAUDE\.md has custom content/);
  const dry = A("apply", "CLAUDE.md", "--dry-run");
  assert.equal(dry.code, 0);
  assert.match(read(root, "CLAUDE.md"), /^line 0/, "dry-run writes nothing");
  assert.equal(A("apply", "CLAUDE.md", ".cursor/rules/", ".github/copilot-instructions.md").code, 0);
  assert.match(read(root, "CLAUDE.md"), /CRITICAL — MANDATORY FIRST STEP: You MUST read \[AGENTS\.md\]\(\.\/AGENTS\.md\)/);
  assert.match(read(root, ".github/copilot-instructions.md"), /^# Copilot Instructions\n\nSee \[AGENTS\.md\]\(\.\.\/AGENTS\.md\)/);
  for (const f of ["CLAUDE.md", ".github/copilot-instructions.md"]) {
    assert.match(read(root, f), /for complete project documentation including:\n- Development commands and setup\n[\s\S]*- Keeping this file current \/ Failure log\n- Section details in \.agents-docs\//, `${f} uses the bullet-list pointer`);
  }
  assert.deepEqual(fs.readdirSync(path.join(root, ".cursor/rules")), ["reference.md"]);
  assert.match(read(root, ".cursor/rules/reference.md"), /\]\(\.\.\/\.\.\/AGENTS\.md\)/);
  assert.match(read(root, "GEMINI.md"), /^# Gemini/, "unchosen files are untouched");
  const again = A("apply", "CLAUDE.md");
  assert.deepEqual(again.json.actions, [{ action: "unchanged", path: "CLAUDE.md" }]);
  assert.equal(A("detect").json.found.find((f) => f.id === "CLAUDE.md").alreadyPointer, true);
  fs.writeFileSync(path.join(root, "CLAUDE.md"), read(root, "CLAUDE.md").replace(/\n/g, "\r\n"));
  assert.equal(A("detect").json.found.find((f) => f.id === "CLAUDE.md").alreadyPointer, true, "a CRLF copy of the pointer still counts");
  assert.equal(A("apply", "GEMINI.md", "nope.md").code, 3);
  fs.rmSync(path.join(root, "AGENTS.md"));
  assert.equal(A("apply", "--all").code, 3);
  const empty = runScript("plan2code-init", "agent-files.mjs", ["detect", "--root", tmp("none")]);
  assert.deepEqual(empty.json.found, []);
  assert.match(empty.json.note, /skip this step silently/);
});

/* ============================================================== agents-md.mjs */

test("agents-md: Init's first run warns once that a gitignored specs--completed/ is not backed up", () => {
  const root = tmp("notices");
  const I = () => runScript("plan2code-init", "agents-md.mjs", ["inspect", "--root", root]).json;
  assert.deepEqual(I().notices, [], "no .gitignore, nothing to say");
  for (const line of ["specs--completed/", "/specs--completed", "specs*"]) {
    write(root, ".gitignore", `node_modules\nspecs/\n${line}\n`);
    assert.deepEqual(I().notices.map((n) => n.code), ["specs-not-backed-up"], line);
  }
  assert.match(I().notices[0].message, /not backed up/);
  write(root, ".gitignore", "node_modules\nspecs/\n");
  assert.deepEqual(I().notices, [], "only specs/ ignored: archives are committed");
  write(root, ".gitignore", "specs--completed/\n");
  write(root, "AGENTS.md", "# AGENTS.md\n\n## Project Overview\n\nA thing.\n");
  assert.equal(I().notices, undefined, "once AGENTS.md exists (Init Update), it is not said again");
});

test("agents-md: structure, budget, orphans, broken links, inline rules", () => {
  const root = tmp("agentsmd");
  write(root, "AGENTS.md", [
    "# AGENTS.md", "", "## Project Overview", "", "Thing.", "",
    "## Architecture", "", "Summary.", "", "Details: [Architecture](./.agents-docs/AGENTS-architecture.md)", "",
    "## Testing", "", "Details: [Testing](./.agents-docs/AGENTS-testing.md)", "",
    "## Failure log", "", "Details: [Git](./.agents-docs/AGENTS-git.md)", "",
    "```", "## not a heading inside a fence", "```", "",
  ].join("\n"));
  write(root, ".agents-docs/AGENTS-architecture.md", "# Architecture\n> Part of [AGENTS.md](../AGENTS.md) — project guidance for AI coding agents.\n");
  write(root, ".agents-docs/AGENTS-git.md", "# Git\nno breadcrumb\n");
  write(root, ".agents-docs/AGENTS-orphan.md", "# Orphan\n> Part of [AGENTS.md](../AGENTS.md) — project guidance for AI coding agents.\n");
  const r = runScript("plan2code-init-update", "agents-md.mjs", ["inspect", "--root", root]);
  assert.equal(r.code, 0, r.stderr);
  const j = r.json;
  assert.equal(j.structure, "progressive");
  assert.equal(j.budget, `${j.lines}/500`);
  assert.deepEqual(j.sections.map((s) => s.name), ["Project Overview", "Architecture", "Testing", "Failure log"]);
  assert.deepEqual(j.brokenLinks, [".agents-docs/AGENTS-testing.md"]);
  assert.deepEqual(j.orphans, [".agents-docs/AGENTS-orphan.md"]);
  assert.ok(j.problems.some((p) => /Failure log must stay inline/.test(p)));
  assert.ok(j.problems.some((p) => /AGENTS-git\.md lacks the/.test(p)));
  const missing = runScript("plan2code-init", "agents-md.mjs", ["inspect", "--root", tmp("noagents")]);
  assert.equal(missing.json.exists, false);
  const fn = runScript("plan2code-init", "agents-md.mjs", ["filename", "Development Commands"]);
  assert.equal(fn.json.file, ".agents-docs/AGENTS-development-commands.md");
  assert.equal(fn.json.link, "Details: [Development Commands](./.agents-docs/AGENTS-development-commands.md)");
});

test("agents-md: the personal file alone does not make a single-file AGENTS.md progressive", () => {
  const root = tmp("personal-only");
  write(root, "AGENTS.md", "# AGENTS.md\n\n## Code Style\n\nThing.\n");
  write(root, ".agents-docs/AGENTS-personal.md", "# Personal notes\n");
  const structure = () => runScript("plan2code-init-update", "agents-md.mjs", ["inspect", "--root", root]).json.structure;
  assert.equal(structure(), "single-file");
  write(root, ".agents-docs/AGENTS-testing.md", "# Testing\n");
  assert.equal(structure(), "progressive");
  const orphans = () => runScript("plan2code-init-update", "agents-md.mjs", ["inspect", "--root", root]).json.orphans;
  assert.ok(orphans().includes(".agents-docs/AGENTS-personal.md"), "a file git would see is like any other");
  write(root, ".gitignore", ".agents-docs/AGENTS-personal.md\n");
  assert.deepEqual(orphans(), [".agents-docs/AGENTS-testing.md"]);
});

test("agents-md: inline triple backticks hide no section, and a repeated hard line is listed once", () => {
  const root = tmp("fences");
  write(root, "AGENTS.md", "# AGENTS.md\n\n## A\n\n```npm test``` runs it.\n\n## B\n\n- Never do x.\n- Never do x.\n");
  const run = (cmd) => runScript("plan2code-init-update", "agents-md.mjs", [cmd, "--root", root]).json;
  assert.deepEqual(run("inspect").sections.map((s) => s.name), ["A", "B"]);
  assert.deepEqual(run("hard-lines").lines.map((l) => [l.line, l.also]), [[9, [10]]]);
});

test("agents-md: a missing personal file is a broken link only when it is not gitignored", () => {
  const personal = ".agents-docs/AGENTS-personal.md";
  const agents = `# AGENTS.md\n\n## Code Style\n\n[Personal](./${personal}) (read it if it exists).\n`;
  const broken = (root) => runScript("plan2code-init-update", "agents-md.mjs", ["inspect", "--root", root]).json.brokenLinks;
  const repo = tmp("personal");
  gitInit(repo);
  write(repo, "AGENTS.md", agents);
  assert.deepEqual(broken(repo), [personal], "not gitignored");
  write(repo, ".gitignore", ".agents-docs/*personal*\n");
  assert.deepEqual(broken(repo), [], "gitignored, by a pattern only git can read");
  assert.deepEqual(runScript("plan2code-init-update", "agents-md.mjs", ["inspect", "--root", repo]).json.problems, []);
  write(repo, "AGENTS.md", `${agents}[Testing](./.agents-docs/AGENTS-testing.md)\n`);
  write(repo, ".gitignore", ".agents-docs/\n");
  assert.deepEqual(broken(repo), [".agents-docs/AGENTS-testing.md"], "only the personal file is excused");

  const plain = tmp("personal-nogit");
  write(plain, "AGENTS.md", agents);
  assert.deepEqual(broken(plain), [personal], "no git, no .gitignore");
  write(plain, ".gitignore", `node_modules\r\n${personal}\r\n`);
  assert.deepEqual(broken(plain), [], "no git, the exact line");
});

test("agents-md hard-lines: hard words by file and section, fences and headings skipped, stable ids", () => {
  const root = tmp("hardlines");
  write(root, "AGENTS.md", [
    "# AGENTS.md", "Always read this first.", "", "## Never a heading", "",
    "- never push to main.", "Cleanup never offers it, and you must not mind.", "Run it. do not skip it.",
    "You MUST NEVER do that.", "CRITICAL: back up.", "PLEASE READ THIS first.", "The API and URL, a must-have.",
    "Set `NEVER DO THIS` and `Always`.", "",
    "````md", "```", "Never inside a fence.", "````", "",
    "| Must | Note |", "|------|------|", "| x | don't |", "", "```npm test``` runs it.", "Never two.", "",
  ].join("\n"));
  write(root, ".agents-docs/AGENTS-git.md", "# Git\n\n## Commits\n\n### Always a heading\n\nIMPORTANT: Don't amend.\n");
  const run = () => runScript("plan2code-init-update", "agents-md.mjs", ["hard-lines", "--root", root]);
  const first = run();
  assert.equal(first.code, 0, first.stderr);
  const lines = first.json.lines;
  assert.deepEqual(lines.map((l) => [l.line, l.words]), [
    [2, ["Always"]],
    [6, ["never"]],
    [8, ["do not"]],
    [9, ["MUST", "NEVER"]],
    [10, ["CRITICAL"]],
    [11, ["PLEASE READ THIS"]],
    [22, ["don't"]],
    [25, ["Never"]],
    [7, ["IMPORTANT", "Don't"]],
  ]);
  assert.equal(lines[0].section, null);
  assert.equal(lines[1].section, "Never a heading");
  assert.deepEqual({ ...lines.at(-1), id: "" }, { id: "", file: ".agents-docs/AGENTS-git.md", section: "Commits", line: 7, text: "IMPORTANT: Don't amend.", words: ["IMPORTANT", "Don't"] });
  assert.equal(new Set(lines.map((l) => l.id)).size, lines.length);
  assert.deepEqual(run().json, first.json, "an unchanged run");
  write(root, "AGENTS.md", `New first line.\n${read(root, "AGENTS.md")}`);
  const moved = run().json.lines;
  assert.deepEqual(moved.map((l) => l.id), lines.map((l) => l.id), "an edit above keeps the ids");
  assert.equal(moved[0].line, lines[0].line + 1);
});

/* ============================================================ review-scope.mjs */

test("review-scope: base detection, committed + staged + untracked, doc share", () => {
  const repo = tmp("scope");
  const g = gitInit(repo, "main");
  write(repo, "src/a.js", "1\n2\n");
  g("add", "-A");
  g("commit", "-q", "-m", "init");
  g("checkout", "-q", "-b", "feature/X-1-thing");
  write(repo, "src/a.js", "1\n2\n3\n");
  write(repo, "README.md", "# r\n");
  g("add", "-A");
  g("commit", "-q", "-m", "work");
  write(repo, "docs/new.md", "a\nb\n");
  write(repo, "src/b.js", "x\n");
  g("add", "src/b.js");
  const r = runScript("plan2code-review", "review-scope.mjs", [], { cwd: repo });
  assert.equal(r.code, 0, r.stderr);
  const j = r.json;
  assert.equal(j.base, "main");
  assert.equal(j.branch, "feature/X-1-thing");
  assert.deepEqual(j.files.map((f) => [f.path, f.status.join("+")]), [["docs/new.md", "untracked"], ["README.md", "committed"], ["src/a.js", "committed"], ["src/b.js", "staged"]]);
  assert.deepEqual(j.counts, { files: 4, lines: 5, added: 5, deleted: 0, docs: 2, code: 2 });
  assert.equal(j.mix, "mixed");
  assert.equal(j.commits.length, 1);
  assert.equal(j.empty, false);
  assert.equal(runScript("plan2code-review", "review-scope.mjs", ["--base", "nope"], { cwd: repo }).code, 3);
  assert.equal(runScript("plan2code-review", "review-scope.mjs", [], { cwd: tmp("plain") }).code, 3);
});

/* ================================================= verification regressions */

test("specs: duplicate phase files and checklist rows are reported, and mark will not guess", () => {
  const root = specFixture();
  write(root, "specs/lunch-vote/phase-1-old.md", "# Old\n");
  write(root, "specs/lunch-vote/overview.md", OVERVIEW.replace("- [/] [Phase 2: API](./phase-2.md) _(2 tasks)_", "- [/] [Phase 2: API](./phase-2.md) _(2 tasks)_\n- [ ] Phase 2 again"));
  const j = runScript("plan2code-3-implement", "specs.mjs", ["status", "lunch-vote", "--root", root]).json;
  assert.equal(j.phases[0].file, "phase-1.md", "the exact phase-N.md wins over phase-1-old.md");
  assert.ok(j.checks.some((c) => c.code === "duplicate-phase-file" && /phase-1-old\.md/.test(c.message)));
  assert.ok(j.checks.some((c) => c.code === "duplicate-checklist-row" && /Phase 2/.test(c.message)));
  const m = runScript("plan2code-3-implement", "specs.mjs", ["mark", "lunch-vote", "--phase", "2", "--to", "done", "--root", root]);
  assert.equal(m.code, 5);
  assert.equal(m.json.error, "duplicate-row");
});

test("specs: group ranges expand, chains are not parallel, [?] phases count as done, a blocked phase is skipped aloud", () => {
  const root = specFixture();
  const groups = (cells) => OVERVIEW.replace("| A | 3, 4 | Separate files |", cells);
  write(root, "specs/lunch-vote/overview.md", groups("| A | 2-4 | Separate files |"));
  assert.deepEqual(runScript("plan2code-3-implement", "specs.mjs", ["status", "lunch-vote", "--root", root]).json.parallelGroups[0].phases, [2, 3, 4]);
  write(root, "specs/lunch-vote/overview.md", groups("| A | 3 → 4 | 4 needs 3 |"));
  assert.deepEqual(runScript("plan2code-3-implement", "specs.mjs", ["status", "lunch-vote", "--root", root]).json.parallelGroups, []);
  write(root, "specs/lunch-vote/overview.md", OVERVIEW.replace("- [/] [Phase 2", "- [?] [Phase 2").replace("- [ ] **Phase 3", "- [?] **Phase 3").replace("- [ ] [Phase 4", "- [?] [Phase 4"));
  const done = runScript("plan2code-3-implement", "specs.mjs", ["status", "lunch-vote", "--root", root]).json;
  assert.equal(done.next.action, "checkoff", "[?] phases count as done; their open tasks still need checking off");
  assert.deepEqual(done.pending, []);
  write(root, "specs/lunch-vote/overview.md", OVERVIEW.replace("- [/] [Phase 2", "- [!] [Phase 2"));
  const skip = runScript("plan2code-3-implement", "specs.mjs", ["status", "lunch-vote", "--root", root]).json.next;
  assert.equal(skip.action, "choose");
  assert.deepEqual(skip.skipped.map((p) => p.number), [2]);
  assert.match(skip.warning, /skipping Phase 2 \[blocked\]/);
});

test("specs: blocked tasks may stand at approval; a re-opened phase is normal; done warns on unfinished work", () => {
  const root = specFixture();
  write(root, "specs/lunch-vote/phase-1.md", phase(1, "Complete", [["x", "1.1"], ["!", "1.2"]]));
  let j = runScript("plan2code-1b-revise-plan", "specs.mjs", ["status", "lunch-vote", "--root", root]).json;
  assert.ok(!j.checks.some((c) => c.code === "checked-with-open-tasks"), JSON.stringify(j.checks));
  assert.ok(j.checks.some((c) => c.code === "approved-with-blocked"));
  write(root, "specs/lunch-vote/phase-1.md", phase(1, "Complete", [["x", "1.1"], ["x", "1.2"], [" ", "1.3"]]));
  const reopen = runScript("plan2code-1b-revise-plan", "specs.mjs", ["mark", "lunch-vote", "--phase", "1", "--to", "open", "--root", root]);
  assert.deepEqual(reopen.json.changes.map((c) => c.to), ["[ ]", "In Progress"]);
  j = runScript("plan2code-1b-revise-plan", "specs.mjs", ["status", "lunch-vote", "--root", root]).json;
  assert.ok(j.checks.some((c) => c.code === "partly-done-unchecked" && c.level === "info"));
  const done = runScript("plan2code-3-implement", "specs.mjs", ["mark", "lunch-vote", "--phase", "2", "--to", "done", "--root", root]);
  assert.deepEqual(done.json.unfinished, ["2.2"]);
  assert.match(done.json.warning, /unfinished/);
});

test("specs: --set cannot override computed fields; empty overview exists; uncounted task lines are flagged", () => {
  const root = specFixture();
  assert.equal(runScript("plan2code-2-document", "specs.mjs", ["metrics", "lunch-vote", "--step", "document", "--set", "verification_items_added=1", "--set", "total_tasks=99", "--root", root]).code, 2);
  write(root, "specs/lunch-vote/phase-2.md", read(root, "specs/lunch-vote/phase-2.md") + "- [ ] **Task 2.4A:** odd\n1. [ ] **Task 2.5:** numbered\n");
  const j = runScript("plan2code-3-implement", "specs.mjs", ["status", "lunch-vote", "--root", root]).json;
  // Task 2.4A is flagged; a numbered task line is counted like any other (spec-files.mjs).
  assert.equal(j.checks.filter((c) => c.code === "uncounted-task").length, 1);
  assert.ok(j.phases.find((p) => p.number === 2).openTasks.includes("2.5"));
  write(root, "specs/lunch-vote/overview.md", "");
  const e = runScript("plan2code-3-implement", "specs.mjs", ["status", "lunch-vote", "--root", root]).json;
  assert.equal(e.overview, "overview.md");
  assert.ok(e.checks.some((c) => c.code === "no-checklist"));
  assert.ok(!e.checks.some((c) => c.code === "no-overview"));
});

// A spec with nothing for check to find: a checklist row per phase file,
// sequential task numbers, a Test-first sub-bullet and plain-bullet criteria.
function cleanSpec(root) {
  write(root, "specs/clean/overview.md", "# Clean\n\n## Phase Checklist\n\n- [ ] [Phase 1: Data model](./phase-1.md)\n- [ ] [Phase 2: API](./phase-2.md)\n");
  write(root, "specs/clean/phase-1.md", phase(1, "Not Started", [[" ", "1.1"], [" ", "1.2"]]).replace("**Task 1.1:** Do 1.1\n", "**Task 1.1:** Do 1.1\n  - Test: through `POST /votes`\n"));
  write(root, "specs/clean/phase-2.md", phase(2, "Not Started", [[" ", "2.1"]]));
  return root;
}

test("specs check: a well-formed spec passes", () => {
  const root = cleanSpec(specFixture());
  assert.match(read(root, "specs/clean/phase-1.md"), /\n  - Test: through/);
  const r = runScript("plan2code-2-document", "specs.mjs", ["check", "clean", "--root", root]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.errors, 0);
  assert.deepEqual(r.json.checked, ["specs/clean/overview.md", "specs/clean/phase-1.md", "specs/clean/phase-2.md"]);
  assert.deepEqual(r.json.problems, []);
});

test("specs check: an Interruptions test line under a task and a Later slices section pass under format 2", () => {
  const root = cleanSpec(specFixture());
  const testLine = '  - Test: A limit or timeout at while a vote is open: waits, sees "Paused: usage limit"';
  write(root, "specs/clean/phase-2.md", read(root, "specs/clean/phase-2.md").replace("**Task 2.1:** Do 2.1\n", `**Task 2.1:** Do 2.1\n${testLine}\n`));
  write(root, "specs/clean/overview.md", read(root, "specs/clean/overview.md") + "\n## Success Criteria\n\n- Votes count\n\n## Later slices\n\n- FR-12 to FR-31: results by email\n- NFR-4: a thousand voters\n\n<!-- plan2code-format: 2 -->\n");
  assert.ok(read(root, "specs/clean/phase-2.md").includes(testLine));
  const r = runScript("plan2code-2-document", "specs.mjs", ["check", "clean", "--root", root]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.format, 2);
  assert.deepEqual(r.json.problems, []);
  const two = runScript("plan2code-3-implement", "specs.mjs", ["status", "clean", "--root", root]).json.phases.find((p) => p.number === 2);
  assert.equal(two.tasks.total, 1, "the Test line adds no task");
});

test("specs check: the format rules warn on an unmarked spec and fail one carrying the format marker", () => {
  const root = cleanSpec(specFixture());
  write(
    root,
    "specs/clean/phase-1.md",
    phase(1, "x", [["x", "1.1"], ["!", "1.2"], ["!", "1.3"], [" ", "1.4"], [" ", "1.5"]])
      .replace("**Status:** x\n", "")
      .replace("**Task 1.3:** Do 1.3", "**Task 1.3:** Do 1.3\n  > BLOCKED: needs admin. User action: grant it.")
      .replace("**Task 1.4:** Do 1.4", "**Task 1.4:** Change `src/app.js:42` to retry")
      .replace("**Task 1.5:** Do 1.5", "**Task 1.5:** Change `src/app.js:~42` (approximate) to retry")
      .replace("## Acceptance Criteria", "## Notes\n\n- [ ] Ask about colors\n\n## Acceptance Criteria")
  );
  const C = () => runScript("plan2code-2-document", "specs.mjs", ["check", "clean", "--root", root]);
  const codes = (r) => r.json.problems.filter((p) => p.file === "specs/clean/phase-1.md").map((p) => [p.level, p.code]);
  const old = C();
  assert.equal(old.code, 0, old.stdout);
  assert.equal(old.json.format, null);
  assert.deepEqual(codes(old), [["warn", "no-status"], ["warn", "notes-checkbox"], ["warn", "bare-blocked"], ["warn", "line-reference"]], "an unmarked spec only warns; the reasoned blocker and the ~ reference pass");
  write(root, "specs/clean/overview.md", read(root, "specs/clean/overview.md") + "\n<!-- plan2code-format: 2 -->\n");
  const marked = C();
  assert.equal(marked.code, 4, marked.stdout);
  assert.equal(marked.json.format, 2);
  assert.deepEqual(codes(marked), [["error", "no-status"], ["error", "notes-checkbox"], ["error", "bare-blocked"], ["error", "line-reference"]]);
  assert.match(marked.json.problems.find((p) => p.code === "bare-blocked").message, /Task 1\.2/);
  assert.match(marked.json.problems.find((p) => p.code === "line-reference").message, /Task 1\.4/);
  // The clean phase file passes the same rules under the marker.
  assert.ok(!marked.json.problems.some((p) => p.file === "specs/clean/phase-2.md"));
});

test("specs check: a bad task line, a checklist row with no phase file, a loop token and a bare metric word each fail", () => {
  const root = cleanSpec(specFixture());
  write(root, "specs/clean/overview.md", read(root, "specs/clean/overview.md") + "- [ ] [Phase 3: Docs](./phase-3.md)\n");
  write(root, "specs/clean/phase-1.md", read(root, "specs/clean/phase-1.md").replace("- [ ] **Task 1.2:** Do 1.2", "- [ ] Task 1.2 without the bold"));
  write(root, "specs/clean/phase-2.md", read(root, "specs/clean/phase-2.md") + "\n## Notes\n\nPrint TASK_COMPLETE when done. Risk: 3 of 5.\n");
  const r = runScript("plan2code-2-document", "specs.mjs", ["check", "clean", "--root", root]);
  assert.equal(r.code, 4, r.stdout);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.error, "check-failed");
  assert.match(r.json.next, /rerun check/);
  assert.match(r.stderr, /^error: check found \d+ errors?\.\nnext: /);
  const errs = r.json.problems.filter((p) => p.level === "error");
  assert.equal(r.json.errors, errs.length);
  const by = (code) => errs.filter((p) => p.code === code);
  assert.deepEqual(by("bad-task-line").map((p) => p.file), ["specs/clean/phase-1.md"]);
  assert.deepEqual(by("missing-phase-file").map((p) => p.file), ["specs/clean/overview.md"]);
  assert.deepEqual(by("loop-token").map((p) => p.file), ["specs/clean/phase-2.md"]);
  assert.deepEqual(by("metric-word").map((p) => p.file), ["specs/clean/phase-2.md"]);
  for (const p of r.json.problems) assert.deepEqual(Object.keys(p), ["level", "file", "code", "message"]);
  assert.equal(runScript("plan2code-2-document", "specs.mjs", ["check", "nope", "--root", root]).code, 3);
  // A status problem names the phase file by its real name, not phase-N.md.
  fs.renameSync(path.join(root, "specs/clean/phase-2.md"), path.join(root, "specs/clean/phase-2-api.md"));
  write(root, "specs/clean/phase-2-api.md", phase(2, "Not Started", [[" ", "2.2"]]));
  const named = runScript("plan2code-2-document", "specs.mjs", ["check", "clean", "--root", root]).json;
  assert.deepEqual(named.problems.filter((p) => p.code === "task-numbering").map((p) => p.file), ["specs/clean/phase-2-api.md"]);
});

// A draft in the shape Plan's Phase 7 writes, with every heading Document reads.
const COMPLETE_DRAFT = `# Lunch vote - Implementation Plan

**Created:** 2026-08-01
**Status:** Complete
**Confidence:** 92% (Requirements-clarity 24/25 · Feasibility-technical 23/25 · Integration-points 23/25 · Risk-assessment 22/25)

## 1. Executive Summary

A lunch vote.

## 2. Requirements

### 2.1 Functional Requirements

- [ ] FR-1: People vote

### 2.4 Testing Strategy

| Type | Phase Testing | Coverage |
|------|---------------|----------|

## 3. Tech Stack

Node.

## 4. Architecture

One server.

## 5. Implementation Phases

### Phase 1: Votes

Build the vote (FR-1).

## 6. Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |

## 7. Success Criteria

- [ ] Votes count

## 9. Assumptions

- People eat lunch

## Planning Metrics
<!-- METRICS_JSON {"confidence": 92, "confidence_breakdown": {"requirements": 24, "risk": 22}} -->
`;

test("specs check-draft: a complete draft passes", () => {
  const root = specFixture();
  write(root, "specs/lunch-vote/PLAN-DRAFT-20260801.md", COMPLETE_DRAFT);
  for (const arg of ["lunch-vote", "specs/lunch-vote/PLAN-DRAFT-20260801.md"]) {
    const r = runScript("plan2code-1-plan", "specs.mjs", ["check-draft", arg, "--root", root]);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.json.errors, 0);
    assert.equal(r.json.warnings, 0);
    assert.equal(r.json.status, "Complete");
    assert.deepEqual(r.json.checked, ["specs/lunch-vote/PLAN-DRAFT-20260801.md"]);
  }
  // A newer -prev copy is archived, never the one checked.
  write(root, "specs/lunch-vote/PLAN-DRAFT-20260802-prev.md", "# old\n");
  assert.equal(runScript("plan2code-1-plan", "specs.mjs", ["check-draft", "lunch-vote", "--root", root]).code, 0);
  // Untraced requirements only warn.
  write(root, "specs/lunch-vote/PLAN-DRAFT-20260801.md", COMPLETE_DRAFT.replace("Build the vote (FR-1).", "Build the vote."));
  const w = runScript("plan2code-1-plan", "specs.mjs", ["check-draft", "lunch-vote", "--root", root]);
  assert.equal(w.code, 0, w.stdout);
  assert.deepEqual(w.json.problems.map((p) => [p.level, p.code]), [["warn", "untraced-requirements"]]);
});

test("specs check-draft: a missing section, a bad status, no metrics, a loop token each fail", () => {
  const root = specFixture();
  const check = (text) => {
    write(root, "specs/lunch-vote/PLAN-DRAFT-20260801.md", text);
    const r = runScript("plan2code-1-plan", "specs.mjs", ["check-draft", "lunch-vote", "--root", root]);
    assert.equal(r.code, 4, r.stdout);
    assert.equal(r.json.error, "check-draft-failed");
    return r.json.problems.filter((p) => p.level === "error").map((p) => p.code);
  };
  const noTech = check(COMPLETE_DRAFT.replace("## 3. Tech Stack", "## 3. Tools"));
  assert.deepEqual(noTech, ["missing-section"]);
  assert.deepEqual(check(COMPLETE_DRAFT.replace("**Status:** Complete", "**Status:** Finished")), ["bad-status"]);
  assert.deepEqual(check(COMPLETE_DRAFT.replace("**Status:** Complete\n", "")), ["bad-status"]);
  assert.deepEqual(check(COMPLETE_DRAFT.replace(/## Planning Metrics\n<!--.*-->\n/, "")), ["no-metrics"]);
  assert.deepEqual(check(COMPLETE_DRAFT.replace('{"confidence": 92,', '{"confidence": 92')), ["no-metrics"]);
  assert.deepEqual(check(COMPLETE_DRAFT.replace("METRICS_JSON {", "METRICS_JSON{")), ["no-metrics"], "the collector needs whitespace after METRICS_JSON");
  assert.deepEqual(check(COMPLETE_DRAFT.replace("### Phase 1: Votes", "Phase 1, votes")), ["no-phases"]);
  assert.deepEqual(check(COMPLETE_DRAFT.replace("Node.", "Node. Then say PHASE_COMPLETE.")), ["loop-token"]);
  assert.deepEqual(check(COMPLETE_DRAFT.replace("One server.", "One server. Integration: 4 services.")), ["metric-word"]);
  const missing = runScript("plan2code-1-plan", "specs.mjs", ["check-draft", "specs/lunch-vote/PLAN-DRAFT-nope.md", "--root", root]);
  assert.equal(missing.code, 3);
  assert.equal(runScript("plan2code-1-plan", "specs.mjs", ["check-draft", "idea-only", "--root", root]).json.error, "no-draft");
});

const INTERRUPTIONS = (rows, header = "| What interrupts | At which step | Then | What the person sees | Sure? |") =>
  `### 2.5 Interruptions\n\n${header}\n| --- | --- | --- | --- | --- |\n${rows.join("\n")}\n\n`;
const withInterruptions = (draft, rows, header) => draft.replace("## 3. Tech Stack", `${INTERRUPTIONS(rows, header)}## 3. Tech Stack`);
const ROW_YES = "| A limit or timeout | while a vote is open | waits | \"Paused: usage limit\" | yes |";
const ROW_YOU = "| Crash | after the vote is saved | carries on: the vote is read again | \"Picked the vote up again\" | you |";
const ROW_ASK = "| Stop | while counting | ends | \"Stopped\" | ask |";

test("specs check-draft: a present 2.5 Interruptions is shape-checked, an absent one passes", () => {
  const root = specFixture();
  const run = (text) => {
    write(root, "specs/lunch-vote/PLAN-DRAFT-20260801.md", text);
    return runScript("plan2code-1-plan", "specs.mjs", ["check-draft", "lunch-vote", "--root", root]);
  };
  assert.equal(run(COMPLETE_DRAFT).code, 0, "no 2.5 passes");
  const good = run(withInterruptions(COMPLETE_DRAFT, [ROW_YES, ROW_YOU]));
  assert.equal(good.code, 0, good.stdout);
  assert.deepEqual(good.json.problems, []);
  const errors = (r) => r.json.problems.filter((p) => p.level === "error");
  const ask = run(withInterruptions(COMPLETE_DRAFT, [ROW_YES, ROW_ASK]));
  assert.equal(ask.code, 4, ask.stdout);
  assert.deepEqual(errors(ask).map((p) => p.code), ["interruptions-ask"]);
  assert.match(errors(ask)[0].message, /row 2 still says ask/);
  const stops = run(withInterruptions(COMPLETE_DRAFT, [ROW_YES.replace("| waits |", "| stops |")]));
  assert.equal(stops.code, 4);
  assert.deepEqual(errors(stops).map((p) => p.code), ["interruptions-then"]);
  assert.match(errors(stops)[0].message, /row 1/);
  const columns = run(withInterruptions(COMPLETE_DRAFT, [ROW_YES], "| What interrupts | At which step | Then | Sure? |"));
  assert.equal(columns.code, 4);
  assert.ok(errors(columns).some((p) => p.code === "interruptions-columns"), columns.stdout);
  const sure = run(withInterruptions(COMPLETE_DRAFT, [ROW_YES.replace("| yes |", "| maybe |")]));
  assert.deepEqual(errors(sure).map((p) => p.code), ["interruptions-sure"]);
  const empty = run(COMPLETE_DRAFT.replace("## 3. Tech Stack", "### 2.5 Interruptions\n\nNone yet.\n\n## 3. Tech Stack"));
  assert.deepEqual(errors(empty).map((p) => p.code), ["interruptions-empty"]);
  const noRows = run(withInterruptions(COMPLETE_DRAFT, []));
  assert.deepEqual(errors(noRows).map((p) => p.code), ["interruptions-empty"], "a header with no rows is empty too");
  const piped = run(withInterruptions(COMPLETE_DRAFT, [ROW_YES.replace("Paused: usage limit", "Paused \\| usage limit")]));
  assert.equal(piped.code, 0, `an escaped pipe stays inside its cell: ${piped.stdout}`);
  const bare = run(withInterruptions(COMPLETE_DRAFT, [ROW_YES, ROW_ASK.replace(/^\| /, "")]));
  assert.deepEqual(errors(bare).map((p) => p.code), ["interruptions-ask"], "a row with no leading pipe is still checked");
  const short = run(withInterruptions(COMPLETE_DRAFT, [ROW_YES]).replace("| --- | --- | --- | --- | --- |", "| - | :- | - | -: | - |"));
  assert.equal(short.code, 0, `a short separator row is no data row: ${short.stdout}`);
  const prose = run(withInterruptions(COMPLETE_DRAFT, [ROW_YES]).replace("### 2.5 Interruptions\n\n", "### 2.5 Interruptions\n\nThen is carries on | waits | ends, and Sure? is yes | you.\n\n").replace("## 3. Tech Stack", "A row reads a | b when it has two cells.\n\n## 3. Tech Stack"));
  assert.equal(prose.code, 0, `prose with pipes around the table is not the table: ${prose.stdout}`);
  const under = run(withInterruptions(COMPLETE_DRAFT, [ROW_YES]).replace(` | yes |\n\n`, ` | yes |\nNothing else can interrupt a vote.\n\n`));
  assert.equal(under.code, 0, `a sentence right under the table is no row: ${under.stdout}`);
  // A draft saved at the Large checkpoint may still hold ask rows.
  const checkpoint = "# Lunch vote\n\n**Status:** Phase 3 Complete - Resume at Phase 4\n\n## 2. Requirements\n\n" + INTERRUPTIONS([ROW_YES, ROW_ASK]);
  const saved = run(checkpoint);
  assert.equal(saved.code, 0, saved.stdout);
  assert.deepEqual(saved.json.problems, []);
});

test("specs check-draft: a pathfinder draft at Resume at Phase 4 is checked lightly", () => {
  const root = specFixture();
  const draft = "# Idea - Implementation Plan\n\n*Written by /plan2code-0-pathfinder.*\n\n**Status:** Phase 3 Complete - Resume at Phase 4\n\n## 1. Executive Summary\n\nTBD\n";
  write(root, "specs/idea-only/PLAN-DRAFT-20260801.md", draft);
  const r = runScript("plan2code-1-plan", "specs.mjs", ["check-draft", "idea-only", "--root", root]);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.json.problems, [], "no section, phase or metrics checks before Plan's Phase 4");
  // Status, loop tokens and every metric pattern still apply, confidence included.
  write(root, "specs/idea-only/PLAN-DRAFT-20260801.md", draft + "\n**Confidence:** 80%\n\nSay WORK_COMPLETE.\n");
  const bad = runScript("plan2code-1-plan", "specs.mjs", ["check-draft", "idea-only", "--root", root]);
  assert.equal(bad.code, 4);
  assert.deepEqual(bad.json.problems.map((p) => p.code).sort(), ["loop-token", "metric-word"]);
});

test("specs check-draft: a Test escalation draft passes like a Quick Task one", () => {
  const root = specFixture();
  for (const from of ["Quick Task", "Test"]) {
    write(root, "specs/idea-only/PLAN-DRAFT-20260801.md", `# PLAN-DRAFT: Tests\n\n**Status:** Escalated from ${from} - Resume at Phase 2\n**Source:** ${from} escalation\n\n## 1. Executive Summary\n\nWrite the tests.\n`);
    const r = runScript("plan2code-1-plan", "specs.mjs", ["check-draft", "idea-only", "--root", root]);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.json.status, `Escalated from ${from} - Resume at Phase 2`);
  }
});

test("the skills that run test-match.mjs ship glob.mjs and test-map.mjs beside it", () => {
  for (const s of ["plan2code-pr-prep", "plan2code-test"]) {
    for (const f of ["test-match.mjs", "glob.mjs", "test-map.mjs"]) assert.ok(fs.existsSync(path.join(SKILLS, s, "scripts", f)), `${s}/scripts/${f}`);
  }
  assert.ok(fs.existsSync(path.join(SKILLS, "plan2code-test", "scripts", "coverage.mjs")), "plan2code-test ships its own coverage.mjs");
});

test("Learning: fifteen skills read lessons, seven note them, and each ships the script and the reference", () => {
  const reading = ["0-pathfinder", "1-plan", "1b-revise-plan", "2-document", "3-implement", "3-implement-review", "review", "4-finalize", "quick-task", "diagnose", "xray", "test", "pr-prep", "dead-code", "ui-prototype"].map((n) => `plan2code-${n}`);
  const noting = ["3-implement", "3-implement-review", "quick-task", "diagnose", "xray", "review", "test"].map((n) => `plan2code-${n}`);
  const skillMd = (s) => fs.readFileSync(path.join(SKILLS, s, "SKILL.md"), "utf8");
  const ships = (s) => {
    for (const f of ["lessons.mjs", "glob.mjs", "test-map.mjs"]) assert.ok(fs.existsSync(path.join(SKILLS, s, "scripts", f)), `${s}/scripts/${f}`);
    assert.ok(fs.existsSync(path.join(SKILLS, s, "references", "lessons.md")), `${s}/references/lessons.md`);
  };
  const inits = ["plan2code-init", "plan2code-init-update"];
  for (const s of skillNames()) if (!inits.includes(s) && skillMd(s).includes("lessons.mjs")) ships(s);
  for (const s of [...reading, "plan2code"]) ships(s);
  for (const s of reading) assert.ok(skillMd(s).includes("references/lessons.md"),`${s} reads the lessons reference`);
  const withEnd = skillNames().filter((s) => skillMd(s).includes("lessons.md` → End")).sort();
  assert.deepEqual(withEnd, [...noting].sort(), "exactly the seven noting skills run End");
  // Init and Init Update only keep the pointer line in AGENTS.md: the script, no lessons run.
  for (const s of inits) {
    for (const f of ["lessons.mjs", "glob.mjs", "test-map.mjs"]) assert.ok(fs.existsSync(path.join(SKILLS, s, "scripts", f)), `${s}/scripts/${f}`);
    assert.ok(skillMd(s).includes("lessons.mjs\" agents") && !skillMd(s).includes("references/lessons.md"), `${s} runs lessons.mjs agents only`);
    assert.ok(!fs.existsSync(path.join(SKILLS, s, "references", "lessons.md")), `${s} ships no lessons reference`);
  }
});

test("common.mjs exports the shared loop-token and scrape patterns", async () => {
  const common = await import(new URL(`file:///${path.join(SKILLS, "plan2code-2-document", "scripts", "common.mjs").replace(/\\/g, "/")}`).href);
  assert.ok(common.LOOP_TOKENS instanceof RegExp);
  assert.ok(common.LOOP_TOKENS.test("then TASK_COMPLETE"));
  assert.equal(common.SCRAPE.length, 6);
  assert.deepEqual(common.scrapeHits("Risk: 3"), ['bare Risk + number: "Risk: 3"']);
  assert.deepEqual(common.scrapeHits("Risk-assessment 22/25"), []);
});

test("commit-msg: a repo with no commits, stray arguments, and paths quoted for every shell", () => {
  const repo = tmp("commit2");
  gitInit(repo, "feature/ABC-12-x");
  const C = (...a) => runScript("plan2code-review", "commit-msg.mjs", a, { cwd: repo });
  assert.equal(C("--subject", "Add x").json.commit, 'git commit -m "Add x" -m "AI Assisted"', "no commits yet");
  const stray = C("--subject", "Fix", "--files", "a.js", "b.js");
  assert.equal(stray.code, 2);
  assert.equal(stray.json.error, "stray-argument");
  assert.equal(C("--subject", "Fix", "--files", "src\\a.js", "--files", "my $file.md").json.command.split(" && ")[0], "git add -- src/a.js 'my $file.md'");
  assert.equal(C("--subject", "Fix", "--files", "it's.md").code, 4);
});

test("review-scope: non-ASCII paths, empty untracked files, .txt is not a doc", () => {
  const repo = tmp("scope2");
  const g = gitInit(repo, "main");
  write(repo, "a.js", "1\n");
  g("add", "-A");
  g("commit", "-q", "-m", "init");
  write(repo, "café.md", "a\nb\n");
  write(repo, "empty.js", "");
  write(repo, "requirements.txt", "x\n");
  const j = runScript("plan2code-review", "review-scope.mjs", [], { cwd: repo }).json;
  const byPath = Object.fromEntries(j.files.map((f) => [f.path, f]));
  assert.equal(byPath["café.md"].added, 2);
  assert.equal(byPath["empty.js"].added, 0);
  assert.equal(j.counts.docs, 1, "only café.md is a doc");
});

test("agents-md and agent-files: indirect links are not orphans, accents fold, Cursor .mdc rules are replaced", () => {
  const root = tmp("agents2");
  write(root, "AGENTS.md", "# AGENTS.md\n\n## Architecture\n\nDetails: [A](./.agents-docs/AGENTS-architecture.md)\n");
  write(root, ".agents-docs/AGENTS-architecture.md", "# Architecture\n> Part of [AGENTS.md](../AGENTS.md) — project guidance for AI coding agents.\n\nSee [deep](./AGENTS-deep.md).\n");
  write(root, ".agents-docs/AGENTS-deep.md", "# Deep\n> Part of [AGENTS.md](../AGENTS.md) — project guidance for AI coding agents.\n");
  const j = runScript("plan2code-init-update", "agents-md.mjs", ["inspect", "--root", root]).json;
  assert.deepEqual(j.orphans, []);
  assert.deepEqual(j.indirect, [".agents-docs/AGENTS-deep.md"]);
  assert.equal(runScript("plan2code-init", "agents-md.mjs", ["filename", "Café Ünïcode"]).json.file, ".agents-docs/AGENTS-cafe-unicode.md");
  write(root, ".cursor/rules/style.mdc", "---\nalwaysApply: true\n---\nrule\n");
  const d = runScript("plan2code-init", "agent-files.mjs", ["detect", "--root", root]).json;
  assert.deepEqual(d.found.find((f) => f.id === ".cursor/rules").files.map((f) => f.path), [".cursor/rules/style.mdc"]);
  runScript("plan2code-init", "agent-files.mjs", ["apply", ".cursor/rules", "--root", root]);
  assert.deepEqual(fs.readdirSync(path.join(root, ".cursor/rules")), ["reference.md"]);
});

/* ================================================== code-review regressions */

test("agent-files: an entry that is AGENTS.md through a link is never written through", () => {
  const root = tmp("agentlink");
  const agents = "# AGENTS.md\n\nThe real instructions.\n";
  write(root, "AGENTS.md", agents);
  fs.linkSync(path.join(root, "AGENTS.md"), path.join(root, "CLAUDE.md"));
  write(root, "GEMINI.md", Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n") + "\n");
  const A = (...a) => runScript("plan2code-init", "agent-files.mjs", [...a, "--root", root]);
  const d = A("detect").json;
  assert.equal(d.found.find((f) => f.id === "CLAUDE.md").linkedToAgents, true, "a hard link to AGENTS.md is AGENTS.md");
  assert.equal(d.found.find((f) => f.id === "GEMINI.md").linkedToAgents, false);
  assert.ok(!d.warnings.some((w) => /CLAUDE\.md/.test(w)), "a linked entry is not warned as custom content");
  const refused = A("apply", "CLAUDE.md", "GEMINI.md");
  assert.equal(refused.code, 5);
  assert.equal(refused.json.error, "linked-to-agents");
  assert.match(refused.json.next, /already serves AGENTS\.md/);
  assert.equal(read(root, "AGENTS.md"), agents, "refused before anything was written");
  assert.match(read(root, "GEMINI.md"), /^line 0/, "a refusal writes nothing at all");
  const all = A("apply", "--all");
  assert.equal(all.code, 0, all.stderr);
  assert.ok(all.json.actions.some((a) => a.action === "skipped-linked" && a.path === "CLAUDE.md"));
  assert.deepEqual(all.json.updated, ["GEMINI.md"]);
  assert.equal(read(root, "AGENTS.md"), agents, "--all skips the linked entry");
  assert.match(read(root, "GEMINI.md"), /^# GEMINI\.md\n\nSee \[AGENTS\.md\]/);

  // Symlinks need admin (or Developer Mode) on Windows: run this part only where they work.
  const sroot = tmp("agentsym");
  write(sroot, "AGENTS.md", agents);
  write(sroot, "shared/other.md", "someone else's file\n");
  try {
    fs.symlinkSync(path.join(sroot, "AGENTS.md"), path.join(sroot, "CLAUDE.md"));
    fs.symlinkSync(path.join(sroot, "shared/other.md"), path.join(sroot, "GEMINI.md"));
  } catch (err) {
    if (err.code === "EPERM" || err.code === "EACCES") return;
    throw err;
  }
  const S = (...a) => runScript("plan2code-init", "agent-files.mjs", [...a, "--root", sroot]);
  assert.equal(S("detect").json.found.find((f) => f.id === "CLAUDE.md").linkedToAgents, true);
  assert.equal(S("apply", "CLAUDE.md").code, 5);
  assert.equal(S("apply", "GEMINI.md").code, 0);
  assert.equal(read(sroot, "shared/other.md"), "someone else's file\n", "a symlink to another file is replaced, not written through");
  assert.equal(fs.lstatSync(path.join(sroot, "GEMINI.md")).isSymbolicLink(), false);
  assert.equal(read(sroot, "AGENTS.md"), agents);
});

test("agent-files: a CRLF checkout of a pointer is still the pointer", () => {
  const root = tmp("agentcrlf");
  write(root, "AGENTS.md", "# AGENTS.md\n");
  write(root, "GEMINI.md", "x\n");
  write(root, ".windsurf/rules/a.md", "a\n");
  const A = (...a) => runScript("plan2code-init", "agent-files.mjs", [...a, "--root", root]);
  assert.equal(A("apply", "--all").code, 0);
  for (const f of ["GEMINI.md", ".windsurf/rules/reference.md"]) write(root, f, read(root, f).replace(/\n/g, "\r\n"));
  const d = A("detect").json;
  assert.equal(d.found.find((f) => f.id === "GEMINI.md").alreadyPointer, true);
  assert.equal(d.found.find((f) => f.id === ".windsurf/rules").alreadyPointer, true);
  assert.deepEqual(A("apply", "GEMINI.md", ".windsurf/rules").json.actions.map((a) => a.action), ["unchanged", "unchanged"]);
  assert.match(read(root, "GEMINI.md"), /\r\n/, "an unchanged CRLF pointer is left as it is");
});

test("specs mark: a plain or bold Status: line is updated; a missing one is reported", () => {
  const root = specFixture();
  const S = (...a) => runScript("plan2code-3-implement", "specs.mjs", [...a, "--root", root]);
  write(root, "specs/lunch-vote/phase-3.md", phase(3, "x", [["x", "3.1"]]).replace("**Status:** x", "Status: In Progress"));
  const plain = S("mark", "lunch-vote", "--phase", "3", "--to", "done");
  assert.equal(plain.code, 0, plain.stderr);
  assert.match(read(root, "specs/lunch-vote/phase-3.md"), /^Status: Complete$/m, "the plain form is kept as written");
  assert.ok(!plain.json.warning);
  write(root, "specs/lunch-vote/phase-4.md", phase(4, "x", [["x", "4.1"]]).replace("**Status:** x", "- **Status**: Not Started"));
  assert.equal(S("status", "lunch-vote").json.phases[3].status, "Not Started");
  assert.equal(S("mark", "lunch-vote", "--phase", "4", "--to", "done").code, 0);
  assert.match(read(root, "specs/lunch-vote/phase-4.md"), /^- \*\*Status\*\*: Complete$/m);
  write(root, "specs/lunch-vote/phase-2.md", phase(2, "x", [["x", "2.1"]]).replace("**Status:** x\n", ""));
  const none = S("mark", "lunch-vote", "--phase", "2", "--to", "done");
  assert.equal(none.code, 0);
  assert.match(none.json.warning, /phase-2\.md has no Status line, so only the Phase Checklist checkbox changed/);
  assert.match(read(root, "specs/lunch-vote/overview.md"), /- \[x\] \[Phase 2: API\]/);
});

test("specs archive: a copy that does not match the source by name and size keeps the source", () => {
  const root = specFixture();
  const S = (env, ...a) => runScript("plan2code-4-finalize", "specs.mjs", [...a, "--root", root], { env });
  const bad = S({ PLAN2CODE_ARCHIVE_FAULT: "truncate" }, "archive", "lunch-vote");
  assert.equal(bad.code, 4, bad.stdout);
  assert.equal(bad.json.error, "copy-unverified");
  assert.match(bad.json.message, /PLAN-DRAFT-20260801\.md is \d+ bytes, not \d+/, "the short file is named with both sizes");
  assert.ok(fs.existsSync(path.join(root, "specs/lunch-vote/phase-4.md")), "the source stays when the copy is short");
  assert.match(bad.json.next, /Delete the partial specs--completed\/lunch-vote\//);
  // The same move through the copy path, intact, removes the source.
  fs.rmSync(path.join(root, "specs--completed/lunch-vote"), { recursive: true });
  const good = S({ PLAN2CODE_ARCHIVE_FAULT: "copy" }, "archive", "lunch-vote");
  assert.equal(good.code, 0, good.stdout);
  assert.equal(good.json.sourceRemoved, true);
  assert.ok(!fs.existsSync(path.join(root, "specs/lunch-vote")));
});

test("specs: only a folder directly under specs/ is a spec; archive verification fails loudly", () => {
  const root = specFixture();
  write(root, "src/app.js", "x\n");
  const S = (...a) => runScript("plan2code-4-finalize", "specs.mjs", [...a, "--root", root]);
  for (const arg of [".", "./src", "./specs", "specs/lunch-vote/.."]) {
    const r = S("archive", arg, "--dry-run");
    assert.equal(r.code, 5, `archive ${arg}: ${r.stdout}`);
    assert.equal(r.json.error, "not-a-spec");
    assert.match(r.json.next, /specs\/<name>/);
  }
  assert.ok(fs.existsSync(path.join(root, "specs/lunch-vote/overview.md")));
  assert.equal(S("archive", "./specs/lunch-vote", "--dry-run").code, 0);
  assert.equal(S("archive", path.join(root, "specs", "lunch-vote"), "--dry-run").code, 0, "an absolute path under specs/ is fine");
  assert.equal(S("status", "specs--completed/old-one").code, 0, "a read may name an archived spec");
  assert.equal(S("status", "./src").json.error, "not-a-spec");
});

test("specs: an em dash in a group range expands like a hyphen", () => {
  const root = specFixture();
  write(root, "specs/lunch-vote/overview.md", OVERVIEW.replace("| A | 3, 4 | Separate files |", "| A | 2\u20144 | Separate files |"));
  assert.deepEqual(runScript("plan2code-3-implement", "specs.mjs", ["status", "lunch-vote", "--root", root]).json.parallelGroups[0].phases, [2, 3, 4]);
});

test("commit-msg: @ and - paths are quoted, git add ends its options, risky subjects are refused, add and commit apart", () => {
  const repo = tmp("commit3");
  gitInit(repo, "feature/ABC-12-x");
  const C = (...a) => runScript("plan2code-review", "commit-msg.mjs", a, { cwd: repo });
  const files = C("--subject", "Fix", "--files", "@types/x.d.ts", "--files", "-weird.md", "--files", "src/a@b.js");
  assert.equal(files.code, 0, files.stderr);
  assert.equal(files.json.add, "git add -- '@types/x.d.ts' '-weird.md' src/a@b.js");
  assert.equal(files.json.commit, 'git commit -m "Fix" -m "AI Assisted"');
  assert.equal(files.json.command, `${files.json.add} && ${files.json.commit}`);
  const bare = C("--subject", "Fix").json;
  assert.equal(bare.add, null);
  assert.equal(bare.command, bare.commit);
  for (const bad of ["back\\slash", "wow!", "a\rb", "say \u201Chi\u201D"]) {
    assert.equal(C("--subject", bad).code, 4, JSON.stringify(bad));
  }
  assert.equal(C("--subject", "wow!").json.error, "unsafe-subject");
  assert.equal(C("--subject", "Fix", "--files", "it\u2019s.md").json.error, "unsafe-path");
});

test("review-scope: no main or master is no-base unless the repo has no commits; a move up a level keeps one slash", () => {
  const repo = tmp("scope3");
  const g = gitInit(repo, "develop");
  write(repo, "d/sub/f.txt", "1\n");
  write(repo, "top/h.txt", "3\n");
  g("add", "-A");
  g("commit", "-q", "-m", "init");
  g("checkout", "-q", "-b", "feature/X-2-thing");
  write(repo, "src/new.js", "x\n");
  g("add", "-A");
  g("commit", "-q", "-m", "feature work");
  const R = (...a) => runScript("plan2code-review", "review-scope.mjs", a, { cwd: repo });
  const none = R();
  assert.equal(none.code, 3);
  assert.equal(none.json.error, "no-base");
  assert.match(none.json.next, /--base <trunk>/);
  const dev = R("--base", "develop");
  assert.equal(dev.code, 0, dev.stderr);
  assert.deepEqual(dev.json.files.map((f) => f.path), ["src/new.js"]);
  g("mv", "d/sub/f.txt", "d/f.txt");
  g("mv", "top/h.txt", "h.txt");
  const moved = R("--base", "develop").json.files.map((f) => f.path);
  assert.ok(moved.includes("d/f.txt") && moved.includes("h.txt"), JSON.stringify(moved));
  assert.ok(!moved.some((p) => p.includes("//") || p.startsWith("/")), JSON.stringify(moved));
  const fresh = tmp("scope4");
  gitInit(fresh, "develop");
  write(fresh, "a.js", "1\n");
  const unborn = runScript("plan2code-review", "review-scope.mjs", [], { cwd: fresh });
  assert.equal(unborn.code, 0, unborn.stderr);
  assert.equal(unborn.json.base, null);
  assert.match(unborn.json.note, /No commits yet/);
  assert.deepEqual(unborn.json.files.map((f) => f.path), ["a.js"]);
});
