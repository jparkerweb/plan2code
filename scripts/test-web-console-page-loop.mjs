// Page tests for the Implementation Loop's setup screen. Its Loop box only
// enables inside the desktop app, so these open the screen through its own
// module, then drive the real page. Run with:
// node --test scripts/test-web-console-page-loop.mjs

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { pageSuite, openSession, tempProject, textOf, frameInFakeApp, skipWake, seeFirstRunDialogs } from "./page-test-helpers.mjs";
import { ENV, MODELS_DIR, cli, until } from "./web-console-test-helpers.mjs";

const suite = pageSuite(test);
seeFirstRunDialogs();

const PROJECT = {
  "AGENTS.md": "# AGENTS.md\n\nA small demo project.\n",
  "specs/ready/overview.md": "# Overview\n\n## Phase Checklist\n\n- [ ] Phase 1: One\n- [ ] Phase 2: Two\n",
  "specs/ready/phase-1.md": "# Phase 1\n\n- [ ] **Task 1.1:** One\n",
  "specs/ready/phase-2.md": "# Phase 2\n\n- [ ] **Task 2.1:** Two\n",
};

const MENU = { menu: { note: "Ready when you are." }, agent: { status: "waiting" } };

// PROJECT committed to a git repository, with one new board beside it.
function projectWithBoard() {
  const dir = tempProject(PROJECT);
  const g = (...a) => assert.equal(spawnSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: dir, encoding: "utf8" }).status, 0, a.join(" "));
  g("init", "-q", "-b", "feature/x");
  g("add", "-A");
  g("commit", "-q", "-m", "first");
  fs.mkdirSync(path.join(dir, ".plan2code", "boards"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".plan2code", "boards", "a.canvas"), "{}\n");
  return dir;
}
const ONE_BOARD = "1 board has uncommitted changes. The loop leaves boards alone and never commits them.";

async function openSetup(t, { clock = false, project = tempProject(PROJECT) } = {}) {
  const browser = await suite.browser();
  const s = await openSession(browser, { t, workflow: "dashboard", payload: MENU, project, clock });
  // Past Planny's wake-up.
  await skipWake(s.page);
  await s.page.locator("#main").getByRole("heading", { name: "What are we doing today?" }).waitFor();
  await s.page.evaluate(async () => {
    const m = await import(new URL("screens/loop-setup.js", document.baseURI).href);
    await m.openLoopSetup({ dir: "specs/ready" });
  });
  await s.page.locator("#loop-start").waitFor();
  return s;
}

test("the setup lists each phase on its own line, in the agreed order of fields and radios", async (t) => {
  const s = await openSetup(t);
  const left = s.page.locator(".loop-fact dd").first();
  assert.equal(await textOf(left), "Phase 1: One\nPhase 2: Two");

  const labels = await s.page.locator(".loop-label").allInnerTexts();
  assert.deepEqual(labels, [
    "Strength per phase",
    "Review",
    "Fix findings",
    "When a phase asks something",
    "After the last phase",
    "Send a notification",
    "Quick check",
    "If a phase crashes or goes quiet",
    "Commit",
  ]);
  const radios = (name) => s.page.locator(`input[name="${name}"]`).evaluateAll((all) => all.map((r) => [r.id, r.checked]));
  assert.deepEqual(await radios("fixmode"), [["loop-fixmode-smart", true], ["loop-fixmode-levels", false]]);
  assert.deepEqual(await radios("onquestion"), [["loop-onquestion-guess", true], ["loop-onquestion-pause", false], ["loop-onquestion-stop", false]]);
});

