// Page tests for how a session ends and comes back: the finished screen and
// its buttons, Stop and Stop with a handoff, and a page that loses its server
// and finds it again after a resume. Run with:
// node --test scripts/test-web-console-page-session.mjs
//
// Each test drives the real console in a real Chrome or Edge through
// scripts/page-test-helpers.mjs: one browser for the file, a fresh console
// session per test.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { frameInFakeApp, pageSuite, openSession, itemCard, drawn, textOf, tempProject , fillBox, boxValue, sendAsk, styleOf, quiet, skipWake, waitInPage } from "./page-test-helpers.mjs";
import { cli, until, HOME, CONSOLE_VERSION } from "./web-console-test-helpers.mjs";
import { STOP_HANDOFF_REPLY, HOME_REPLY, HOME_OFF_TITLES } from "../src/web-console/public/answers.js";
import { CHAT_OFFLINE_TEXT } from "../src/web-console/public/chat.js";
// How long the page waits without contact before it calls itself offline:
// the page's own constant, so this file never drifts from it.
import { GONE_AFTER_MS } from "../src/web-console/public/screens/core.js";

const suite = pageSuite(test);


// The banner the page raises when it loses its server mid-session.
const LOST_CONTACT = /Not connected right now. Nothing you have typed is lost./;

// A plan session on the person's turn, the way an agent opens one: one text
// question and the agent listening.
const PLAN_QUESTION = {
  items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name for the export." }],
  agent: { status: "waiting" },
};

// The agent's side of `stop`, leaving the browser context open (s.stop()
// closes it, which would hide what the page does next).
async function stopServer(s) {
  cli(["stop", "--session", s.sid, "--force"], { cwd: s.project });
  assert.ok(await until(async () => !(await s.answers()), 5000), "the server still answers after stop");
}

// A server that dies without the agent's stop (a crash): `stop --all` kills
// this project's servers without ending a finished session, which a named
// stop after a real finish would.
async function crashServer(s) {
  cli(["stop", "--all"], { cwd: s.project });
  assert.ok(await until(async () => !(await s.answers()), 5000), "the server still answers after the crash");
}

// The one send `wait` hands the agent; fails the test when nothing arrived.
function collect(s) {
  const got = s.wait(10);
  assert.equal(got.code, 0, `nothing was sent (wait exit ${got.code}): ${got.message || ""}`);
  return got;
}

// A diagnosis as Diagnose writes it, for the finish screen's report box.
const DIAGNOSIS = [
  "# Diagnosis: CSV export drops rows",
  "",
  "**Date:** 2026-11-10",
  "**Status:** Diagnosed",
  "",
  "## The Cause",
  "",
  "`exportCsv` stops at the first empty cell. **Proven**",
  "",
  "## Suggested Fix",
  "",
  "Skip empty cells instead of breaking. **Size:** Small (Quick Task)",
  "",
].join("\n");

// Local helper: checks `fn` keeps returning true for `ms`. A sleep would
// prove nothing; this fails the moment the page shows what it must not.
async function holds(fn, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!(await fn())) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
  return true;
}

test("the finished screen shows the next command with --web, copies it, turns Send off, and Back to the dashboard reaches the agent", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await s.context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(s.url).origin });
  s.post({
    settle: true,
    finish: {
      headline: "The plan is written",
      body: "Everything is under `specs/audit-export/`. Read `PLAN.md` first.",
      command: "/plan2code-2-document",
      dashboard: true,
    },
  });
  const main = s.page.locator("#main");
  await main.getByRole("heading", { name: "The plan is written" }).waitFor();

  const shown = main.locator("code").filter({ hasText: /^\/plan2code-2-document --web$/ });
  assert.equal(await shown.count(), 1, "the command is shown once, with --web appended");
  // The Copy that belongs to this command: the innermost block holding both,
  // whatever wraps them.
  // (`has` is matched inside each candidate, so these start from the page.)
  const code = s.page.locator("code").filter({ hasText: /^\/plan2code-2-document --web$/ });
  const copy = s.page.getByRole("button", { name: "Copy", exact: true });
  await main.locator("*", { has: code }).filter({ has: copy }).last().getByRole("button", { name: "Copy", exact: true }).click();
  await waitInPage(s.page, async () => (await navigator.clipboard.readText()) === "/plan2code-2-document --web");
  assert.equal(await s.page.evaluate(() => navigator.clipboard.readText()), "/plan2code-2-document --web");

  assert.equal(await s.page.locator("#btn-send").isDisabled(), true, "Send is still on after the finish");

  await main.getByRole("button", { name: "Back to the dashboard" }).click();
  const got = collect(s);
  assert.equal(got.type, "submit");
  assert.deepEqual(
    got.actions.map(({ i, type }) => ({ i, type })),
    [{ i: "__dashboard", type: "dashboard" }]
  );
});

// A diagnosed bug often goes into another team's ticket system instead of
// being fixed here, so Diagnose's finish shows the whole saved write-up and
// copies it, word for word, as Markdown.
test("a Diagnose finish shows the saved report in full above Next step, and Copy report copies its Markdown", async (t) => {
  const project = tempProject({ "specs/csv-export-drops-rows/DIAGNOSIS-20261110.md": DIAGNOSIS });
  const s = await openSession(await suite.browser(), { t, workflow: "diagnose", project, payload: { agent: { status: "working" } } });
  await s.context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(s.url).origin });
  s.post({
    docs: [
      {
        id: "cause",
        title: "The cause",
        saved: "specs/csv-export-drops-rows/DIAGNOSIS-20261110.md",
        blocks: [{ id: "diagnosis", file: "specs/csv-export-drops-rows/DIAGNOSIS-20261110.md" }],
      },
    ],
  });
  s.post({
    settle: true,
    finish: {
      headline: "The bug is diagnosed",
      body: "The cause is proven.",
      command: "/plan2code-quick-task specs/csv-export-drops-rows",
      doc: "cause",
      dashboard: true,
    },
  });
  const main = s.page.locator("#main");
  await main.getByRole("heading", { name: "The bug is diagnosed" }).waitFor();

  const report = main.locator(".handoff-report");
  await report.waitFor();
  await report.getByRole("heading", { name: "Diagnosis: CSV export drops rows" }).waitFor();
  assert.ok(await report.getByRole("heading", { name: "Suggested Fix" }).isVisible(), "the report is not shown in full");
  const above = await s.page.evaluate(() => {
    const box = document.querySelector("#main .handoff-report");
    const next = document.querySelector("#main .handoff-step");
    return Boolean(box && next && box.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING);
  });
  assert.ok(above, "the report does not sit above Next step");
  // It scrolls, so a keyboard must be able to reach it.
  await s.page.getByRole("region", { name: "Bug report" }).focus();
  assert.ok(await s.page.evaluate(() => document.activeElement?.classList.contains("handoff-report-body")), "the report text takes no keyboard focus");

  // Printed, it comes out whole rather than cut at its on-screen height.
  await s.page.emulateMedia({ media: "print" });
  assert.equal(await styleOf(main.locator(".handoff-report-body"), "maxHeight"), "none", "the printed report is cut short");
  await s.page.emulateMedia({ media: "screen" });

  await report.getByRole("button", { name: "Copy report" }).click();
  // The Windows clipboard hands text back with CRLF line ends.
  await waitInPage(s.page, async (want) => (await navigator.clipboard.readText()).replace(/\r\n/g, "\n") === want, DIAGNOSIS);
});

// A finish that saved nothing (a bug that did not reproduce) has no report,
// and no other workflow's finish grows one from its doc.
test("no report box on a Diagnose finish without a saved doc, nor on another workflow's finish", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "diagnose", payload: { agent: { status: "working" } } });
  s.post({ docs: [{ id: "cause", title: "The cause", blocks: [{ id: "repro", md: "## Reproduction\n\nIt passed." }] }] });
  s.post({ finish: { headline: "It did not reproduce", body: "Nothing was kept.", doc: "cause", dashboard: true } });
  await s.page.locator("#main").getByRole("heading", { name: "It did not reproduce" }).waitFor();
  assert.equal(await s.page.locator("#main .handoff-report").count(), 0, "an unsaved diagnosis grew a report box");

  const project = tempProject({ "specs/x/PLAN-DRAFT-20261110.md": "# Plan draft\n" });
  const plan = await openSession(await suite.browser(), { t, workflow: "plan", project, payload: PLAN_QUESTION });
  plan.post({ docs: [{ id: "draft", title: "Draft", saved: "specs/x/PLAN-DRAFT-20261110.md", blocks: [{ id: "d", file: "specs/x/PLAN-DRAFT-20261110.md" }] }] });
  plan.post({ settle: true, finish: { headline: "The plan is written", command: "/plan2code-2-document", doc: "draft", dashboard: true } });
  await plan.page.locator("#main").getByRole("heading", { name: "The plan is written" }).waitFor();
  assert.equal(await plan.page.locator("#main .handoff-report").count(), 0, "a plan finish grew a report box");
});

// A finish card is long: the way home must not hide below its fold. The footer
// carries the same button while the dashboard is on offer and the server is
// there, and not on a pause or a finish that never offered it.
test("the footer offers Back to the dashboard on a finish that offers it, and not on a pause or a finish without it", async (t) => {
  const browser = await suite.browser();
  const s = await openSession(browser, { t, workflow: "plan", payload: PLAN_QUESTION });
  const home = s.page.locator("#btn-dashboard");
  assert.equal(await home.isHidden(), true, "no way home before the session finishes");
  s.post({ settle: true, finish: { headline: "The plan is written", body: "Done.", command: "/plan2code-2-document", dashboard: true } });
  await s.page.locator("#main").getByRole("heading", { name: "The plan is written" }).waitFor();
  await home.waitFor({ state: "visible" });
  await home.click();
  const got = collect(s);
  assert.deepEqual(
    got.actions.map(({ i, type }) => ({ i, type })),
    [{ i: "__dashboard", type: "dashboard" }]
  );
  await s.page.getByRole("button", { name: "Opening the dashboard…" }).first().waitFor();
  assert.equal(await home.isDisabled(), true, "one press locks the button");

  const plain = await openSession(browser, { t, workflow: "plan", payload: PLAN_QUESTION });
  plain.post({ settle: true, finish: { headline: "Nothing else to do", body: "Done." } });
  await plain.page.locator("#main").getByRole("heading", { name: "Nothing else to do" }).waitFor();
  assert.equal(await plain.page.locator("#btn-dashboard").isHidden(), true, "no dashboard on offer, no button");

  const paused = await openSession(browser, { t, workflow: "implement", payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
  paused.post({ finish: { headline: "Paused at Phase 2", command: "/plan2code-3-implement specs/audit-export/overview.md" } });
  await paused.page.locator("#main").getByRole("heading", { name: "Paused at Phase 2" }).waitFor();
  assert.equal(await paused.page.locator("#btn-dashboard").isHidden(), true, "a pause has no dashboard button");
});

// What a person sees break: no Continue here on a finish that names a skill, one
// beside a git command or a pause, one at the red meter level, or a press that
// reaches the agent as anything but the dashboard's own launch.
test("Continue here shows beside a skill's next step while the meter is not red and sends a launch with the skill and spec", async (t) => {
  const browser = await suite.browser();
  const next = { headline: "The plan is documented", command: "/plan2code-3-implement specs/audit-export/overview.md", dashboard: true };
  const s = await openSession(browser, { t, workflow: "document", payload: { agent: { status: "working", activity: "Writing" } } });
  s.post({ finish: next });
  const main = s.page.locator("#main");
  const go = main.getByRole("button", { name: "Continue here" });
  await go.waitFor();
  assert.equal(await go.count(), 1);

  await go.click();
  const got = collect(s);
  assert.deepEqual(got.actions, [
    { i: "__launch", type: "launch", skill: "plan2code-3-implement", workflow: "implement", spec: "specs/audit-export" },
  ]);
  assert.equal(got.reply, "Start Implement (/plan2code-3-implement) for specs/audit-export, right here in this session.");
  // The hop's resume is the dashboard's: the skill's workflow and the spec.
  assert.match(got.resume, /--workflow implement --spec specs\/audit-export$/);
  await main.getByRole("button", { name: "Starting the next skill…" }).waitFor();
  assert.equal(await main.getByRole("button", { name: "Back to the dashboard" }).isDisabled(), true, "one press locks the other buttons");

  // No skill to continue into: a git command, or a pause.
  const git = await openSession(browser, { t, workflow: "quick-task", payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
  git.post({ finish: { headline: "Quick task done", command: "git add -A && git commit -m x -m y", dashboard: true } });
  await git.page.locator("#main").getByRole("heading", { name: "Quick task done" }).waitFor();
  assert.equal(await git.page.getByRole("button", { name: "Continue here" }).count(), 0, "a git command is not a skill");
  const paused = await openSession(browser, { t, workflow: "implement", payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
  paused.post({ finish: { headline: "Paused at Phase 2", command: "/plan2code-3-implement specs/audit-export/overview.md" } });
  await paused.page.locator("#main").getByRole("heading", { name: "Paused at Phase 2" }).waitFor();
  assert.equal(await paused.page.getByRole("button", { name: "Continue here" }).count(), 0, "a pause is not continued");
});

test("Update CHANGELOG first shows beside Commit it now only when the finish asks for it, and sends __changelog", async (t) => {
  const browser = await suite.browser();
  const base = { headline: "Quick task done", command: "git add -A && git commit -m x -m y", commit: true, dashboard: true };
  const plain = await openSession(browser, { t, workflow: "quick-task", payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
  plain.post({ finish: base });
  await plain.page.locator("#main").getByRole("button", { name: "Commit it now" }).waitFor();
  assert.equal(await plain.page.getByRole("button", { name: "Update CHANGELOG first" }).count(), 0, "no flag, no button");

  const s = await openSession(browser, { t, workflow: "quick-task", payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
  s.post({ finish: { ...base, changelog: true } });
  const main = s.page.locator("#main");
  const go = main.getByRole("button", { name: "Update CHANGELOG first" });
  await go.waitFor();
  assert.equal(await main.getByRole("button", { name: "Commit it now" }).count(), 1);
  await go.click();
  assert.deepEqual(collect(s).actions.map(({ i, type }) => ({ i, type })), [{ i: "__changelog", type: "changelog" }]);
  await main.getByRole("button", { name: "Opening Changelog…" }).waitFor();
  assert.equal(await main.getByRole("button", { name: "Commit it now" }).isDisabled(), true, "one press locks the other buttons");
});

// Finalize's next slice: its own section under the commit, one press to Plan.
const SLICE = "specs/audit-export-slice-2";
const SLICE_FINISH = { headline: "The feature is finished", nextSlice: SLICE, dashboard: true };
const SLICE_COMMAND = /^\/plan2code-1-plan specs\/audit-export-slice-2 --web$/;
const finalizing = async (t, finish) => {
  const s = await openSession(await suite.browser(), { t, workflow: "finalize", payload: { agent: { status: "working", activity: "Finishing" } } });
  s.post({ finish });
  await s.page.locator("#main").getByRole("heading", { name: finish.headline }).waitFor();
  return s;
};
const primaries = (s) => s.page.locator("#main .card.handoff button.primary").allTextContents();

test("with a commit offered Commit is the only main button beside Plan the next slice, which launches Plan", async (t) => {
  const s = await finalizing(t, { ...SLICE_FINISH, command: "git add -A && git commit -m x -m y", commit: true });
  const main = s.page.locator("#main");
  const go = main.getByRole("button", { name: "Plan the next slice" });
  await go.waitFor();
  assert.deepEqual(await primaries(s), ["Commit it now"]);
  assert.match(await textOf(main), new RegExp(`The next slice is saved in ${SLICE} and waits on the dashboard`));

  await go.click();
  const got = collect(s);
  assert.deepEqual(got.actions, [{ i: "__launch", type: "launch", skill: "plan2code-1-plan", workflow: "plan", spec: SLICE }]);
  assert.match(got.resume, /--workflow plan --spec specs\/audit-export-slice-2$/);
  await main.getByRole("button", { name: "Starting the next skill…" }).waitFor();
  assert.equal(await main.getByRole("button", { name: "Commit it now" }).isDisabled(), true, "one press locks the other buttons");

  // The launch's resume clears the finish, so the field cannot block later posts.
  cli(["open", "--resume", s.sid, "--no-open", "--workflow", "plan", "--spec", SLICE], { cwd: s.project });
  s.post({ agent: { status: "working", activity: "Reading the brief" } });
});

test("with nothing to commit the slice button is the main one, and the lead says the slice is finished", async (t) => {
  const s = await finalizing(t, SLICE_FINISH);
  await s.page.locator("#main").getByRole("button", { name: "Plan the next slice" }).waitFor();
  assert.deepEqual(await primaries(s), ["Plan the next slice"]);
  const done = await textOf(s.page.locator(".handoff-done-text"));
  assert.match(done, /^This slice is finished\. To start something else/);
  assert.equal(await textOf(s.page.locator("#footer-summary")), "All done. The next slice waits on the dashboard.");
});

test("an ended session shows the next slice's command after the finish's own, with no button", async (t) => {
  const s = await finalizing(t, { ...SLICE_FINISH, command: "git add -A && git commit -m x -m y", commit: true });
  const main = s.page.locator("#main");
  await s.page.route(/\/submit$/, (route) => route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "ended" }) }));
  await main.getByRole("button", { name: "Plan the next slice" }).click();
  await main.locator(".handoff-ended").waitFor();
  assert.equal(await main.getByRole("button", { name: "Plan the next slice" }).count(), 0);
  const codes = await main.locator(".handoff-code").allTextContents();
  assert.match(codes[0], /^git add -A/);
  assert.match(codes[1], SLICE_COMMAND);
  assert.equal(await main.locator("button.primary").count(), 1);
});

test("at the red meter level the slice is a command to copy, not a button", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "finalize", payload: { agent: { status: "working", activity: "Finishing" } } });
  s.post({ run: { event: "implement-phase", id: "phase-1", tasks: 30 } });
  await s.page.locator("#meter-pill[data-level='red']").waitFor();
  s.post({ finish: SLICE_FINISH });
  const main = s.page.locator("#main");
  await main.getByRole("heading", { name: SLICE_FINISH.headline }).waitFor();
  assert.equal(await main.getByRole("button", { name: "Plan the next slice" }).count(), 0);
  assert.equal(await main.locator(".handoff-code").filter({ hasText: SLICE_COMMAND }).count(), 1);
  assert.match(await textOf(main), /To plan it, run this in the terminal, in a new conversation:/);
});

test("a server that is gone leaves the slice's command, and the next step's Copy stays the main one", async (t) => {
  const s = await finalizing(t, { ...SLICE_FINISH, command: "git add -A && git commit -m x -m y", commit: true });
  const main = s.page.locator("#main");
  await crashServer(s);
  await main.locator(".handoff-code").filter({ hasText: SLICE_COMMAND }).waitFor({ timeout: 30000 });
  assert.equal(await main.getByRole("button", { name: "Plan the next slice" }).count(), 0);
  const main1 = main.locator(".card.handoff button.primary");
  assert.equal(await main1.count(), 1);
  assert.equal(await main.locator(".handoff-step button.primary").count(), 1);
});

test("a finalize finish without the field has no next slice and keeps its all-done lead", async (t) => {
  const s = await finalizing(t, { headline: "The feature is finished", dashboard: true });
  assert.equal(await s.page.getByRole("button", { name: "Plan the next slice" }).count(), 0);
  assert.equal(await s.page.getByText("Next slice", { exact: true }).count(), 0);
  assert.match(await textOf(s.page.locator(".handoff-done-text")), /^All done, nothing left to run\./);
  assert.deepEqual(await primaries(s), ["Back to the dashboard"]);
});

// Pressed, then left: the agent's turn had ended, so nothing collects the
// press. The line stops promising it is opening and offers continue instead.
test("a finished screen's press that nothing collects says Plan2Code is not running, with continue as a button under the app", async (t) => {
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "quick-task",
    clock: true,
    payload: { agent: { status: "working", activity: "Task 1 of 1" } },
    env: { PLAN2CODE_IN_APP: "1" },
    init: FAKE_APP_FRAME,
  });
  s.post({ finish: { headline: "Quick task done", command: "git add -A && git commit -m x -m y", commit: true, changelog: true, dashboard: true } });
  const main = s.page.locator("#main");
  await main.getByRole("button", { name: "Update CHANGELOG first" }).click();
  await lineSays(s, /^Opening Changelog…/);
  await s.page.clock.fastForward(200_000);
  await lineSays(s, /^Plan2Code is not running\. Your choice is saved/);
  assert.match(await s.page.locator("#planny").getAttribute("class"), /\bis-adrift\b/);
  const press = s.page.locator("#agent-text .agent-key-btn");
  assert.equal(await press.textContent(), "continue web console");
  await press.click();
  await until(async () => (await toApp(s, "agent-continue")).length === 1, 5000);
});

// A dashboard whose agent stopped answering (its terminal died or sat idle for
// a long while): the sidebar offers to wake it. Under the app that is the
// continue button; in a browser it is the instruction to type it.
const DASH_MENU = { menu: { note: "Pick one." }, agent: { status: "waiting" } };

test("a quiet dashboard agent shows a continue button under the app, which asks the app to type it", async (t) => {
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "dashboard",
    clock: true,
    payload: DASH_MENU,
    env: { PLAN2CODE_IN_APP: "1" },
    init: FAKE_APP_FRAME,
  });
  // The dashboard's wake-up intro covers the page until it is skipped.
  await skipWake(s.page);
  await dismissWelcome(s);
  await s.page.clock.fastForward(200_000);
  await lineSays(s, /^Plan2Code has gone quiet\./);
  assert.match(await s.page.locator("#planny").getAttribute("class"), /\bis-adrift\b/);
  assert.equal(await whatToCheck(s).count(), 1, "the quiet line carries What to check");
  const press = s.page.locator("#agent-text .agent-key-btn");
  assert.equal(await press.textContent(), "continue web console");
  await press.click();
  await until(async () => (await toApp(s, "agent-continue")).length === 1, 5000);
});

