// Page tests for the dashboard: a spec in the picker, a card picked and
// started, the launch send the agent collects, and its `resume` turning the
// page into the launched skill's starting screen. Run with:
// node --test scripts/test-web-console-page-dashboard.mjs
//
// Each test drives the real console in a real Chrome or Edge through
// scripts/page-test-helpers.mjs: one browser for the file, a fresh console
// session per test.

import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { pageSuite, openSession, tempProject, textOf, styleOf, frameInFakeApp, skipWake, seeFirstRunDialogs } from "./page-test-helpers.mjs";
import { cli, until, CONSOLE_CLI, HOME, JPEG, CONSOLE_VERSION } from "./web-console-test-helpers.mjs";
import { addImage, createTab, deleteTab, markTabSent, saveNote } from "../src/web-console/notepads.mjs";
import { steadyColumns } from "../src/web-console/public/card-rows.js";

const suite = pageSuite(test);
seeFirstRunDialogs();

// A project that is set up (AGENTS.md) with one spec holding a Plan draft.
// A PLAN-DRAFT whose Status line says only "Draft" (no "Resume at Phase N")
// scans as `planned`, which the picker labels "Ready to document". Plan is
// still lit for it (only exploring, fixed and documented-or-later gray Plan
// out); Document is the state's own next step.
const DRAFT_PROJECT = {
  "AGENTS.md": "# AGENTS.md\n\nA small demo project.\n",
  "specs/demo/PLAN-DRAFT-20261017.md": "# Plan draft: demo\n\n**Status:** Draft\n\nA lunch vote for the team.\n",
};

// What a real agent posts on the dashboard (plan2code.md, "The menu"): its
// judgment on top of the scan, then it waits.
const MENU = {
  menu: {
    note: "One spec on disk, with a plan drafted.",
    recommend: "plan2code-2-document",
    details: { "plan2code-2-document": "Plan drafted" },
  },
  agent: { status: "waiting" },
};

// The one send `wait` hands the agent; fails the test when nothing arrived.
function collect(s) {
  const got = s.wait(10);
  assert.equal(got.code, 0, `nothing was sent (wait exit ${got.code}): ${got.message || ""}`);
  return got;
}

test("a Plan launch from the dashboard carries the picked spec, and its resume turns the page to Starting Plan", async (t) => {
  const project = tempProject(DRAFT_PROJECT);
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project });
  const main = await toTheMenu(s);

  // The picker shows the spec with its state, and opens on it.
  const chip = main.getByRole("button").filter({ hasText: /^demo/ });
  await chip.waitFor();
  // The state is drawn in capitals, so the match ignores case.
  const chipText = await textOf(chip);
  assert.match(chipText, /Ready to document/i, "the spec chip names its state");
  assert.match(chipText, /plan drafted/, "the spec chip says how far it got");
  assert.equal(await chip.getAttribute("aria-current"), "true", "the picker opens on the only spec");

  // The Plan card is lit for this spec; picking it asks to confirm.
  const planCard = main.getByRole("button").filter({ has: s.page.locator("code", { hasText: /^\/plan2code-1-plan$/ }) });
  assert.equal(await planCard.isEnabled(), true, "the Plan card is grayed for a drafted plan");
  await planCard.click();
  await main.getByRole("button", { name: "Start Plan" }).click();

  const got = collect(s);
  assert.equal(got.type, "submit");
  const launch = got.actions.find((a) => a.i === "__launch");
  assert.ok(launch, `the send carries a launch: ${JSON.stringify(got.actions)}`);
  assert.deepEqual(
    { i: launch.i, skill: launch.skill, workflow: launch.workflow, spec: launch.spec },
    { i: "__launch", skill: "plan2code-1-plan", workflow: "plan", spec: "specs/demo" }
  );

  // `resume` is the one command to run, naming the session, workflow and spec.
  const head = `node "${CONSOLE_CLI}" `;
  assert.ok(got.resume.startsWith(head), `resume runs this console: ${got.resume}`);
  const args = got.resume.slice(head.length).split(" ");
  assert.deepEqual(args, ["open", "--resume", s.sid, "--no-open", "--workflow", "plan", "--spec", "specs/demo"]);

  // `skillFile` is offered only when the skill's SKILL.md sits beside the
  // console's own folder, as in an install. Run from this repo's source tree
  // (src/web-console/), that is a plan2code-1-plan/ folder next to the repo,
  // which does not exist, so the send leaves it out (console-launches.md:
  // "absent outside an install").
  assert.equal("skillFile" in got, false, `a source-tree launch names no skillFile: ${got.skillFile}`);

  // The agent runs `resume` first: the page leaves the menu for Plan's
  // starting screen while the skill is read.
  const r = cli(args, { cwd: s.project });
  assert.equal(r.status, 0, `resume failed: ${r.stderr}`);
  await main.getByRole("heading", { name: "Starting Plan" }).waitFor();
});

// A project holding one fixed bug (a diagnosis Quick Task marked Fixed) and
// one drafted plan. The fixed bug is touched last, so it is the newest spec on
// disk: the picker must still open on the plan, since a finished spec is never
// the default.
function fixedProject() {
  const project = tempProject({
    ...DRAFT_PROJECT,
    "specs/old-bug/DIAGNOSIS-20261017.md": "# Diagnosis: old bug\n\n**Status:** Fixed\n\nThe save button lost its handler.\n",
  });
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(project, "specs/old-bug/DIAGNOSIS-20261017.md"), later, later);
  return project;
}

// Past Planny's wake-up, to the menu.
async function toTheMenu(s) {
  await skipWake(s.page);
  const main = s.page.locator("#main");
  const heading = main.getByRole("heading", { name: "What are we doing today?" });
  await heading.waitFor();
  return main;
}

// Sets the picker's "Hide unavailable skills" switch. Looks are kept per
// console home, so each test sets the one it needs rather than trusting the
// default.
async function hideUnavailable(main, on) {
  const box = main.getByRole("switch", { name: "Hide unavailable skills" });
  if ((await box.isChecked()) !== on) await main.getByText("Hide unavailable skills").click();
  assert.equal(await box.isChecked(), on);
}

const chipFor = (main, name) => main.getByRole("button").filter({ hasText: new RegExp(`^${name}`) });

test("a fixed bug is hidden while unavailable workflows are, dimmed when they show, and never the picker's default", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project: fixedProject() });
  const main = await toTheMenu(s);

  // Hidden while the switch is on.
  await hideUnavailable(main, true);
  const demo = chipFor(main, "demo");
  await demo.waitFor();
  assert.equal(await demo.getAttribute("aria-current"), "true", "the picker opens on the plan, not the newer fixed bug");
  assert.equal(await chipFor(main, "old-bug").count(), 0, "the fixed bug's chip is hidden while unavailable workflows are");

  // Switched off: the chip shows, labeled and dimmed, and still not picked.
  await hideUnavailable(main, false);
  const bug = chipFor(main, "old-bug");
  await bug.waitFor();
  assert.match(await textOf(bug), /Bug fixed/i, "the chip names its state");
  assert.doesNotMatch(await textOf(bug), /bug fixed\s+bug fixed/i, "the scan's detail does not repeat the label");
  assert.equal(await bug.getAttribute("aria-current"), "false", "the fixed bug is not picked");
  const opacity = Number(await styleOf(bug, "opacity"));
  assert.ok(opacity < 1, `the fixed bug's chip is dimmed (opacity ${opacity})`);
  assert.equal(await demo.getAttribute("aria-current"), "true", "the plan stays picked");
});

test("a fixed bug's Delete asks once with no name to type, while any other spec asks for its name", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project: fixedProject() });
  const main = await toTheMenu(s);
  await hideUnavailable(main, false);
  await chipFor(main, "old-bug").waitFor();

  const dialog = s.page.locator("#delete-modal");
  const go = s.page.locator("#delete-go");
  const nameStep = s.page.locator("#delete-confirm");

  // Any other spec: the first press only reveals the name step.
  await main.getByRole("button", { name: "Delete the spec demo" }).click({ force: true });
  await dialog.waitFor();
  assert.equal(await textOf(go), "Delete this spec…");
  await go.click();
  await nameStep.waitFor();
  assert.equal(await go.isDisabled(), true, "the final button waits for the name");
  await s.page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });

  // The fixed bug: a visible Delete, its own warning, and one press sends it.
  const del = main.getByRole("button", { name: "Delete the spec old-bug" });
  assert.equal(await textOf(del), "Delete", "a fixed bug's Delete is a labeled button");
  await del.click({ force: true });
  await dialog.waitFor();
  assert.match(await textOf(s.page.locator("#delete-warn")), /The bug is fixed, so this only clears the write-up/);
  assert.equal(await textOf(go), "Delete it");
  assert.equal(await nameStep.isHidden(), true, "no name step for a fixed bug");
  await go.click();

  const got = collect(s);
  assert.equal(await nameStep.isHidden(), true, "the name step never showed");
  const action = got.actions.find((a) => a.i === "__delete");
  assert.deepEqual({ type: action?.type, spec: action?.spec }, { type: "delete", spec: "specs/old-bug" });
  // The agent left it and put its menu back with no rescan: the chip stops
  // saying Deleting, and the specs can be deleted again.
  const deleting = main.locator(".spec-chip-state", { hasText: "Deleting…" });
  await deleting.waitFor();
  s.post(MENU);
  await deleting.waitFor({ state: "detached" });
  assert.equal(await del.isEnabled(), true);
});

// The Folder value opens the folder through /open-spec-folder. The page tests
// run with PLAN2CODE_NO_BROWSER, so nothing launches and the dialog says why,
// with the folder's full path, and stays open.
test("the Delete dialog's Folder value is a link that asks the server to show the folder", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project: tempProject(DRAFT_PROJECT) });
  const main = await toTheMenu(s);
  await chipFor(main, "demo").waitFor();
  await main.getByRole("button", { name: "Delete the spec demo" }).click({ force: true });
  const dialog = s.page.locator("#delete-modal");
  await dialog.waitFor();

  assert.equal(await s.page.evaluate(() => document.activeElement?.id), "delete-cancel", "the dialog opens on Keep it, not the Folder link");
  const link = dialog.getByRole("button", { name: "specs/demo/" });
  assert.equal(await link.getAttribute("title"), "Show this folder in File Explorer, Finder or your file manager");
  const asked = s.page.waitForRequest((r) => r.url().endsWith("/open-spec-folder") && r.method() === "POST");
  await link.click();
  assert.deepEqual((await asked).postDataJSON(), { spec: "specs/demo" }, "the page names the spec dir, never a path");

  const said = dialog.locator(".delete-folder-said");
  await said.waitFor();
  assert.equal(await said.getAttribute("role"), "status", "a screen reader hears the answer");
  assert.equal(await link.evaluate((n) => n === document.activeElement), true, "the link keeps the keyboard focus");
  const text = await textOf(said);
  assert.match(text, /^This folder could not open: opening apps from the console is turned off here/);
  assert.match(text, /specs[\\/]demo\.$/, "the full path is given to open by hand");
  assert.equal(await dialog.isVisible(), true, "the dialog stays open");
});