test("the web address field shows the name only beside an address, warns while typing and saves", async (t) => {
  const s = await openSetup(t);
  const url = s.page.locator("#loop-notify-url");
  const param = s.page.locator("#loop-notify-param");
  const warn = s.page.locator(".loop-field", { hasText: "Send a notification" }).locator(".loop-warn");

  assert.equal(await url.inputValue(), "");
  assert.equal(await param.isVisible(), false, "no address, no name to set");
  const phases = s.page.locator("#loop-notify-phases");
  assert.equal(await phases.isVisible(), false, "no address, no phase messages to choose");
  assert.equal(await warn.isVisible(), false);

  await url.fill("example.com");
  assert.match(await textOf(warn), /must start with http:\/\/ or https:\/\//);
  await url.fill("https://me:secret@example.com/");
  assert.match(await textOf(warn), /Leave out any user name or password/);
  await url.fill("https://example.com/hook?team=a");
  assert.equal(await warn.isVisible(), false);
  assert.equal(await param.isVisible(), true);
  assert.equal(await param.inputValue(), "message", "the default name");
  assert.equal(await phases.isVisible(), true);
  assert.equal(await phases.isChecked(), false, "a message per phase is opt-in");
  await phases.check();

  await param.fill("a b");
  assert.match(await textOf(warn), /letters, digits/);
  await param.fill("msg");
  assert.equal(await warn.isVisible(), false);

  // What Start would send; Start itself waits on facts only the app gives.
  const saved = await s.page.evaluate(async () => {
    const { page } = await import(new URL("state.js", document.baseURI).href);
    const res = await fetch("/loop-setup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(page.loopSetup.form),
    });
    return { status: res.status, body: await res.json() };
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const reread = await s.page.evaluate(async () => (await fetch("/loop-setup")).json());
  assert.equal(reread.notifyUrl, "https://example.com/hook?team=a");
  assert.equal(reread.notifyParam, "msg");
  assert.equal(reread.notifyPhases, true, "the box is saved with the setup");
  assert.equal(reread.remembered, true);
});


test("Cancel in the app's confirm leaves Start ready to press again; a real start locks it", async (t) => {
  const s = await openSetup(t);
  const answer = await frameInFakeApp(s);
  const start = s.page.locator("#loop-start");
  const asked = () => s.page.evaluate(() => window.__told.filter((m) => m.plan2code === "loop-start").length);
  await answer({ plan2code: "loop-facts", facts: { permissionMode: "skip", promptSupport: true } });
  await s.page.waitForFunction(() => !document.getElementById("loop-start").disabled);

  await start.click();
  await s.page.waitForFunction(() => window.__told.some((m) => m.plan2code === "loop-start"));
  await s.page.getByText("Waiting for the app's confirm...").waitFor();
  assert.equal(await start.isDisabled(), true, "no second confirm while one is open");

  await answer({ plan2code: "loop-start-result", ok: true, started: false, error: null });
  await s.page.getByText("Waiting for the app's confirm...").waitFor({ state: "hidden" });
  assert.equal(await start.isDisabled(), false, "pressing Cancel gives the button back");
  assert.doesNotMatch(await textOf(s.page.locator(".loop-start")), /The loop is starting/);

  await start.click();
  await s.page.waitForFunction(() => window.__told.filter((m) => m.plan2code === "loop-start").length === 2);
  assert.equal(await asked(), 2, "and it asks the app again");

  await answer({ plan2code: "loop-start-result", ok: true, started: true, error: null });
  await s.page.getByText("The loop is starting...").waitFor();
  assert.equal(await start.isDisabled(), true);
});

test("Send a test saves what is on screen, names nothing to the app, and shows what the app answered", async (t) => {
  const s = await openSetup(t);
  const answer = await frameInFakeApp(s);
  const button = s.page.locator("#loop-notify-test");
  const url = s.page.locator("#loop-notify-url");
  const told = () => s.page.evaluate(() => window.__told.filter((m) => m.plan2code === "loop-notify-test"));
  const line = s.page.locator(".loop-test p");

  assert.equal(await button.isDisabled(), true, "nothing to test yet");
  await url.fill("example.com");
  assert.equal(await button.isDisabled(), true, "not an address yet");
  await url.fill("https://hooks.slack.com/services/T/B/x");
  assert.equal(await button.isDisabled(), false);

  await button.click();
  await s.page.waitForFunction(() => window.__told.some((m) => m.plan2code === "loop-notify-test"));
  assert.deepEqual(await told(), [{ plan2code: "loop-notify-test" }], "no address in the message");
  const saved = await s.page.evaluate(async () => (await fetch("/loop-setup")).json());
  assert.equal(saved.notifyUrl, "https://hooks.slack.com/services/T/B/x", "saved before the app was asked");
  assert.equal(saved.notifyKind, "slack");
  assert.match(await line.innerText(), /Waiting for the app's confirm/);
  assert.equal(await button.isDisabled(), true, "one test at a time");

  await answer({ plan2code: "loop-notify-test-result", ok: false, sent: false, error: "The test was not sent: it answered 404" });
  await s.page.locator(".loop-test p.loop-error").waitFor();
  assert.equal(await line.innerText(), "The test was not sent: it answered 404");
  assert.equal(await url.inputValue(), "https://hooks.slack.com/services/T/B/x", "the redraw kept the address");

  await s.page.locator("#loop-notify-test").click();
  await line.getByText("Waiting").waitFor();
  await answer({ plan2code: "loop-notify-test-result", ok: true, sent: true, error: null });
  await line.getByText("Check that the message arrived").waitFor();

  await s.page.locator("#loop-notify-url").fill("https://hooks.slack.com/services/T/B/y");
  assert.equal(await line.count(), 0, "a changed address forgets what the test said");

  // Cancel in the app's confirm: nothing to report.
  await s.page.locator("#loop-notify-test").click();
  await line.getByText("Waiting").waitFor();
  await answer({ plan2code: "loop-notify-test-result", ok: true, sent: false, error: null });
  await s.page.waitForFunction(() => !document.querySelector(".loop-test p"));
  assert.equal(await s.page.locator("#loop-notify-test").isDisabled(), false);
});

test("a pasted webhook picks its own kind, a chat service hides the name, and a kind chosen by hand stays", async (t) => {
  const s = await openSetup(t);
  const kind = s.page.locator("#loop-notify-kind");
  const url = s.page.locator("#loop-notify-url");
  const param = s.page.locator("#loop-notify-param");

  assert.equal(await kind.inputValue(), "query");
  for (const [address, expected] of [
    ["https://discord.com/api/webhooks/1/abc", "discord"],
    ["https://hooks.slack.com/services/T/B/x", "slack"],
    ["https://chat.googleapis.com/v1/spaces/A/messages?key=k", "google-chat"],
    ["https://prod-1.westus.logic.azure.com/workflows/x", "teams"],
  ]) {
    await kind.selectOption("query");
    await s.page.evaluate(async () => {
      const { page } = await import(new URL("state.js", document.baseURI).href);
      page.loopSetup.notifyKindChosen = false;
    });
    await url.fill(address);
    assert.equal(await kind.inputValue(), expected, address);
    assert.equal(await param.isVisible(), false, "the service fixes the field");
  }

  // The person's own choice wins over what the address looks like.
  await kind.selectOption("query");
  await url.fill("https://discord.com/api/webhooks/2/def");
  assert.equal(await kind.inputValue(), "query");
  assert.equal(await param.isVisible(), true);

  await kind.selectOption("json");
  assert.equal(await s.page.locator('label:has(#loop-notify-param) span').innerText(), "JSON field name for the message");
  await kind.selectOption("slack");
  assert.equal(await url.getAttribute("placeholder"), "https://hooks.slack.com/services/...");

  const saved = await s.page.evaluate(async () => {
    const { page } = await import(new URL("state.js", document.baseURI).href);
    const res = await fetch("/loop-setup", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(page.loopSetup.form) });
    return res.status;
  });
  assert.equal(saved, 200);
  assert.equal((await s.page.evaluate(async () => (await fetch("/loop-setup")).json())).notifyKind, "slack");
});

test("the finish card counts each kind of decision per phase and opens on the full report", async (t) => {
  const s = await openSetup(t);
  const seen = await s.page.evaluate(async () => {
    const m = await import(new URL("screens/ending.js", document.baseURI).href);
    const card = m.renderLoopEnd({
      kind: "finished",
      line: "All 1 phases built",
      phases: [{ n: 2, name: "API", commit: "abc1234", unfixed: 3, retries: 1, fixed: 4, skipped: 2, left: 1, assumed: 5, decisions: 6 }],
      uncommitted: [],
      can: ["finalize", "dashboard"],
    });
    return {
      head: [...card.querySelectorAll("th")].map((c) => c.textContent),
      row: [...card.querySelectorAll("td")].map((c) => c.textContent),
      actions: [...card.querySelectorAll(".loop-end-actions button")].map((b) => b.textContent),
    };
  });
  assert.deepEqual(seen.head, ["Phase", "Commit", "Fixed", "Not fixed", "Left open", "Assumed", "Other decisions", "Retries"]);
  assert.deepEqual(seen.row.slice(0, 1), ["Phase 2: API"]);
  assert.deepEqual(seen.row.slice(2), ["4", "2", "1", "5", "6", "1"]);
  assert.deepEqual(seen.actions, ["Finalize", "Back to the dashboard"], "the way home is offered next to Finalize");
});

test("a stopped loop offers Ask a question, which tells the app and wakes no loop", async (t) => {
  const s = await openSetup(t);
  await frameInFakeApp(s);
  const seen = await s.page.evaluate(async () => {
    const m = await import(new URL("screens/ending.js", document.baseURI).href);
    const card = m.renderLoopEnd({
      kind: "stopped",
      line: "Phase 5 stopped",
      phases: [{ n: 5, name: "Docs", commit: null, unfixed: 0, retries: 0 }],
      uncommitted: [],
      can: ["ask", "resume", "fix", "dashboard"],
    });
    const buttons = [...card.querySelectorAll(".loop-end-actions button")];
    const ask = buttons.find((b) => b.textContent === "Ask a question");
    if (ask) ask.click();
    return { labels: buttons.map((b) => b.textContent), told: window.__told.map((x) => x.plan2code) };
  });
  assert.deepEqual(seen.labels, ["Ask a question", "Continue building", "Fix together with an agent", "Back to the dashboard"]);
  assert.deepEqual(seen.told, ["loop-ask"]);
});

// Draws a stopped card in the page and reads what a person sees on it.
async function drawStop(s, end) {
  return s.page.evaluate(async (end) => {
    const m = await import(new URL("screens/ending.js", document.baseURI).href);
    const card = m.renderLoopEnd(end);
    const choices = [...card.querySelectorAll(".loop-end-choice")];
    const details = card.querySelector("details.loop-end-details");
    return {
      heading: card.querySelector("h2").textContent,
      line: card.querySelector(".loop-line")?.textContent ?? null,
      safe: card.querySelector(".loop-end-safe")?.textContent ?? null,
      choices: choices.map((c) => ({ label: c.querySelector("button").textContent, primary: c.querySelector("button").classList.contains("primary"), hint: c.querySelector(".loop-end-hint").textContent })),
      details: details ? { open: details.open, summary: details.querySelector("summary").textContent, hasTable: Boolean(details.querySelector("table")), files: details.querySelectorAll("li").length } : null,
      tableOutside: Boolean(card.querySelector(":scope > table")),
      order: [...card.children].map((c) => c.className || c.tagName),
    };
  }, end);
}

const HARD_STOP = {
  kind: "stopped",
  line: "Phase 3 stopped: 1 test outside this spec failed (test-web-console-shape.mjs: a raw locator.evaluate reads a style and the redraw replaced the card in between)",
  reason: "Phase 3 stopped on a problem the loop cannot fix by itself.",
  recommend: "fix",
  phase: 3,
  // Phase 4 is still to come: the button lines must name Phase 3, not the last row.
  phases: [{ n: 2, name: "API", commit: "abc1234", unfixed: 0, retries: 0 }, { n: 3, name: "Docs", commit: null, unfixed: 0, retries: 0 }, { n: 4, name: "Polish", commit: null, unfixed: 0, retries: 0 }],
  uncommitted: ["src/a.js", "src/b.js"],
  can: ["ask", "resume", "fix", "dashboard"],
};

test("a stopped loop leads with its short reason and puts the long line under it", async (t) => {
  const s = await openSetup(t);
  const seen = await drawStop(s, HARD_STOP);
  assert.equal(seen.heading, HARD_STOP.reason);
  assert.equal(seen.line, HARD_STOP.line, "the full line is still there, under the heading");
  const old = await drawStop(s, { ...HARD_STOP, reason: undefined, recommend: undefined });
  assert.equal(old.heading, HARD_STOP.line, "an older app without a reason keeps its line as the heading");
});

test("a stop shows why in a danger strip and what to do next under it, before the buttons", async (t) => {
  const s = await openSetup(t);
  const advice = "Fix the unreadable range in deps.mjs, then press Continue building.";
  const seen = await s.page.evaluate(async (end) => {
    const m = await import(new URL("screens/ending.js", document.baseURI).href);
    const card = m.renderLoopEnd(end);
    const why = card.querySelector(".loop-why");
    const next = card.querySelector(".loop-advice");
    const order = [...card.children].map((c) => c.className || c.tagName);
    return { why: why?.textContent ?? null, next: next?.textContent ?? null, order };
  }, { ...HARD_STOP, advice });
  assert.equal(seen.why, HARD_STOP.line, "the reason strip holds the full line");
  assert.equal(seen.next, `What to do next: ${advice}`);
  const at = (cls) => seen.order.findIndex((c) => String(c).includes(cls));
  assert.ok(at("loop-why") < at("loop-advice") && at("loop-advice") < at("loop-end-actions"), seen.order.join(" > "));
  const old = await drawStop(s, { ...HARD_STOP, reason: undefined, advice: undefined });
  assert.equal(old.line, null, "an older app without a reason keeps its line as the heading and draws no strip");
  const finished = await s.page.evaluate(async () => {
    const m = await import(new URL("screens/ending.js", document.baseURI).href);
    const card = m.renderLoopEnd({ kind: "finished", line: "All 1 phases built", phases: [], uncommitted: [], can: ["finalize", "dashboard"], advice: "never shown" });
    return { extras: Boolean(card.querySelector(".loop-why, .loop-advice")), notProof: card.querySelector(".loop-not-proof")?.textContent ?? null };
  });
  assert.equal(finished.extras, false, "a finish has no reason to give");
  assert.equal(finished.notProof, "A quiet round is not proof: reading does not replace using it.");
  const stopped = await s.page.evaluate(async (end) => {
    const m = await import(new URL("screens/ending.js", document.baseURI).href);
    return m.renderLoopEnd(end).querySelector(".loop-not-proof") === null;
  }, HARD_STOP);
  assert.equal(stopped, true, "a stop does not claim a quiet round");
});

test("a doc blockquote opening with [!CAUTION] or [!TIP] becomes a colored alert box with the marker removed", async (t) => {
  const s = await openSetup(t);
  const seen = await s.page.evaluate(async () => {
    const { md } = await import(new URL("render.js", document.baseURI).href);
    const root = md("> [!CAUTION]\n> **Why it stopped:** a test failed\n\n> [!TIP]\n> **What to do next:** fix it\n\n> a plain quote");
    const boxes = [...root.querySelectorAll("blockquote")].map((q) => ({ cls: q.className, text: q.textContent.trim() }));
    return boxes;
  });
  assert.equal(seen.length, 3);
  assert.ok(seen[0].cls.includes("md-alert") && seen[0].cls.includes("md-alert-caution"), seen[0].cls);
  assert.ok(seen[1].cls.includes("md-alert-tip"), seen[1].cls);
  assert.equal(seen[2].cls, "md-quote", "an ordinary quote is unchanged");
  assert.equal(seen[0].text.includes("[!CAUTION]"), false, "the marker is not shown");
  assert.ok(seen[0].text.startsWith("Why it stopped: a test failed"), seen[0].text);
});

test("every stop-screen button carries one plain line saying what it does", async (t) => {
  const s = await openSetup(t);
  const seen = await drawStop(s, HARD_STOP);
  assert.deepEqual(
    seen.choices.map((c) => [c.label, c.hint]),
    [
      ["Ask a question", "Wake an agent that answers your questions in the Ask tab. It changes nothing."],
      ["Continue building", "Carry on unattended from Phase 3, the way the loop was running."],
      ["Fix together with an agent", "Open a normal session on Phase 3 to fix this together with an agent."],
      ["Back to the dashboard", "Leave this screen and pick another skill. Your work stays as it is."],
    ],
  );
  const old = await drawStop(s, { ...HARD_STOP, phase: undefined });
  assert.equal(old.choices[1].hint, "Carry on unattended from where it stopped, the way the loop was running.", "an older app names no phase, and the line guesses none");
  const fin = await drawStop(s, { kind: "finished", line: "All 2 phases built", phases: [], uncommitted: [], can: ["finalize", "dashboard"] });
  assert.deepEqual(fin.choices.map((c) => c.hint), ["Write the feature's summary and move its spec to specs--completed/.", "Leave this screen and pick another skill. Your work stays as it is."]);
  assert.deepEqual(fin.choices.map((c) => c.primary), [true, false], "Finalize is the finish screen's one primary button");
});

test("only the recommended button is primary: Fix together after a hard stop, Continue building after a soft one", async (t) => {
  const s = await openSetup(t);
  const hard = await drawStop(s, HARD_STOP);
  assert.deepEqual(hard.choices.filter((c) => c.primary).map((c) => c.label), ["Fix together with an agent"]);
  const soft = await drawStop(s, { ...HARD_STOP, reason: "Phase 3 stopped because the agent crashed.", recommend: "resume" });
  assert.deepEqual(soft.choices.filter((c) => c.primary).map((c) => c.label), ["Continue building"]);
  const old = await drawStop(s, { ...HARD_STOP, recommend: undefined });
  assert.deepEqual(old.choices.filter((c) => c.primary).map((c) => c.label), ["Continue building"], "an older app's stop keeps Continue building as the one primary");
});

test("a stop says nothing is lost and keeps the phases and files under a closed Details, below the buttons", async (t) => {
  const s = await openSetup(t);
  const seen = await drawStop(s, HARD_STOP);
  assert.equal(seen.safe, "Nothing is lost. Your work stays on disk.");
  assert.deepEqual(seen.details, { open: false, summary: "Details: 3 phases, 2 uncommitted files", hasTable: true, files: 2 });
  assert.equal(seen.tableOutside, false, "no commit table between the reason and the buttons");
  const at = (cls) => seen.order.findIndex((c) => String(c).includes(cls));
  assert.ok(at("loop-end-safe") < at("loop-end-actions") && at("loop-end-actions") < at("loop-end-details"), seen.order.join(" > "));
  const fin = await drawStop(s, { kind: "finished", line: "All 1 phases built", phases: [{ n: 1, name: "API", commit: "abc1234", unfixed: 0, retries: 0 }], uncommitted: [], can: ["finalize", "dashboard"] });
  assert.equal(fin.safe, null, "the finish screen has nothing to reassure about");
  assert.equal(fin.details, null);
  assert.equal(fin.tableOutside, true, "the finish keeps its counts open");
});

test("once the app starts the Ask agent, Ask a question opens the Ask tab and never asks the app twice", async (t) => {
  const s = await openSetup(t);
  await frameInFakeApp(s);
  const seen = await s.page.evaluate(async (end) => {
    const m = await import(new URL("screens/ending.js", document.baseURI).href);
    const { page } = await import(new URL("state.js", document.baseURI).href);
    const askOf = (card) => [...card.querySelectorAll(".loop-end-choice")].find((c) => c.querySelector("button").textContent.includes("Ask"));
    const first = askOf(m.renderLoopEnd(end));
    first.querySelector("button").click();
    page.loopAction = { kind: "loop-ask-result", ok: true, error: null };
    const after = askOf(m.renderLoopEnd(end));
    const label = after.querySelector("button").textContent;
    const hint = after.querySelector(".loop-end-hint").textContent;
    after.querySelector("button").click();
    const view = page.view;
    page.view = "questions";
    page.loopAction = null;
    return { label, hint, view, told: window.__told.map((x) => x.plan2code) };
  }, HARD_STOP);
  assert.equal(seen.label, "Open the Ask tab");
  assert.equal(seen.hint, "The Ask agent is ready. Type your question in the Ask tab.");
  assert.equal(seen.view, "ask");
  assert.deepEqual(seen.told, ["loop-ask"], "the second press went to the Ask tab, not to the app");
});

test("after Continue building replaces the Ask agent, the same stop again offers Ask a question afresh", async (t) => {
  const s = await openSetup(t);
  await frameInFakeApp(s);
  const seen = await s.page.evaluate(async (end) => {
    const m = await import(new URL("screens/ending.js", document.baseURI).href);
    const { page } = await import(new URL("state.js", document.baseURI).href);
    const button = (card, text) => [...card.querySelectorAll(".loop-end-choice button")].find((b) => b.textContent.includes(text));
    button(m.renderLoopEnd(end), "Ask").click();
    page.loopAction = { kind: "loop-ask-result", ok: true, error: null };
    const asked = button(m.renderLoopEnd(end), "Ask").textContent;
    button(m.renderLoopEnd(end), "Continue building").click();
    page.loopAction = { kind: "loop-resume-result", ok: true, error: null };
    // The loop ran and stopped again, the same way.
    const again = button(m.renderLoopEnd(end), "Ask").textContent;
    page.loopAction = null;
    return { asked, again, told: window.__told.map((x) => x.plan2code) };
  }, HARD_STOP);
  const canceled = await s.page.evaluate(async (end) => {
    const m = await import(new URL("screens/ending.js", document.baseURI).href);
    const { page } = await import(new URL("state.js", document.baseURI).href);
    const buttons = () => [...m.renderLoopEnd(end).querySelectorAll(".loop-end-choice button")];
    const at = buttons().findIndex((b) => b.textContent === "Continue building");
    buttons()[at].click();
    page.loopAction = { kind: "loop-resume-result", ok: true, started: false, error: null };
    const b = buttons()[at];
    page.loopAction = null;
    return { disabled: b.disabled, label: b.textContent };
  }, { ...HARD_STOP, line: "Phase 3 stopped before a canceled Start check" });
  assert.deepEqual(canceled, { disabled: false, label: "Continue building" }, "a canceled Start check frees the button");
  assert.equal(seen.asked, "Open the Ask tab");
  assert.equal(seen.again, "Ask a question", "no Ask agent is left to open");
  assert.deepEqual(seen.told, ["loop-ask", "loop-resume"]);
});

const FINISHED = { kind: "finished", line: "All 1 phases built", phases: [{ n: 1, name: "API", commit: "abc1234" }], uncommitted: [], can: ["finalize", "dashboard"] };

test("a pressed Finalize shows a spinner and stays busy after the app's ok answer, and an error frees it", async (t) => {
  const s = await openSetup(t);
  await frameInFakeApp(s);
  const seen = await s.page.evaluate(async (end) => {
    const m = await import(new URL("screens/ending.js", document.baseURI).href);
    const { page } = await import(new URL("state.js", document.baseURI).href);
    const read = () => {
      const card = m.renderLoopEnd(end);
      const choices = [...card.querySelectorAll(".loop-end-choice")];
      const of = (text) => choices.find((c) => c.querySelector("button").textContent.includes(text));
      const fin = of("Finalize") || of("Starting Finalize");
      const home = of("dashboard");
      const b = fin.querySelector("button");
      return {
        busy: b.classList.contains("is-busy"),
        disabled: b.disabled,
        spinner: Boolean(b.querySelector(".spinner")),
        label: b.textContent,
        hint: fin.querySelector(".loop-end-hint").textContent,
        otherDisabled: home.querySelector("button").disabled,
      };
    };
    const before = read();
    m.renderLoopEnd(end).querySelector(".loop-end-actions button").click();
    const waiting = read();
    page.loopAction = { kind: "loop-finalize-result", ok: true, error: null };
    const started = read();
    page.loopAction = { kind: "loop-finalize-result", ok: false, error: "no" };
    const failed = read();
    m.forgetLoopEnd();
    page.loopAction = null;
    return { before, waiting, started, failed, told: window.__told.map((x) => x.plan2code) };
  }, FINISHED);
  assert.deepEqual([seen.before.busy, seen.before.disabled], [false, false]);
  for (const phase of [seen.waiting, seen.started]) {
    assert.deepEqual([phase.busy, phase.disabled, phase.spinner, phase.otherDisabled], [true, true, true, true]);
    assert.equal(phase.label, "Starting Finalize…");
    assert.match(phase.hint, /starting in the terminal/);
  }
  assert.deepEqual([seen.failed.busy, seen.failed.disabled, seen.failed.label], [false, false, "Finalize"], "an error gives the button back");
  assert.deepEqual(seen.told, ["loop-finalize"]);
});

// The press started an agent, and that agent closed before it opened a page:
// the buttons used to stay off for good.
test("an end screen's press gives its buttons back when the agent it started has closed, and not for an older one", async (t) => {
  const s = await openSetup(t);
  const tell = await frameInFakeApp(s);
  await tell({ plan2code: "agent-state", state: "ended", generation: 4 });
  const read = (end, name) =>
    s.page.evaluate(
      async ([end, name]) => {
        const m = await import(new URL(name === "loop" ? "screens/ending.js" : "review-loop-end.js", document.baseURI).href);
        const card = (name === "loop" ? m.renderLoopEnd : m.renderReviewLoopEnd)(end);
        window.__card = card;
        const b = card.querySelector(name === "loop" ? ".loop-end-actions button" : ".review-end-continue, #review-end-continue");
        return { disabled: b.disabled, busy: b.classList.contains("is-busy"), error: card.querySelector(".loop-error")?.textContent || "" };
      },
      [end, name]
    );
  const REVIEW_END = { kind: "review", reason: "cap", line: "Stopped after 3 rounds.", canContinue: true, signedOff: false };
  for (const [name, end, result] of [
    ["loop", FINISHED, "loop-finalize-result"],
    ["review", REVIEW_END, "review-loop-continue-result"],
  ]) {
    await read(end, name);
    await s.page.evaluate((sel) => window.__card.querySelector(sel).click(), name === "loop" ? ".loop-end-actions button" : "#review-end-continue");
    await tell({ plan2code: result, ok: true });
    assert.deepEqual(await read(end, name), { disabled: true, busy: true, error: "" }, `${name}: the older agent's end is not this one's`);
    const next = name === "loop" ? 5 : 6;
    await tell({ plan2code: "agent-state", state: "running", generation: next });
    assert.equal((await read(end, name)).disabled, true, `${name}: started, and on its way`);
    await tell({ plan2code: "agent-state", state: "ended", generation: next });
    const after = await read(end, name);
    assert.deepEqual([after.disabled, after.busy], [false, false], `${name}: free again`);
    assert.match(after.error, /^The agent closed before it opened a page\./);
  }
});

// Alive and stopped at a sign-in or a trust question, so no page ever comes.
test("an end screen's press that opens no page gives its buttons back after a while, and Sign off never does", async (t) => {
  const s = await openSetup(t);
  const tell = await frameInFakeApp(s);
  await tell({ plan2code: "agent-state", state: "running", generation: 1 });
  const seen = await s.page.evaluate(async (FINISHED) => {
    const load = (name) => import(new URL(name, document.baseURI).href);
    const loop = await load("screens/ending.js");
    const review = await load("review-loop-end.js");
    const { page } = await load("state.js");
    const now = Date.now;
    const read = (card, sel) => {
      const b = card.querySelector(sel);
      return [b.disabled, card.querySelector(".loop-error")?.textContent || ""];
    };
    const run = (draw, sel, set, minutes) => {
      draw().querySelector(sel).click();
      set();
      const out = [];
      for (const m of minutes) {
        Date.now = () => now() + m * 60_000;
        out.push(read(draw(), sel));
        Date.now = now;
      }
      return out;
    };
    const loopOk = (kind) => () => (page.loopAction = { kind, ok: true, error: null });
    const reviewOk = (kind) => () => (page.reviewAction = { kind, ok: true, error: null });
    const STOP = { ...FINISHED, kind: "stopped", line: "Phase 2 stopped.", can: ["resume", "fix"] };
    const CAP = { kind: "review", reason: "cap", line: "Stopped after 3 rounds.", canContinue: true, signedOff: false };
    const OUT = { kind: "review", reason: "clean", line: "Clean.", signedOff: true };
    const nth = (n) => `.loop-end-choice:nth-child(${n}) button`;
    const got = {
      resume: run(() => loop.renderLoopEnd(STOP), nth(1), loopOk("loop-resume-result"), [2, 4, 8]),
    };
    loop.forgetLoopEnd();
    got.fix = run(() => loop.renderLoopEnd(STOP), nth(2), loopOk("loop-fix-result"), [2, 4]);
    got.next = run(() => review.renderReviewLoopEnd(OUT), "#review-end-pr-prep", reviewOk("review-loop-next-result"), [2, 4]);
    got.signOff = run(() => review.renderReviewLoopEnd(CAP), "#review-end-signoff", reviewOk("review-loop-sign-off-result"), [2, 30]);
    return got;
  }, FINISHED);
  const quiet = /^No page has opened yet\./;
  for (const [name, waits] of [["resume", 2], ["fix", 1], ["next", 1], ["signOff", 2]]) {
    seen[name].forEach(([disabled, error], i) => {
      assert.equal(disabled, i < waits, `${name}, look ${i + 1}`);
      if (i < waits) assert.equal(error, "", `${name}, look ${i + 1}`);
      else assert.match(error, quiet);
    });
  }
});

// A real loop session: `open --loop` under the app's signal stamps the lock.
async function openLoopPage(t) {
  return openSession(await suite.browser(), {
    t,
    workflow: "implement",
    open: ["--loop"],
    env: { PLAN2CODE_IN_APP: "1" },
    payload: { title: "demo: Phase 1", headline: { stage: "Build", cleared: 9, total: 11 }, agent: { status: "working", activity: "Task 10 of 11" } },
    project: tempProject(PROJECT),
  });
}

const STOPPED = {
  kind: "stopped",
  line: "Phase 2 stopped",
  phases: [{ n: 2, name: "Docs", commit: null, unfixed: 0, retries: 0 }],
  uncommitted: [],
  can: ["ask", "resume", "fix", "dashboard"],
};
const ASK_HINT = "Press Ask a question to wake an agent, then ask in the Ask tab.";
const SETTLED = { id: "q1", kind: "text", title: "What to call it", body: "A short name.", status: "answered", answer: { text: "Flock" } };

// The notes panel (#aside) of a stopped loop's screen: the agent is gone, so a
// note box would reach nobody. It says how to ask instead.
async function asideOf(s) {
  await s.page.locator("#aside").waitFor();
  return { text: await textOf(s.page.locator("#aside")), boxes: await s.page.locator("#aside textarea, #aside .field").count() };
}

test("a stopped loop's notes panel says to press Ask a question, then ask in the Ask tab, and draws no note box", async (t) => {
  const s = await openLoopPage(t);
  s.post({ items: [SETTLED], loopEnd: STOPPED, agent: { status: "waiting" } });
  await s.page.locator(".loop-end-actions").waitFor();
  const aside = await asideOf(s);
  assert.ok(aside.text.includes(ASK_HINT), aside.text);
  assert.doesNotMatch(aside.text, /Nothing was said about this one/);
  assert.equal(aside.boxes, 0, "no note box on the stopped screen");
});

test("a stopped loop with a question left open still says how to ask and draws no note box", async (t) => {
  const s = await openLoopPage(t);
  s.post({ items: [{ id: "q2", kind: "text", title: "Which name", body: "A short name." }], loopEnd: STOPPED, agent: { status: "waiting" } });
  await s.page.locator(".loop-end-actions").waitFor();
  const aside = await asideOf(s);
  assert.ok(aside.text.includes(ASK_HINT), aside.text);
  assert.equal(aside.boxes, 0, "no agent to read a note");
});

test("a stopped loop that asked nothing still says how to ask", async (t) => {
  const s = await openLoopPage(t);
  s.post({ loopEnd: STOPPED, agent: { status: "waiting" } });
  await s.page.locator(".loop-end-actions").waitFor();
  const aside = await asideOf(s);
  assert.ok(aside.text.includes(ASK_HINT), aside.text);
  assert.equal(aside.boxes, 0);
});

// Seen in the real app: the bar's button sent to the loop's agent, which is
// gone, so nothing followed its confirm, and Stop did the same.
test("on a loop's end screen the top bar's Back to the dashboard is the screen's own button, and Stop is gone", async (t) => {
  const s = await openLoopPage(t);
  const app = await frameInFakeApp(s);
  const home = s.page.locator("#btn-home");
  const told = () => s.page.evaluate(() => window.__told.filter((m) => m.plan2code === "loop-dashboard").length);
  for (const [i, end] of [STOPPED, { ...STOPPED, kind: "finished", line: "All phases done", can: ["finalize", "dashboard"] }].entries()) {
    s.post({ loopEnd: end, agent: { status: "waiting" } });
    await s.page.locator(".loop-end").getByText(end.line).first().waitFor();
    assert.equal(await s.page.locator("#btn-stop").isVisible(), false);
    assert.equal(await home.getAttribute("aria-disabled"), null);
    await home.click();
    assert.equal(await told(), i + 1, "the app is asked, as the screen's own button asks it");
    assert.equal(await s.page.locator("#home-modal").isVisible(), false, "nothing is left to save");
    assert.equal(await home.getAttribute("aria-disabled"), "true", "held while the app opens it");
    await s.page.locator(".loop-end button", { hasText: "Opening the dashboard…" }).waitFor();
    await app({ plan2code: "loop-dashboard-result", ok: false, error: "The console did not start." });
    await s.page.getByText("The console did not start.").waitFor();
    assert.equal(await home.getAttribute("aria-disabled"), null, "an error gives it back");
  }
  assert.equal(s.wait(1).code, 10, "nothing was sent to an agent that is gone");

  // Pressed from another tab, it goes to the screen that says how it went.
  await s.page.evaluate(async () => {
    const { page, redraw } = await import(new URL("state.js", document.baseURI).href);
    page.view = "ask";
    redraw();
  });
  await s.page.locator(".loop-end").waitFor({ state: "detached" });
  await home.click();
  await s.page.locator(".loop-end button", { hasText: "Opening the dashboard…" }).waitFor();
});

// The loop ended its own agent, so the app has none to wake and no New Session
// to point at: Reconnect to agent was a button that led nowhere.
test("on a loop's end screen the Ask tab offers no agent to reconnect to, and one there brings it back", async (t) => {
  const s = await openLoopPage(t);
  const app = await frameInFakeApp(s);
  const ask = s.page.locator(".ask-pane");
  for (const [end, words] of [
    [STOPPED, ASK_HINT],
    [{ ...STOPPED, kind: "finished", line: "All phases done", can: ["finalize", "dashboard"] }, "No agent is running, so nobody can answer here."],
  ]) {
    s.post({ loopEnd: end, agent: { status: "waiting" } });
    await app({ plan2code: "agent-state", state: "idle", generation: 4 });
    await s.page.evaluate(async () => {
      const { page, redraw } = await import(new URL("state.js", document.baseURI).href);
      page.view = "ask";
      redraw();
    });
    await ask.getByText(words).waitFor();
    assert.equal(await ask.locator(".ask-reconnect").count(), 0);
  }
  await app({ plan2code: "agent-state", state: "running", generation: 5 });
  await ask.getByText("No agent is running").waitFor({ state: "detached" });
});

test("canceling Continue building in the app's confirm gives the stop screen its buttons back", async (t) => {
  const s = await openLoopPage(t);
  const app = await frameInFakeApp(s);
  s.post({ loopEnd: STOPPED, agent: { status: "waiting" } });
  const go = s.page.locator(".loop-end button", { hasText: "Continue building" });
  await go.click();
  await s.page.locator(".loop-end button", { hasText: "Continuing…" }).waitFor();
  await app({ plan2code: "loop-resume-result", ok: true, started: false, error: null });
  await go.waitFor();
  assert.equal(await go.isDisabled(), false);
  assert.equal(await s.page.locator("#btn-home").getAttribute("aria-disabled"), null);
  assert.equal(await s.page.locator(".loop-end .loop-error").count(), 0);
});

test("a loop that ends before it opens a page says why on the setup screen, and Start works again", async (t) => {
  const s = await openStrengthSetup(t);
  const app = await frameInFakeApp(s);
  const start = s.page.locator("#loop-start");
  await app({ plan2code: "agent-state", state: "running", generation: 2 });
  await app({ plan2code: "loop-start-result", ok: true, started: true, error: null });
  await s.page.getByText("The loop is starting...").waitFor();
  assert.equal(await start.isDisabled(), true);
  await app({ plan2code: "agent-state", state: "idle", generation: 3 });
  await app({ plan2code: "agent-state", state: "ended", generation: 3, reason: "Phase 1 stopped: the agent never opened the console after one retry" });
  const line = s.page.locator(".loop-start .loop-error");
  await line.waitFor();
  assert.match(await textOf(line), /^The loop ended before it opened a page\. Phase 1 stopped: the agent never opened the console after one retry\. /);
  assert.equal(await s.page.getByText("The loop is starting...").count(), 0);
  assert.equal(await start.isDisabled(), false);
  await s.page.locator("#agent-text").getByRole("button", { name: "New Session" }).waitFor();
});

// After extra review rounds the window shows the last round's page, so that is
// where the app posts how the loop ended.
test("a loop that stops after an extra review round draws its stop screen on the round's page, and keeps it when the server is started again", async (t) => {
  const project = tempProject(PROJECT);
  const scope = path.join(project, "scope.md");
  fs.writeFileSync(scope, "Review the previous round's changes.\n");
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "review",
    open: ["--loop", "--round", "2", "--role", "both", "--scope-file", scope],
    env: { PLAN2CODE_IN_APP: "1" },
    payload: { title: "Phase 2 review, round 2", agent: { status: "waiting" } },
    project,
  });
  s.post({
    docs: [{ id: "evidence", title: "Why the loop stopped, and the report so far", blocks: [{ id: "body", state: "settled", md: "# Phase 2 stopped" }] }],
    loopEnd: { ...STOPPED, evidence: "evidence" },
  });
  const stopScreen = async () => {
    await s.page.locator(".loop-end-actions").waitFor();
    assert.deepEqual(await s.page.locator(".loop-end-actions button").allInnerTexts(), ["Ask a question", "Continue building", "Fix together with an agent", "Back to the dashboard"]);
    assert.match(await textOf(s.page.locator("#main")), /Phase 2 stopped/);
  };
  await stopScreen();

  // The app starts a dead console again with a plain resume: no --loop, no workflow.
  cli(["stop", "--session", s.sid, "--force", "--keep-live"], { cwd: project });
  const again = cli(["open", "--resume", s.sid, "--no-open"], { cwd: project, env: { PLAN2CODE_IN_APP: "1" } });
  s.url = again.json.url;
  await s.page.goto(s.url, { waitUntil: "domcontentloaded" });
  await stopScreen();
});