test("a quiet dashboard agent in a browser says to type continue in the terminal, with no button", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", clock: true, payload: DASH_MENU });
  await s.page.clock.fastForward(200_000);
  await lineSays(s, /^Plan2Code has gone quiet\./);
  assert.match(await textOf(statusLine(s)), /type continue web console there/);
  assert.equal(await s.page.locator("#agent-text .agent-key-btn").count(), 0, "a browser cannot type into a terminal");
  assert.equal(await s.page.locator("#agent-text .agent-key").count(), 1, "continue shows as a key to type");
});

// A pick nobody collected: the saved-and-waiting screen. Under the app it holds
// a Reconnect to agent button; in a browser its hint says to type continue.
async function pickFromMenu(s) {
  await skipWake(s.page);
  await dismissWelcome(s);
  const main = s.page.locator("#main");
  await main.getByRole("button").filter({ has: s.page.locator("code", { hasText: /^\/plan2code-1-plan$/ }) }).click();
  await main.getByRole("button", { name: "Start Plan" }).click();
  await main.getByRole("heading", { name: /^Waking up / }).waitFor();
  await s.page.clock.fastForward(200_000);
  await main.getByRole("heading", { name: /is saved and waiting$/ }).waitFor();
  return main;
}

test("a saved pick nobody collected offers Reconnect to agent under the app, which asks the app to type continue", async (t) => {
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "dashboard",
    clock: true,
    payload: DASH_MENU,
    env: { PLAN2CODE_IN_APP: "1" },
    init: FAKE_APP_FRAME,
  });
  const main = await pickFromMenu(s);
  assert.match(await textOf(main), /Press Reconnect to agent below\./);
  await main.getByRole("button", { name: "Reconnect to agent", exact: true }).click();
  await until(async () => (await toApp(s, "agent-continue")).length === 1, 5000);
});

test("a saved pick nobody collected says to type continue in a browser, with no button", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", clock: true, payload: DASH_MENU });
  const main = await pickFromMenu(s);
  assert.match(await textOf(main), /Return to the terminal and type continue web console\./);
  assert.equal(await main.getByRole("button", { name: "Reconnect to agent" }).count(), 0);
});

// The Ask tab's red "No agent available" line leads nowhere on its own. Under
// the app a Reconnect to agent button sits left of Send and asks the app to type
// continue; in a browser the line tells the person to.
async function askOffline(s) {
  await s.page.locator("nav").getByRole("button", { name: "Ask", exact: true }).click();
  await s.page.locator("#ask-input").waitFor();
  await s.page.clock.fastForward(200_000);
  await s.page.waitForFunction((t) => document.body.innerText.includes(t), CHAT_OFFLINE_TEXT, { timeout: 10000 });
}

test("the Ask tab offers Reconnect to agent left of Send when no agent is there, under the app", async (t) => {
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "plan",
    clock: true,
    payload: PLAN_QUESTION,
    env: { PLAN2CODE_IN_APP: "1" },
    init: FAKE_APP_FRAME,
  });
  await askOffline(s);
  const row = s.page.locator(".ask-composer");
  const reconnect = row.getByRole("button", { name: "Reconnect to agent", exact: true });
  assert.equal(await reconnect.count(), 1);
  const [r, send] = await Promise.all([reconnect.boundingBox(), row.getByRole("button", { name: "Send", exact: true }).boundingBox()]);
  assert.ok(r.x + r.width <= send.x + 1, "Reconnect to agent sits left of Send");
  assert.equal(await row.getByRole("button", { name: "Send", exact: true }).isDisabled(), true, "Send stays off");
  await reconnect.click();
  await until(async () => (await toApp(s, "agent-continue")).length === 1, 5000);
});

test("the Ask tab in a browser says to type continue in the terminal, with no reconnect button", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", clock: true, payload: PLAN_QUESTION });
  await askOffline(s);
  const row = s.page.locator(".ask-composer");
  assert.equal(await row.getByRole("button", { name: "Reconnect to agent" }).count(), 0);
  assert.match(await textOf(row), /type continue web console in your terminal/i);
});

test("Continue here is hidden once the session meter is red, and the command and fresh-session advice stay", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "implement", payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
  // Ten points: a thirty-task phase scores ten, the red level.
  s.post({ run: { event: "implement-phase", id: "phase-1", tasks: 30 } });
  await s.page.locator("#meter-pill[data-level='red']").waitFor();
  s.post({ finish: { headline: "Phase 1 is done", command: "/plan2code-3-implement specs/audit-export/overview.md", dashboard: true } });
  const main = s.page.locator("#main");
  await main.getByRole("heading", { name: "Phase 1 is done" }).waitFor();
  assert.equal(await main.getByRole("button", { name: "Continue here" }).count(), 0, "Continue here at red");
  assert.ok(await main.locator("code").filter({ hasText: /^\/plan2code-3-implement specs\/audit-export\/overview\.md --web$/ }).count(), "the command stays");
  assert.equal(await closeGuide(s).count(), 1, "the fresh-session advice stays");
});

// Under the desktop app (PLAN2CODE_IN_APP=1) the fresh-session advice in the
// meter's popover and the dashboard's red banner must point at the app's own
// New Session, never a command to copy into a terminal that is not there:
// the popover's is a button filled with the user's highlight color.
test("under the app, the meter popover and the dashboard's red banner point at New Session, not a command", async (t) => {
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "implement",
    payload: { agent: { status: "working", activity: "Task 1 of 1" } },
    env: { PLAN2CODE_IN_APP: "1" },
  });
  s.post({ run: { event: "implement-phase", id: "phase-1", tasks: 30 } });
  const pill = s.page.locator("#meter-pill[data-level='red']");
  await pill.waitFor();
  await pill.click();
  const fresh = s.page.locator("#meter-fresh");
  const press = fresh.getByRole("button", { name: "Start a New Session" });
  await press.waitFor();
  assert.equal(await fresh.locator(".meter-fresh-text").count(), 0, "the button is the whole note, no sentence around it");
  // The page's highlight, resolved the same way the button's fill is.
  const [fill, highlight] = await press.evaluate((n) => {
    const probe = document.createElement("i");
    probe.style.color = "var(--accent)";
    n.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return [getComputedStyle(n).backgroundColor, color];
  });
  assert.equal(fill, highlight, "filled with the user's highlight color");
  assert.equal(await fresh.locator("code").count(), 0, "no command to copy under the app");
});

// The desktop app's frame, as the page sees it: a parent that keeps every
// message posted to it, for the test to read back.
const FAKE_APP_FRAME = () => {
  window.__toApp = [];
  Object.defineProperty(window, "parent", { configurable: true, get: () => ({ postMessage: (m) => window.__toApp.push(m) }) });
};
const toApp = (s, kind) => s.page.evaluate((k) => window.__toApp.filter((m) => m.plan2code === k), kind);

test("under the app, the meter popover's Start a New Session button asks the app for its New Session", async (t) => {
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "implement",
    payload: { agent: { status: "working", activity: "Task 1 of 1" } },
    env: { PLAN2CODE_IN_APP: "1" },
    init: FAKE_APP_FRAME,
  });
  s.post({ run: { event: "implement-phase", id: "phase-1", tasks: 30 } });
  const pill = s.page.locator("#meter-pill[data-level='red']");
  await pill.waitFor();
  await pill.click();
  await s.page.locator("#meter-fresh").getByRole("button", { name: "Start a New Session" }).click();
  await until(async () => (await toApp(s, "new-session")).length === 1, 5000);
  assert.deepEqual(await toApp(s, "new-session"), [{ plan2code: "new-session" }], "a named request, nothing else in it");
});

// A menu option the agent marks `fresh` (Pathfinder's "Start fresh") is a clean
// start: under the app it reads Start New Session and sending it asks the app
// for its New Session; any other option, and the classic console, do not.
const FRESH_MENU = {
  items: [
    {
      id: "q1",
      kind: "menu",
      title: "Next step",
      body: "Continue here, or start fresh?",
      command: "/plan2code-0-pathfinder specs/x/pathfinder",
      options: [
        { k: "1", text: "Row-count ceiling" },
        { k: "2", text: "Start fresh", fresh: true },
      ],
    },
  ],
  agent: { status: "waiting" },
};

test("under the app, a fresh menu option reads Start New Session, and picking another option starts nothing", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "pathfinder", payload: FRESH_MENU, env: { PLAN2CODE_IN_APP: "1" }, init: FAKE_APP_FRAME });
  assert.equal(await s.page.getByRole("radio", { name: /Start New Session/ }).count(), 1, "the app's wording");
  assert.equal(await s.page.getByText("Start fresh", { exact: true }).count(), 0, "replaces the classic one");
  await s.page.getByRole("radio", { name: /Row-count ceiling/ }).check();
  await s.page.click("#btn-send");
  await s.page.locator("#btn-send:has-text('Send to Plan2Code')").waitFor();
  assert.equal((await toApp(s, "new-session")).length, 0, "another option starts nothing");
});

test("under the app, picking the fresh menu option and sending it posts new-session", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "pathfinder", payload: FRESH_MENU, env: { PLAN2CODE_IN_APP: "1" }, init: FAKE_APP_FRAME });
  await s.page.getByRole("radio", { name: /Start New Session/ }).check();
  await s.page.click("#btn-send");
  await until(async () => (await toApp(s, "new-session")).length === 1, 5000);
  assert.deepEqual(await toApp(s, "new-session"), [{ plan2code: "new-session" }], "a named request, nothing else in it");
});