// Over a session that looks remote there is no screen of the person's to show
// a folder on, so the Folder value stays plain text, as Open folder is hidden.
test("the Delete dialog's Folder value is plain text when the session looks remote", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project: tempProject(DRAFT_PROJECT), env: { SSH_CONNECTION: "1 2 3 4" } });
  const main = await toTheMenu(s);
  await chipFor(main, "demo").waitFor();
  await main.getByRole("button", { name: "Delete the spec demo" }).click({ force: true });
  const dialog = s.page.locator("#delete-modal");
  await dialog.waitFor();
  assert.equal(await dialog.locator(".delete-folder-link").count(), 0, "no link to press");
  assert.match(await textOf(dialog.locator("#delete-facts")), /Folder\s+specs\/demo\//, "the folder is still named");
});

// A project holding an upgrade brief Update dependencies wrote for a ticked
// Warning (newest on disk, so the picker opens on it) and an older one Quick
// Task already applied and marked Done.
const UPGRADE_MENU = {
  menu: { note: "An upgrade brief is waiting.", recommend: "plan2code-quick-task", details: { "plan2code-quick-task": "vite 7.1.2 to 8.0.1" } },
  agent: { status: "waiting" },
};
function upgradeProject() {
  const project = tempProject({
    "AGENTS.md": "# AGENTS.md\n\nA small demo project.\n",
    "specs/old-upgrade/UPGRADE-20261101.md": "# Upgrade eslint 9.6.1 to 10.2.1\n\n**Status:** Done\n**Ecosystem:** npm\n",
    "specs/vite-upgrade/UPGRADE-20261113.md": "# Upgrade vite 7.1.2 to 8.0.1\n\n**Status:** Ready\n**Ecosystem:** npm\n",
  });
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(project, "specs/vite-upgrade/UPGRADE-20261113.md"), later, later);
  return project;
}

test("an upgrade brief shows as Upgrade ready with Quick Task and Plan lit, and Quick Task's launch carries it", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: UPGRADE_MENU, project: upgradeProject() });
  const main = await toTheMenu(s);
  await hideUnavailable(main, false);
  const brief = chipFor(main, "vite-upgrade");
  await brief.waitFor();
  assert.equal(await brief.getAttribute("aria-current"), "true", "the picker opens on the waiting brief");
  assert.match(await textOf(brief), /Upgrade ready/i, "the chip names its state");

  const quick = lightOf(main, "/plan2code-quick-task");
  assert.equal(await quick.isEnabled(), true, "Quick Task is lit");
  assert.equal(await lightOf(main, "/plan2code-1-plan").isEnabled(), true, "Plan is lit");
  assert.equal(await lightOf(main, "/plan2code-0-pathfinder").isDisabled(), true, "Pathfinder is grayed");
  assert.equal(await lightOf(main, "/plan2code-2-document").isDisabled(), true, "Document is grayed");

  await quick.click();
  await main.getByRole("button", { name: "Start Quick task" }).click();
  const launch = collect(s).actions.find((a) => a.i === "__launch");
  assert.ok(launch, "the send carries a launch");
  assert.deepEqual({ skill: launch.skill, spec: launch.spec }, { skill: "plan2code-quick-task", spec: "specs/vite-upgrade" });
});

test("a next slice's brief shows as Next slice ready, with Plan suggested, Pathfinder lit, and Plan's launch carrying it", async (t) => {
  const project = tempProject({
    "AGENTS.md": "# AGENTS.md\n\nA small demo project.\n",
    "specs/canvas-slice-2/NEXT-SLICE-20261227.md": "# Next slice of canvas\n\n**Status:** Ready\n\n## What is left\n\n### Keeping\n\n- [ ] **FR-2:** Keep it.\n",
  });
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: { menu: { note: "The next slice is waiting." }, agent: { status: "waiting" } }, project });
  const main = await toTheMenu(s);
  const brief = chipFor(main, "canvas-slice-2");
  await brief.waitFor();
  assert.equal(await brief.getAttribute("aria-current"), "true", "the picker opens on the waiting slice");
  assert.match(await textOf(brief), /Next slice ready/i, "the chip names its state");

  const plan = lightOf(main, "/plan2code-1-plan");
  assert.equal(await plan.isEnabled(), true, "Plan is lit");
  assert.deepEqual(await main.locator(".dash-card.is-suggested .dash-card-cmd").allTextContents(), ["/plan2code-1-plan"], "Plan alone is suggested");
  assert.equal(await lightOf(main, "/plan2code-0-pathfinder").isEnabled(), true, "Pathfinder is lit");
  assert.equal(await lightOf(main, "/plan2code-2-document").isDisabled(), true, "Document is grayed");

  await plan.click();
  await main.getByRole("button", { name: "Start Plan" }).click();
  const launch = collect(s).actions.find((a) => a.i === "__launch");
  assert.ok(launch, "the send carries a launch");
  assert.deepEqual({ skill: launch.skill, spec: launch.spec }, { skill: "plan2code-1-plan", spec: "specs/canvas-slice-2" });
});

test("a Done upgrade brief is hidden while unavailable workflows are, reads Upgrade done, and deletes after one confirm", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: UPGRADE_MENU, project: upgradeProject() });
  const main = await toTheMenu(s);
  await hideUnavailable(main, true);
  await chipFor(main, "vite-upgrade").waitFor();
  assert.equal(await chipFor(main, "old-upgrade").count(), 0, "the done brief's chip is hidden while unavailable workflows are");

  await hideUnavailable(main, false);
  const done = chipFor(main, "old-upgrade");
  await done.waitFor();
  assert.match(await textOf(done), /Upgrade done/i, "the chip names its state");
  assert.equal(await done.getAttribute("aria-current"), "false", "the done brief is not picked");

  const dialog = s.page.locator("#delete-modal");
  const del = main.getByRole("button", { name: "Delete the spec old-upgrade" });
  assert.equal(await textOf(del), "Delete", "a done brief's Delete is a labeled button");
  await del.click({ force: true });
  await dialog.waitFor();
  assert.match(await textOf(s.page.locator("#delete-warn")), /The upgrade is done, so this only clears the brief/);
  assert.equal(await s.page.locator("#delete-confirm").isHidden(), true, "no name step for a done brief");
  await s.page.locator("#delete-go").click();
  const action = collect(s).actions.find((a) => a.i === "__delete");
  assert.deepEqual({ type: action?.type, spec: action?.spec }, { type: "delete", spec: "specs/old-upgrade" });
});

// ---------------------------------------------------------------------------
// The picker's switching, the first-open wake-up, handoffs, the update banner,
// the workspace scope, and the pose that carries a launch into the work.

const lightOf = (main, command) => main.getByRole("button").filter({ has: main.page().locator("code", { hasText: new RegExp(`^${command}$`) }) });
const pickedChip = (main, name) => main.locator('button[aria-current="true"]', { hasText: new RegExp(`^${name}`) });

// What a person would see break: picking another target leaves the launch
// aimed at the old spec, or the cards lit for it.
test("picking Start from scratch instead of a spec grays Document, and a launch then carries no spec", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project: tempProject(DRAFT_PROJECT) });
  const main = await toTheMenu(s);
  // A grayed card has to show to be checked, whatever an earlier test left.
  await hideUnavailable(main, false);
  const document = lightOf(main, "/plan2code-2-document");
  await pickedChip(main, "demo").waitFor();
  assert.equal(await document.isEnabled(), true, "Document is lit for the drafted spec");
  // The top bar names the picked spec beside the meter, and drops it from scratch.
  const specTag = main.page().locator("#spec-tag");
  assert.ok(await until(async () => (await specTag.isVisible()) && (await specTag.textContent()) === "demo"), "the top bar names the spec demo");

  // From scratch there is no draft to document: the card grays.
  await chipFor(main, "Start from scratch").click();
  await pickedChip(main, "Start from scratch").waitFor();
  assert.equal(await document.isDisabled(), true, "Document is grayed with no spec picked");
  assert.ok(await until(() => specTag.isHidden()), "the top bar's spec name goes from scratch");
  assert.equal(await chipFor(main, "demo").getAttribute("aria-current"), "false");

  // Back on the spec it is lit again; then from scratch once more to launch.
  await chipFor(main, "demo").click();
  await pickedChip(main, "demo").waitFor();
  assert.equal(await document.isEnabled(), true, "Document is lit again for the spec");
  await chipFor(main, "Start from scratch").click();
  await pickedChip(main, "Start from scratch").waitFor();
  await lightOf(main, "/plan2code-1-plan").click();
  await main.getByRole("button", { name: "Start Plan" }).click();
  const launch = collect(s).actions.find((a) => a.i === "__launch");
  assert.equal(launch.skill, "plan2code-1-plan");
  assert.ok(!launch.spec, `a launch from scratch names no spec: ${JSON.stringify(launch)}`);
});

// What a person would see break: the Dead Code card missing from Useful any
// time, drawn without its skull, grayed for want of a spec it never takes, or
// launching with the picked spec riding along.
test("the Dead Code card sits in Useful any time with its skull, is lit with or without a spec, and launches with no spec", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project: tempProject(DRAFT_PROJECT) });
  const main = await toTheMenu(s);
  await hideUnavailable(main, false);
  const card = lightOf(main, "/plan2code-dead-code");
  await card.waitFor();

  const group = main.locator("section.dash-group").filter({ has: s.page.locator("h3", { hasText: /^Useful any time$/ }) });
  assert.equal(await group.locator("code", { hasText: /^\/plan2code-dead-code$/ }).count(), 1, "the card is in the Useful any time group");
  assert.match(await textOf(card), /Utility/i, "it wears the Utility chip (drawn in capitals)");
  assert.match(await textOf(card), /Clear out dead code/, "it has its title");
  assert.equal(await card.locator("use").getAttribute("href"), "#ci-dead-code", "its icon is the skull");
  assert.equal(await s.page.locator("symbol#ci-dead-code").count(), 1, "the skull symbol is drawn in the icon sheet");

  // Lit with no spec picked, and with one.
  await chipFor(main, "Start from scratch").click();
  await pickedChip(main, "Start from scratch").waitFor();
  assert.equal(await card.isEnabled(), true, "lit with no spec picked");
  await chipFor(main, "demo").click();
  await pickedChip(main, "demo").waitFor();
  assert.equal(await card.isEnabled(), true, "lit with a spec picked");

  // A launch with the spec still picked names no spec: Dead Code takes none.
  await card.click();
  await main.getByRole("button", { name: "Start Clear out dead code" }).click();
  const launch = collect(s).actions.find((a) => a.i === "__launch");
  assert.ok(launch, "the send carries a launch");
  assert.deepEqual({ skill: launch.skill, workflow: launch.workflow }, { skill: "plan2code-dead-code", workflow: "dead-code" });
  assert.ok(!launch.spec, `a Dead Code launch names no spec: ${JSON.stringify(launch)}`);
});