test("a finished loop and a stop with no Ask keep the notes panel's old words", async (t) => {
  const s = await openLoopPage(t);
  s.post({ items: [SETTLED], loopEnd: { ...STOPPED, kind: "finished", line: "All phases done", can: ["finalize", "dashboard"] }, agent: { status: "waiting" } });
  await s.page.locator(".loop-end-actions").waitFor();
  let aside = await asideOf(s);
  assert.ok(!aside.text.includes(ASK_HINT), "a finished loop does not offer Ask");
  assert.match(aside.text, /Nothing was said about this one/);
  s.post({ loopEnd: { ...STOPPED, can: ["resume", "fix", "dashboard"] } });
  await s.page.getByRole("button", { name: "Continue building" }).waitFor();
  aside = await asideOf(s);
  assert.ok(!aside.text.includes(ASK_HINT), "no Ask button, so no hint to press it");
  assert.match(aside.text, /Nothing was said about this one/);
});

test("a loop at work tells the person they have nothing to do, and Send comes back when a question waits", async (t) => {
  const s = await openLoopPage(t);
  const foot = s.page.locator(".footer");
  const send = s.page.locator("#btn-send");
  await s.page.waitForFunction(() => document.querySelector(".footer")?.classList.contains("is-loop-idle"));
  assert.equal(await send.isVisible(), false, "no Send to suggest there is something to send");
  assert.equal(await s.page.locator("#footer-summary").isVisible(), false);
  assert.equal(await textOf(s.page.locator("#progress-text")), "9 of 11 tasks in this phase");
  assert.match(await textOf(s.page.locator("#main")), /The loop is running this phase by itself, so you don't need to do anything/);

  s.post({ items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name." }], agent: { status: "waiting" } });
  await s.page.waitForFunction(() => !document.querySelector(".footer").classList.contains("is-loop-idle"));
  assert.equal(await send.isVisible(), true, "the person has something to do now");
  assert.equal((await foot.getAttribute("class")).includes("is-loop-idle"), false);
});

test("an ordinary build keeps its Send, its count and its words", async (t) => {
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "implement",
    payload: { title: "demo: Phase 1", headline: { stage: "Build", cleared: 9, total: 11 }, agent: { status: "working", activity: "Task 10 of 11" } },
    project: tempProject(PROJECT),
  });
  await s.page.locator("#progress-text").getByText("9 of 11 done").waitFor();
  assert.equal(await s.page.locator("#btn-send").isVisible(), true);
  assert.equal((await s.page.locator(".footer").getAttribute("class")).includes("is-loop-idle"), false);
  assert.match(await textOf(s.page.locator("#main")), /Questions appear here as answers are needed\./);
});

test("a phase that has reported says the loop is checking it, not that it is starting", async (t) => {
  const s = await openLoopPage(t);
  s.post({
    agent: { status: "waiting" },
    loopOutcome: {
      phase: 1,
      result: "failed",
      reason: "tests",
      summary: "One test fails",
      tests: { ran: true, passed: false, summary: "1 fail" },
      review: { ran: true, recheck: false, left: { critical: 0, warning: 0, suggestion: 0 }, fixed: [], unfixed: [] },
      tasks: { blocked: [], assumed: [] },
      conflicts: [],
      decisions: [],
      subject: "Add a thing",
    },
  });
  await s.page.getByRole("heading", { name: "The loop is checking this phase" }).waitFor();
  assert.doesNotMatch(await textOf(s.page.locator("#main")), /starting this phase/);
});

test("a loop phase still starting says the loop is starting it, and promises no approval prompt", async (t) => {
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "implement",
    open: ["--loop"],
    env: { PLAN2CODE_IN_APP: "1" },
    project: tempProject(PROJECT),
  });
  await s.page.getByRole("heading", { name: "The loop is starting this phase" }).waitFor();
  assert.doesNotMatch(await textOf(s.page.locator("#main")), /pause for approvals/);
});