test("outside the app, a fresh menu option keeps its own wording and starts no session", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "pathfinder", payload: FRESH_MENU });
  assert.equal(await s.page.getByRole("radio", { name: /Start New Session/ }).count(), 0);
  await s.page.getByRole("radio", { name: /Start fresh/ }).check();
  await s.page.click("#btn-send");
  await s.page.locator("#btn-send:has-text('Send to Plan2Code')").waitFor();
});

test("under the app, a finish with a skill command offers Start a New Session; outside it does not", async (t) => {
  const inApp = await openSession(await suite.browser(), {
    t,
    workflow: "implement",
    payload: { agent: { status: "working", activity: "Task 1 of 1" } },
    env: { PLAN2CODE_IN_APP: "1" },
    init: FAKE_APP_FRAME,
  });
  inApp.post({ finish: { headline: "A skill next", command: "/plan2code-4-finalize" } });
  await inApp.page.getByRole("heading", { name: "A skill next" }).waitFor();
  await inApp.page.getByRole("button", { name: "Start a New Session" }).click();
  await until(async () => (await toApp(inApp, "new-session")).length === 1, 5000);

  const plain = await openSession(await suite.browser(), { t, workflow: "implement", payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
  plain.post({ finish: { headline: "A skill next", command: "/plan2code-4-finalize" } });
  await plain.page.getByRole("heading", { name: "A skill next" }).waitFor();
  assert.equal(await plain.page.getByRole("button", { name: "Start a New Session" }).count(), 0);
});

// A skill that pauses stops its server, and the app starts it again by itself.
// The page that comes back is still the paused one, with its way on.
test("under the app, a paused screen is still there after the app restarts the stopped console", async (t) => {
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "plan",
    payload: { agent: { status: "working", activity: "Saving the plan" } },
    env: { PLAN2CODE_IN_APP: "1" },
    init: FAKE_APP_FRAME,
  });
  s.post({ finish: { headline: "Paused: the plan is saved", command: "/plan2code-1-plan specs/x" } });
  cli(["stop", "--session", s.sid], { cwd: s.project });
  const back = cli(["open", "--resume", s.sid, "--no-open"], { cwd: s.project, env: { PLAN2CODE_APP_SERVER: "1" } }).json;
  s.url = back.url;
  await s.page.goto(back.url, { waitUntil: "domcontentloaded" });
  await drawn(s.page);
  await s.page.getByRole("heading", { name: "Paused: the plan is saved" }).waitFor();
  assert.doesNotMatch(await textOf(s.page.locator("body")), /On it!/, "nothing claims an agent is working");
  await s.page.getByRole("button", { name: "Start a New Session" }).click();
  await until(async () => (await toApp(s, "new-session")).length === 1, 5000);
});

test("under the app, the not running line's continue is a button that asks the app to type it, and the page hands the app its highlight", async (t) => {
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "implement",
    clock: true,
    payload: { items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name." }], agent: { status: "waiting" } },
    env: { PLAN2CODE_IN_APP: "1" },
    init: FAKE_APP_FRAME,
  });
  const looks = await toApp(s, "looks");
  assert.ok(looks.length >= 1, "the page told the app its highlight");
  assert.deepEqual(looks.at(-1).accent, ["#619fe5", "#1a2533", "#0c1117", "#3d5978"], "the default highlight, in its dark shades");

  await s.page.clock.fastForward(200_000);
  await lineSays(s, /^Plan2Code is not running right now\./);
  const press = s.page.locator("#agent-text .agent-key-btn");
  assert.equal(await press.textContent(), "continue web console");
  await press.click();
  await until(async () => (await toApp(s, "agent-continue")).length === 1, 5000);
  assert.ok(await press.isDisabled(), "held off, so a double press does not type it twice");
});

test("the waiting note goes away while Plan2Code is not running, and comes back with it", async (t) => {
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "plan",
    clock: true,
    payload: {
      items: [{ id: "q1", kind: "choice", title: "Export format", body: "Which format?", options: [{ text: "CSV" }, { text: "JSON" }], status: "answered", answer: { k: "A" } }],
      agent: { status: "waiting" },
    },
  });
  const note = s.page.locator("#main .card-lead");
  await note.waitFor();
  assert.match(await textOf(note), /On it! We'll let you know when we need your help/);
  assert.doesNotMatch(await textOf(note), /your answers/, "a loop may have answered, so it thanks nobody");

  await s.page.clock.fastForward(200_000);
  await lineSays(s, /^Plan2Code is not running right now\./);
  await note.waitFor({ state: "detached" });

  await s.page.clock.setSystemTime(Date.now());
  s.post({ agent: { status: "waiting" } });
  await note.waitFor();
});

// The app's word on its terminal panel, from a real window standing in as the
// parent (onAppMessage hears the parent only). Keeps FAKE_APP_FRAME's record.
async function tellTerminal(s, collapsed) {
  await s.page.evaluate((c) => {
    if (!window.__app) {
      const frame = document.createElement("iframe");
      document.body.append(frame);
      const app = frame.contentWindow;
      app.postMessage = (m) => window.__toApp.push(m);
      Object.defineProperty(window, "parent", { configurable: true, get: () => app });
      window.__app = app;
    }
    dispatchEvent(new MessageEvent("message", { data: { plan2code: "terminal-state", collapsed: c }, source: window.__app }));
  }, collapsed);
}

test("under the app with the terminal panel collapsed, terminal in every What to check line is a button that asks the app to expand it", async (t) => {
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "implement",
    clock: true,
    payload: { headline: { stage: "Phase 1", cleared: 0, total: 3 }, agent: { status: "working", activity: "Task 1 of 3: the reader" } },
    env: { PLAN2CODE_IN_APP: "1" },
    init: FAKE_APP_FRAME,
  });
  const press = s.page.locator("#agent-text .agent-terminal-btn");
  await lineSays(s, /Task 1 of 3: the reader/);
  await tellTerminal(s, true);
  assert.equal(await press.count(), 0, "the plain working line has no button");

  // Quiet for 30 s: the approval hint.
  await s.page.clock.fastForward(40_000);
  await lineSays(s, /waiting on an approval in the terminal panel/);
  assert.equal(await press.textContent(), "terminal");
  await press.click();
  await until(async () => (await toApp(s, "terminal-open")).length === 1, 5000);
  assert.deepEqual(await toApp(s, "terminal-open"), [{ plan2code: "terminal-open" }], "a named request, nothing else in it");

  // Quiet for two minutes: the stale line, then the panel opens.
  await s.page.clock.fastForward(100_000);
  await lineSays(s, /^Still working on it\./);
  assert.equal(await press.count(), 1, "the stale line carries the button");
  await tellTerminal(s, false);
  await until(async () => (await press.count()) === 0, 5000);
  assert.match(await textOf(statusLine(s)), /check your terminal/, "expanded, the word is plain again");

  // Nobody listening, panel collapsed again: the not running line.
  await tellTerminal(s, true);
  await s.page.clock.setSystemTime(Date.now());
  s.post({ items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name." }], agent: { status: "waiting" } });
  await lineSays(s, /^Your turn: 1 question waiting\./);
  assert.equal(await press.count(), 0, "the your-turn line has no button");
  await s.page.clock.fastForward(200_000);
  await lineSays(s, /^Plan2Code is not running right now\./);
  assert.equal(await press.count(), 1, "the not running line carries the button");
  assert.equal(await s.page.locator("#agent-text .agent-key-btn").textContent(), "continue web console", "continue keeps its own button");
});

// The app's webview opens no new windows, so a link off the page asks the
// console to open it in the default browser instead, and says where to paste
// it when that fails.
const FEEDBACK_URL = "https://github.com/jparkerweb/plan2code/issues/new/choose";

test("an answer given in the terminal and recorded by the agent takes the question off the page", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await lineSays(s, /^Your turn: 1 question waiting\./);
  s.post({ items: [{ id: "q1", answer: { text: "audit-export" } }] });
  await lineSays(s, /^Plan2Code is /);
  assert.equal(await s.page.locator("#btn-send").isDisabled(), true, "nothing is left to send");
  assert.match(await textOf(s.page.locator("body")), /audit-export/, "their answer is on the page");
});

// The app's word on its agent's process, sent the way its window sends it.
async function underApp(s) {
  const send = await frameInFakeApp(s);
  return {
    agent: (state, generation = 1) => send({ plan2code: "agent-state", state, generation }),
    told: (kind) => s.page.evaluate((k) => window.__told.filter((m) => m.plan2code === k).length, kind),
  };
}
const IN_APP = { PLAN2CODE_IN_APP: "1" };
const statusButton = (s) => s.page.locator("#agent-text .agent-key-btn");

// Seen in the real app: each of these stood for good, or for three minutes,
// after the agent had ended.
for (const [name, workflow, payload] of [
  ["before its first post", "implement", null],
  ["while working", "implement", { headline: { stage: "Phase 1", cleared: 0, total: 3 }, agent: { status: "working", activity: "Task 1 of 3: the reader", quietMinutes: 30 } }],
  ["with a question open", "plan", null],
  ["on the dashboard", "dashboard", null],
]) {
  test(`an agent that ends ${name} is said to have closed at once, with New Session in place of the wake button`, async (t) => {
    const s = await openSession(await suite.browser(), {
      t,
      workflow,
      clock: true,
      payload: payload || (workflow === "plan" ? PLAN_QUESTION : workflow === "dashboard" ? DASH_MENU : undefined),
      env: IN_APP,
    });
    if (workflow === "dashboard") await pastTheIntro(s);
    const app = await underApp(s);
    await app.agent("running");
    assert.doesNotMatch(await textOf(statusLine(s)), /closed/, "a running agent has not closed");
    await app.agent("ended");
    await lineSays(s, /^The agent has closed, so answers here cannot reach it\./);
    assert.match(await s.page.locator("#planny").getAttribute("class"), /\bis-adrift\b/);
    assert.equal(await s.page.locator("#agent-spin").isVisible(), false, "nothing turns");
    assert.equal(await s.page.locator("#main .waiting-spin").count(), 0);
    assert.doesNotMatch(await textOf(s.page.locator("body")), /appears here on its own|then press Send/, "no promise an ended agent cannot keep");
    assert.equal(await statusButton(s).textContent(), "New Session");
    // Dispatched: on the dashboard the first-run Welcome can still open over it.
    await statusButton(s).dispatchEvent("click");
    await until(async () => (await app.told("new-session")) === 1, 5000);
    assert.equal(await app.told("agent-continue"), 0, "nothing is left to wake");
  });
}

test("a start whose agent has closed says so in the pane, and a fresh agent takes the words back", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "implement", clock: true, env: IN_APP });
  const app = await underApp(s);
  const main = s.page.locator("#main");
  await main.getByRole("heading", { name: /^Starting / }).waitFor();
  await app.agent("ended", 1);
  await main.getByRole("heading", { name: "Implement has not started" }).waitFor();
  assert.equal(await main.getByRole("button", { name: "New Session" }).count(), 1);
  await app.agent("running", 2);
  await main.getByRole("heading", { name: /^Starting / }).waitFor();
});

// A local skill's workflow is "Local skill", but no card is called that.
test("a start whose agent has closed names the card to pick, and no card for a local skill", async (t) => {
  for (const [workflow, again] of [["implement", "then pick Implement again."], ["local-skill", "then pick it again."]]) {
    const s = await openSession(await suite.browser(), { t, workflow, env: IN_APP });
    const app = await underApp(s);
    await app.agent("ended", 1);
    const hint = s.page.locator("#main .launch-hint", { hasText: "The agent ended before it put anything here." });
    await hint.waitFor();
    assert.ok((await textOf(hint)).endsWith(again), workflow);
  }
});

test("a send the agent closed on says a new session does not read it, and Send stays off", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", clock: true, payload: PLAN_QUESTION, env: IN_APP });
  const app = await underApp(s);
  await app.agent("running");
  await fillBox(itemCard(s.page, "q1").locator(".md-host, input[type=text]").first(), "audit-export");
  await s.page.click("#btn-send");
  await lineSays(s, /^Sent\. Waiting for Plan2Code\./);
  await app.agent("ended");
  await lineSays(s, /^The agent closed before it picked up what you sent, and a new session does not read it\./);
  assert.equal(await s.page.locator("#btn-send").isDisabled(), true);
});

test("a finish's press on a closed agent is called lost even after it was collected", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "quick-task", clock: true, payload: { agent: { status: "working", activity: "Task 1 of 1" } }, env: IN_APP });
  const app = await underApp(s);
  await app.agent("running");
  s.post({ finish: { headline: "Quick task done", command: "git add -A", commit: true, dashboard: true } });
  await s.page.locator("#main").getByRole("button", { name: "Commit it now" }).click();
  await lineSays(s, /^Opening Git…/);
  s.wait();
  await app.agent("ended");
  await lineSays(s, /^The agent closed before it acted on your choice\./);
  assert.equal(await s.page.locator("#main").getByRole("button", { name: "Start a New Session" }).count(), 1);
});

test("a finish outlives its agent: done says to start a New Session, a pause keeps its saved place", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "quick-task", clock: true, payload: { agent: { status: "working", activity: "Task 1 of 1" } }, env: IN_APP });
  const app = await underApp(s);
  await app.agent("ended");
  s.post({ finish: { headline: "Quick task done", command: "git add -A", commit: true, dashboard: true } });
  await lineSays(s, /^All done, and the agent has closed\. Press New Session/);
  s.post({ finish: { headline: "Paused at task 1", command: "/plan2code-quick-task" } });
  await lineSays(s, /^Stopped\. Your place is saved/);
});

test("with the agent closed, a finish's offers are off and No thanks still ends the session", async (t) => {
  const finish = { headline: "Phase 1 is built", command: "/plan2code-5-git", review: true, commit: true, dashboard: true };
  const s = await openSession(await suite.browser(), { t, workflow: "implement", payload: { finish, agent: { status: "waiting" } }, env: IN_APP });
  const app = await underApp(s);
  const button = (name) => s.page.locator("#main").getByRole("button", { name, exact: true });
  await app.agent("running");
  const offers = ["Review it now", "Commit it now", "Back to the dashboard"];
  for (const name of offers) assert.equal(await button(name).isDisabled(), false, name);
  await app.agent("ended");
  await lineSays(s, /^All done, and the agent has closed\./);
  for (const name of offers) assert.equal(await button(name).isDisabled(), true, name);
  assert.match(await s.page.locator("#btn-home").getAttribute("title"), /^The agent has closed/);
  // The console records this one itself, so it needs no agent.
  await button("No thanks, I am done").click();
  await lineSays(s, /^This session has ended\./);
});

test("with the agent closed, the top bar's Dashboard, a brief and a Draw are off; Stop still gives the command to carry on", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "pathfinder", payload: { ...PLAN_QUESTION, agent: { status: "waiting" } }, env: IN_APP });
  const app = await underApp(s);
  const home = s.page.locator("#btn-home");
  const brief = s.page.locator("#btn-brief");
  const draw = s.page.locator("#overview-draw");
  await app.agent("running");
  await s.page.locator("#btn-overview").click();
  await draw.waitFor();
  assert.deepEqual([await home.getAttribute("aria-disabled"), await brief.isDisabled(), await draw.isDisabled()], [null, false, false]);
  await app.agent("ended");
  await lineSays(s, /^The agent has closed/);
  assert.deepEqual([await home.getAttribute("aria-disabled"), await brief.isDisabled(), await draw.isDisabled()], ["true", true, true]);
  for (const b of [home, draw]) assert.match(await b.getAttribute("title"), /^The agent has closed/);
  assert.equal(await s.page.locator("#btn-stop").getAttribute("aria-disabled"), null);
  assert.equal(s.wait(1).code, 10, "nothing was sent");
  await app.agent("running", 2);
  await lineSays(s, /^Your turn/);
  assert.equal(await home.getAttribute("aria-disabled"), null, "a fresh agent takes presses again");
});