test("the UI Prototype card sits in Useful any time with its screen icon, is lit with or without a spec, and launches with the picked spec", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project: tempProject(DRAFT_PROJECT) });
  const main = await toTheMenu(s);
  await hideUnavailable(main, false);
  const card = lightOf(main, "/plan2code-ui-prototype");
  await card.waitFor();

  const group = main.locator("section.dash-group").filter({ has: s.page.locator("h3", { hasText: /^Useful any time$/ }) });
  assert.equal(await group.locator("code", { hasText: /^\/plan2code-ui-prototype$/ }).count(), 1, "the card is in the Useful any time group");
  assert.match(await textOf(card), /Utility/i, "it wears the Utility chip (drawn in capitals)");
  assert.match(await textOf(card), /Prototype a screen/, "it has its title");
  assert.equal(await card.locator("use").getAttribute("href"), "#ci-ui-prototype", "its icon is the framed screen");
  assert.equal(await s.page.locator("symbol#ci-ui-prototype").count(), 1, "the screen symbol is drawn in the icon sheet");

  // Lit with no spec picked, and with one.
  await chipFor(main, "Start from scratch").click();
  await pickedChip(main, "Start from scratch").waitFor();
  assert.equal(await card.isEnabled(), true, "lit with no spec picked");
  await chipFor(main, "demo").click();
  await pickedChip(main, "demo").waitFor();
  assert.equal(await card.isEnabled(), true, "lit with a spec picked");

  // A launch with the spec picked carries it: the save list starts there.
  await card.click();
  await main.getByRole("button", { name: "Start Prototype a screen" }).click();
  const launch = collect(s).actions.find((a) => a.i === "__launch");
  assert.ok(launch, "the send carries a launch");
  assert.deepEqual(
    { skill: launch.skill, workflow: launch.workflow, spec: launch.spec },
    { skill: "plan2code-ui-prototype", workflow: "ui-prototype", spec: "specs/demo" }
  );
});

// What a person would see break: a spec not documented yet offers nothing to
// read, or its Map and Plan draft tabs stay up for a spec that has an
// overview (or for no spec at all).
test("a spec not documented yet shows its Map and Plan draft as tabs, and a documented one shows only Overview", async (t) => {
  const project = tempProject({
    ...DRAFT_PROJECT,
    "specs/demo/pathfinder/map.md": "# Map: demo\n\n**Status:** Cleared\n\nWho votes for lunch.\n",
    "specs/done/overview.md": "# Overview: done\n\nAll written up.\n",
    "specs/done/phase-1.md": "- [ ] **Task 1.1:** x\n",
  });
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project });
  const main = await toTheMenu(s);
  const tab = (name) => s.page.locator("#views .view-tab", { hasText: new RegExp(`^${name}$`) });

  await chipFor(main, "demo").click();
  await pickedChip(main, "demo").waitFor();
  await tab("Map").waitFor();
  await tab("Plan draft").waitFor();
  assert.equal(await tab("Overview").count(), 0, "no overview.md, no Overview tab");

  await tab("Plan draft").click();
  await main.getByRole("heading", { name: "Plan draft", exact: true }).waitFor();
  assert.match(await textOf(main), /specs\/demo\/PLAN-DRAFT-20261017\.md · read-only/);
  assert.match(await textOf(main), /A lunch vote for the team\./);
  await tab("Map").click();
  await main.getByRole("heading", { name: "Map", exact: true }).waitFor();
  assert.match(await textOf(main), /specs\/demo\/pathfinder\/map\.md · read-only/);
  assert.match(await textOf(main), /Who votes for lunch\./);

  // The documented spec trades both for its Overview, and the open Map tab,
  // gone with them, sends the person home.
  await tab("Dashboard").click();
  await chipFor(main, "done").click();
  await pickedChip(main, "done").waitFor();
  await tab("Overview").waitFor();
  assert.ok(
    await until(async () => (await tab("Map").count()) === 0 && (await tab("Plan draft").count()) === 0),
    "the Map and Plan draft tabs go"
  );

  await chipFor(main, "Start from scratch").click();
  await pickedChip(main, "Start from scratch").waitFor();
  assert.ok(await until(async () => (await tab("Overview").count()) === 0), "no spec, no spec tabs");
});

test("the first-ever wake-up offers no Skip button, and Escape still ends it", async (t) => {
  fs.rmSync(path.join(HOME, "looks.json"), { force: true });
  t.after(seeFirstRunDialogs);
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project: tempProject(DRAFT_PROJECT) });
  await s.page.locator("#wake").waitFor();
  assert.equal(await s.page.getByRole("button", { name: "Skip the intro" }).isVisible(), false);
  await skipWake(s.page);
  // The same press must not close the Welcome that opens behind it.
  await s.page.locator("#welcome-modal").waitFor();
});

test("Escape after the waking click ends the first wake-up and leaves the Welcome open", async (t) => {
  fs.rmSync(path.join(HOME, "looks.json"), { force: true });
  t.after(seeFirstRunDialogs);
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project: tempProject(DRAFT_PROJECT) });
  await s.page.locator("#wake").click();
  await skipWake(s.page);
  await s.page.locator("#welcome-modal").waitFor();
});

// What a person would see break: the intro cannot be skipped, or it replays
// on every reload of the same tab.
test("Skip the intro ends the first-open wake-up at once, and a reload of the tab does not play it again", async (t) => {
  savedLooksFile(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project: tempProject(DRAFT_PROJECT) });
  const skip = s.page.getByRole("button", { name: "Skip the intro" });
  await skip.click();
  await skip.waitFor({ state: "hidden" });
  await s.page.locator("#main").getByRole("heading", { name: "What are we doing today?" }).waitFor();

  await s.page.reload({ waitUntil: "domcontentloaded" });
  await s.page.locator("#main").getByRole("heading", { name: "What are we doing today?" }).waitFor();
  assert.equal(await skip.isVisible(), false, "the intro does not play again in this tab");
});

// A project with no spec, only a handoff written for it (the Handoff skill's
// file pair under the test's own handoffs folder), removed with the test.
const HANDOFF_DOC = "# Handoff: Lunch vote\n\n## Next task\n\nWire the vote button to the tally.\n\n## Notes\n\nA long body line.\n";
function handoffProject(t, workflow = "quick-task", skill = `plan2code-${workflow}`) {
  const project = tempProject({ "AGENTS.md": "# AGENTS.md\n\nA small demo project.\n" });
  const made = cli(["handoff", "new", "--workflow", workflow, "--skill", skill, "--title", "Lunch vote"], { cwd: project }).json;
  fs.writeFileSync(made.path, HANDOFF_DOC);
  t.after(() => {
    fs.rmSync(made.path, { force: true });
    fs.rmSync(made.path.replace(/\.md$/, ".json"), { force: true });
  });
  return { project, made };
}

async function openHandoffMenu(t, env, workflow, skill) {
  const { project, made } = handoffProject(t, workflow, skill);
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project, env });
  const main = await toTheMenu(s);
  const chip = chipFor(main, "Lunch vote");
  await chip.waitFor();
  return { s, main, chip, made };
}

// What a person would see break: the preview names a step that picking it up
// does not start (a Handoff skill's document goes to Quick task).
test("a handoff the Handoff skill wrote says Quick task, in its preview and its Delete dialog", async (t) => {
  const { s, main, chip } = await openHandoffMenu(t, undefined, "handoff");
  await chip.click();
  assert.match(await main.locator(".handoff-preview-meta").textContent(), / · for Quick task$/);
  await main.getByRole("button", { name: "Delete", exact: true }).click();
  assert.match(await s.page.locator("#delete-facts").textContent(), /StartsQuick task$/);
});

for (const [workflow, skill, title] of [
  ["document", "plan2code-2-document", "Document"],
  ["implement-review", "plan2code-3-implement-review", "Implement + Review"],
]) {
  test(`a handoff that starts ${title} says so, in its preview and its Delete dialog`, async (t) => {
    const { s, main, chip } = await openHandoffMenu(t, undefined, workflow, skill);
    await chip.click();
    assert.ok((await main.locator(".handoff-preview-meta").textContent()).endsWith(` · for ${title}`));
    await main.getByRole("button", { name: "Delete", exact: true }).click();
    assert.ok((await s.page.locator("#delete-facts").textContent()).endsWith(`Starts${title}`));
  });
}

// What a person would see break: a handoff is not offered when it is all the
// project has, or picking it still shows the skill cards beside the preview.
test("a handoff shows as a dashed Handoff chip even with no spec, and picking it swaps the cards for a preview of four buttons", async (t) => {
  const { main, chip } = await openHandoffMenu(t);
  assert.match(await textOf(chip), /Handoff/i, "the chip is labeled Handoff");
  assert.equal(await chip.getAttribute("aria-current"), "false", "a handoff is offered, not picked for you");
  assert.equal(await styleOf(chip, "borderTopStyle"), "dashed", "the chip's border is dashed");
  assert.ok(await lightOf(main, "/plan2code-1-plan").isVisible(), "the cards show before a handoff is picked");

  await chip.click();
  assert.equal(await chip.getAttribute("aria-current"), "true");
  await main.getByRole("heading", { name: "Lunch vote" }).waitFor();
  assert.match(await textOf(main), /Wire the vote button to the tally\./, "the preview quotes the Next task");
  for (const name of ["Pick it up here", "Read it all", "Copy for a new conversation", "Delete"]) {
    assert.equal(await main.getByRole("button", { name, exact: true }).count(), 1, `the preview has ${name}`);
  }
  assert.equal(await lightOf(main, "/plan2code-1-plan").count(), 0, "the skill cards give way to the preview");
  assert.equal(await main.getByRole("switch", { name: "Hide unavailable skills" }).count(), 0, "and so does their toggle");
  assert.match(await main.locator(".handoff-preview-meta").textContent(), / · for Quick task$/, "it names the step it starts");
});

// What a person would see break: Pick it up here sends nothing, or sends more
// than the handoff's id.
test("Pick it up here sends a pickup naming the handoff, and the page turns to its launch screen", async (t) => {
  const { s, main, chip, made } = await openHandoffMenu(t);
  await chip.click();
  await main.getByRole("button", { name: "Pick it up here" }).click();
  const got = collect(s);
  const pick = got.actions.find((a) => a.i === "__pickup");
  assert.deepEqual({ type: pick?.type, handoff: pick?.handoff }, { type: "pickup", handoff: made.id });
  assert.match(got.resume, /--workflow quick-task$/, "the CLI read the handoff's own workflow");
  await main.getByRole("heading", { name: "Waking up Lunch vote" }).waitFor();
});