/* ------------------------------------------- Strength per phase (the section) */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LAUNCH = { agent: "claude", agentLabel: "Claude Code", model: "opus", effort: "medium", permissionMode: "bypass", promptSupport: true, running: false };

// The installed copy of the shipped model menu, with its strengths, as install.js drops it.
function installShippedModels() {
  const shipped = path.join(MODELS_DIR, "bin", "models.json");
  fs.mkdirSync(path.dirname(shipped), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "src", "launcher", "models.json"), shipped);
}

// The setup screen with the app's answer in: this launch choice, then the strengths read for it.
async function openStrengthSetup(t, launch = LAUNCH, opts = {}) {
  installShippedModels();
  const s = await openSetup(t, opts);
  await s.page.evaluate(async (facts) => {
    const { page, redraw } = await import(new URL("state.js", document.baseURI).href);
    page.loopFacts = facts;
    redraw();
  }, launch);
  return s;
}

const strengthRows = (s) =>
  s.page.locator(".loop-strength-row").evaluateAll((rows) =>
    rows.map((r) => ({ phase: r.querySelector(".loop-strength-phase").textContent, pick: r.querySelector("input:checked")?.value ?? null, model: r.querySelector(".loop-strength-model").textContent }))
  );

// Each row is a radio group, one radio per column: #loop-strength-<n>-<word>, "match" for Match my session.
// The cell is clicked, as a person does: its dot sits over the hidden radio.
const pickStrength = async (s, n, word) => {
  const radio = s.page.locator(`#loop-strength-${n}-${word || "match"}`);
  await radio.locator("..").click();
  await s.page.locator(`#loop-strength-${n}-${word || "match"}:checked`).waitFor({ state: "attached" });
};