test("a Dashboard confirm left open while the agent closes sends nothing and says why", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION, env: IN_APP });
  const app = await underApp(s);
  await app.agent("running");
  await s.page.locator("#btn-home").click();
  await app.agent("ended");
  await s.page.locator("#home-go").click();
  await bannerSays(s, /^The agent has closed, so nothing would act on this\./);
  assert.equal(await s.page.locator("#home-modal").isVisible(), false);
  assert.equal(s.wait(1).code, 10, "nothing was sent");
});

test("a quiet agent the app says is running is never called not running", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", clock: true, payload: PLAN_QUESTION, env: IN_APP });
  const app = await underApp(s);
  await app.agent("running");
  await s.page.clock.fastForward(200_000);
  await lineSays(s, /^Plan2Code has stopped checking in here\. Anything you answer here is saved\./);
  assert.equal(await statusButton(s).textContent(), "continue web console");
});

// Browser and app alike: no process to see, only the silence.
test("a start nobody checks in on stops promising to fill in, after three minutes", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "implement", clock: true });
  const main = s.page.locator("#main");
  await main.getByRole("heading", { name: /^Starting / }).waitFor();
  await s.page.clock.fastForward(150_000);
  await main.getByRole("heading", { name: /^Starting / }).waitFor();
  await s.page.clock.fastForward(50_000);
  await lineSays(s, /^This is taking longer than usual\./);
  await main.getByRole("heading", { name: "Implement has not started" }).waitFor();
});

test("Still working on it gives way after eight more minutes, on top of the quiet the agent asked for", async (t) => {
  const working = { headline: { stage: "Phase 1", cleared: 0, total: 3 }, agent: { status: "working", activity: "Task 1 of 3: the reader" } };
  const plain = await openSession(await suite.browser(), { t, workflow: "implement", clock: true, payload: working });
  await plain.page.clock.fastForward(9 * 60_000);
  await lineSays(plain, /^Still working on it\./);
  await plain.page.clock.fastForward(90_000);
  await lineSays(plain, /^Plan2Code has gone quiet\. Anything you answer here is saved\./);

  const build = await openSession(await suite.browser(), { t, workflow: "implement", clock: true, payload: { ...working, agent: { ...working.agent, quietMinutes: 30 } } });
  await build.page.clock.fastForward(37 * 60_000);
  await lineSays(build, /^Still working on it\./);
  await build.page.clock.fastForward(90_000);
  await lineSays(build, /^Plan2Code has gone quiet\./);
});

// Presses the agent collected and then did not carry out. Each used to hold its
// screen for good, across a reload too.
const bannerSays = (s, re) => s.page.waitForFunction((src) => new RegExp(src).test(document.getElementById("banner").textContent), re.source, { timeout: 10000 });

async function startPlan(s) {
  await skipWake(s.page);
  await dismissWelcome(s);
  const main = s.page.locator("#main");
  await main.getByRole("button").filter({ has: s.page.locator("code", { hasText: /^\/plan2code-1-plan$/ }) }).click();
  await main.getByRole("button", { name: "Start Plan" }).click();
  await main.getByRole("heading", { name: /^Waking up / }).waitFor();
  return main;
}

test("a launch the agent picked up and dropped gives the menu back, and one still on its way does not", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", clock: true, payload: DASH_MENU });
  const main = await startPlan(s);
  assert.equal(s.wait().code, 0);
  // On its way: the agent says what it is doing, then is quiet for two minutes.
  s.post({ agent: { status: "working", activity: "Reading the skill" } });
  await s.page.clock.fastForward(120_000);
  await lineSays(s, /^Waking up Plan/);
  await main.getByRole("heading", { name: /^Waking up / }).waitFor();
  // Dropped: the menu is posted again and the agent waits.
  s.post(DASH_MENU);
  await bannerSays(s, /^Plan did not start\. Pick it again when you are ready\.$/);
  await lineSays(s, /^Your move: pick what we are doing today\.$/);
  assert.equal(await main.getByRole("heading", { name: /^Waking up / }).count(), 0);
  await s.page.reload({ waitUntil: "domcontentloaded" });
  await drawn(s.page);
  assert.equal(await s.page.locator("#main").getByRole("heading", { name: /^Waking up / }).count(), 0, "gone for good, not only until a reload");
});

test("a launch the agent picked up and went silent on says so, not that it is saved, and a wake brings the menu back", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", clock: true, payload: DASH_MENU });
  const main = await startPlan(s);
  assert.equal(s.wait().code, 0);
  await lineSays(s, /^Waking up Plan/);
  await s.page.clock.fastForward(200_000);
  await lineSays(s, /^Plan2Code picked up Plan, then stopped checking in\./);
  await main.getByRole("heading", { name: "Plan has not started" }).waitFor();
  assert.doesNotMatch(await textOf(main), /saved|will collect/, "nothing is saved for it any more");
  // What the wake phrase makes an agent do (console.md): a short look, then its words.
  await s.page.clock.setSystemTime(Date.now());
  assert.equal(s.wait(5).code, 10);
  await lineSays(s, /^Your move: pick what we are doing today\.$/);
});

test("a way home the agent did not take gives the page back, and saving the place first does not", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", clock: true, payload: PLAN_QUESTION });
  await s.page.locator("#btn-home").click();
  await s.page.locator("#home-go").click();
  await lineSays(s, /^Saving your place and opening the dashboard…/);
  assert.equal(s.wait().code, 0);
  s.post({ agent: { status: "working", activity: "Saving the checkpoint" }, headline: { stage: "Saving" } });
  await s.page.clock.fastForward(120_000);
  await lineSays(s, /^Saving your place and opening the dashboard…/);
  s.post({ settle: true, items: [{ id: "q2", kind: "text", title: "Where it goes", body: "Which folder?" }] });
  await bannerSays(s, /^Plan2Code came back here instead of opening the dashboard\.$/);
  await lineSays(s, /^Your turn: /);
  assert.equal(await s.page.locator("#btn-stop").getAttribute("aria-disabled"), null, "Stop is live again");
  assert.equal(await s.page.locator("#btn-home").getAttribute("aria-disabled"), null, "and so is the way home");
});

test("a way home the agent took and went silent on does not say it is saved and waiting", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", clock: true, payload: PLAN_QUESTION });
  await s.page.locator("#btn-home").click();
  await s.page.locator("#home-go").click();
  assert.equal(s.wait().code, 0);
  await s.page.clock.fastForward(200_000);
  await lineSays(s, /^Plan2Code was taking you back to the dashboard, then stopped checking in\./);
});

test("a stop the agent did not carry out closes its dialog and says the session is open", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", clock: true, payload: PLAN_QUESTION });
  await s.page.click("#btn-stop");
  await s.page.locator("#stop-go").click();
  const dlg = s.page.locator("#stopping-modal");
  await dlg.waitFor();
  assert.equal(s.wait().code, 0);
  await s.page.locator("#stop-steps li.is-now").getByText("Saving your place").waitFor();
  // Silent after picking it up: no promise that the stop is held for it.
  await s.page.clock.fastForward(200_000);
  await s.page.locator("#stop-extra").getByText(/picked up the stop, then stopped checking in/).waitFor();
  assert.doesNotMatch(await dlg.innerText(), /are held/);
  await s.page.clock.setSystemTime(Date.now());
  s.post({ items: [{ id: "q1", body: "Still needed before I can stop." }], agent: { status: "waiting" } });
  await dlg.waitFor({ state: "hidden" });
  await bannerSays(s, /^Plan2Code came back without stopping\. This session is still open\.$/);
  assert.equal(await textOf(s.page.locator("#btn-stop")), "Stop");
});

// On Windows the console ends with its agent, so both are gone at once.
test("a stop the agent closed on never says the next session collects it, with or without its server", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION, env: IN_APP });
  const app = await underApp(s);
  await app.agent("running");
  await s.page.click("#btn-stop");
  await s.page.locator("#stop-go").click();
  await s.page.locator("#stopping-modal").waitFor();
  const note = s.page.locator("#stop-extra .stop-note");
  await app.agent("ended");
  await note.getByText(/^The agent has closed, .* a new session does not read what you sent here\./).waitFor();
  cli(["stop", "--session", s.sid, "--force", "--keep-live"], { cwd: s.project });
  const gone = () => s.page.evaluate(async () => (await import(new URL("state.js", document.baseURI).href)).page.gone);
  assert.ok(await until(gone, 20000), "the page never saw its server go");
  assert.match(await textOf(note), /^The agent has closed, /);
  assert.doesNotMatch(await textOf(note), /next session collects/);
});

test("a finish's press the agent dropped gives the buttons back, and one it went silent on says so", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "quick-task", clock: true, payload: { agent: { status: "working", activity: "Task 1 of 1", quietMinutes: 30 } } });
  s.post({ finish: { headline: "Quick task done", command: "git add -A", commit: true, dashboard: true } });
  const commit = s.page.locator("#main").getByRole("button", { name: "Commit it now" });
  await commit.click();
  await lineSays(s, /^Opening Git…/);
  assert.equal(s.wait().code, 0);
  await s.page.clock.fastForward(120_000);
  await lineSays(s, /^Opening Git…/);
  // Three minutes, whatever quiet the finished build had asked for.
  await s.page.clock.fastForward(80_000);
  await lineSays(s, /^Plan2Code picked up your choice, then stopped checking in\./);
  await s.page.locator("#main .stranded-escape").waitFor();
  await s.page.clock.setSystemTime(Date.now());
  assert.equal(s.wait(5).code, 10);
  await bannerSays(s, /^Plan2Code came back without doing that\. The buttons work again\.$/);
  await lineSays(s, /^Done\./);
  assert.equal(await commit.isEnabled(), true);
  // And a second press goes out like the first.
  await commit.click();
  await lineSays(s, /^Opening Git…/);
  assert.equal(s.wait().actions[0].i, "__commit");
});

// The tick redraws the card when the press flips to stranded. A render between two ticks (the
// press collected) takes the way out down, and the next flip must still bring it back.
test("a finish's way out comes back when the press is collected late and then goes silent", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "quick-task", clock: true, payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
  s.post({ finish: { headline: "Quick task done", command: "git add -A", commit: true, dashboard: true } });
  await s.page.locator("#main").getByRole("button", { name: "Commit it now" }).click();
  await lineSays(s, /^Opening Git…/);
  const escape = s.page.locator("#main .stranded-escape");
  // Uncollected for over a minute: stranded, with its way out. The clock stays paused from here,
  // so no tick runs between the two renders below unless the test makes one.
  await s.page.clock.pauseAt((await s.page.evaluate(() => Date.now())) + 70_000);
  await escape.waitFor();
  // Collected now: the page hears of it and draws the card without the way out.
  assert.equal(s.wait().code, 0);
  await escape.waitFor({ state: "detached" });
  // Let the stream's last word on the collection land first: an event after the jump below
  // would redraw the card by chance and hide the fault.
  await new Promise((r) => setTimeout(r, 1500));
  // Silent for three minutes after collecting it: stranded again.
  await s.page.clock.fastForward(200_000);
  await lineSays(s, /^Plan2Code picked up your choice, then stopped checking in\./);
  await escape.waitFor({ timeout: 5000 });
});

test("under the app, a link off the page goes to the default browser through the console, not a new window", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION, env: { PLAN2CODE_IN_APP: "1" }, init: FAKE_APP_FRAME });
  const asked = [];
  await s.page.route("**/open-link", async (route) => {
    asked.push(route.request().postDataJSON());
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, url: FEEDBACK_URL }) });
  });
  let popups = 0;
  s.page.context().on("page", () => popups++);
  await s.page.locator("#btn-feedback").click();
  await until(async () => asked.length === 1, 5000);
  assert.deepEqual(asked, [{ url: FEEDBACK_URL }]);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(popups, 0, "no window opened inside the app");
});

test("under the app, a link the console cannot open is shown to paste into a browser", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION, env: { PLAN2CODE_IN_APP: "1" }, init: FAKE_APP_FRAME });
  await s.page.route("**/open-link", (route) => route.fulfill({ status: 500, contentType: "application/json", body: "{}" }));
  await s.page.locator("#btn-feedback").click();
  await s.page.waitForFunction((u) => document.getElementById("banner").textContent.includes(u), FEEDBACK_URL, { timeout: 5000 });
  assert.match(await s.page.locator("#banner").innerText(), /paste it into your browser/i);
});

test("outside the app, a link off the page opens as a plain link, with no detour through the console", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  let asked = 0;
  await s.page.route("**/open-link", (route) => {
    asked++;
    return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
  });
  const popup = s.page.context().waitForEvent("page", { timeout: 5000 });
  await s.page.locator("#btn-feedback").click();
  await (await popup).close();
  assert.equal(asked, 0);
});

test("outside the app, the not running line's continue stays a word to type", async (t) => {
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "implement",
    clock: true,
    payload: { items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name." }], agent: { status: "waiting" } },
  });
  await s.page.clock.fastForward(200_000);
  await lineSays(s, /^Plan2Code is not running right now\./);
  assert.equal(await s.page.locator("#agent-text .agent-key-btn").count(), 0);
  assert.equal(await s.page.locator("#agent-text strong.agent-key").textContent(), "continue web console");
});

test("Stop, confirmed, sends __stop with no handoff", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await s.page.click("#btn-stop");
  await s.page.locator("#stop-go").click();
  const got = collect(s);
  assert.equal(got.type, "submit");
  const stop = got.actions.find((a) => a.i === "__stop");
  assert.deepEqual(stop, { i: "__stop", type: "stop" });
});

test("Stop with a handoff sends __stop with handoff, and the paused finish and stop that follow end on the stopped screen, not an error", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await s.page.click("#btn-stop");
  const handoff = s.page.locator("#stop-handoff");
  assert.equal(await handoff.isVisible(), true, "the handoff choice is offered off the dashboard");
  await handoff.click();
  const got = collect(s);
  assert.equal(got.type, "submit");
  const stop = got.actions.find((a) => a.i === "__stop");
  assert.deepEqual(stop, { i: "__stop", type: "stop", handoff: true });

  // What the agent does next (console-stop.md): a paused finish without
  // --wait and no dashboard, then `stop`.
  s.post({
    settle: true,
    finish: {
      headline: "Paused at the naming question",
      body: "Your place is saved, and a handoff is waiting on the dashboard. The naming question is still open.",
      command: "/plan2code-1-plan",
    },
  });
  const main = s.page.locator("#main");
  await main.getByRole("heading", { name: "Paused at the naming question" }).waitFor();
  await stopServer(s);

  // The page needs GONE_AFTER_MS without contact before it would call the
  // server lost. Through that window and past it, the paused screen stays.
  const settled = async () =>
    !LOST_CONTACT.test(await s.page.locator("#banner").innerText()) &&
    !(await s.page.locator("#planny").getAttribute("class")).includes("is-gone");
  assert.ok(await holds(settled, GONE_AFTER_MS + 3000), "the page raised a lost-contact state after a paused finish");
  assert.match(await main.innerText(), /Session stopped/i);
  assert.match(await textOf(s.page.locator("#agent-text")), /^Stopped./);
  assert.ok(await main.locator("code").filter({ hasText: /^\/plan2code-1-plan --web$/ }).count(), "the resume command is gone");
});