// What a person would see break: Read it all opens nothing, or Copy puts the
// wrong words on the clipboard.
test("Read it all opens the handoff's text, and Copy puts a prompt naming its file on the clipboard", async (t) => {
  const { s, main, chip, made } = await openHandoffMenu(t);
  await s.context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(s.url).origin });
  await chip.click();

  await main.getByRole("button", { name: "Read it all" }).click();
  const reader = s.page.locator("#handoff-modal");
  await reader.getByText("A long body line.").waitFor();
  await s.page.keyboard.press("Escape");
  await reader.waitFor({ state: "hidden" });

  const copy = main.getByRole("button", { name: "Copy for a new conversation" });
  await copy.click();
  await main.getByRole("button", { name: "Copied" }).waitFor();
  const text = await s.page.evaluate(() => navigator.clipboard.readText());
  assert.match(text, /^Read the handoff at .*\.md and carry on with its Next task\.$/);
  assert.ok(text.includes(made.id), `the prompt names the handoff's file: ${text}`);
});

// Under the app, "a new conversation" is this console's own wording for what
// New Session does, so the handoff's copy button says "another session"
// instead, still naming the same clipboard prompt.
test("under the app, a handoff's copy button says Copy for another session, and still works", async (t) => {
  const { s, main, chip } = await openHandoffMenu(t, { PLAN2CODE_IN_APP: "1" });
  await s.context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(s.url).origin });
  await chip.click();
  assert.equal(await main.getByRole("button", { name: "Copy for a new conversation" }).count(), 0, "no classic-mode wording under the app");
  const copy = main.getByRole("button", { name: "Copy for another session" });
  await copy.click();
  await main.getByRole("button", { name: "Copied" }).waitFor();
  await copy.waitFor();
});

// What a person would see break: Delete asks for a name, or sends a spec
// delete instead of the handoff's.
test("a handoff's Delete asks once in its own dialog and sends a delete naming the handoff", async (t) => {
  const { s, main, chip, made } = await openHandoffMenu(t);
  await chip.click();
  await main.getByRole("button", { name: "Delete", exact: true }).click();
  const dialog = s.page.locator("#delete-modal");
  await dialog.waitFor();
  assert.equal(await textOf(s.page.locator("#delete-title")), "Delete this handoff?");
  assert.equal(await s.page.locator("#delete-warn-handoff").isVisible(), true, "the warning says where handoffs live");
  assert.equal(await s.page.locator("#delete-confirm").isHidden(), true, "no name to type");
  await s.page.locator("#delete-go").click();
  const action = collect(s).actions.find((a) => a.i === "__delete");
  assert.deepEqual({ type: action?.type, handoff: action?.handoff, spec: action?.spec }, { type: "delete", handoff: made.id, spec: undefined });
});

// A dashboard with no agent behind it (the one after a loop, or an agent that
// ended): a pick there was saved and then read by nobody.
test("with the agent closed, Start, a handoff's pick-up and the deletes are off with New Session beside them", async (t) => {
  const { s, main, chip } = await openHandoffMenu(t, { PLAN2CODE_IN_APP: "1" });
  const app = await frameInFakeApp(s);
  await chip.click();
  const button = (name) => main.getByRole("button", { name, exact: true });
  assert.equal(await button("Pick it up here").isDisabled(), false);
  await app({ plan2code: "agent-state", state: "ended", generation: 1, reason: "the loop is over" });
  await main.locator(".confirm-closed").waitFor();
  assert.equal(await button("Pick it up here").isDisabled(), true);
  assert.equal(await button("Delete").isDisabled(), true);
  assert.equal(await button("Read it all").isDisabled(), false, "reading needs no agent");
  await main.locator(".confirm-closed button").click();
  assert.equal(await s.page.evaluate(() => window.__told.filter((m) => m.plan2code === "new-session").length), 1);

  await app({ plan2code: "agent-state", state: "running", generation: 2 });
  await main.locator(".confirm-closed").waitFor({ state: "detached" });
  assert.equal(await button("Pick it up here").isDisabled(), false, "a fresh agent takes picks again");
});

test("with the agent closed, Implement's Start is off until its Loop box is ticked, which the app can run by itself", async (t) => {
  const project = tempProject({
    "AGENTS.md": "# AGENTS.md\n\nA small demo project.\n",
    "specs/ready/overview.md": "# Overview\n\n## Phase Checklist\n\n- [ ] Phase 1: One\n",
    "specs/ready/phase-1.md": "# Phase 1\n\n- [ ] **Task 1.1:** One\n",
  });
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project, env: { PLAN2CODE_IN_APP: "1" } });
  const main = await toTheMenu(s);
  const app = await frameInFakeApp(s);
  await app({ plan2code: "agent-state", state: "ended", generation: 1, reason: "the loop is over" });
  await main.locator(".spec-chip-del").waitFor();
  assert.equal(await main.locator(".spec-chip-del").isDisabled(), true, "no agent to delete a spec");
  assert.equal(await s.page.locator("#btn-stop").getAttribute("aria-disabled"), "true", "a stop nobody collects would hold the loop back");
  await lightOf(main, "/plan2code-3-implement").click();
  const start = main.locator(".confirm-actions .btn.primary");
  await start.waitFor();
  assert.equal(await start.isDisabled(), true);
  assert.equal(await main.locator(".confirm-closed").isVisible(), true);
  await main.locator(".confirm-loop input").check();
  assert.equal(await start.isDisabled(), false);
  assert.equal(await main.locator(".confirm-closed").isVisible(), false);
  await start.click();
  await main.getByRole("heading", { name: "Set up the loop" }).waitFor();
});

// A newer release on record, so a console that boots now has an update to
// announce (the check reads this file for an hour instead of asking the
// network). The file is put back as the suite had it.
function aNewerReleaseExists(t) {
  const file = path.join(HOME, "update-check.json");
  const before = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, JSON.stringify({ checkedAt: Date.now(), latest: "99.0.0" }));
  t.after(() => fs.writeFileSync(file, before));
}

// What a person would see break: the banner shows on a build's page, or the
// dashboard never offers it.
test("the update banner shows on the dashboard only, and its dismiss hides it", async (t) => {
  aNewerReleaseExists(t);
  const browser = await suite.browser();
  const build = await openSession(browser, { t, workflow: "implement", payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
  const dash = await openSession(browser, { t, workflow: "dashboard", payload: MENU, project: tempProject(DRAFT_PROJECT) });
  const main = await toTheMenu(dash);
  const banner = main.getByRole("button", { name: /Update available · v99\.0\.0/ });
  await banner.waitFor();
  // The build's server booted under the same record; a later frame has landed
  // on its page by the time this text shows, and it still has no banner.
  build.post({ agent: { status: "working", activity: "Task 1 of 1, one more look" } });
  await build.page.getByText("Task 1 of 1, one more look").first().waitFor();
  assert.equal(await build.page.getByText("Update available").count(), 0, "a build's page has no banner");

  await main.getByRole("button", { name: "Dismiss until next time" }).click();
  await banner.waitFor({ state: "hidden" });
});

// Under the desktop app (PLAN2CODE_IN_APP=1) the banner shows too: the modal
// points at the bar's Update and restart first, and keeps the command as the
// fallback, run outside the app, then the app reopened.
test("under the app, the update banner shows and its steps are worded for the app", async (t) => {
  aNewerReleaseExists(t);
  const dash = await openSession(await suite.browser(), {
    t,
    workflow: "dashboard",
    payload: MENU,
    project: tempProject(DRAFT_PROJECT),
    env: { PLAN2CODE_IN_APP: "1" },
  });
  const main = await toTheMenu(dash);
  await main.getByRole("button", { name: /Update available · v99\.0\.0/ }).click();
  const modal = dash.page.locator("#update-modal");
  await modal.waitFor();
  await modal.locator("#update-step-run strong", { hasText: "Update and restart" }).waitFor();
  await modal.getByText("a terminal outside the app", { exact: false }).waitFor();
  await modal.getByText("close the app and open it again", { exact: false }).waitFor();
  assert.equal(await modal.locator("#update-command code").textContent(), "plan2code update");
});

// Same reasoning for the dashboard's own red-meter banner: under the app it
// must point at New Session, never at starting a new console session.
test("under the app, the dashboard's red-meter banner points at New Session", async (t) => {
  const dash = await openSession(await suite.browser(), {
    t,
    workflow: "dashboard",
    payload: MENU,
    project: tempProject(DRAFT_PROJECT),
    env: { PLAN2CODE_IN_APP: "1" },
  });
  const main = await toTheMenu(dash);
  dash.post({ run: { event: "implement-phase", id: "phase-1", tasks: 30 } });
  await main.getByText("Press New Session at the top of the window to start the agent fresh.").waitFor();
  assert.equal(await main.getByText("Starting a new console session").count(), 0, "no classic-mode wording under the app");
});

// What a person would see break: two dashboard tabs of one session, on
// different picks, keep taking the workspace's folders back from each other.
test("two dashboard tabs on different picks leave the workspace scope with the last pick and ask for it no more", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project: tempProject(DRAFT_PROJECT) });
  const mainA = await toTheMenu(s);
  const second = await s.context.newPage();
  second.on("pageerror", (e) => s.errors.push(e.message));
  await second.goto(s.url, { waitUntil: "domcontentloaded" });
  const mainB = await toTheMenu({ page: second });
  const asks = { a: 0, b: 0 };
  s.page.on("request", (r) => r.method() === "POST" && r.url().endsWith("/workspace/scope") && asks.a++);
  second.on("request", (r) => r.method() === "POST" && r.url().endsWith("/workspace/scope") && asks.b++);
  const scopeOf = () => s.page.evaluate(async () => (await (await fetch("/workspace?check=1", { cache: "no-store" })).json()).scope || "");
  assert.equal(await scopeOf(), "specs/demo", "both tabs opened on the spec");

  // The second tab moves to Start from scratch: its folders become the project's own.
  await chipFor(mainB, "Start from scratch").click();
  await pickedChip(mainB, "Start from scratch").waitFor();
  assert.ok(await until(async () => (await scopeOf()) === ""), "the scope followed the second tab");

  // The first tab keeps its pick and takes a frame from the agent after the change.
  s.post({ menu: { ...MENU.menu, note: "A second look from the agent." } });
  await mainA.getByText("A second look from the agent.").waitFor();
  assert.equal(await pickedChip(mainA, "demo").count(), 1, "the first tab still has its own pick");
  assert.equal(asks.a, 0, "the tab that did not move never asked for its own scope back");
  assert.equal(asks.b, 1, "the tab that moved asked once");
  assert.equal(await scopeOf(), "", "the scope stays with the last pick");
});