test("the strength section is first in the form and off by default", async (t) => {
  const s = await openStrengthSetup(t);
  const toggle = s.page.locator("#loop-phase-strength");
  await toggle.waitFor();
  assert.equal(await toggle.isChecked(), false);
  assert.equal(await s.page.locator(".loop-label").first().innerText(), "Strength per phase");
  assert.equal(await s.page.locator(".loop-strength-row").count(), 0, "no rows until the toggle is on");
  assert.equal(await s.page.locator("#loop-strength-all").count(), 0);
});

test("turning it on shows one row per phase left with the model each pick becomes, and Set all to fills them", async (t) => {
  const s = await openStrengthSetup(t);
  await s.page.locator("#loop-phase-strength").check();
  await s.page.locator(".loop-strength-row").first().waitFor();
  assert.deepEqual(await strengthRows(s), [
    { phase: "Phase 1: One", pick: "", model: "opus, medium" },
    { phase: "Phase 2: Two", pick: "", model: "opus, medium" },
  ], "untouched rows match the session and show the launch choice");

  await pickStrength(s, 1, "thrifty");
  assert.equal(await textOf(s.page.locator('[data-phase="1"] .loop-strength-model')), "sonnet, low");

  assert.equal(await s.page.locator("#loop-strength-all").inputValue(), "-", "Set all to starts blank");
  await s.page.locator("#loop-strength-all").selectOption("best");
  assert.deepEqual((await strengthRows(s)).map((r) => [r.pick, r.model]), [["best", "opus, medium"], ["best", "opus, medium"]]);
  assert.equal(await s.page.locator("#loop-strength-all").inputValue(), "-", "and goes blank again: it is not a saved value");

  await pickStrength(s, 2, "balanced");
  assert.deepEqual((await strengthRows(s)).map((r) => [r.pick, r.model]), [["best", "opus, medium"], ["balanced", "sonnet, medium"]], "a row can change after Set all");

  await s.page.locator("#loop-strength-all").selectOption("match");
  assert.deepEqual((await strengthRows(s)).map((r) => r.pick), ["", ""], "Match my session fills every row too");
});