// Someone who presses Stop and steps away comes back to an answer: the
// wrapping-up dialog turns into Done once the stop lands and stays up until
// it is closed, rather than quietly going away.
test("the wrapping-up dialog says Done when the stop lands, and stays until closed", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await s.page.click("#btn-stop");
  await s.page.locator("#stop-go").click();
  const dlg = s.page.locator("#stopping-modal");
  await dlg.waitFor();
  assert.equal(await s.page.locator("#stopping-title").textContent(), "Wrapping up");
  assert.doesNotMatch(await dlg.innerText(), /close the (window|tab)/i, "no advice to close the page mid-stop");

  collect(s);
  s.post({ settle: true, finish: { headline: "Paused at the naming question", body: "Your place is saved.", command: "/plan2code-1-plan" } });
  await s.page.locator("#main").getByRole("heading", { name: "Paused at the naming question" }).waitFor();
  await s.page.locator("#stopping-title").getByText("Done", { exact: true }).waitFor();
  assert.equal(await s.page.locator("#stop-steps li.is-done").count(), 3, "every step ticked");
  assert.ok(await holds(async () => dlg.isVisible(), 2000), "Done stays up on its own");
  await s.page.locator("#stopping-hide").getByText("Close", { exact: true }).click();
  await dlg.waitFor({ state: "hidden" });
});

test("a page that loses its server goes offline, and after a resume it shows the session again with the unsent answer still typed", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  const field = () => itemCard(s.page, "q1").locator(".md-host, input[type=text]").first();
  await fillBox(field(), "audit-export");
  // Typed, not sent: the page mirrors it to the server's draft.json, which
  // is what a page on a new port reads back (localStorage is per origin).
  const draftFile = path.join(s.session, "draft.json");
  assert.ok(
    await until(() => fs.existsSync(draftFile) && fs.readFileSync(draftFile, "utf8").includes("audit-export"), 5000),
    "the typed answer never reached the server's draft"
  );

  await stopServer(s);
  await s.page.waitForFunction(() => document.getElementById("planny").classList.contains("is-gone"), null, {
    timeout: GONE_AFTER_MS + 10000,
  });
  assert.match(await textOf(s.page.locator("#agent-text")), /^Not connected right now. Your answers are saved./);
  assert.match(await s.page.locator("#banner").innerText(), LOST_CONTACT);
  assert.equal(await s.page.locator("#btn-send").isDisabled(), true, "Send is on with no server");

  const resumed = cli(["open", "--resume", s.sid, "--workflow", "plan", "--no-open"], { cwd: s.project }).json;
  assert.ok(resumed && resumed.url, "the resume printed no url");
  await s.page.goto(resumed.url, { waitUntil: "domcontentloaded" });
  await drawn(s.page);
  await itemCard(s.page, "q1").getByText("What to call it").first().waitFor();
  assert.equal(await boxValue(field()), "audit-export", "the unsent answer was lost across the resume");
  assert.equal(await s.page.locator("#planny").evaluate((n) => n.classList.contains("is-gone")), false);
});

// The status line beside Planny, and its "What to check" button when it has
// one. The button opens Help on the stuck tab.
const statusLine = (s) => s.page.locator("#agent-text");
const whatToCheck = (s) => statusLine(s).getByRole("button", { name: "What to check" });
async function lineSays(s, re) {
  await s.page.waitForFunction((src) => new RegExp(src).test(document.getElementById("agent-text").textContent), re.source, { timeout: 10000 });
  return textOf(statusLine(s));
}

test("the quiet, not running and not connected lines offer What to check, opening Help on the stuck tab, and the plain lines do not", async (t) => {
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "implement",
    clock: true,
    payload: { headline: { stage: "Phase 1", cleared: 0, total: 3 }, agent: { status: "working", activity: "Task 1 of 3: the reader" } },
  });
  // Working, and heard from just now: the plain working line.
  await lineSays(s, /Task 1 of 3: the reader/);
  assert.equal(await whatToCheck(s).count(), 0, "the working line is plain");
  // Quiet for 30 s: the approval hint, with the button.
  await s.page.clock.fastForward(40_000);
  await lineSays(s, /waiting on an approval in your terminal/);
  assert.equal(await whatToCheck(s).count(), 1, "the approval hint carries What to check");
  // Quiet for two minutes: still working, and the button stays.
  await s.page.clock.fastForward(100_000);
  await lineSays(s, /^Still working on it\./);
  assert.equal(await whatToCheck(s).count(), 1, "the quiet working line carries What to check");

  // Back to real time, and the agent asks something: the person's turn is plain.
  await s.page.clock.setSystemTime(Date.now());
  s.post({ items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name." }], agent: { status: "waiting" } });
  await lineSays(s, /^Your turn: 1 question waiting\./);
  assert.equal(await whatToCheck(s).count(), 0, "the your-turn line is plain");
  // Nobody listening for three minutes: not running, with the button.
  await s.page.clock.fastForward(200_000);
  await lineSays(s, /^Plan2Code is not running right now\./);
  assert.equal(await whatToCheck(s).count(), 1, "the not running line carries What to check");
  await whatToCheck(s).click();
  await s.page.locator("#help-modal[open]").waitFor();
  assert.equal(await s.page.locator("#help-tab-stuck").getAttribute("aria-selected"), "true", "Help opened on the stuck tab");
  await s.page.keyboard.press("Escape");
  await s.page.locator("#help-modal[open]").waitFor({ state: "detached" });

  // Answered and sent, never collected, and nobody listening: the saved line.
  await s.page.clock.setSystemTime(Date.now());
  s.post({ agent: { status: "waiting" } });
  // The post redraws the question: an answer typed before that redraw lands is lost with the
  // old box, and Send then stays off. Wait for the page to show the post and go quiet.
  await lineSays(s, /^Your turn: 1 question waiting\./);
  await quiet(s.page);
  await fillBox(itemCard(s.page, "q1").locator(".md-host, input[type=text]").first(), "audit-export");
  await s.page.click("#btn-send");
  await lineSays(s, /^Sent\. Waiting for Plan2Code\./);
  assert.equal(await whatToCheck(s).count(), 0, "the sent line is plain");
  await s.page.clock.fastForward(200_000);
  await lineSays(s, /^Plan2Code is not running\. Your answers are saved and waiting for it\./);
  assert.equal(await whatToCheck(s).count(), 1, "the saved-and-waiting line carries What to check");

  // No server at all: not connected, with the button.
  await stopServer(s);
  for (let i = 0; i < 20 && !(await s.page.locator("#planny.is-gone").count()); i++) {
    await s.page.clock.fastForward(GONE_AFTER_MS);
    await new Promise((r) => setTimeout(r, 250));
  }
  await lineSays(s, /^Not connected right now. Your answers are saved./);
  assert.equal(await whatToCheck(s).count(), 1, "the not connected line carries What to check");
});

// An agent sitting in `wait` pings every five seconds and collects a send at
// once, so answers still uncollected after a minute of its silence mean
// nothing is listening: the wake-up help shows then, not after three minutes.
test("answers a waiting agent never collects bring up the saved-and-waiting line after a minute of silence, not before", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", clock: true, payload: PLAN_QUESTION });
  await fillBox(itemCard(s.page, "q1").locator(".md-host, input[type=text]").first(), "audit-export");
  await s.page.click("#btn-send");
  await lineSays(s, /^Sent\. Waiting for Plan2Code\./);
  await s.page.clock.fastForward(30_000);
  await lineSays(s, /^Sent\. Waiting for Plan2Code\./);
  await s.page.clock.fastForward(40_000);
  await lineSays(s, /^Plan2Code is not running\. Your answers are saved and waiting for it\./);
  assert.equal(await whatToCheck(s).count(), 1, "the line carries What to check");
});

// An agent that asked and carried on working collects at its next `wait`, so
// a minute is no proof against it; three minutes of silence is, whatever
// longer quiet allowance it gave itself before it went.
test("answers a working agent has not collected bring up the saved-and-waiting line after three minutes, not its long quiet allowance", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "implement", clock: true, payload: PLAN_QUESTION });
  await fillBox(itemCard(s.page, "q1").locator(".md-host, input[type=text]").first(), "audit-export");
  await s.page.click("#btn-send");
  await lineSays(s, /^Sent\. Waiting for Plan2Code\./);
  // Its last word before it went quiet: working, with half an hour to spare.
  s.post({ agent: { status: "working", activity: "Task 1 of 3: the reader", quietMinutes: 30 } });
  await lineSays(s, /Task 1 of 3: the reader/);
  await s.page.clock.fastForward(70_000);
  await lineSays(s, /Task 1 of 3: the reader/);
  await s.page.clock.fastForward(130_000);
  await lineSays(s, /^Plan2Code is not running\. Your answers are saved and waiting for it\./);
  assert.equal(await whatToCheck(s).count(), 1, "the line carries What to check");
});

// The agent picked up an Ask message and is answering it, so it is not in
// `wait` to collect a card sent meanwhile. That is busy, not gone: the line
// says so for ten minutes of silence before the not running help shows.
test("a card sent while the agent answers an Ask message says it is answering, and not running only after ten minutes", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", clock: true, payload: PLAN_QUESTION });
  await s.page.locator("nav").getByRole("button", { name: "Ask", exact: true }).click();
  await sendAsk(s.page, "What does the export include?");
  const got = s.wait(10);
  assert.equal(got.code, 0, `the Ask message was not handed over (wait exit ${got.code})`);
  await s.page.locator("#views").getByRole("button", { name: /^Questions/ }).click();
  await fillBox(itemCard(s.page, "q1").locator(".md-host, input[type=text]").first(), "audit-export");
  await s.page.click("#btn-send");
  await lineSays(s, /^Plan2Code is answering your Ask message\./);
  await s.page.clock.fastForward(70_000);
  await lineSays(s, /^Plan2Code is answering your Ask message\./);
  await s.page.clock.fastForward(8 * 60_000);
  await lineSays(s, /^Plan2Code is answering your Ask message\./);
  // The Ask tab agrees: still answering, not "No agent available".
  await s.page.locator("nav").getByRole("button", { name: "Ask", exact: true }).click();
  await s.page.locator("#ask-input").waitFor();
  assert.ok(!(await s.page.locator("body").innerText()).includes(CHAT_OFFLINE_TEXT), "the Ask tab went offline while the agent was answering");
  await s.page.clock.fastForward(2 * 60_000);
  await lineSays(s, /^Plan2Code is not running\. Your answers are saved and waiting for it\./);
  await s.page.waitForFunction((t) => document.body.innerText.includes(t), CHAT_OFFLINE_TEXT, { timeout: 10000 });
});

// A failed Send says why at once, rather than one line for every cause and
// the real state only showing once the page's own timers catch up.
test("a Send that finds the server gone says so at once, with the reconnect help", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await fillBox(itemCard(s.page, "q1").locator(".md-host, input[type=text]").first(), "audit-export");
  await stopServer(s);
  await s.page.click("#btn-send");
  await s.page.waitForFunction(() => document.getElementById("planny").classList.contains("is-gone"), null, { timeout: 3000 });
  assert.match(await s.page.locator("#banner").innerText(), LOST_CONTACT);
  assert.match(await textOf(statusLine(s)), /^Not connected right now. Your answers are saved./);
  assert.equal(await whatToCheck(s).count(), 1, "the not connected line carries What to check");
});

test("a Send the server refuses shows the server's reason", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await s.page.route("**/submit", (route) =>
    route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "the disk is full" }) })
  );
  await fillBox(itemCard(s.page, "q1").locator(".md-host, input[type=text]").first(), "audit-export");
  await s.page.click("#btn-send");
  await s.page.waitForFunction(() => /the disk is full/.test(document.getElementById("banner").textContent), null, { timeout: 3000 });
  assert.match(await s.page.locator("#banner").innerText(), /Nothing was lost/);
});

test("a Send the server refuses as too large says to remove an attachment, not to try the same send again", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await s.page.route("**/submit", (route) =>
    route.fulfill({ status: 413, contentType: "application/json", body: JSON.stringify({ error: "too large" }) })
  );
  await fillBox(itemCard(s.page, "q1").locator(".md-host, input[type=text]").first(), "audit-export");
  await s.page.click("#btn-send");
  await s.page.waitForFunction(() => /remove an attachment/.test(document.getElementById("banner").textContent), null, { timeout: 3000 });
  assert.doesNotMatch(await s.page.locator("#banner").innerText(), /try Send again/);
});

test("a Send lost on the way, with the server still up, says the console is there and to send again", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await s.page.route("**/submit", (route) => route.abort());
  await fillBox(itemCard(s.page, "q1").locator(".md-host, input[type=text]").first(), "audit-export");
  await s.page.click("#btn-send");
  await s.page.waitForFunction(() => /console is still up/.test(document.getElementById("banner").textContent), null, { timeout: 3000 });
  assert.equal(await s.page.locator("#planny").evaluate((n) => n.classList.contains("is-gone")), false, "not called gone");
});

test("an answered finish offer comes back unanswered on a later finish, once the first finish has gone", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "implement", payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
  const finishWith = (headline) => s.post({ finish: { headline, command: "/plan2code-3-implement specs/audit-export/overview.md", dashboard: true } });
  const main = s.page.locator("#main");
  finishWith("Phase 1 is done");
  await main.getByRole("heading", { name: "Phase 1 is done" }).waitFor();
  await main.getByRole("button", { name: "Back to the dashboard" }).click();
  assert.deepEqual(collect(s).actions.map(({ i }) => i), ["__dashboard"]);
  await lineSays(s, /^Opening the dashboard…/);
  // The agent takes the press somewhere that clears the finish, and a later
  // phase ends: that finish starts with its own offer unanswered.
  s.post({ finish: null, agent: { status: "working", activity: "Task 1 of 1" } });
  await lineSays(s, /Task 1 of 1/);
  finishWith("Phase 2 is done");
  await main.getByRole("heading", { name: "Phase 2 is done" }).waitFor();
  await lineSays(s, /^Done\. Head back to the dashboard, or close this tab\./);
  assert.equal(await main.getByRole("button", { name: "Back to the dashboard" }).count(), 1, "the later finish offers the way back again");
});

test("a finished session never puts a sent answer back on its form", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await fillBox(itemCard(s.page, "q1").locator(".md-host"), "audit-export");
  await s.page.click("#btn-send");
  collect(s);
  // Collected and left open, then the session ends: nothing more can be sent,
  // so the answer stays sent rather than coming back to edit. It would show
  // once the finish goes away (a review taken up), as an answer ready to send.
  s.post({ finish: { headline: "The plan is written", command: "/plan2code-2-document" }, agent: { status: "waiting" } });
  await s.page.locator("#main").getByRole("heading", { name: "The plan is written" }).waitFor();
  s.post({ finish: null, agent: { status: "waiting" } });
  await s.page.locator("#main").getByRole("heading", { name: "The plan is written" }).waitFor({ state: "detached" });
  const q1 = s.page.locator("#sidebar").getByRole("button", { name: /What to call it/ });
  await q1.click();
  await itemCard(s.page, "q1").waitFor();
  const mark = q1.locator(".rail-mark");
  assert.notEqual(await mark.getAttribute("title"), "ready to send", "the sent answer came back on the form");
  const box = itemCard(s.page, "q1").locator(".md-host");
  assert.notEqual((await box.count()) ? await boxValue(box) : "", "audit-export", "the sent answer is back in its box");
});