// What a person would see break: Planny is rebuilt on every screen change, so
// his animation restarts as the launch becomes the work.
test("the pose pane a launch shows is the very element the starting and waiting screens keep, and the waiting pane shows the agent's activity", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project: tempProject(DRAFT_PROJECT) });
  const main = await toTheMenu(s);
  await lightOf(main, "/plan2code-1-plan").click();
  await main.getByRole("button", { name: "Start Plan" }).click();

  // The launching screen, with its pose; mark that exact element.
  const pane = s.page.locator("#main > [data-pose]");
  await pane.waitFor();
  const pose = await pane.getAttribute("data-pose");
  await pane.evaluate((el) => (el.__sameElement = true));

  // The agent resumes the session as Plan: the starting screen reuses the pane.
  const got = collect(s);
  const args = got.resume.slice(`node "${CONSOLE_CLI}" `.length).split(" ");
  assert.equal(cli(args, { cwd: s.project }).status, 0);
  await main.getByRole("heading", { name: "Starting Plan" }).waitFor();
  assert.equal(await pane.getAttribute("data-pose"), pose, "the same pose carries into the starting screen");
  assert.equal(await pane.evaluate((el) => el.__sameElement === true && el.isConnected), true, "the pane was kept, not rebuilt");

  // The agent starts work and says what it is doing: the waiting screen shows it,
  // still in the same pane.
  s.post({ agent: { status: "working", activity: "Reading the plan draft" } });
  await main.getByText("Reading the plan draft").waitFor();
  assert.equal(await pane.evaluate((el) => el.__sameElement === true && el.isConnected), true, "the pane survives into the waiting screen");
  s.post({ agent: { status: "working", activity: "Writing the first questions" } });
  await main.getByText("Writing the first questions").waitFor();
  assert.equal(await pane.evaluate((el) => el.__sameElement === true && el.isConnected), true, "and survives each state frame after it");
});

// What a person would see break: a quick-task build points at a Plan tab that
// does not open, or another skill's page gains a pointer it has no list for.
test("a quick-task build's waiting pane points at its Plan tab, and a plan session with the same tab gets no pointer", async (t) => {
  const plan = { id: "plan", title: "Plan", blocks: [{ id: "steps", state: "settled", md: "## Steps\n\n- [ ] **1.** Wire the vote button" }] };
  const working = { agent: { status: "working", activity: "Step 1 of 1" } };
  const s = await openSession(await suite.browser(), { t, workflow: "quick-task", payload: { docs: [plan], ...working } });
  const pane = s.page.locator("#main > .waiting-pane");
  await pane.waitFor();
  const jump = pane.getByRole("button", { name: "Plan", exact: true });
  await jump.waitFor();
  await jump.click();
  await s.page.locator("#main").getByText("Wire the vote button").waitFor();

  const other = await openSession(await suite.browser(), { t, workflow: "plan", payload: { docs: [plan], ...working } });
  const otherPane = other.page.locator("#main > .waiting-pane");
  await otherPane.waitFor();
  assert.equal(await otherPane.getByRole("button", { name: "Plan", exact: true }).count(), 0, "a plan session has no live task list to point at");
});

// A project with a drafted plan (demo), a documented spec (ready) and one
// paused mid-build with a Plan change brief waiting (paused).
const NOTE_PROJECT = {
  ...DRAFT_PROJECT,
  "specs/ready/overview.md": "# Overview\n\n## Phase Checklist\n\n- [ ] Phase 1: One\n",
  "specs/ready/phase-1.md": "# Phase 1\n\n- [ ] **Task 1.1:** One\n",
  "specs/paused/overview.md": "# Overview\n\n## Phase Checklist\n\n- [/] Phase 1: One\n",
  "specs/paused/phase-1.md":
    "# Phase 1\n\n- [x] **Task 1.1:** One\n- [ ] **Task 1.2:** Two\n\n## Notes\n\n### Paused 2026-10-27\n**Plan change:** add a phase first\n",
  // A folder of only saved prototypes: Quick Task opens it on a recap, not an idea box.
  "specs/protos/prototypes/board.html": "<!doctype html><title>Board</title>\n",
  "specs/protos/prototypes/board.md": "# Board\n\nThe chosen variant.\n",
};

const noteSwitch = (main) => main.getByRole("checkbox", { name: "Start with a note from your Notebook" });

// Picks `chip` in the picker, opens `command`'s card and says whether its
// confirm pane offers the switch; Back returns to the menu.
async function offersNote(main, chip, command) {
  await chipFor(main, chip).click();
  await pickedChip(main, chip).waitFor();
  const card = lightOf(main, command);
  if (!(await card.isVisible()) || (await card.isDisabled())) return null;
  await card.click();
  await main.getByRole("button", { name: "Back" }).waitFor();
  const shows = (await noteSwitch(main).count()) === 1;
  await main.getByRole("button", { name: "Back" }).click();
  await main.getByRole("heading", { name: "What are we doing today?" }).waitFor();
  return shows;
}

test("the Notebook switch shows on Start fresh for Pathfinder, Plan and Quick Task, on Quick Task with a spec picked, and on Revise plan only with no brief waiting", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project: tempProject(NOTE_PROJECT) });
  const main = await toTheMenu(s);
  await hideUnavailable(main, false);
  for (const command of ["/plan2code-0-pathfinder", "/plan2code-1-plan", "/plan2code-quick-task"]) {
    assert.equal(await offersNote(main, "Start from scratch", command), true, `${command} on Start fresh`);
  }
  assert.equal(await offersNote(main, "demo", "/plan2code-1-plan"), false, "Plan on a picked spec");
  assert.equal(await offersNote(main, "ready", "/plan2code-quick-task"), true, "Quick Task on a picked spec it launches untargeted");
  assert.equal(await offersNote(main, "protos", "/plan2code-quick-task"), false, "Quick Task on a folder of saved prototypes opens on a recap");
  assert.equal(await offersNote(main, "ready", "/plan2code-1b-revise-plan"), true, "Revise plan with no brief waiting");
  assert.equal(await offersNote(main, "paused", "/plan2code-1b-revise-plan"), false, "Revise plan with a brief waiting");
  assert.equal(await offersNote(main, "ready", "/plan2code-3-implement"), false, "Implement never");
  assert.equal(await offersNote(main, "Start from scratch", "/plan2code-xray"), false, "a utility never");
  assert.equal(await offersNote(main, "Start from scratch", "/plan2code-diagnose"), true, "Diagnose on Start fresh");
  assert.equal(await offersNote(main, "ready", "/plan2code-diagnose"), true, "Diagnose on a picked spec");
  assert.equal(await offersNote(main, "Start from scratch", "/plan2code-ui-prototype"), true, "UI Prototype on Start fresh");
  assert.equal(await offersNote(main, "ready", "/plan2code-ui-prototype"), false, "UI Prototype on a picked spec");
});

test("the switch lists the Notebook's tabs beside a preview: an empty tab grayed, five ticks at most, a Long tab note, and + note: on the command", async (t) => {
  const project = tempProject(DRAFT_PROJECT);
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project });
  createTab(s.project, "Empty");
  const big = createTab(s.project, "Big").id;
  const small = createTab(s.project, "Small").id;
  saveNote(s.project, big, "# Big idea\n\n" + "x".repeat(52 * 1024));
  for (let i = 0; i < 7; i++) addImage(s.project, big, JPEG);
  saveNote(s.project, small, "A small **idea**.");
  markTabSent(s.project, small, { workflow: "plan" });

  const main = await toTheMenu(s);
  await chipFor(main, "Start from scratch").click();
  await pickedChip(main, "Start from scratch").waitFor();
  await lightOf(main, "/plan2code-0-pathfinder").click();
  const toggle = noteSwitch(main);
  assert.equal(await toggle.isChecked(), false, "off by default");
  const cmd = main.locator(".confirm-cmd");
  assert.equal(await cmd.locator(".confirm-cmd-note").isHidden(), true);
  await toggle.check();

  const tabs = main.locator(".confirm-note-tabs");
  await tabs.locator(".confirm-note-tab").nth(2).waitFor();
  const tab = (name) => tabs.locator(".confirm-note-tab", { has: s.page.locator(".confirm-note-tab-name", { hasText: new RegExp(`^${name}$`) }) });
  assert.equal(await tab("Empty").isDisabled(), true, "an empty tab cannot be picked");
  assert.ok(parseFloat(await styleOf(tab("Empty"), "opacity")) < 1, "and is grayed");
  assert.equal(await tab("Big").isEnabled(), true);
  assert.equal(await tab("Small").locator(".notepad-sent-badge").count(), 1, "a sent tab shows its badge");
  assert.equal(await tab("Big").locator(".notepad-sent-badge").count(), 0);

  // Small: its text, rendered, and no Long tab note.
  await tab("Small").click();
  const preview = main.locator(".confirm-note-preview");
  await preview.locator("strong", { hasText: "idea" }).waitFor();
  assert.equal(await preview.locator(".confirm-note-long").count(), 0);
  assert.equal(await textOf(cmd.locator(".confirm-cmd-note")), "+ note: Small");

  // Big: over 50 KB, seven pictures, the first five ticked.
  await tab("Big").click();
  await preview.locator(".md-h", { hasText: "Big idea" }).waitFor();
  assert.match(await textOf(preview.locator(".confirm-note-long")), /^Long tab: /);
  assert.equal(await textOf(cmd.locator(".confirm-cmd-note")), "+ note: Big");
  const ticks = preview.locator(".confirm-note-pic input[type=checkbox]");
  assert.equal(await ticks.count(), 7);
  const states = async () => ticks.evaluateAll((bs) => bs.map((b) => (b.checked ? "x" : b.disabled ? "-" : "o")).join(""));
  assert.equal(await states(), "xxxxx--", "the first five ticked, no more can be");
  await ticks.nth(1).uncheck();
  await until(async () => (await states()) === "xoxxxoo", 3000);
  await ticks.nth(6).check();
  await until(async () => (await states()) === "x-xxx-x", 3000);

  // Off again: no note on the command line.
  await noteSwitch(main).uncheck();
  await until(async () => await cmd.locator(".confirm-cmd-note").isHidden(), 3000);
  assert.equal(await tabs.count(), 0);
});