test("the arrow keys move the checked radio inside a row, and only that row", async (t) => {
  const s = await openStrengthSetup(t);
  await s.page.locator("#loop-phase-strength").check();
  await s.page.locator(".loop-strength-row").first().waitFor();
  // Focus once: every change redraws the section, and the page must put focus back on the new radio by itself.
  await s.page.locator("#loop-strength-1-match").focus();
  await s.page.keyboard.press("ArrowRight");
  await s.page.locator("#loop-strength-1-thrifty:checked").waitFor({ state: "attached" });
  await s.page.keyboard.press("ArrowRight");
  await s.page.locator("#loop-strength-1-balanced:checked").waitFor({ state: "attached" });
  await s.page.keyboard.press("ArrowLeft");
  await s.page.locator("#loop-strength-1-thrifty:checked").waitFor({ state: "attached" });
  assert.deepEqual((await strengthRows(s)).map((r) => r.pick), ["thrifty", ""], "the other row did not move");
});

// The step path starts on the first row's checked node and ends on the last one's, within a pixel;
// a corner (Q) only when the two nodes sit in different columns. Waits, then asserts, so a redraw cannot race it.
async function waitLineOnNodes(s, corner) {
  const read = () =>
    s.page.evaluate(() => {
      const grid = document.querySelector(".loop-strength-grid");
      const gr = grid.getBoundingClientRect();
      const nodes = [...grid.querySelectorAll(".loop-strength-row input:checked + .loop-strength-node")];
      const centers = nodes.map((n) => {
        const b = n.getBoundingClientRect();
        return { x: b.left - gr.left + b.width / 2, y: b.top - gr.top + b.height / 2 };
      });
      const d = grid.querySelector(".loop-strength-line path.step")?.getAttribute("d") || "";
      const nums = (d.match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
      return { d, centers, nums };
    });
  const onNodes = ({ d, centers, nums }) =>
    centers.length === 2 &&
    nums.length >= 3 &&
    d.includes("Q") === corner &&
    Math.abs(nums[0] - centers[0].x) <= 1 &&
    Math.abs(nums[1] - centers[0].y) <= 1 &&
    Math.abs(nums[nums.length - 3] - centers[1].x) <= 1 &&
    Math.abs(nums[nums.length - 1] - centers[1].y) <= 1;
  const deadline = Date.now() + 5000;
  let got = await read();
  while (!onNodes(got) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    got = await read();
  }
  assert.ok(onNodes(got), `the step path should run node to node (corner: ${corner}); got ${JSON.stringify(got)}`);
}

test("the strength line has one path fewer than there are rows, and none with the toggle off", async (t) => {
  const s = await openStrengthSetup(t);
  const paths = s.page.locator(".loop-strength-line path.step");
  assert.equal(await paths.count(), 0, "no line while the toggle is off");
  await s.page.locator("#loop-phase-strength").check();
  await s.page.locator(".loop-strength-row").first().waitFor();
  // The line is drawn a frame after the rows exist: wait for it, never read straight after a click.
  await s.page.waitForFunction(() => document.querySelectorAll(".loop-strength-line path.step").length === 1);
  assert.equal(await s.page.locator(".loop-strength-row").count(), 2);
  assert.equal(await paths.count(), 1, "two rows, one path between them");
  assert.equal(await s.page.locator(".loop-strength-line line.col").count(), 4, "a dashed column line per strength, Match my session included");

  // Both rows start on Match my session: one column, so a straight path with no corner.
  await waitLineOnNodes(s, false);
  await pickStrength(s, 2, "best");
  await waitLineOnNodes(s, true);
  await s.page.locator("#loop-phase-strength").uncheck();
  await s.page.locator(".loop-strength-row").first().waitFor({ state: "detached" });
  assert.equal(await paths.count(), 0, "the toggle off draws no line");
});

test("an agent with nothing mapped grays the section and links to Agents & models", async (t) => {
  const s = await openStrengthSetup(t, { ...LAUNCH, agent: "codex", agentLabel: "Codex" });
  const note = s.page.locator(".loop-strength-none");
  await note.waitFor();
  assert.match(await textOf(note), /This agent has no strengths mapped yet\./);
  assert.equal(await s.page.locator("#loop-phase-strength").isDisabled(), true);
  assert.equal(await s.page.locator(".loop-strength-row").count(), 0);
  await note.getByRole("button").click();
  await s.page.locator("#prefs-tab-agents[aria-selected='true']").waitFor();
});

test("a saved pick that is not mapped holds Start with a line naming the row, and a change releases it", async (t) => {
  const s = await openStrengthSetup(t);
  await s.page.locator("#loop-phase-strength").check();
  await s.page.locator(".loop-strength-row").first().waitFor();
  // Thrifty is no longer mapped for this agent (an override went away); Phase 2 still holds it.
  await s.page.evaluate(async () => {
    const { page, redraw } = await import(new URL("state.js", document.baseURI).href);
    page.loopSetup.facts.resolved = { best: { model: "opus", effort: "medium" } };
    page.loopSetup.form.strengths["specs/ready"] = [{ n: 2, name: "Two", strength: "thrifty" }];
    redraw();
  });
  const why = s.page.locator(".loop-why");
  assert.equal(await textOf(why), "Pick a new strength for Phase 2: not mapped for this agent.");
  assert.equal(await s.page.locator("#loop-start").isDisabled(), true);
  const held = s.page.locator("#loop-strength-2-thrifty");
  assert.equal(await held.isChecked(), true, "the saved word stays in the row");
  assert.equal(await held.isDisabled(), true);
  assert.deepEqual(await s.page.locator(".loop-strength-head .loop-strength-chip.is-unmapped").allInnerTexts(), ["Thrifty (not mapped)", "Balanced (not mapped)"]);

  await pickStrength(s, 2, "best");
  assert.equal(await s.page.locator(".loop-why").count(), 0, "the hold is gone");
  assert.equal(await s.page.locator("#loop-start").isDisabled(), false);
});

test("startBlock names every unmapped row, ignores the picks while the toggle is off, and waits for the strengths", async (t) => {
  const s = await openSetup(t);
  const lines = await s.page.evaluate(async () => {
    const { startBlock } = await import(new URL("screens/loop-setup.js", document.baseURI).href);
    const phasesLeft = [{ n: 2, name: "A" }, { n: 3, name: "B" }, { n: 4, name: "C" }];
    const strengths = { "specs/x": [{ n: 2, name: "A", strength: "thrifty" }, { n: 3, name: "B", strength: "best" }, { n: 4, name: "C", strength: "thrifty" }] };
    const facts = (resolved) => ({ spec: "specs/x", phasesLeft, pending: 0, resolved });
    const form = (phaseStrength) => ({ commit: false, phaseStrength, strengths });
    const app = { permissionMode: "bypass", promptSupport: true };
    return {
      two: startBlock(form(true), facts({ best: { model: "m" } }), app),
      off: startBlock(form(false), facts({ best: { model: "m" } }), app),
      allMapped: startBlock(form(true), facts({ thrifty: { model: "s" }, best: { model: "m" } }), app),
      nothingMapped: startBlock(form(true), facts({}), app),
      loading: startBlock(form(true), facts(undefined), app),
      last: startBlock(form(true), { ...facts({ best: { model: "m" } }), phasesLeft: [] }, app),
    };
  });
  assert.equal(lines.two, "Pick a new strength for Phase 2, Phase 4: not mapped for this agent.");
  assert.equal(lines.off, "");
  assert.equal(lines.allMapped, "");
  assert.equal(lines.nothingMapped, "", "an agent with nothing mapped grays the section instead");
  assert.equal(lines.loading, "Asking the app...");
  assert.equal(lines.last, "Nothing left to build in this spec.", "the older checks keep their order");
});

test("the toggle and the picks survive reopening the screen, and the toggle off sends nothing for the loop", async (t) => {
  const s = await openStrengthSetup(t);
  await s.page.locator("#loop-phase-strength").check();
  await pickStrength(s, 1, "thrifty");
  await pickStrength(s, 2, "best");

  const save = () =>
    s.page.evaluate(async () => {
      const { page } = await import(new URL("state.js", document.baseURI).href);
      const { setupBody } = await import(new URL("screens/loop-setup.js", document.baseURI).href);
      const res = await fetch("/loop-setup", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(setupBody(page.loopSetup.form, page.loopSetup)) });
      return { status: res.status, body: await res.json() };
    });
  const saved = await save();
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.setup.phaseStrength, true);
  assert.deepEqual(saved.body.setup.strengths, { "specs/ready": [{ n: 1, name: "One", strength: "thrifty" }, { n: 2, name: "Two", strength: "best" }] });

  const reopen = async () => {
    await s.page.evaluate(async () => {
      const m = await import(new URL("screens/loop-setup.js", document.baseURI).href);
      const { page, redraw } = await import(new URL("state.js", document.baseURI).href);
      await m.openLoopSetup({ dir: "specs/ready" });
      redraw();
    });
    await s.page.locator("#loop-start").waitFor();
  };
  await reopen();
  await s.page.locator(".loop-strength-row").first().waitFor();
  assert.equal(await s.page.locator("#loop-phase-strength").isChecked(), true);
  assert.deepEqual((await strengthRows(s)).map((r) => [r.pick, r.model]), [["thrifty", "sonnet, low"], ["best", "opus, medium"]]);

  // Off: the picks stay saved, the loop is told nothing.
  await s.page.locator("#loop-phase-strength").uncheck();
  const off = await save();
  assert.equal(off.body.setup.phaseStrength, false);
  assert.equal(off.body.setup.strengths["specs/ready"].length, 2, "the toggle hides the picks, it does not erase them");

  // Back to Match my session for every row removes the key.
  await s.page.locator("#loop-phase-strength").check();
  await s.page.locator("#loop-strength-all").selectOption("match");
  const cleared = await save();
  assert.deepEqual(cleared.body.setup.strengths, {});
});

/* ------------------------------------------- Suggest for me (the agent's picks) */

// The strength field with the toggle on and its rows drawn.
async function openSuggestSetup(t, opts) {
  const s = await openStrengthSetup(t, LAUNCH, opts);
  await s.page.locator("#loop-phase-strength").check();
  await s.page.locator(".loop-strength-row").first().waitFor();
  return s;
}

const suggestButton = (s) => s.page.locator("#loop-strength-suggest");
const busyField = (s) => s.page.locator(".loop-field.is-suggesting");