test("the footer keeps its workspace label on the dashboard, and the label opens the Workspace dialog", async (t) => {
  const project = tempProject();
  const name = path.basename(project);
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", project });
  // Past Planny's wake-up and, on this console home's first run, the Welcome.
  await skipWake(s.page);
  await s.page.locator("#main").getByRole("heading", { name: "What are we doing today?" }).waitFor();
  await dismissWelcome(s);
  const foot = s.page.locator("footer.footer");
  const where = s.page.locator("#footer-where");
  await where.waitFor();
  // The dashboard drops the summary and Send, never the label.
  assert.equal(await foot.evaluate((f) => f.classList.contains("is-dash")), true, "the dashboard's footer is marked is-dash");
  assert.equal(await s.page.locator("#footer-summary").isVisible(), false, "the summary shows on the dashboard");
  assert.equal(await s.page.locator("#btn-send").isVisible(), false, "Send shows on the dashboard");
  assert.match(await textOf(where), new RegExp(`^${name}`), "the label names the project");
  assert.equal(await where.getAttribute("title"), "Open workspace");
  assert.match(await where.getAttribute("aria-label"), new RegExp(`^Open workspace: ${name}`));
  // A click opens the Workspace dialog on the session's folders; leaving the
  // label leaves it as it was (no copied state to undo).
  await where.click();
  await s.page.locator("#workspace-modal[open]").waitFor();
  assert.match(await textOf(s.page.locator("#workspace-list")), new RegExp(name));
  await s.page.keyboard.press("Escape");
  await s.page.locator("#workspace-modal[open]").waitFor({ state: "detached" });
  await s.page.locator("body").click({ position: { x: 5, y: 5 } });
  assert.match(await textOf(where), new RegExp(`^${name}`), "the label changed after a click away");
});

test("a workflow page uses its modules: the full footer, the session meter, @ suggestions and the tab icon", async (t) => {
  const project = tempProject();
  const name = path.basename(project);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", project, payload: PLAN_QUESTION });
  // Off the dashboard the footer is whole (workspace.js names the label).
  assert.equal(await s.page.locator("footer.footer").evaluate((f) => f.classList.contains("is-dash")), false);
  assert.equal(await s.page.locator("#btn-send").isVisible(), true);
  // meter.js: the pill shows once a frame carries the meter.
  await s.page.locator("#meter-pill").waitFor();
  assert.ok((await textOf(s.page.locator("#meter-words"))).length, "the meter pill has no words");
  // mentions.js: an @ in a text box offers the workspace's folders.
  // The @ list is the workspace frame, which can land after the page draws;
  // the footer has one label per width tier once it has.
  await s.page.waitForFunction(() => (document.getElementById("footer-where").dataset.key || "").includes("\n"));
  // A redraw can replace the box while it is typed in: the typing is lost, or the list closes
  // with the box it belonged to (both seen on slow runners). Clear the box and type again until
  // the list is up and names the project, up to four times. Seen once is the proof: a redraw
  // can close it again right after.
  const pop = s.page.locator("#mention-pop");
  const listed = async () => {
    try {
      await pop.waitFor({ timeout: 3000 });
      return new RegExp(name).test(await pop.innerText({ timeout: 1500 }));
    } catch {
      return false;
    }
  };
  let offered = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    const ed = itemCard(s.page, "q1").locator(".md-host .cm-content").first();
    await ed.click();
    await ed.pressSequentially("See @");
    offered = await listed();
    if (offered) break;
    await fillBox(itemCard(s.page, "q1").locator(".md-host"), "");
  }
  assert.ok(offered, "an @ never offered the project's folder");
  // favicon.js: the person's move puts a bar on the tab icon.
  await s.page.waitForFunction(() => document.querySelector('link[rel="icon"][type="image/svg+xml"]').href.startsWith("data:image/svg+xml"));
});

// The Welcome opens a moment after the page is drawn, so a one-shot
// isVisible() can miss it and leave it covering the page. Give it a short
// wait to appear; a console home that has seen it never shows it. Closing it also
// marks What's New as seen, a moment later: wait for that too, or What's New
// covers the next test's dashboard.
async function dismissWelcome(s) {
  const done = s.page.getByRole("button", { name: "Start building" });
  const shown = await done.waitFor({ timeout: 2500 }).then(() => true, () => false);
  if (shown) await done.click();
  await done.waitFor({ state: "hidden" });
  if (!shown) return;
  const file = path.join(HOME, "looks.json");
  const saved = () => fs.existsSync(file) && JSON.parse(fs.readFileSync(file, "utf8")).looks.whatsNewSeen;
  assert.ok(await until(saved, 10000), "What's New was never marked as seen");
}

// The dashboard, past Planny's wake-up and the first-run Welcome.
async function pastTheIntro(s) {
  await skipWake(s.page);
  await s.page.locator("#main").getByRole("heading", { name: "What are we doing today?" }).waitFor();
  await dismissWelcome(s);
}

// What a person sees break: a handoff offered where there is nothing to hand off.
test("the stop dialog offers a handoff in a workflow and one plain Stop on the dashboard", async (t) => {
  const plan = await openSession(await suite.browser(), { t, workflow: "implement", payload: { agent: { status: "waiting" }, items: PLAN_QUESTION.items } });
  await plan.page.click("#btn-stop");
  const modal = plan.page.locator("#stop-modal");
  await modal.waitFor();
  assert.match(await textOf(modal), /Stop with a handoff/);
  assert.match(await textOf(modal.locator("#stop-go")), /Just stop and save/);

  const dash = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: { agent: { status: "waiting" } } });
  await pastTheIntro(dash);
  await dash.page.click("#btn-stop");
  await dash.page.locator("#stop-modal").waitFor();
  assert.equal(await dash.page.locator("#stop-handoff").isVisible(), false, "the dashboard offers a handoff");
  assert.match(await textOf(dash.page.locator("#stop-go")), /Stop\s+Ends the console session\./);
  assert.doesNotMatch(await textOf(dash.page.locator("#stop-modal")), /Stop with a handoff/);
});

// What the agent would misread: a handoff stop that carries the plain stop's words.
test("Stop with a handoff sends its own reply line beside the stop, and a plain stop sends another", async (t) => {
  const handoff = await openSession(await suite.browser(), { t, workflow: "implement", payload: { agent: { status: "waiting" }, items: PLAN_QUESTION.items } });
  await handoff.page.click("#btn-stop");
  await handoff.page.locator("#stop-handoff").click();
  const got = collect(handoff);
  assert.deepEqual(got.actions.find((a) => a.i === "__stop"), { i: "__stop", type: "stop", handoff: true });
  assert.ok(got.reply.includes(STOP_HANDOFF_REPLY), `the handoff stop's words: ${got.reply}`);

  const plain = await openSession(await suite.browser(), { t, workflow: "implement", payload: { agent: { status: "waiting" }, items: PLAN_QUESTION.items } });
  await plain.page.click("#btn-stop");
  await plain.page.locator("#stop-go").click();
  const sent = collect(plain);
  assert.equal(sent.actions.find((a) => a.i === "__stop").handoff, undefined);
  assert.ok(!sent.reply.includes(STOP_HANDOFF_REPLY), "a plain stop asked for a handoff");
});

// A finish that offers a review, a commit and the dashboard, on a build.
const OFFERS = { headline: "Quick task done", command: "/plan2code-5-git", review: true, commit: true, dashboard: true };
// Folded into the closed "Closing or starting fresh" section, so the role query also reads what is hidden.
const closeGuide = (s) => s.page.getByRole("region", { name: "Before you close this", includeHidden: true });
const openFolded = (s) => s.page.evaluate(() => document.querySelectorAll(".handoff-more").forEach((d) => (d.open = true)));

// What a person sees break: "Safe to close" printed under "Review requested", or the review offer coming back after a reload.
test("Before you close this shows while a review is on offer, goes while it is asked, and the asked offer stays locked after a reload", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "quick-task", payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
  s.post({ finish: OFFERS });
  const main = s.page.locator("#main");
  const reviewNow = main.getByRole("button", { name: "Review it now" });
  await reviewNow.waitFor();
  assert.equal(await closeGuide(s).count(), 1, "a review only on offer must not hide the guide");
  assert.match(await textOf(main), /The review is optional\./);

  await reviewNow.click();
  const got = collect(s);
  assert.deepEqual(got.actions.map(({ i, type }) => ({ i, type })), [{ i: "__review", type: "review" }]);
  await main.getByRole("button", { name: "Review requested…" }).waitFor();
  assert.equal(await closeGuide(s).count(), 0, "the guide shows while a review is starting");
  assert.equal(await main.getByRole("button", { name: "No thanks, I am done" }).count(), 0);

  // The press is remembered: the buttons do not come back on a reload.
  await s.page.reload({ waitUntil: "domcontentloaded" });
  await drawn(s.page);
  await main.getByRole("button", { name: "Review requested…" }).waitFor();
  assert.equal(await main.getByRole("button", { name: "Review it now" }).count(), 0);
  assert.equal(await closeGuide(s).count(), 0, "the guide came back on a reload");
});

// What a person sees break: Commit, Changelog and Dashboard dead on the finish after a review, because the agent posted the new finish without clearing the old one.
test("a different finish posted over a pressed Review starts with its own buttons live", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "quick-task", payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
  s.post({ finish: OFFERS });
  const main = s.page.locator("#main");
  await main.getByRole("button", { name: "Review it now" }).click();
  await main.getByRole("button", { name: "Review requested…" }).waitFor();
  collect(s);
  s.post({ finish: { ...OFFERS, headline: "The review is done", review: false } });
  await main.getByRole("heading", { name: "The review is done" }).waitFor();
  await s.page.waitForFunction(() => {
    const b = [...document.querySelectorAll("#main button")].find((x) => x.textContent.trim() === "Commit it now");
    return b && !b.disabled;
  });
  assert.equal(await main.getByRole("button", { name: "Commit it now" }).isEnabled(), true, "Commit stayed dead after the new finish");
});

// What a person sees break: a finish screen whose every button is disabled while nothing answers them, with no way off the page but a toolbar button, and a footer pointing at buttons that do nothing.
const STRANDED_FINISH = { ...OFFERS, command: 'git commit -m "Fix it"' };
async function strandedFinish(t, opts) {
  const s = await openSession(await suite.browser(), { t, workflow: "quick-task", clock: true, ...opts, payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
  s.post({ finish: STRANDED_FINISH });
  const main = s.page.locator("#main");
  await main.getByRole("button", { name: "Review it now" }).click();
  await main.getByRole("button", { name: "Review requested…" }).waitFor();
  // Let the page hear the press is saved while it is still fresh, as it does for a person:
  // the way out then has to appear by time alone, with no frame to draw it.
  await quiet(s.page, { quietMs: 1000 });
  await s.page.clock.fastForward(200_000);
  await s.page.waitForFunction(() => document.body.innerText.includes("Plan2Code is not running"));
  return { s, main };
}

test("a finish press nothing collects offers Start a New Session under the app, which asks the app for one", async (t) => {
  const { s, main } = await strandedFinish(t, { env: { PLAN2CODE_IN_APP: "1" }, init: FAKE_APP_FRAME });
  const press = main.getByRole("button", { name: "Start a New Session" });
  assert.equal(await press.isEnabled(), true, "the escape hatch must not be disabled");
  assert.equal(await closeGuide(s).count(), 1, "the guide stays while the press is stranded");
  const foot = await textOf(s.page.locator("#footer-summary"));
  assert.doesNotMatch(foot, /next step is above/i);
  assert.match(foot, /New Session/);
  await press.click();
  await until(async () => (await toApp(s, "new-session")).length === 1, 5000);
});

test("a finish press nothing collects shows the dashboard command in a browser, with no button", async (t) => {
  const { s, main } = await strandedFinish(t, {});
  assert.equal(await main.getByRole("button", { name: "Start a New Session" }).count(), 0);
  assert.match(await textOf(main), /\/plan2code\b/);
  assert.doesNotMatch(await textOf(s.page.locator("#footer-summary")), /next step is above/i);
});

// What a person sees break: the guide missing while a commit or the dashboard
// is starting (it would say "start a new one" under "Opening Git"), or missing
// once they said they are done or the server is gone.
test("Before you close this goes while a commit or the dashboard is starting, and stays once they are done or the server is gone", async (t) => {
  const browser = await suite.browser();
  const finishPage = async (opts) => {
    const s = await openSession(browser, { t, workflow: "quick-task", ...opts, payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
    s.post({ finish: OFFERS });
    await s.page.locator("#main").getByRole("heading", { name: "Quick task done" }).waitFor();
    assert.equal(await closeGuide(s).count(), 1, "a plain finish shows the guide");
    return s;
  };
  const cases = [
    ["Commit it now", "__commit", "Opening Git…", 0],
    ["Back to the dashboard", "__dashboard", "Opening the dashboard…", 0],
    ["No thanks, I am done", "__done", null, 1],
  ];
  for (const [button, id, asked, guides] of cases) {
    const s = await finishPage({});
    await s.page.locator("#main").getByRole("button", { name: button }).click();
    assert.deepEqual(collect(s).actions.map((a) => a.i), [id]);
    if (asked) await s.page.locator("#main").getByRole("button", { name: asked }).waitFor();
    assert.equal(await closeGuide(s).count(), guides, `the guide after ${button}`);
  }
  // A review asked, then the server gone: nothing is starting any more.
  const gone = await finishPage({ clock: true });
  await gone.page.locator("#main").getByRole("button", { name: "Review it now" }).click();
  collect(gone);
  assert.equal(await closeGuide(gone).count(), 0);
  await stopServer(gone);
  for (let i = 0; i < 20 && !(await gone.page.locator("#planny.is-gone").count()); i++) {
    await gone.page.clock.fastForward(GONE_AFTER_MS);
    await new Promise((r) => setTimeout(r, 250));
  }
  await closeGuide(gone).waitFor({ state: "attached" });
});

// What a person sees break: a finished screen with no Before you close this,
// a pause that promises the wrong thing, or the guide's own text going wrong.
test("every finished shape shows Before you close this with its three rows, and a pause names the resume command", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "implement", payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
  const main = s.page.locator("#main");
  const shapes = [
    ["A skill next", { command: "/plan2code-4-finalize" }, /A new session starts from clean context/, /Paste the command above in the new session, or start from the dashboard with \/plan2code\./],
    ["A terminal command next", { command: "git status" }, /A new session starts from clean context/, /Run the command above in your terminal, then start the next step/],
    ["Nothing left", {}, /A new session starts from clean context/, /In the new session, start from the dashboard with \/plan2code\./],
    ["Paused here", { command: "/plan2code-3-implement specs/x/overview.md" }, /Your saved place is picked up by the resume command above\./, /Paste the command above/],
  ];
  for (const [headline, rest, fresh, carry] of shapes) {
    s.post({ finish: { headline, ...rest } });
    await main.getByRole("heading", { name: headline }).waitFor();
    const guide = closeGuide(s);
    assert.equal(await guide.count(), 1, `${headline}: one guide`);
    await openFolded(s);
    assert.equal(await guide.locator("li").count(), 3, `${headline}: three rows`);
    const text = await textOf(guide);
    for (const label of ["Before you close this", "Safe to close", "Start fresh", "Carry on"]) assert.ok(text.includes(label), `${headline}: says "${label}"`);
    assert.match(text, fresh, `${headline}: the Start fresh sentence`);
    assert.match(text, carry, `${headline}: the Carry on sentence`);
    assert.ok(!text.includes("—"), `${headline}: the guide carries an em dash`);
  }
  // With a stop warning up, a pause's command starts the work again.
  // The console now refuses a post that leaves both a finish and a stop warning up,
  // so the state the page can still be handed is written straight into the
  // session's state file.
  const statePath = path.join(s.session, "state.json");
  const withWarning = JSON.parse(fs.readFileSync(statePath, "utf8"));
  withWarning.stopWarning = "Answers since the last save will not be kept.";
  fs.writeFileSync(statePath, JSON.stringify(withWarning));
  await closeGuide(s).getByText(/The command above starts it again\./).waitFor();
  // A paused finish keeps Dashboard in place, off, with the resume hint, and
  // shows Stopped where Stop was.
  const home = s.page.locator("#btn-home");
  assert.equal(await home.isVisible(), true, "Dashboard stays in place on a finished screen");
  await s.page.waitForFunction(() => document.getElementById("btn-home").getAttribute("aria-disabled") === "true");
  assert.equal(await home.getAttribute("title"), HOME_OFF_TITLES.paused);
  assert.equal(await textOf(s.page.locator("#stop-mark")), "Stopped");
  assert.equal(await s.page.locator("#btn-stop").isVisible(), false, "the marker takes Stop's place");
});

// What a person sees break: Dashboard or the buttons after it jumping when the
// session finishes, a live finish's Dashboard doing nothing, or a second press
// going out from the card or footer after the top bar's.
test("a live finish keeps Dashboard in place and sends __dashboard with no confirm; all three buttons lock together", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "implement", payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
  const xOf = (id) => s.page.evaluate((i) => Math.round(document.getElementById(i).getBoundingClientRect().left), id);
  await s.page.locator("#btn-home").waitFor();
  const before = { home: await xOf("btn-home"), notepad: await xOf("btn-notepad") };
  s.post({ finish: { headline: "Phase 3 is done", command: "/plan2code-4-finalize specs/x/overview.md", dashboard: true } });
  await s.page.locator("#main").getByRole("heading", { name: "Phase 3 is done" }).waitFor();
  await s.page.locator("#stop-mark").waitFor();
  assert.equal(await textOf(s.page.locator("#stop-mark")), "Finished");
  assert.equal(await s.page.locator("#stop-mark").evaluate((n) => n.tagName), "SPAN", "the marker is not a button");
  const fit = await s.page.evaluate(() => {
    const m = document.getElementById("stop-mark");
    const slot = document.getElementById("stop-slot").getBoundingClientRect();
    const r = m.getBoundingClientRect();
    return { fits: m.scrollWidth <= m.clientWidth, inside: r.left >= slot.left - 0.5 && r.right <= slot.right + 0.5, weight: getComputedStyle(m).fontWeight };
  });
  assert.deepEqual(fit, { fits: true, inside: true, weight: "500" }, "the marker's text fits its own box inside Stop's slot, in its quiet weight");
  assert.deepEqual({ home: await xOf("btn-home"), notepad: await xOf("btn-notepad") }, before, "nothing in the row slid");
  const home = s.page.locator("#btn-home");
  assert.equal(await home.getAttribute("aria-disabled"), null, "a live finish's Dashboard is pressable");
  await home.click();
  assert.equal(await s.page.locator("#home-modal").isVisible(), false, "no confirm on a finished screen");
  const got = collect(s);
  assert.deepEqual(got.actions.map(({ i, type }) => ({ i, type })), [{ i: "__dashboard", type: "dashboard" }]);
  await s.page.waitForFunction(() => document.getElementById("btn-home").getAttribute("aria-disabled") === "true");
  assert.equal(await home.getAttribute("title"), "Opening the dashboard…", "its own press is named, not a pending send");
  assert.equal(await s.page.locator("#main .dashboard-go").first().isDisabled(), true, "the card's button locks too");
  assert.equal(await s.page.locator("#btn-dashboard").isDisabled(), true, "the footer's button locks too");
});

// What a person sees break: a press on Dashboard mid-stop inviting Esc, which
// would interrupt the very stop it waits on.
test("during a stop, a press on Dashboard says a stop is under way, never press Esc", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await fillBox(itemCard(s.page, "q1").locator(".md-host, input[type=text]").first(), "audit-export");
  const notepadX = () => s.page.evaluate(() => Math.round(document.getElementById("btn-notepad").getBoundingClientRect().left));
  const before = await notepadX();
  await s.page.click("#btn-stop");
  await s.page.locator("#stop-go").click();
  collect(s);
  await s.page.waitForFunction(() => document.getElementById("btn-stop").textContent === "Stopping…");
  assert.equal(await notepadX(), before, "the longer Stopping… label moves nothing after Stop");
  const hide = s.page.locator("#stopping-hide");
  if (await hide.isVisible()) await hide.click();
  await s.page.waitForFunction(() => document.getElementById("btn-home").getAttribute("aria-disabled") === "true");
  await s.page.locator("#btn-home").click({ force: true });
  const pop = await textOf(s.page.locator(".lock-pop"));
  assert.equal(pop, HOME_OFF_TITLES.stopping);
  assert.doesNotMatch(pop, /Esc/);
});

// What a person sees break: a stopped screen's Dashboard ignoring a press.
test("a paused finish shows Stopped, and a press on Dashboard says why", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "implement", payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
  s.post({ finish: { headline: "Paused at Task 2", command: "/plan2code-3-implement specs/x/overview.md" } });
  await s.page.locator("#stop-mark").waitFor();
  assert.equal(await textOf(s.page.locator("#stop-mark")), "Stopped");
  await s.page.waitForFunction(() => document.getElementById("btn-home").getAttribute("aria-disabled") === "true");
  await s.page.locator("#btn-home").click({ force: true });
  assert.match(await textOf(s.page.locator(".lock-pop")), /resume command/);
  assert.equal(s.wait(1).code === 0, false, "a locked Dashboard sent something");
});