test("the switch reads the Notebook again when it closes, and starts off again after Back", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project: tempProject(DRAFT_PROJECT) });
  const keep = createTab(s.project, "Keep").id;
  const gone = createTab(s.project, "Gone").id;
  saveNote(s.project, keep, "first words");
  saveNote(s.project, gone, "soon deleted");

  const main = await toTheMenu(s);
  await chipFor(main, "Start from scratch").click();
  await pickedChip(main, "Start from scratch").waitFor();
  await lightOf(main, "/plan2code-1-plan").click();
  await noteSwitch(main).check();
  const tabs = main.locator(".confirm-note-tabs");
  const tab = (name) => tabs.locator(".confirm-note-tab", { has: s.page.locator(".confirm-note-tab-name", { hasText: new RegExp(`^${name}$`) }) });
  await tab("Keep").click();
  const preview = main.locator(".confirm-note-preview");
  await preview.getByText("first words").waitFor();
  assert.equal(await preview.getAttribute("role"), "region");

  // Changed in the Notebook while the pane is open: closing it reads again.
  saveNote(s.project, keep, "second words");
  deleteTab(s.project, gone);
  await s.page.click("#btn-notepad");
  await s.page.locator("#notepad-modal[open]").waitFor();
  await s.page.click("#notepad-close");
  await preview.getByText("second words").waitFor();
  await until(async () => (await tab("Gone").count()) === 0, 5000);
  assert.equal(await textOf(main.locator(".confirm-cmd-note")), "+ note: Keep", "the pick survives a read that still has its tab");

  // Back, then the same card again: the switch is off and nothing is picked.
  await main.getByRole("button", { name: "Back" }).click();
  await main.getByRole("heading", { name: "What are we doing today?" }).waitFor();
  await lightOf(main, "/plan2code-1-plan").click();
  assert.equal(await noteSwitch(main).isChecked(), false);
  assert.equal(await main.locator(".confirm-cmd-note").isHidden(), true);
  assert.equal(await tabs.count(), 0);
});

// The cards of a group as rows: each card's left edge and width, grouped by
// the top edge it sits at. Null while a redraw is replacing the cards (a card
// with no box), so `until` reads it as not settled yet.
async function cardRows(grid) {
  const rows = new Map();
  for (const card of await grid.locator(":scope > .dash-card").all()) {
    const box = await card.boundingBox();
    if (!box) return null;
    const top = Math.round(box.y);
    if (!rows.has(top)) rows.set(top, []);
    rows.get(top).push({ x: Math.round(box.x), w: Math.round(box.width) });
  }
  return [...rows.keys()].sort((a, b) => a - b).map((k) => rows.get(k));
}

test("every group keeps one card width and leaves no card alone on a row, at each Card width setting", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project: tempProject(DRAFT_PROJECT) });
  await s.page.setViewportSize({ width: 2400, height: 1000 });
  const main = await toTheMenu(s);
  await hideUnavailable(main, false);
  const utilities = main
    .locator("section.dash-group")
    .filter({ has: s.page.locator("h3", { hasText: /^Useful any time$/ }) })
    .locator(".dash-grid");
  await utilities.waitFor();
  const count = await utilities.locator(":scope > .dash-card").count();
  assert.ok(count >= 9, `the utilities hold enough cards to wrap: ${count}`);

  for (const width of ["narrow", "comfortable", "wide", "ultrawide"]) {
    await s.page.evaluate((w) => (document.documentElement.dataset.width = w), width);
    // What card-rows.js picks for this many cards at the grid's width: the
    // first row holds that many, so a new utility card never breaks this.
    // When no column count avoids a short last row (13 cards two across),
    // a lone last card passes only then, sitting at the left edge.
    let rows, want;
    const settled = await until(async () => {
      const box = await utilities.boundingBox();
      rows = box && (await cardRows(utilities));
      if (!rows) return false;
      const pick = steadyColumns(rows.flat().length, Math.round(box.width));
      want = pick.cols;
      const last = rows[rows.length - 1];
      const lastOk = last.length >= 2 || (pick.center && last.length === 1 && Math.abs(last[0].x - box.x) <= 2);
      // Every row, the short last one too, starts at the grid's left edge.
      const leftOk = rows.every((r) => Math.abs(r[0].x - box.x) <= 2);
      return rows.length > 1 && leftOk && rows[0].length === want && rows.slice(0, -1).every((r) => r.length >= 2) && lastOk && new Set(rows.flat().map((c) => c.w)).size === 1;
    });
    assert.ok(settled, `at ${width}, ${want} across, every row holding two cards or more, all one width: ${JSON.stringify(rows)}`);
  }
});

// First run: until a skill has been launched from this machine, the dashboard
// offers one call to action. The role line is held and Learning "Not set up"
// waits at the bottom; after the first launch the quiet line shows.
function savedLooksFile(t, looks) {
  const file = path.join(HOME, "looks.json");
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ looks }));
  t.after(seeFirstRunDialogs);
}

test("before the first launch the dashboard holds the role line and draws Learning at the bottom", async (t) => {
  savedLooksFile(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  const project = tempProject(DRAFT_PROJECT);
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project });
  const main = await toTheMenu(s);
  assert.equal(await main.locator(".dash-extras").count(), 0, "no optional extras on the first dashboard");
  assert.equal(await main.locator(".dash-nudge").filter({ hasText: "role" }).count(), 0, "and no role banner");
  await main.locator(".learn-row.is-not-set-up").waitFor();
  assert.equal(await main.locator(".learn-row.is-top").count(), 0, "Learning Not set up is not at the top");
  assert.equal(await main.locator(".learn-row.is-bottom.is-not-set-up").count(), 1, "it sits at the bottom");
  assert.doesNotMatch(await main.locator(".learn-row .btn").first().getAttribute("class"), /primary/, "with a plain button");
});

test("after the first launch one quiet line offers the role and Learning, and a launch sets the flag", async (t) => {
  savedLooksFile(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  const project = tempProject(DRAFT_PROJECT);
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project });
  const main = await toTheMenu(s);
  assert.equal(await main.locator(".dash-extras").count(), 0);
  const planCard = main.getByRole("button").filter({ has: s.page.locator("code", { hasText: /^\/plan2code-1-plan$/ }) });
  await planCard.click();
  await main.getByRole("button", { name: "Start Plan" }).click();
  assert.ok(
    await until(() => s.page.evaluate(async () => ((await (await fetch("/looks")).json()).looks || {}).skillLaunched === true)),
    "the first launch saved the flag"
  );
  // Back to default keeps it.
  const kept = await s.page.evaluate(async () => {
    const { resetLooks, looks } = await import("/looks.js");
    resetLooks();
    return (await import("/looks.js")).looks.skillLaunched;
  });
  assert.equal(kept, true, "Back to default never clears the flag");
});

test("with the flag set the dashboard shows the quiet extras line", async (t) => {
  savedLooksFile(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION, skillLaunched: true });
  const project = tempProject(DRAFT_PROJECT);
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project });
  const main = await toTheMenu(s);
  const line = main.locator(".dash-extras");
  await line.waitFor();
  assert.match(await textOf(line), /Two optional extras: set your role, switch on Learning\./);
});

// The Loop box: Implement's and Review's confirm panes carry a Loop checkbox
// that opens the desktop app's matching loop setup screen in place of a
// launch. NOTE_PROJECT's documented spec (ready) is the only one here, so the
// picker opens on it and Implement's card is lit.
const LOOP_PROJECT = {
  "AGENTS.md": DRAFT_PROJECT["AGENTS.md"],
  "specs/ready/overview.md": NOTE_PROJECT["specs/ready/overview.md"],
  "specs/ready/phase-1.md": NOTE_PROJECT["specs/ready/phase-1.md"],
};

const IMPLEMENT_LOOP_BOX = "Build every phase unattended (Implementation Loop)";
const REVIEW_LOOP_BOX = "Review and fix in rounds (Review Loop)";
const REVIEW_BOX = "Review each phase with a fresh agent before sign-off";


// The dashboard on LOOP_PROJECT, under the app (PLAN2CODE_IN_APP=1, framed
// by a fake app) or in a plain browser, with the picker on `ready`.
async function openLoopMenu(t, { inApp }) {
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "dashboard",
    payload: MENU,
    project: tempProject(LOOP_PROJECT),
    ...(inApp ? { env: { PLAN2CODE_IN_APP: "1" } } : {}),
  });
  const main = await toTheMenu(s);
  if (inApp) await frameInFakeApp(s);
  await pickedChip(main, "ready").waitFor();
  return { s, main };
}

// Opens `command`'s card on the menu, landing on its confirm pane.
async function openPane(main, command) {
  await lightOf(main, command).click();
  await main.getByRole("button", { name: "Back" }).waitFor();
}

async function backToMenu(main) {
  await main.getByRole("button", { name: "Back" }).click();
  await main.getByRole("heading", { name: "What are we doing today?" }).waitFor();
}

// A checkbox's own `disabled`, read in the page: Playwright's isDisabled()
// also counts aria-disabled.
const disabledOf = (box) => box.evaluate((input) => input.disabled);

// What the page holds in `page.<key>`, read through its own state module.
const pageField = (s, key) =>
  s.page.evaluate(async (name) => {
    const { page } = await import(new URL("state.js", document.baseURI).href);
    return JSON.parse(JSON.stringify(page[name] ?? null));
  }, key);

// Sets `loop` on the page's copy of the session state and redraws, the way a
// state frame from a loop-driven session would. The server only locks
// implement, implement-review and review sessions with `open --loop`, so the
// dashboard's pane is driven from the page.
async function setLoop(s, loop) {
  await s.page.evaluate(async (value) => {
    const { page, redraw } = await import(new URL("state.js", document.baseURI).href);
    page.S = { ...page.S, loop: value };
    redraw();
  }, loop);
}

test("under the app, Implement's Loop box is enabled, grays the Review box and swaps the command and Start while ticked", async (t) => {
  const { main } = await openLoopMenu(t, { inApp: true });
  await openPane(main, "/plan2code-3-implement");

  const loop = main.getByRole("checkbox", { name: IMPLEMENT_LOOP_BOX });
  const review = main.getByRole("checkbox", { name: REVIEW_BOX });
  const cmd = main.locator(".confirm-cmd code");
  assert.equal(await disabledOf(loop), false, "the Loop box is enabled in the app");
  assert.equal(await loop.isChecked(), false, "the Loop box starts unticked");
  assert.equal(await main.locator(".confirm-loop-off").count(), 0, "no reason line while it is enabled");
  const command = await textOf(cmd);
  assert.match(command, /^\/plan2code-3-implement/);
  await main.getByRole("button", { name: "Start Implement" }).waitFor();

  await loop.check();
  assert.equal(await disabledOf(review), true, "ticking Loop grays the Review box");
  assert.equal(await textOf(cmd), "Desktop app only");
  await main.getByRole("button", { name: "Set up Implementation Loop" }).waitFor();
  assert.equal(await main.getByRole("button", { name: "Start Implement" }).count(), 0, "Start names the loop");

  await loop.uncheck();
  assert.equal(await disabledOf(review), false, "unticking Loop gives the Review box back");
  assert.equal(await textOf(cmd), command, "the command line comes back");
  await main.getByRole("button", { name: "Start Implement" }).waitFor();
  assert.equal(await main.getByRole("button", { name: "Set up Implementation Loop" }).count(), 0);
});