test("Suggest for me sits right of Set all to, asks the dashboard agent with the phases and mapped words, and grays the field", async (t) => {
  const s = await openSuggestSetup(t);
  const button = suggestButton(s);
  assert.equal(await textOf(button), "Suggest for me");
  assert.equal(await button.evaluate((b) => b.previousElementSibling && b.previousElementSibling.id), "loop-strength-all", "right after the Set all to list");

  await button.click();
  await busyField(s).waitFor();
  assert.equal(await busyField(s).getAttribute("aria-busy"), "true");
  assert.match(await textOf(busyField(s).locator(".loop-suggest-overlay")), /reading each phase/i);
  assert.equal(await s.page.locator("#loop-strength-all").isDisabled(), true, "Set all to waits too");
  assert.equal(await button.isDisabled(), true);
  assert.equal(await s.page.locator("#loop-phase-strength").isDisabled(), true, "the toggle waits too");
  for (const radio of await s.page.locator(".loop-strength-row input").all()) assert.equal(await radio.isDisabled(), true);

  const got = s.wait(10);
  assert.equal(got.code, 0, "the request reached the agent");
  assert.equal(got.actions.length, 1);
  const [action] = got.actions;
  assert.equal(action.i, "__loopSuggest");
  assert.equal(action.spec, "specs/ready");
  assert.deepEqual(action.phases, [{ n: 1, name: "One" }, { n: 2, name: "Two" }]);
  assert.deepEqual(action.strengths, ["thrifty", "balanced", "best"], "only the words mapped for this agent, in rank order");
  assert.match(action.id, /^[a-z0-9-]+$/);
  assert.match(got.reply, /Suggest a strength for each phase left in specs\/ready/);
});

test("a posted suggestion fills the rows with a reason each, frees the field, and a hand change drops only that row's reason", async (t) => {
  const s = await openSuggestSetup(t);
  await suggestButton(s).click();
  const got = s.wait(10);
  assert.equal(got.code, 0);
  const id = got.actions[0].id;
  s.post({
    loopSuggest: {
      id,
      spec: "specs/ready",
      picks: [
        { n: 1, strength: "thrifty", why: "A small copy change." },
        { n: 2, strength: "best", why: "A new parser with many edge cases." },
      ],
    },
    agent: { status: "waiting" },
  });
  await busyField(s).waitFor({ state: "detached" });
  assert.deepEqual((await strengthRows(s)).map((r) => r.pick), ["thrifty", "best"]);
  assert.deepEqual(await s.page.locator(".loop-strength-why").allInnerTexts(), ["A small copy change.", "A new parser with many edge cases."]);
  assert.equal(await suggestButton(s).isDisabled(), false, "free to ask again");
  await s.page.waitForFunction(() => document.activeElement && document.activeElement.id === "loop-strength-suggest");

  await pickStrength(s, 1, "balanced");
  assert.deepEqual(await s.page.locator(".loop-strength-why").allInnerTexts(), ["A new parser with many edge cases."], "row 1 was changed by hand");
  await s.page.locator("#loop-strength-all").selectOption("match");
  assert.equal(await s.page.locator(".loop-strength-why").count(), 0, "Set all to replaces every pick, and every reason with it");
});

test("the setup's Open the Git board is off once the agent has closed, with the reason", async (t) => {
  const s = await openStrengthSetup(t);
  const app = await frameInFakeApp(s);
  await s.page.evaluate(async () => {
    const { page, redraw } = await import(new URL("state.js", document.baseURI).href);
    page.loopSetup.facts.pending = 2;
    redraw();
  });
  const git = s.page.getByRole("button", { name: "Open the Git board" });
  await git.waitFor();
  assert.equal(await git.isDisabled(), false);
  await app({ plan2code: "agent-state", state: "ended", generation: 1, reason: "the loop is over" });
  await s.page.locator("#agent-text").getByRole("button", { name: "New Session" }).waitFor();
  assert.equal(await git.isDisabled(), true);
  assert.match(await git.getAttribute("title"), /^The agent has closed/);
});

test("an answer for an older request, or for another spec, is never applied", async (t) => {
  const s = await openSuggestSetup(t);
  await suggestButton(s).click();
  const got = s.wait(10);
  s.post({ loopSuggest: { id: "old-request", spec: "specs/ready", picks: [{ n: 1, strength: "best", why: "Old." }] }, agent: { status: "waiting" } });
  s.post({ loopSuggest: { id: got.actions[0].id, spec: "specs/other", picks: [{ n: 1, strength: "best", why: "Other." }] } });
  await s.page.waitForTimeout(500);
  assert.equal(await busyField(s).count(), 1, "still waiting for its own answer");
  assert.deepEqual((await strengthRows(s)).map((r) => r.pick), ["", ""]);
});

test("no answer in time frees the field, says the agent did not answer, and leaves the picks as they were", async (t) => {
  const s = await openSuggestSetup(t, { clock: true });
  await pickStrength(s, 2, "thrifty");
  await suggestButton(s).click();
  await busyField(s).waitFor();
  await s.page.clock.fastForward(121000);
  await busyField(s).waitFor({ state: "detached" });
  assert.match(await textOf(s.page.locator(".loop-suggest-note")), /did not answer/);
  assert.deepEqual((await strengthRows(s)).map((r) => r.pick), ["", "thrifty"]);
});

test("a send that fails frees the field at once with a note, and focus goes back to the button", async (t) => {
  const s = await openSuggestSetup(t);
  await s.page.route("**/submit", (route) => route.fulfill({ status: 500, body: "{}" }));
  await suggestButton(s).click();
  await s.page.locator(".loop-suggest-note").waitFor();
  assert.match(await textOf(s.page.locator(".loop-suggest-note")), /could not be asked/);
  assert.equal(await busyField(s).count(), 0);
  assert.equal(await suggestButton(s).isDisabled(), false);
  await s.page.waitForFunction(() => document.activeElement && document.activeElement.id === "loop-strength-suggest");
  // A redraw replaces the button: once it has the focus, and again before the next frame.
  const kept = await s.page.evaluate(async () => {
    const { redraw } = await import(new URL("state.js", document.baseURI).href);
    const frame = () => new Promise((done) => requestAnimationFrame(() => setTimeout(done)));
    redraw();
    await frame();
    const once = document.activeElement.id;
    redraw();
    redraw();
    await frame();
    return [once, document.activeElement.id];
  });
  assert.deepEqual(kept, ["loop-strength-suggest", "loop-strength-suggest"], "a redraw keeps the focus on the button");
});

test("a pick for an unmapped word, or a phase left out, keeps that row as it was", async (t) => {
  const s = await openSuggestSetup(t);
  await s.page.evaluate(async () => {
    const { page, redraw } = await import(new URL("state.js", document.baseURI).href);
    page.loopSetup.facts.resolved = { thrifty: { model: "sonnet", effort: "low" }, balanced: { model: "sonnet", effort: "medium" } };
    redraw();
  });
  await pickStrength(s, 2, "thrifty");
  await suggestButton(s).click();
  const got = s.wait(10);
  assert.deepEqual(got.actions[0].strengths, ["thrifty", "balanced"], "Best is not mapped, so it is not offered");
  s.post({ loopSuggest: { id: got.actions[0].id, spec: "specs/ready", picks: [{ n: 1, strength: "best", why: "Needs the strongest." }] }, agent: { status: "waiting" } });
  await busyField(s).waitFor({ state: "detached" });
  assert.deepEqual((await strengthRows(s)).map((r) => r.pick), ["", "thrifty"]);
  assert.equal(await s.page.locator(".loop-strength-why").count(), 0, "no reason shows for a pick that was not applied");
});