// Under the app the same three rows point at the app's own controls instead:
// New Session for "Start fresh", the top bar's dashboard button for "Carry
// on", and no stray command to copy into a shell that is not there.
test("under the app, Before you close this points at New Session, and never at a \"new conversation\" that does not exist there", async (t) => {
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "implement",
    payload: { agent: { status: "working", activity: "Task 1 of 1" } },
    env: { PLAN2CODE_IN_APP: "1" },
  });
  const main = s.page.locator("#main");
  s.post({ finish: { headline: "A skill next", command: "/plan2code-4-finalize" } });
  await main.getByRole("heading", { name: "A skill next" }).waitFor();
  const guide = closeGuide(s);
  await openFolded(s);
  const text = await textOf(guide);
  assert.ok(text.includes("Press New Session at the top of the window to start the agent fresh."), "Start fresh points at New Session");
  assert.ok(text.includes("Paste the command above into the terminal panel, or start from the dashboard with /plan2code."), "Carry on names the terminal panel");
  assert.ok(!text.includes("new session") && !text.includes("new conversation"), "no classic-mode wording under the app");
  // The extra "To start something else..." paragraph a classic finish also
  // shows is left out here: the row above already says it once.
  assert.equal(await main.getByText("To start something else, run").count(), 0, "no second mention of the same command");

  // Nothing left to run: the all-done shape still offers the command (the
  // app's terminal panel is a real terminal the agent runs in, so pasting it
  // there works), worded for the one panel rather than a new conversation.
  s.post({ finish: { headline: "AGENTS.md is updated" } });
  await main.getByText(/paste .* into the terminal panel below/).waitFor();
  assert.ok(await main.locator("code").filter({ hasText: /^\/plan2code --web$/ }).count(), "the command is still offered");

  // The live dashboard button's own note, under it, also points at New
  // Session instead of typing `/clear` by hand.
  s.post({ finish: { headline: "A skill next, with a live dashboard offer", command: "/plan2code-4-finalize", dashboard: true } });
  await main.getByRole("button", { name: "Back to the dashboard" }).waitFor();
  assert.ok(await main.getByText("press New Session at the top of the window for a clean start instead").count(), "the dashboard note points at New Session");
  assert.equal(await main.getByText("type `/clear`", { exact: false }).count(), 0, "no hand-typed /clear under the app");
});

// Once the console server itself is gone (not just finished), the review and
// dashboard offers' own "new conversation" fallback text must say the same:
// paste into the terminal panel, under the app, and never claim a command is
// needed to reconnect, since the app's own bar already does that on its own.
test("under the app, a gone session's review and dashboard fallbacks name the terminal panel, and reconnect needs no command", async (t) => {
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "quick-task",
    payload: { agent: { status: "working", activity: "Task 1 of 1" } },
    env: { PLAN2CODE_IN_APP: "1" },
    clock: true,
  });
  s.post({ finish: OFFERS });
  await s.page.locator("#main").getByRole("heading", { name: "Quick task done" }).waitFor();
  await s.page.locator("#main").getByRole("button", { name: "Review it now" }).click();
  collect(s);
  // A crash, not the agent's stop: a stop after this real finish would end
  // the session, and an ended page offers none of these fallbacks.
  await crashServer(s);
  for (let i = 0; i < 20 && !(await s.page.locator("#planny.is-gone").count()); i++) {
    await s.page.clock.fastForward(GONE_AFTER_MS);
    await new Promise((r) => setTimeout(r, 250));
  }
  const main = s.page.locator("#main");
  await main.getByText(/paste this into the terminal panel/i).first().waitFor();
  assert.equal(await main.getByText(/new conversation/i).count(), 0, "no classic-mode wording under the app");
  await main.getByText("Plan2Code will try to reconnect the console on its own; if it cannot, the app's bar offers Reconnect the console.").waitFor();
  assert.equal(await main.getByText(/run this in a new conversation/i).count(), 0, "no stray reconnect command under the app");
});

// What a person sees break: Dashboard leaving answers behind, or sending a
// finish-style stop instead of the way home.
test("the top bar's Dashboard button asks first mid-workflow, then sends __dashboard with the typed answers and the home reply", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await fillBox(itemCard(s.page, "q1").locator(".md-host, input[type=text]").first(), "audit-export");
  await s.page.click("#btn-home");
  const modal = s.page.locator("#home-modal");
  await modal.waitFor();
  assert.match(await textOf(modal), /Leave this skill?\?/);
  assert.match(await textOf(modal.locator("#home-blurb")), /The answer you have ready goes with it\./);
  await modal.locator("#home-cancel").click();
  await modal.waitFor({ state: "hidden" });
  assert.equal(s.wait(1).code === 0, false, "Cancel sent something");

  await s.page.click("#btn-home");
  await modal.locator("#home-go").click();
  const got = collect(s);
  assert.deepEqual(got.actions.map(({ i, type }) => ({ i, type })), [{ i: "q1", type: "answer" }, { i: "__dashboard", type: "dashboard" }]);
  assert.ok(got.reply.includes("audit-export") && got.reply.endsWith(HOME_REPLY), `the reply carries the answer, then the home line: ${got.reply}`);
  await s.page.waitForFunction(() => document.getElementById("btn-home").getAttribute("aria-disabled") === "true");
});

// What a person sees break: Commit it now, or Changelog's commit offer, hops
// into Git without the dashboard, and the board opens over the last skill's
// staged answer, its selected question and its open tab.
test("a hop into Git from another skill starts the page clean: nothing staged, nothing selected, the questions view", async (t) => {
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "changelog",
    payload: {
      items: [{ id: "q1", kind: "choice", title: "Which version", body: "The next version number.",
        options: [{ k: "A", text: "A patch release" }, { k: "B", text: "A minor release" }] }],
      docs: [{ id: "notes", title: "Release notes", blocks: [{ id: "b1", md: "## Draft\n\nTwo fixes." }] }],
      agent: { status: "waiting" },
    },
  });
  // The page's own state, from the module app.js loaded (same URL, same instance).
  const local = () =>
    s.page.evaluate(async () => {
      const { page } = await import("/state.js");
      return { workflow: page.S.workflow, staged: page.local.staged, selected: page.selected, view: page.view };
    });
  await itemCard(s.page, "q1").getByText("A minor release").click();
  await s.page.locator(".view-tab", { hasText: "Release notes" }).click();
  const before = await local();
  assert.deepEqual(Object.keys(before.staged), ["q1"], "the answer was never staged");
  assert.equal(before.selected, "q1");
  assert.notEqual(before.view, "questions", "the Release notes tab never opened");
  const draftFile = path.join(s.session, "draft.json");
  assert.ok(await until(() => fs.existsSync(draftFile) && fs.readFileSync(draftFile, "utf8").includes('"q1"'), 5000), "the staged answer never reached the draft");

  // What Commit it now and Changelog's commit offer run.
  cli(["open", "--resume", s.sid, "--no-open", "--workflow", "git"], { cwd: s.project });
  await waitInPage(s.page, async () => (await import("/state.js")).page.S.workflow === "git", null, { timeout: 10000 });
  // Long enough for the page's draft push (600 ms after a save) to have run.
  await new Promise((r) => setTimeout(r, 1500));
  const after = await local();
  assert.deepEqual(after.staged, {}, `the page kept the last skill's staged answer: ${JSON.stringify(after.staged)}`);
  assert.equal(after.selected, null, `the page kept the last skill's selection: ${after.selected}`);
  assert.equal(after.view, "questions", `the page kept the last skill's tab: ${after.view}`);
  const stored = await s.page.evaluate((key) => JSON.parse(localStorage.getItem(key) || "{}").staged || {}, `p2c-console:${s.sid}`);
  assert.deepEqual(stored, {}, "the browser's copy kept the staged answer");
  const draft = fs.existsSync(draftFile) ? JSON.parse(fs.readFileSync(draftFile, "utf8")) : {};
  assert.deepEqual(draft.staged || {}, {}, "the server's draft kept the staged answer");
});

// What a person sees break: Back to default in Preferences does nothing.
test("Back to default in Preferences returns the theme to follow the system and clears the chosen look", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await s.page.click("#btn-looks");
  await s.page.locator('input[name="looks-theme"][value="dark"]').check();
  await s.page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "dark");
  await s.page.click("#looks-reset");
  await s.page.waitForFunction(() => !document.documentElement.hasAttribute("data-theme"));
  assert.equal(await s.page.locator('input[name="looks-theme"][value="system"]').isChecked(), true, "the system choice is ticked again");
});

// What a person sees break: during a build the waiting pane's "follow along"
// link must open the phase file tab (phase-N.md), which carries the same task
// list plus the rest of the file. An older install's tasks doc arriving
// beside it does not take the link back.
test("the build's waiting link opens the phase file tab and prefers it over an old tasks list", async (t) => {
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "implement",
    payload: {
      headline: { stage: "Phase 3: API endpoints", cleared: 5, total: 11 },
      docs: [{ id: "phasefile", title: "phase-3.md", blocks: [{ id: "body", state: "settled", md: "# Phase 3: API endpoints\n\n- [x] **Task 3.1:** Register the routes\n- [ ] **Task 3.2:** Add paging" }] }],
      agent: { status: "working", activity: "Task 6 of 11: deleting a task" },
    },
  });
  const main = s.page.locator("#main");
  const jump = main.locator("button.waiting-jump", { hasText: "phase-3.md" });
  await jump.waitFor();
  s.post({ docs: [{ id: "phase", title: "Phase 3 tasks", blocks: [{ id: "tasks", state: "settled", md: "- [x] **Task 3.1:** Register the routes" }] }] });
  await jump.waitFor();
  await jump.click();
  await s.page.locator(".view-tab[aria-current='true']", { hasText: "phase-3.md" }).waitFor();
  await main.getByRole("heading", { name: "Phase 3: API endpoints" }).waitFor();
});

// What a person sees break: a build still on the old contract keeps its link;
// the posted tasks list opens its own tab.
test("a build still on the old contract keeps its waiting link on the tasks list", async (t) => {
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "implement",
    payload: {
      headline: { stage: "Phase 3: API endpoints", cleared: 5, total: 11 },
      docs: [{ id: "phase", title: "Phase 3 tasks", blocks: [{ id: "tasks", state: "settled", md: "- [x] **Task 3.1:** Register the routes" }] }],
      agent: { status: "working", activity: "Task 6 of 11: deleting a task" },
    },
  });
  const jump = s.page.locator("#main").locator("button.waiting-jump", { hasText: "Phase 3 tasks" });
  await jump.waitFor();
  await jump.click();
  await s.page.locator(".view-tab[aria-current='true']", { hasText: "Phase 3 tasks" }).waitFor();
});