test("each checkbox on Implement's and Review's cards has its icon before the words", async (t) => {
  const { s, main } = await openLoopMenu(t, { inApp: true });
  for (const id of ["ci-review", "ci-loop"]) {
    assert.equal(await s.page.locator(`symbol#${id}`).count(), 1, `${id} is drawn in the icon sheet`);
  }
  // The icon a checkbox's label draws, which sits between the box and its text.
  const iconOf = (name) =>
    main.getByRole("checkbox", { name }).evaluate((input) => input.nextElementSibling?.querySelector("use")?.getAttribute("href") ?? null);

  await openPane(main, "/plan2code-3-implement");
  assert.equal(await iconOf(REVIEW_BOX), "#ci-review", "a magnifying glass before Review");
  assert.equal(await iconOf(IMPLEMENT_LOOP_BOX), "#ci-loop", "looping arrows before Loop");
  await backToMenu(main);

  await openPane(main, "/plan2code-review");
  assert.equal(await iconOf(REVIEW_LOOP_BOX), "#ci-loop", "the same arrows on Review's card");
});

test("under the app, Start on Implement with Loop ticked opens the Implementation Loop setup for the picked spec", async (t) => {
  const { s, main } = await openLoopMenu(t, { inApp: true });
  await openPane(main, "/plan2code-3-implement");
  await main.getByRole("checkbox", { name: IMPLEMENT_LOOP_BOX }).check();
  await main.getByRole("button", { name: "Set up Implementation Loop" }).click();

  await s.page.locator("#loop-start").waitFor();
  assert.equal((await pageField(s, "loopSetup"))?.spec, "specs/ready");
  assert.equal(await textOf(main.locator(".confirm-spec code")), "specs/ready", "the setup screen names the picker's spec");
  assert.equal(s.wait(1).code, 10, "nothing was launched");
});

test("under the app, Review's Loop box is enabled and Start opens the Review Loop setup with the spec filled in", async (t) => {
  const { s, main } = await openLoopMenu(t, { inApp: true });
  await openPane(main, "/plan2code-review");

  const loop = main.getByRole("checkbox", { name: REVIEW_LOOP_BOX });
  assert.equal(await disabledOf(loop), false, "the Loop box is enabled in the app");
  await main.getByRole("button", { name: "Start Review" }).waitFor();
  await loop.check();
  await main.getByRole("button", { name: "Set up Review Loop" }).click();

  await s.page.locator("#review-loop-start").waitFor();
  const setup = await pageField(s, "reviewLoopSetup");
  assert.equal(setup?.spec, "specs/ready", "the setup opened for the picker's spec");
  assert.equal(setup?.form?.spec, "specs/ready", "the picker's spec fills the setup's spec");
  assert.equal(s.wait(1).code, 10, "nothing was launched");
});

test("outside the app, both Loop boxes are grayed with the desktop-app line, and Start still launches", async (t) => {
  // A launch ends the menu, so each pane gets a session of its own.
  // Review's card takes no spec, so its launch carries none.
  for (const [command, name, title, skill, spec] of [
    ["/plan2code-3-implement", IMPLEMENT_LOOP_BOX, "Implement", "plan2code-3-implement-review", "specs/ready"],
    ["/plan2code-review", REVIEW_LOOP_BOX, "Review", "plan2code-review", undefined],
  ]) {
    const { s, main } = await openLoopMenu(t, { inApp: false });
    await openPane(main, command);
    const loop = main.getByRole("checkbox", { name });
    assert.equal(await disabledOf(loop), true, `${title}'s Loop box is grayed outside the app`);
    await loop.click({ force: true });
    assert.equal(await loop.isChecked(), false, "a press on the grayed box ticks nothing");
    assert.equal(await textOf(main.locator(".confirm-loop-off")), "Runs only in the Plan2Code desktop app.");
    if (title === "Implement") assert.equal(await disabledOf(main.getByRole("checkbox", { name: REVIEW_BOX })), false, "the Review box stays usable");
    await main.getByRole("button", { name: `Start ${title}` }).click();

    const launch = collect(s).actions.find((a) => a.i === "__launch");
    assert.ok(launch, `Start launched ${title}`);
    assert.deepEqual({ skill: launch.skill, spec: launch.spec }, { skill, spec });
  }
});

test("no Implementation Loop or Review Loop card is drawn, in the app or outside it", async (t) => {
  for (const inApp of [true, false]) {
    const { main } = await openLoopMenu(t, { inApp });
    await hideUnavailable(main, false);
    const titles = (await main.locator(".dash-card .dash-card-title").allInnerTexts()).map((title) => title.trim());
    assert.ok(titles.includes("Implement") && titles.includes("Review"), `the cards the boxes ride on are drawn: ${titles.join(", ")}`);
    for (const gone of ["Implementation Loop", "Review Loop"]) {
      assert.equal(titles.includes(gone), false, `no ${gone} card ${inApp ? "in the app" : "outside it"}`);
    }
  }
});

test("while a loop runs, both Loop boxes are grayed with the running line", async (t) => {
  const { s, main } = await openLoopMenu(t, { inApp: true });
  for (const [command, name] of [
    ["/plan2code-3-implement", IMPLEMENT_LOOP_BOX],
    ["/plan2code-review", REVIEW_LOOP_BOX],
  ]) {
    await openPane(main, command);
    const loop = main.getByRole("checkbox", { name });
    assert.equal(await disabledOf(loop), false, `${command}'s box is enabled before the loop starts`);

    await setLoop(s, { driving: true });
    const reason = main.locator(".confirm-loop-off");
    await reason.waitFor();
    assert.equal(await textOf(reason), "A loop is running. Stop it from the banner at the top of the window first.");
    assert.equal(await disabledOf(loop), true, `${command}'s box is grayed while a loop runs`);
    await loop.click({ force: true });
    assert.equal(await loop.isChecked(), false, "a press on the grayed box ticks nothing");

    await setLoop(s, null);
    await reason.waitFor({ state: "detached" });
    await backToMenu(main);
  }
});

// The same boxes on a handoff's preview: a handoff for Implement, Implement +
// Review or Review offers them beside Pick it up here, for the handoff's spec.
async function openLoopHandoff(t, workflow, skill, { inApp = true, spec = "specs/ready", second = "" } = {}) {
  const project = tempProject(LOOP_PROJECT);
  const write = (title) => {
    const h = cli(["handoff", "new", "--workflow", workflow, "--skill", skill, "--title", title, ...(spec ? ["--spec", spec] : [])], { cwd: project }).json;
    fs.writeFileSync(h.path, HANDOFF_DOC.replace("Lunch vote", title));
    t.after(() => {
      fs.rmSync(h.path, { force: true });
      fs.rmSync(h.path.replace(/\.md$/, ".json"), { force: true });
    });
    return h;
  };
  const made = write("Lunch vote");
  // Another handoff for the same step, for a test that moves between the two.
  if (second) write(second);
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "dashboard",
    payload: MENU,
    project,
    ...(inApp ? { env: { PLAN2CODE_IN_APP: "1" } } : {}),
  });
  const main = await toTheMenu(s);
  const answer = inApp ? await frameInFakeApp(s) : null;
  await chipFor(main, "Lunch vote").click();
  await main.locator(".handoff-preview").waitFor();
  return { s, main, made, answer };
}

const told = (s, kind) => s.page.evaluate((name) => window.__told.filter((m) => m.plan2code === name), kind);

