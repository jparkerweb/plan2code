// The shared "After the Fixes" reference (re-check, recommendation, sign-off
// after a review's fixes): which built skills ship it and who points at it.
// Runs against the built skills/ tree (npm run build:skills first).
// Run with: node --test scripts/test-review-after-fixes.mjs

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKILLS = path.join(ROOT, "skills");
const SOURCE = path.join(ROOT, "src", "shared-references", "review-after-fixes.md");
const SHIPPED = [
  "plan2code-review",
  "plan2code-3-implement",
  "plan2code-3-implement-review",
  "plan2code-quick-task",
  "plan2code-4-finalize",
  "plan2code-dead-code",
];
const built = (...p) => path.join(SKILLS, ...p);

test("the six skills ship review-after-fixes.md, byte for byte the source", () => {
  const source = fs.readFileSync(SOURCE);
  for (const skill of SHIPPED) {
    const file = built(skill, "references", "review-after-fixes.md");
    assert.ok(fs.existsSync(file), `${skill} is missing references/review-after-fixes.md`);
    assert.ok(fs.readFileSync(file).equals(source), `${skill}'s copy differs from the source`);
  }
});

test("Review's SKILL.md and review-in-build.md point at it", () => {
  const review = fs.readFileSync(built("plan2code-review", "SKILL.md"), "utf8");
  assert.ok(review.includes("review-after-fixes.md"), "Review SKILL.md names review-after-fixes.md");
  const inBuild = fs.readFileSync(built("plan2code-review", "references", "review-in-build.md"), "utf8");
  assert.ok(inBuild.includes("review-after-fixes.md"), "review-in-build.md names review-after-fixes.md");
});

test("Review's SKILL.md holds no second copy of the re-check brief", () => {
  const review = fs.readFileSync(built("plan2code-review", "SKILL.md"), "utf8");
  assert.ok(fs.readFileSync(SOURCE, "utf8").includes("closed everywhere else it occurs"), "the phrase is still in the source");
  assert.ok(!review.includes("closed everywhere else it occurs"), "the three questions live only in review-after-fixes.md");
});

test("no skill outside the six ships it", () => {
  for (const skill of fs.readdirSync(SKILLS)) {
    if (SHIPPED.includes(skill)) continue;
    const refs = built(skill, "references");
    assert.ok(!fs.existsSync(path.join(refs, "review-after-fixes.md")), `${skill} should not ship review-after-fixes.md`);
  }
});

// The counts line, as overview.md's Contracts spell it.
const COUNTS_LINE = "Round 3 · 2026-12-24 · Finalize: 9 found (1 Critical, 4 Warning, 4 Suggestion), 3 common, 4 from fixes. Recommended: Stop. Chosen: Another round.";
const COUNTS_RE = /^Round \d+ · \d{4}-\d{2}-\d{2} · [A-Za-z +]+: \d+ found \(\d+ Critical, \d+ Warning, \d+ Suggestion\), \d+ common, \d+ from fixes\. Recommended: .+\. Chosen: .+\.$/;

test("the built reference's Round records holds the counts line, exactly as the contract spells it", () => {
  const text = fs.readFileSync(built("plan2code-review", "references", "review-after-fixes.md"), "utf8");
  const records = text.slice(text.indexOf("## Round records"));
  assert.ok(records.startsWith("## Round records"), "the Round records section exists");
  const lines = records.split(/\r?\n/).filter((l) => COUNTS_RE.test(l));
  assert.deepEqual(lines, [COUNTS_LINE]);
});

test("the loops' built notes hold none of the re-check or recommendation wording", () => {
  const consoles = fs.readdirSync(built("_console"));
  assert.ok(consoles.length > 0, "a built console exists");
  const files = [
    ...consoles.flatMap((v) => ["loop.md", "review-loop.md"].map((n) => built("_console", v, "notes", n))),
    ...["loop.md", "review-loop.md"].map((n) => built("plan2code-3-implement-review", "references", "web-console", "notes", n)),
  ];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    assert.ok(text.includes("Round records only"), `${path.relative(ROOT, file)} points at the round record`);
    for (const banned of ["three questions", "Recommended:"]) assert.ok(!text.includes(banned), `${path.relative(ROOT, file)} contains "${banned}"`);
  }
});

test("Finalize ships final-review.md, and its SKILL.md names it and review-after-fixes.md", () => {
  assert.ok(fs.existsSync(built("plan2code-4-finalize", "references", "final-review.md")), "Finalize is missing references/final-review.md");
  const finalize = fs.readFileSync(built("plan2code-4-finalize", "SKILL.md"), "utf8");
  for (const name of ["final-review.md", "review-after-fixes.md"]) assert.ok(finalize.includes(name), `Finalize SKILL.md names ${name}`);
});

test("Document no longer suggests sub-projects", () => {
  const document = fs.readFileSync(built("plan2code-2-document", "SKILL.md"), "utf8");
  assert.ok(!document.includes("Suggest sub-projects"), "Document SKILL.md still says Suggest sub-projects");
});

test("Plan ships interruptions-and-slices.md", () => {
  assert.ok(fs.existsSync(built("plan2code-1-plan", "references", "interruptions-and-slices.md")), "Plan is missing references/interruptions-and-slices.md");
});