// Planny's own spoken line said "close this tab": under the app there is no
// tab, only the one window.
test("under the app, Planny's finished line says to close the window, not the tab", async (t) => {
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "implement",
    payload: { agent: { status: "working", activity: "Task 1 of 1" } },
    env: { PLAN2CODE_IN_APP: "1" },
  });
  s.post({ finish: { headline: "All done", dashboard: true } });
  await s.page.locator("#main").getByRole("heading", { name: "All done" }).waitFor();
  const line = await lineSays(s, /close this window/);
  assert.doesNotMatch(line, /close this tab/, "no classic-mode wording under the app");
});

// The meter's one-time tip lives in its popover (it used to sit in the Welcome
// dialog): the first time the pill leaves green, opened once, then never again.
test("the meter popover shows a one-time tip the first time the pill turns yellow", async (t) => {
  const file = path.join(HOME, "looks.json");
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ looks: { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION } }));
  t.after(() => fs.rmSync(file, { force: true }));
  const s = await openSession(await suite.browser(), { t, workflow: "implement", payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
  const once = s.page.locator("#meter-once");
  assert.equal(await once.isHidden(), true, "nothing at green");
  // Six points: a fifteen-task phase, the yellow level.
  s.post({ run: { event: "implement-phase", id: "phase-1", tasks: 18 } });
  const pill = s.page.locator("#meter-pill[data-level='yellow']");
  await pill.waitFor();
  await pill.click();
  await once.waitFor();
  assert.match(await once.innerText(), /once the meter passes half/i);
  assert.ok(await until(() => s.page.evaluate(async () => ((await (await fetch("/looks")).json()).looks || {}).meterTipSeen === true)), "opening it with the tip showing saved the flag");
  // A redraw while the popover is open must not take the tip away mid-read.
  s.post({ agent: { activity: "Task 2 of 2" } });
  await s.page.getByText("Task 2 of 2").first().waitFor();
  assert.equal(await once.isVisible(), true, "the tip stays up through a redraw while its popover is open");
  await pill.click();
  await s.page.locator("#meter-pop").waitFor({ state: "hidden" });
  assert.equal(await once.isHidden(), true, "closing the popover retires the tip");
  await s.page.reload();
  const again = s.page.locator("#meter-pill[data-level='yellow']");
  await again.waitFor();
  await again.click();
  assert.equal(await s.page.locator("#meter-once").isHidden(), true, "the tip does not come back");
});

// One primary per finish by a fixed rule (review, else commit, else Continue
// here, else Back to the dashboard), and the quiet extras folded into one
// closed section.
test("every finish shape shows exactly one primary button by the fixed rule, and the extras fold away", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "quick-task", payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
  const main = s.page.locator("#main");
  const primaries = () => main.locator("button.primary");
  const shapes = [
    ["Everything on offer", { command: "/plan2code-5-git", review: true, commit: true, dashboard: true }, "Review it now"],
    ["Commit and dashboard", { command: "/plan2code-5-git", commit: true, dashboard: true }, "Commit it now"],
    ["A skill next", { command: "/plan2code-4-finalize", dashboard: true }, "Continue here"],
    ["Only the dashboard", { dashboard: true }, "Back to the dashboard"],
    ["Paused here", { command: "/plan2code-3-implement specs/x/overview.md" }, "Copy"],
    ["Nothing left", {}, "Copy"],
  ];
  for (const [headline, rest, primary] of shapes) {
    s.post({ finish: { headline, ...rest } });
    await main.getByRole("heading", { name: headline }).waitFor();
    assert.equal(await primaries().count(), 1, `${headline}: exactly one primary`);
    assert.match(await primaries().first().innerText(), new RegExp(primary), `${headline}: the primary is ${primary}`);
  }
  // The extras are one closed section, "Closing or starting fresh".
  s.post({ finish: { headline: "Folded", command: "/plan2code-4-finalize" } });
  await main.getByRole("heading", { name: "Folded" }).waitFor();
  const more = main.locator("details.handoff-more");
  assert.equal(await more.count(), 1, "one folded section");
  assert.equal(await more.evaluate((d) => d.open), false, "closed");
  assert.match(await textOf(more.locator("summary")), /Closing or starting fresh/);
  await more.locator("summary").click();
  await closeGuide(s).waitFor();
});

// Stop and Back lock with aria-disabled while Plan2Code has the turn: a press
// opens a small note saying why, and acts on nothing.
test("Stop and Back are aria-disabled mid-task, and a press explains instead of stopping", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "implement", payload: { agent: { status: "working", activity: "Task 1 of 3" } } });
  const stop = s.page.locator("#btn-stop");
  await stop.waitFor();
  assert.equal(await stop.getAttribute("aria-disabled"), "true", "locked");
  assert.equal(await stop.evaluate((n) => n.disabled), false, "but not disabled, so a press still lands");
  // Playwright reads aria-disabled as disabled, so the press is forced.
  await stop.click({ force: true });
  const pop = s.page.locator(".lock-pop");
  await pop.waitFor();
  assert.match(await textOf(pop), /Plan2Code is mid-task, so Stop unlocks at its next check-in. To interrupt it now, press Esc in the terminal./);
  // Wide enough to read and inside the window (right-anchoring once squeezed it to a strip).
  const box = await pop.boundingBox();
  const width = await s.page.evaluate(() => window.innerWidth);
  assert.ok(box.width > 250 && box.x >= 0 && box.x + box.width <= width, `the note is readable and on screen: ${JSON.stringify(box)}`);
  assert.equal(await s.page.locator("#stop-modal[open]").count(), 0, "no Stop dialog");
  await s.page.keyboard.press("Escape");
  await pop.waitFor({ state: "detached" });
  const home = s.page.locator("#btn-home");
  assert.equal(await home.getAttribute("aria-disabled"), "true", "Back is locked too");
  await home.click({ force: true });
  assert.match(await textOf(s.page.locator(".lock-pop")), /Back to the dashboard unlocks at its next check-in/);
  assert.equal(await s.page.locator("#home-modal[open]").count(), 0, "no Back dialog");
  // On the person's turn the lock lifts and Stop opens its dialog.
  s.post({ items: [{ id: "q1", kind: "text", title: "Name it", body: "A name." }], agent: { status: "waiting" } });
  await s.page.waitForFunction(() => !document.getElementById("btn-stop").hasAttribute("aria-disabled"));
  await stop.click();
  await s.page.locator("#stop-modal[open]").waitFor();
  await s.page.keyboard.press("Escape");
  await s.page.locator("#stop-modal[open]").waitFor({ state: "detached" });
  // Back already on its way home says so, never "mid-task, press Esc".
  await home.click();
  await s.page.locator("#home-modal[open]").waitFor();
  await s.page.click("#home-go");
  await s.page.waitForFunction(() => document.getElementById("btn-home").getAttribute("aria-disabled") === "true");
  await home.click({ force: true });
  const going = s.page.locator(".lock-pop");
  await going.waitFor();
  assert.match(await textOf(going), /^Opening the dashboard/);
});

// A timed success never wipes a newer warning, and a warning can be dismissed.
test("a timed banner clears only its own message, and a warn banner has a Dismiss button", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await itemCard(s.page, "q1").waitFor();
  const shown = await s.page.evaluate(async () => {
    const core = await import("/screens/core.js");
    const box = document.getElementById("banner");
    const ok = core.banner("Sent. Plan2Code is picking it up now.", "good");
    const warn = core.banner("That did not go through. Nothing was lost; try again.", "warn");
    core.clearBanner(ok); // the success's own timer fires late
    const kept = !box.hidden && box.textContent.includes("did not go through");
    core.clearBanner(warn);
    return { kept, goneAfter: box.hidden, tokensDiffer: ok !== warn };
  });
  assert.deepEqual(shown, { kept: true, goneAfter: true, tokensDiffer: true });
  await s.page.evaluate(async () => (await import("/screens/core.js")).banner("A refused send.", "warn"));
  const banner = s.page.locator("#banner");
  await banner.waitFor();
  await banner.getByRole("button", { name: "Dismiss" }).click();
  await banner.waitFor({ state: "hidden" });
  // Info and success banners are not dismissible: they go by themselves.
  await s.page.evaluate(async () => (await import("/screens/core.js")).banner("Sent.", "good"));
  assert.equal(await banner.getByRole("button", { name: "Dismiss" }).count(), 0, "no Dismiss on a success");
});

// A finished session has nothing to send, ever: no dead Send button, and the
// footer says why in words.
test("a finished session draws no Send button and keeps the footer's words", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "quick-task", payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
  assert.equal(await s.page.locator("#btn-send").isHidden(), false, "Send is drawn while the session runs");
  s.post({ finish: { headline: "Quick task done", command: "/plan2code-5-git" } });
  await s.page.locator("#main").getByRole("heading", { name: "Quick task done" }).waitFor();
  await s.page.locator("#btn-send").waitFor({ state: "hidden" });
  assert.match(await textOf(s.page.locator("#footer-summary")), /^All done\./);
});

// An ended session (a Done press, or the agent's stop after a real finish):
// its finish stays on show with nothing left to press, wherever it is opened.
const ENDED_FINISH = { headline: "Quick task done", command: "/plan2code-5-git", review: true, commit: true, dashboard: true };
const ENDED_LINE_RE = /This session has ended\. To carry on, run this in the terminal, in a new conversation:/;
const LIVE_BUTTONS = ["Review it now", "No thanks, I am done", "Commit it now", "Continue here", "Update CHANGELOG first", "Back to the dashboard"];

async function noLiveButtons(s) {
  for (const name of LIVE_BUTTONS) {
    assert.equal(await s.page.getByRole("button", { name, exact: true }).filter({ visible: true }).count(), 0, `${name} still shows on an ended session`);
  }
  assert.equal(await s.page.locator(".stranded-escape, .ask-reconnect").count(), 0, "a stranded or reconnect offer shows on an ended session");
}

test("a Done press ends the session: the finish shows the ended line and its command, and none of the buttons", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "quick-task", payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
  s.post({ finish: ENDED_FINISH });
  const main = s.page.locator("#main");
  await main.getByRole("button", { name: "No thanks, I am done" }).click();
  await main.locator(".handoff-ended").waitFor();
  assert.match(await textOf(main.locator(".handoff-ended")), ENDED_LINE_RE);
  assert.ok(await main.locator(".handoff-code").filter({ hasText: /^\/plan2code-5-git/ }).count(), "the finish's command is not shown");
  await main.getByRole("heading", { name: "Quick task done" }).waitFor();
  await noLiveButtons(s);
  assert.equal(await s.page.locator("#btn-home").isHidden(), true, "Back to the dashboard stays in the top bar");
  assert.match(await textOf(s.page.locator("#agent-text")), /^This session has ended\./);

  // Ask closes too: nobody is left to answer, and nothing offers to wake an agent.
  await s.page.locator("nav").getByRole("button", { name: "Ask", exact: true }).click();
  const note = s.page.locator(".ask-disabled-note");
  await note.waitFor();
  assert.match(await textOf(note), /^This session has ended\./);
  assert.equal(await s.page.locator(".ask-reconnect").count(), 0, "Ask offers to reconnect an ended session");
  assert.equal(await s.page.locator("#main").getByRole("button", { name: "Send", exact: true }).isDisabled(), true, "Ask's Send is live on an ended session");
});

test("an ended session stays read-only after stop and a resume on a new port, with no stranded or continue line", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "quick-task", payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
  s.post({ finish: ENDED_FINISH });
  const main = s.page.locator("#main");
  await main.getByRole("button", { name: "No thanks, I am done" }).click();
  await main.locator(".handoff-ended").waitFor();
  collect(s);
  cli(["stop", "--session", s.sid], { cwd: s.project });
  assert.ok(await until(async () => !(await s.answers()), 5000), "the server still answers after stop");

  // A plain resume (a re-shared link) keeps the ending.
  const resumed = cli(["open", "--resume", s.sid, "--no-open"], { cwd: s.project }).json;
  assert.ok(resumed && resumed.url, "the resume printed no url");
  await s.page.goto(resumed.url, { waitUntil: "domcontentloaded" });
  await drawn(s.page);
  await main.locator(".handoff-ended").waitFor();
  await noLiveButtons(s);
  assert.doesNotMatch(await textOf(s.page.locator("#agent-text")), /\bcontinue\b|not running/);
});

test("a press answered 409 ended turns the finish read-only; a 409 pending still says it is being picked up", async (t) => {
  const browser = await suite.browser();
  const s = await openSession(browser, { t, workflow: "quick-task", payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
  s.post({ finish: ENDED_FINISH });
  const main = s.page.locator("#main");
  await s.page.route(/\/submit$/, (route) => route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "ended" }) }));
  // Only the answer is faked: this server never ended the session, so a frame
  // still on its way would draw the live finish back over the ended one.
  await main.getByRole("button", { name: "Commit it now" }).waitFor();
  await quiet(s.page);
  await main.getByRole("button", { name: "Commit it now" }).click();
  await main.locator(".handoff-ended").waitFor();
  await noLiveButtons(s);
  assert.doesNotMatch(await s.page.locator("#banner").innerText(), /still being picked up/);

  const p = await openSession(browser, { t, workflow: "quick-task", payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
  p.post({ finish: ENDED_FINISH });
  await p.page.route(/\/submit$/, (route) => route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "pending" }) }));
  await p.page.locator("#main").getByRole("button", { name: "Commit it now" }).click();
  assert.ok(
    await until(async () => /still being picked up/.test(await p.page.locator("#banner").innerText()), 5000),
    "a 409 pending no longer says it is being picked up"
  );
  assert.equal(await p.page.locator(".handoff-ended").count(), 0, "a pending press ended the session");
});

test("a finish on a session that has not ended still shows every button", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "quick-task", payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
  s.post({ finish: { ...ENDED_FINISH, command: "/plan2code-git", changelog: true } });
  const main = s.page.locator("#main");
  for (const name of ["Review it now", "No thanks, I am done", "Commit it now", "Continue here", "Update CHANGELOG first", "Back to the dashboard"]) {
    await main.getByRole("button", { name, exact: true }).first().waitFor();
  }
  assert.equal(await main.locator(".handoff-ended").count(), 0);
});

test("a session ended with a Review press nobody collected shows no stranded line or escape after a resume", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "quick-task", clock: true, payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
  s.post({ finish: ENDED_FINISH });
  const main = s.page.locator("#main");
  await main.getByRole("button", { name: "Review it now" }).click();
  await main.getByRole("button", { name: "Review requested…" }).waitFor();
  // Nothing collects it: past a minute the press reads as stranded.
  await s.page.clock.fastForward(200_000);
  await main.locator(".stranded-escape").waitFor();
  // The agent stops without collecting the press: the stop after a real
  // finish ends the session, and the stranded escape goes with it.
  cli(["stop", "--session", s.sid], { cwd: s.project });
  await main.locator(".handoff-ended").waitFor();
  await noLiveButtons(s);
  assert.doesNotMatch(await textOf(s.page.locator("#agent-text")), /not running|\bcontinue\b/);
  assert.ok(await until(async () => !(await s.answers()), 5000), "the server still answers after stop");

  const resumed = cli(["open", "--resume", s.sid, "--no-open"], { cwd: s.project }).json;
  assert.ok(resumed && resumed.url, "the resume printed no url");
  await s.page.goto(resumed.url, { waitUntil: "domcontentloaded" });
  await drawn(s.page);
  await main.locator(".handoff-ended").waitFor();
  // Long past the minute a press waits before it reads as stranded.
  await s.page.clock.fastForward(200_000);
  await noLiveButtons(s);
  assert.doesNotMatch(await textOf(s.page.locator("#agent-text")), /not running|\bcontinue\b/);
  assert.match(await textOf(s.page.locator("#agent-text")), /^This session has ended\./);
});