// What a person would see break: a handoff for Implement can only build one
// phase, so the loop is out of reach from the card.
test("under the app, a handoff for Implement offers Loop, which opens the loop setup for its spec and names the handoff in Start", async (t) => {
  const { s, main, made, answer } = await openLoopHandoff(t, "implement", "plan2code-3-implement");
  const loop = main.getByRole("checkbox", { name: IMPLEMENT_LOOP_BOX });
  const review = main.getByRole("checkbox", { name: REVIEW_BOX });
  assert.equal(await disabledOf(loop), false, "the Loop box is enabled in the app");
  assert.equal(await loop.isChecked(), false, "and starts unticked");
  assert.equal(await main.locator(".handoff-loop-note").isVisible(), false, "no loop line until it is ticked");

  await loop.check();
  assert.equal(await disabledOf(review), true, "ticking Loop grays the Review box");
  assert.match(await textOf(main.locator(".handoff-loop-note")), /^The loop works from the spec and the code, and does not read this handoff's notes/);
  assert.equal(await main.getByRole("button", { name: "Pick it up here" }).count(), 0, "the button names the loop instead");
  await main.getByRole("button", { name: "Set up Implementation Loop" }).click();

  const start = s.page.locator("#loop-start");
  await start.waitFor();
  assert.equal((await pageField(s, "loopSetup"))?.spec, "specs/ready", "the setup is for the handoff's spec");
  await main.getByRole("button", { name: "Back" }).click();
  await main.locator(".handoff-preview").waitFor();
  assert.equal(await loop.isChecked(), true, "Back returns to the handoff as it was left");

  await main.getByRole("button", { name: "Set up Implementation Loop" }).click();
  await start.waitFor();
  await answer({ plan2code: "loop-facts", facts: { permissionMode: "skip", promptSupport: true } });
  await s.page.waitForFunction(() => document.getElementById("loop-start")?.disabled === false);
  await start.click();
  await s.page.waitForFunction(() => window.__told.some((m) => m.plan2code === "loop-start"));
  assert.deepEqual(await told(s, "loop-start"), [{ plan2code: "loop-start", spec: "specs/ready", handoff: made.id }]);
  assert.equal(s.wait(1).code, 10, "nothing was picked up by the page itself");
});

test("under the app, a handoff for Review offers the Review Loop, with no Review box, and names the handoff in Start", async (t) => {
  const { s, main, made, answer } = await openLoopHandoff(t, "review", "plan2code-review");
  assert.equal(await main.getByRole("checkbox", { name: REVIEW_BOX }).count(), 0, "a review is not reviewed again");
  await main.getByRole("checkbox", { name: REVIEW_LOOP_BOX }).check();
  await main.getByRole("button", { name: "Set up Review Loop" }).click();
  const start = s.page.locator("#review-loop-start");
  await start.waitFor();
  assert.equal((await pageField(s, "reviewLoopSetup"))?.form?.spec, "specs/ready", "the handoff's spec fills the setup");
  await answer({ plan2code: "review-loop-facts", facts: { agent: "claude", agentLabel: "Claude Code", helpers: true, strengthsMapped: true, running: false, promptSupport: true, notifyKind: "query", notifyUrl: "", notifyParam: "message" } });
  // The temp project may hold files git has not seen: agree to the first commit if asked.
  const agree = s.page.locator("#review-loop-agree");
  if (await agree.count()) await agree.check();
  await s.page.waitForFunction(() => document.getElementById("review-loop-start")?.disabled === false);
  await start.click();
  await s.page.waitForFunction(() => window.__told.some((m) => m.plan2code === "review-loop-start"));
  assert.equal((await told(s, "review-loop-start"))[0].handoff, made.id);
});

test("a handoff's Review box opens as the handoff was written, and picking it up follows the box", async (t) => {
  for (const [workflow, skill, starts, flips] of [
    ["implement", "plan2code-3-implement", false, "implement-review"],
    ["implement-review", "plan2code-3-implement-review", true, "implement"],
  ]) {
    const { s, main, made } = await openLoopHandoff(t, workflow, skill, { inApp: false });
    const review = main.getByRole("checkbox", { name: REVIEW_BOX });
    assert.equal(await review.isChecked(), starts, `${workflow}'s box opens ${starts ? "ticked" : "unticked"}`);
    assert.equal(await disabledOf(main.getByRole("checkbox", { name: IMPLEMENT_LOOP_BOX })), true, "Loop is grayed outside the app");
    assert.equal(await textOf(main.locator(".confirm-loop-off")), "Runs only in the Plan2Code desktop app.");
    await review.setChecked(!starts);
    await main.getByRole("button", { name: "Pick it up here" }).click();
    const got = collect(s);
    const pick = got.actions.find((a) => a.i === "__pickup");
    assert.deepEqual({ handoff: pick?.handoff, review: pick?.review }, { handoff: made.id, review: !starts });
    assert.match(got.resume, new RegExp(`--workflow ${flips} --spec specs/ready$`));
  }
});

test("a handoff's Loop box is grayed when its spec is gone, its tick never follows to another chip, and other handoffs have no boxes", async (t) => {
  const { main } = await openLoopHandoff(t, "implement", "plan2code-3-implement", { second: "Snack vote" });
  await main.getByRole("checkbox", { name: IMPLEMENT_LOOP_BOX }).check();
  await main.getByRole("button", { name: "Set up Implementation Loop" }).waitFor();
  await chipFor(main, "Snack vote").click();
  await main.locator(".handoff-preview").getByRole("heading", { name: "Snack vote" }).waitFor();
  assert.equal(await main.getByRole("checkbox", { name: IMPLEMENT_LOOP_BOX }).isChecked(), false, "the other handoff starts unticked");
  assert.equal(await main.getByRole("button", { name: "Pick it up here" }).count(), 1, "and its button picks it up");

  const gone = await openLoopHandoff(t, "implement", "plan2code-3-implement", { spec: "specs/deleted" });
  assert.equal(await disabledOf(gone.main.getByRole("checkbox", { name: IMPLEMENT_LOOP_BOX })), true, "no spec, nothing to build");
  assert.ok((await textOf(gone.main.locator(".confirm-loop-off"))).length > 0, "and the reason shows");

  // A review needs no spec, so its Loop box stays, and the line says the setup is not for the lost one.
  const review = await openLoopHandoff(t, "review", "plan2code-review", { spec: "specs/deleted" });
  await review.main.getByRole("checkbox", { name: REVIEW_LOOP_BOX }).check();
  assert.match(await textOf(review.main.locator(".handoff-loop-note")), /^specs\/deleted is gone, so choose what to review on the setup screen\. The loop works from/);

  const quick = await openLoopHandoff(t, "quick-task", "plan2code-quick-task");
  assert.equal(await quick.main.locator(".handoff-preview input[type=checkbox]").count(), 0, "Quick task offers no loop");
});

// A set-up project carrying the repository's own skills: two in
// .claude/skills/ (one whose name is markup) and one in .agents/skills/.
const LOCAL_PROJECT = {
  "AGENTS.md": "# AGENTS.md\n\nA small demo project.\n",
  ".claude/skills/demo/SKILL.md": '---\nname: demo\ndescription: Runs the demo.\nargument-hint: "[a file]"\n---\n\n# demo\n',
  ".claude/skills/markup/SKILL.md": "---\nname: <b>bold</b>\ndescription: A name that looks like HTML.\n---\n\n# markup\n",
  ".agents/skills/other/SKILL.md": "---\nname: other\ndescription: Another one.\n---\n\n# other\n",
};

test("local skills show last on the dashboard and the rail as text, and Start sends a local-skill launch with the input", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project: tempProject(LOCAL_PROJECT) });
  const main = await toTheMenu(s);

  const groups = main.locator(".dash-group");
  await groups.first().waitFor();
  assert.equal(await groups.last().locator(".dash-group-title").textContent(), "Local skills", "the Local skills group comes last");
  const cards = groups.last().locator(".dash-card");
  assert.equal(await cards.count(), 3, "one card per local skill");
  // The markup name is drawn as its characters, never as a <b>.
  const markup = cards.filter({ has: s.page.locator("code", { hasText: /^\.claude\/skills\/markup$/ }) });
  assert.equal(await textOf(markup.locator(".dash-card-title")), "<b>bold</b>");
  assert.equal(await main.locator(".dash-group b").count(), 0, "no element made from a skill's name");

  const rail = s.page.locator("#sidebar");
  assert.equal(await rail.locator(".rail-group").last().locator(".rail-title").textContent(), "Local skills", "the rail's last group is Local skills");
  assert.equal(await rail.locator(".rail-group").last().locator(".rail-item").count(), 3);

  // Its Start pane offers the input box, with the skill's argument-hint as the placeholder.
  await cards.filter({ has: s.page.locator("code", { hasText: /^\.claude\/skills\/demo$/ }) }).click();
  const box = main.getByRole("textbox", { name: "Starting input (optional)" });
  assert.equal(await box.getAttribute("placeholder"), "[a file]");
  await box.fill("  the README  ");
  await main.getByRole("button", { name: "Start demo" }).click();

  const got = collect(s);
  const launch = got.actions.find((a) => a.i === "__launch");
  assert.ok(launch, `the send carries a launch: ${JSON.stringify(got.actions)}`);
  assert.deepEqual(
    { workflow: launch.workflow, local: launch.local, skill: launch.skill, input: launch.input, spec: launch.spec },
    { workflow: "local-skill", local: ".claude/skills/demo", skill: "demo", input: "the README", spec: undefined }
  );
  assert.match(got.resume, /--workflow local-skill$/, `the resume opens the local-skill workflow: ${got.resume}`);
});

// A local skill's Start is the same send as a built-in's, so it follows the
// agent the same way: dropped, the menu comes back; closed, the button is off.
test("a local skill's Start comes back when the agent drops it and is off once the agent closes, with the typed input kept", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project: tempProject(LOCAL_PROJECT), env: { PLAN2CODE_IN_APP: "1" } });
  const main = await toTheMenu(s);
  const app = await frameInFakeApp(s);
  const pick = () => main.locator(".dash-card").filter({ has: s.page.locator("code", { hasText: /^\.claude\/skills\/demo$/ }) }).click();
  const box = main.getByRole("textbox", { name: "Starting input (optional)" });
  const start = main.getByRole("button", { name: "Start demo" });
  await pick();
  await box.fill("the README");
  await start.click();
  await main.getByRole("heading", { name: /^Waking up / }).waitFor();
  collect(s);
  s.post(MENU);
  await s.page.locator("#banner").getByText("demo did not start. Pick it again when you are ready.").waitFor();

  await pick();
  assert.equal(await box.inputValue(), "the README");
  assert.equal(await start.isDisabled(), false);
  await app({ plan2code: "agent-state", state: "ended", generation: 1, reason: "the loop is over" });
  await main.locator(".confirm-closed").waitFor();
  assert.equal(await start.isDisabled(), true, "no agent to run it");
  assert.equal(await box.inputValue(), "the README");
  await app({ plan2code: "agent-state", state: "running", generation: 2 });
  await main.locator(".confirm-closed").waitFor({ state: "detached" });
  assert.equal(await start.isDisabled(), false, "a fresh agent takes picks again");
});

test("a project with no local skills shows no Local skills group on the dashboard or the rail", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project: tempProject(DRAFT_PROJECT) });
  const main = await toTheMenu(s);
  await main.locator(".dash-group").first().waitFor();
  const titles = await main.locator(".dash-group-title").allTextContents();
  assert.ok(titles.length > 0 && !titles.includes("Local skills"), `no Local skills group: ${titles.join(", ")}`);
  const rail = await s.page.locator("#sidebar .rail-title").allTextContents();
  assert.ok(rail.length > 0 && !rail.some((r) => r.includes("Local skills")), `no Local skills on the rail: ${rail.join(", ")}`);
});

test("a local skill named like a built-in lights only its own card and rail item when picked and launched", async (t) => {
  const project = tempProject({
    ...DRAFT_PROJECT,
    ".claude/skills/plan2code-1-plan/SKILL.md": "---\nname: plan2code-1-plan\ndescription: The repository's own plan skill.\n---\n\n# plan\n",
  });
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: MENU, project });
  const main = await toTheMenu(s);
  const rail = s.page.locator("#sidebar");
  const localRail = rail.locator(".rail-group").last().locator(".rail-item");
  await localRail.first().waitFor();
  const builtinRail = rail.locator(".rail-item").filter({ has: s.page.locator("span", { hasText: /^Plan$/ }) });

  // Picked from the rail: only the local item is current, and the Start pane is the local one.
  await localRail.first().click();
  await main.getByRole("textbox", { name: "Starting input (optional)" }).waitFor();
  assert.equal(await localRail.first().getAttribute("aria-current"), "true", "the local rail item is picked");
  assert.equal(await rail.locator('.rail-item[aria-current="true"]').count(), 1, "no built-in rail item is picked with it");
  assert.equal(await builtinRail.count(), 1, "the built-in Plan rail item is drawn");

  await main.getByRole("button", { name: "Start plan2code-1-plan" }).click();
  const got = collect(s);
  const launch = got.actions.find((a) => a.i === "__launch");
  assert.deepEqual({ workflow: launch.workflow, local: launch.local, spec: launch.spec }, { workflow: "local-skill", local: ".claude/skills/plan2code-1-plan", spec: undefined });
  // Only the local item shows as starting; the built-in Plan item does not.
  await rail.locator(".rail-mark.staged").first().waitFor();
  assert.equal(await rail.locator(".rail-mark.staged").count(), 1, "one rail item is starting");
  assert.equal(await builtinRail.locator(".rail-mark.staged").count(), 0, "the built-in Plan item is not starting");
});