test("Review rounds per phase shows under Review, is off with Review off, and goes out with the setup", async (t) => {
  const s = await openSetup(t);
  const rounds = s.page.locator("#loop-review-rounds");
  const field = s.page.locator(".loop-field", { hasText: "Review each phase with a fresh agent" });
  assert.equal(await field.locator("#loop-review-rounds").count(), 1, "the number sits in the Review field");
  assert.equal(await rounds.inputValue(), "2", "two rounds by default");
  assert.deepEqual(await rounds.evaluate((el) => [el.min, el.max, el.disabled]), ["0", "6", false]);
  assert.equal(await field.getByText("Applies only with Review on").count(), 0, "no hint while Review is on");

  await rounds.fill("4");
  await s.page.locator("#loop-review").uncheck();
  assert.equal(await rounds.isDisabled(), true, "Review off disables the field");
  assert.equal(await field.getByText("Applies only with Review on").count(), 1);
  assert.equal(await rounds.inputValue(), "4", "the number is kept while it is off");

  await s.page.locator("#loop-review").check();
  assert.equal(await rounds.isDisabled(), false);
  const body = await s.page.evaluate(async () => {
    const { page } = await import(new URL("state.js", document.baseURI).href);
    const { setupBody } = await import(new URL("screens/loop-setup.js", document.baseURI).href);
    return setupBody(page.loopSetup.form, page.loopSetup);
  });
  assert.equal(body.reviewRounds, 4, "the number is in the posted body");
  const saved = await s.page.evaluate(async () => {
    const { page } = await import(new URL("state.js", document.baseURI).href);
    const { setupBody } = await import(new URL("screens/loop-setup.js", document.baseURI).href);
    const res = await fetch("/loop-setup", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(setupBody(page.loopSetup.form, page.loopSetup)) });
    return { status: res.status, body: await res.json() };
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const reread = await s.page.evaluate(async () => (await fetch("/loop-setup")).json());
  assert.equal(reread.reviewRounds, 4, "remembered with the rest of the setup");
});

// Pinned before the `Loop:` line work: with no saved setup the screens read as
// they did.
test("pin: a setup with nothing saved commits, leaves Push and wait for checks off, and the end screens keep their columns", async (t) => {
  const s = await openSetup(t);
  const pane = s.page.locator(".loop-setup");
  const commit = pane.locator(".loop-field", { has: s.page.locator(".loop-label", { hasText: /^Commit$/ }) });
  const toggles = commit.locator('input[type="checkbox"]');
  assert.deepEqual(await toggles.evaluateAll((els) => els.map((el) => el.id)), ["loop-commit", "loop-push-checks"]);
  assert.deepEqual(await commit.locator("label").allTextContents(), ["Commit each phase to the current branch", "Push and wait for checks"]);
  assert.equal(await s.page.locator("#loop-push-checks").isChecked(), false);
  assert.equal(await s.page.locator("#loop-checks-minutes").count(), 0, "no wait field while the box is off");

  const heads = await s.page.evaluate(async () => {
    const m = await import(new URL("screens/ending.js", document.baseURI).href);
    const head = (kind, can) => {
      const card = m.renderLoopEnd({ kind, line: "Phase 2", phases: [{ n: 2, name: "API", commit: "abc1234" }], uncommitted: [], can });
      return [...card.querySelectorAll("th")].map((c) => c.textContent);
    };
    return { stopped: head("stopped", ["resume", "dashboard"]), finished: head("finished", ["finalize", "dashboard"]) };
  });
  assert.deepEqual(heads.stopped, ["Phase", "Commit"]);
  assert.deepEqual(heads.finished, ["Phase", "Commit", "Fixed", "Not fixed", "Left open", "Assumed", "Other decisions", "Retries"]);
});

/* ------------------------------------------- Push and wait for checks */

const PUSH_HINT = "For tasks with a Loop: line: push this branch, start the workflow the task names, wait for the checks, note the run in the phase's Notes and tick the task. Never main, never a force push.";
const commitField = (s) => s.page.locator(".loop-field", { has: s.page.locator(".loop-label", { hasText: /^Commit$/ }) });
const setFacts = (s, facts) =>
  s.page.evaluate(async (facts) => {
    const { page } = await import(new URL("state.js", document.baseURI).href);
    Object.assign(page.loopSetup.facts, facts);
  }, facts);

test("Push and wait for checks sits under Commit each phase, shows its wait only while ticked and grays without commits", async (t) => {
  const s = await openSetup(t);
  const field = commitField(s);
  const box = s.page.locator("#loop-push-checks");
  const wait = s.page.locator("#loop-checks-minutes");
  const intro = s.page.locator(".loop-line").nth(1);
  assert.deepEqual(await field.locator('input[type="checkbox"]').evaluateAll((all) => all.map((i) => [i.id, i.checked])), [["loop-commit", true], ["loop-push-checks", false]]);
  assert.equal(await textOf(field.locator(".loop-hint")), PUSH_HINT);
  assert.equal(await wait.count(), 0);
  assert.equal(await textOf(intro), "After each phase it checks the work, marks it done and, if you chose, commits it to this branch. It never pushes.");

  await box.check();
  assert.equal(await wait.inputValue(), "60");
  assert.deepEqual([await wait.getAttribute("min"), await wait.getAttribute("max")], ["5", "240"]);
  assert.match(await textOf(field.locator("label.loop-number")), /Wait for checks up to\s*minutes/);
  assert.equal(await textOf(intro), "After each phase it checks the work, marks it done and, if you chose, commits it to this branch. It pushes only for tasks with a Loop: line.");

  await s.page.locator("#loop-commit").uncheck();
  assert.equal(await box.isDisabled(), true);
  assert.equal(await box.isChecked(), false);
  assert.match(await field.locator("label", { hasText: "Push and wait" }).getAttribute("class"), /is-gray/);
  assert.equal(await textOf(field.locator(".loop-hint")), "Needs Commit each phase: there is no phase commit to push.");
  assert.equal(await wait.count(), 0);

  await s.page.locator("#loop-commit").check();
  assert.equal(await box.isChecked(), false, "turning commits off unticked it for good");
});

test("Start grays on main, master or a detached HEAD with the box ticked, beside the Git board button", async (t) => {
  const s = await openSetup(t);
  const why = s.page.locator(".loop-start .loop-why");
  const git = s.page.locator(".loop-start").getByRole("button", { name: "Open the Git board" });
  for (const [branch, name] of [["main", "main"], ["master", "master"], ["", "a detached HEAD"]]) {
    await setFacts(s, { branch, pending: 0 });
    const box = s.page.locator("#loop-push-checks");
    await box.uncheck();
    await box.check();
    assert.equal(await textOf(why), `Push and wait for checks never pushes ${name}: switch to a feature branch, or untick it.`);
    assert.equal(await s.page.locator("#loop-start").isDisabled(), true);
    assert.equal(await git.isVisible(), true);
    await box.uncheck();
    assert.doesNotMatch(await textOf(s.page.locator(".loop-start")), /never pushes/);
  }
  await setFacts(s, { branch: "feature/x" });
  await s.page.locator("#loop-push-checks").check();
  assert.doesNotMatch(await textOf(s.page.locator(".loop-start")), /never pushes/);
  assert.equal(await git.count(), 0);
});

test("Start saves the box and the wait, and the stored entry reads them back", async (t) => {
  const s = await openSetup(t);
  const answer = await frameInFakeApp(s);
  await answer({ plan2code: "loop-facts", facts: { permissionMode: "skip", promptSupport: true } });
  await setFacts(s, { branch: "feature/x", pending: 0 });
  await s.page.locator("#loop-push-checks").check();
  await s.page.locator("#loop-checks-minutes").fill("90");
  await s.page.locator("#loop-start").click();
  await s.page.waitForFunction(() => window.__told.some((m) => m.plan2code === "loop-start"));
  const code = `const m = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, "src", "web-console", "loop-setup.mjs")).href)}); console.log(JSON.stringify(m.readLoopSetup(${JSON.stringify(s.project)})));`;
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env: ENV, encoding: "utf8", cwd: ROOT });
  assert.equal(res.status, 0, res.stderr);
  const stored = JSON.parse(res.stdout.trim().split("\n").pop());
  assert.deepEqual([stored.remembered, stored.pushChecks, stored.checksMinutes], [true, true, 90]);
});

const RUN_URL = "https://github.com/me/demo/actions/runs/7";
const CHECKED_END = {
  line: "Phase 2",
  phases: [
    { n: 1, name: "API", commit: "abc1234", unfixed: 0, retries: 0 },
    { n: 2, name: "App", commit: "bcd2345", unfixed: 0, retries: 0, checks: { result: "green", url: RUN_URL }, localCommit: "def5678" },
    { n: 3, name: "Docs", commit: null, unfixed: 0, retries: 0, checks: { result: "red", url: RUN_URL + "8" } },
  ],
  uncommitted: [],
};

test("both end screens link each phase's checks, leave a phase without them blank and name the local commit", async (t) => {
  const s = await openSetup(t);
  await frameInFakeApp(s);
  const opened = [];
  await s.page.route(/\/open-link/, async (route) => {
    opened.push(route.request().postDataJSON().url);
    await route.fulfill({ json: { ok: true } });
  });
  for (const [kind, can] of [["stopped", ["resume", "dashboard"]], ["finished", ["finalize", "dashboard"]]]) {
    const seen = await s.page.evaluate(async (end) => {
      const m = await import(new URL("screens/ending.js", document.baseURI).href);
      const card = m.renderLoopEnd(end);
      document.querySelectorAll("#checks-probe").forEach((n) => n.remove());
      card.id = "checks-probe";
      document.body.prepend(card);
      return {
        head: [...card.querySelectorAll("th")].map((c) => c.textContent),
        cells: [...card.querySelectorAll("tr")].slice(1).map((r) => r.lastElementChild.textContent),
        links: [...card.querySelectorAll("td a")].map((a) => [a.textContent, a.href]),
        local: card.querySelector(".loop-local-commit")?.textContent ?? null,
        inDetails: Boolean(card.querySelector("details .loop-local-commit")),
      };
    }, { ...CHECKED_END, kind, can });
    assert.equal(seen.head.at(-1), "Checks", kind);
    assert.deepEqual(seen.cells, ["", "green", "red"], kind);
    assert.deepEqual(seen.links, [["green", RUN_URL], ["red", RUN_URL + "8"]], kind);
    assert.equal(seen.local, "The spec commit def5678 is on this computer only: it goes up with your next push.");
    assert.equal(seen.inDetails, kind === "stopped");
  }
  const sent = s.page.waitForRequest(/\/open-link/);
  await s.page.locator("#checks-probe td a").first().click();
  await sent;
  await until(() => opened.length > 0);
  assert.deepEqual(opened, [RUN_URL]);
});

/* ------------------------------------------------------------- boards */

test("a changed board is said on the setup screen, with commits on or off, and Start stays lit", async (t) => {
  const s = await openSetup(t, { project: projectWithBoard() });
  const answer = await frameInFakeApp(s);
  await answer({ plan2code: "loop-facts", facts: { permissionMode: "skip", promptSupport: true } });
  await s.page.getByText(ONE_BOARD, { exact: true }).waitFor();
  await s.page.waitForFunction(() => !document.getElementById("loop-start").disabled);
  assert.equal(await textOf(s.page.locator(".loop-fact", { hasText: "Uncommitted changes" }).locator("dd")), "0");
  await s.page.locator("#loop-commit").uncheck();
  assert.equal(await s.page.getByText(ONE_BOARD, { exact: true }).count(), 1);
  assert.equal(await s.page.locator("#loop-start").isDisabled(), false);

  await s.page.locator("#loop-start").click();
  await s.page.waitForFunction(() => window.__told.some((m) => m.plan2code === "loop-start"));
  const saved = await s.page.evaluate(async () => (await fetch("/loop-setup")).json());
  assert.equal(saved.remembered, true);
  assert.equal("boardsPending" in saved, false, "the count is never saved with the setup");
});

test("both ends say how many boards are left to commit, and nothing with none or from an older app", async (t) => {
  const s = await openSetup(t);
  const seen = await s.page.evaluate(async (stop) => {
    const m = await import(new URL("screens/ending.js", document.baseURI).href);
    const finish = { kind: "finished", line: "All 1 phases built", phases: [], uncommitted: [], can: ["finalize", "dashboard"] };
    const said = (end, boards) => {
      const line = [...m.renderLoopEnd({ ...end, boards }).children].find((c) => /changes left for you to commit/.test(c.textContent));
      return line ? line.textContent : null;
    };
    return [stop, finish].map((end) => [2, 1, 0, undefined].map((boards) => said(end, boards)));
  }, HARD_STOP);
  const lines = ["2 boards have changes left for you to commit.", "1 board has changes left for you to commit.", null, null];
  assert.deepEqual(seen, [lines, lines]);
});
