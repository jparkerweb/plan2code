// The XSI window's overview, run, judging, kept runs and log pages
// (plan2code-app/xsi/ui/), in a real browser, with the program's calls
// replaced by a stand-in. The commands themselves are tested in
// xsi/tests/.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { browserProblem, findBrowser, launchBrowser } from "./browser.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const UI = path.join(ROOT, "plan2code-app/xsi/ui");
const PUBLIC = path.join(ROOT, "src/web-console/public");
const XTERM = path.join(ROOT, "plan2code-app/node_modules/@xterm/xterm");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2" };
const skip = browserProblem({ found: findBrowser() }) || false;
// Without `npm ci` in plan2code-app/ there is no xterm: a plain stand-in.
const PLAIN_TERMINAL = `window.Terminal = class {
  open(node) { this.node = node; node.textContent = this.text ?? ""; }
  write(bytes) { this.text = (this.text ?? "") + new TextDecoder().decode(bytes); if (this.node) this.node.textContent = this.text; }
  attachCustomKeyEventHandler() {} scrollLines() {} dispose() {}
};`;

let server;
let browser;
let url;

// The files vendor.mjs would copy are served from where it copies them from.
function served(name) {
  if (name === "vendor/tokens.css") return path.join(PUBLIC, "styles/tokens.css");
  if (name === "vendor/diff.css") return path.join(PUBLIC, "styles/diff.css");
  if (name.startsWith("vendor/fonts/")) return path.join(PUBLIC, "fonts", path.basename(name));
  if (name === "vendor/xterm.js") return path.join(XTERM, "lib/xterm.js");
  if (name === "vendor/xterm.css") return path.join(XTERM, "css/xterm.css");
  if (/^vendor\/diff\/diff-(parse|view)\.js$/.test(name)) return path.join(PUBLIC, path.basename(name));
  if (name.startsWith("vendor/diff/")) return path.join(UI, "diff-stubs", path.basename(name));
  return path.join(UI, name);
}

before(async () => {
  if (skip) return;
  server = http.createServer((req, res) => {
    const name = req.url.split("?")[0].slice(1) || "index.html";
    const file = served(name);
    const plain = name === "vendor/xterm.js" && !fs.existsSync(file);
    if (name.includes("..") || (!plain && !fs.existsSync(file))) return res.writeHead(404).end();
    const policy = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:";
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream", "content-security-policy": policy });
    res.end(plain ? PLAIN_TERMINAL : fs.readFileSync(file));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${server.address().port}/`;
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  server?.close();
});

/** The stand-in, run in the page before its scripts. */
function standIn(setup) {
  const settings = {
    folder: "C:/code/kiln", mainBranch: "main", agent: "claude", strengths: {}, goals: ["Faster"], ideas: [], offLimitsFiles: [], offLimitsSentences: [], note: "",
    setupCommand: "", setupConfirmed: false, setupNoneNeeded: true, checkCommand: "", singleCheckCommand: "", privateFiles: [], versionFiles: [], changelog: "start",
    limits: { hours: 6, phases: 10, waitingRuns: 3 }, schedule: null, catchUp: true, on: true, notifications: true, commitLine: true, ticked: { warning: true, servicesAgent: null },
  };
  const row = (name, more) => ({ name, on: true, state: "On", step: null, run: null, nextTurn: null, place: null, why: [], press: false, skipped: [], agentLimit: null, ...more });
  const world = {
    calls: [], listeners: {},
    projects: ["kiln"],
    overview: { pause: null, needs: [], projects: [row("kiln", { nextTurn: "Today at 2:00 PM" })] },
    ...setup,
  };
  window.world = world;
  const judge = {
    project: "kiln", run: 14, idea: "Name the failed file", goal: "Clearer errors", summary: "Errors now name the <b>file</b>.", ending: "Finished.",
    waiting: true, canReject: true, status: "", changedSinceBuilt: true, dropped: ["DROPPED line"], unsure: ["UNSURE line"],
    warnings: [{ phase: "Phase 2", text: "WARNING left" }],
    choices: ["overruled", "notChallenged", "marked", "choice", "routine"].map((group) => ({
      group, step: "Plan", question: `Q ${group}`, answer: "yes", why: "WHY", mark: group === "marked" ? "Unsure" : null,
      challenge: group === "overruled" ? { strength: "strong", argument: "AGAINST it", better: "BETTER way", decision: "kept", reason: "REASON kept" } : null,
    })),
    notes: ["NOTE list not checked"], outside: ["OUTSIDE file.txt"], stillToAdd: ["STILL changelog"], footer: "FOOTER 12 min", otherRuns: [{ run: 12, idea: "Older idea" }],
    account: { different: "DIFFERENT words", whereToLook: "WHERE words", missing: false },
    groups: [{ name: "Errors", line: "Names the file in each message.", files: ["src/<img src=x>.js"] }], groupsBy: "run",
    flag: { choices: 4, warnings: 1, unsure: 1, words: "4 choices to check, 1 warning, 1 thing the agent was not sure about" },
    builtOn: null, tryCopy: null, waitingCount: 0, nextRun: null, infographic: false,
  };
  const judged = () => ({ ...judge, ...world.judgeMore });
  const step = (word, label, state, more = {}) => ({ word, label, state, hasScreen: !["todo", "notReached"].includes(state), secs: 120, tries: 1, about: `About ${label}.`, numbered: true, why: null, ...more });
  const base = { project: "kiln", run: 15, idea: "Export themes", goal: "Sharing", usedSecs: 4500, limitSecs: 21600, stepTotal: 8, phasesDone: 0, phaseTotal: 0, held: null, ended: null };
  const early = [step("setup", "Setting up", "done", { secs: 50 }), step("idea", "Picking an idea", "done", { secs: 300 })];
  const running = { ...base, stepNumber: 3, bar: 0.25, summaryLine: "Step 3 of 8 · Pathfinder", steps: [...early, step("pathfinder", "Pathfinder", "current", { secs: 401 }), step("plan", "Plan", "todo"), step("build", "Build", "todo")] };
  const building = { ...base, stepNumber: 6, bar: 0.6875, phasesDone: 2, phaseTotal: 4, summaryLine: "Step 6 of 8 · Build, phase 3 of 4", steps: [...early, step("plan", "Plan", "done", { secs: 90 }), step("build", "Build", "current", { secs: 1102 }), step("checks", "Checks", "todo")] };
  const second = { ...running, stepNumber: 4, summaryLine: "Step 4 of 8 · Plan, 2nd try", steps: [...early, step("pathfinder", "Pathfinder", "done"), step("plan", "Plan", "current", { tries: 2, secs: 129 }), step("build", "Build", "todo")] };
  const paused = (held) => ({ ...building, held, steps: building.steps.map((s) => (s.state === "current" ? { ...s, state: "paused" } : s)) });
  const ended = (words, button, quiet, kind, steps) => ({ ...building, bar: kind === "finished" ? 1 : 0.75, ended: { kind, words, button, quiet }, steps });
  const views = {
    running,
    building,
    second,
    stopped: paused({ kind: "stopped", words: "You stopped this run during Build.", canDo: "answer" }),
    later: paused({ kind: "stopped", words: "Stopped: it carries on when you ask.", canDo: "carryOn" }),
    limit: paused({ kind: "limit", words: "Waiting: your agent reached its usage limit. It carries on at 4:00 PM.", canDo: null }),
    finished: ended("Finished.", "judge", false, "finished", [...early, step("build", "Build", "done"), step("finalize", "Finalize", "done")]),
    broke: ended("Broke partway: the checks still failed.", "why", false, "broke-partway", [...early, step("build", "Build", "done"), step("checks", "Checks", "broke", { why: "2 tests still failed.", tries: 3 }), step("finalize", "Finalize", "notReached")]),
    quiet: ended("Found no idea worth doing.", null, true, "nothing-worth-doing", [early[0], step("idea", "Picking an idea", "notReached"), step("plan", "Plan", "notReached")]),
  };
  const log = {
    usual: "A run here usually takes 40 to 60 minutes.",
    deleteWarning: "The idea may be tried again.",
    entries: [
      { run: 13, idea: "Dark charts", goal: "Readable", ending: "Approved", why: "", summary: "Charts follow the theme.", oneLine: false, when: "Monday", length: "42 min", checkThis: 2, warnings: 0, mainNote: null, changes: ["Approved Tuesday"], steps: [{ step: "Build", time: "20 min", figure: "1.2M tokens" }], total: "1.2M tokens" },
      { run: 11, idea: null, goal: null, ending: "No idea worth building", why: "Nothing served a goal", summary: null, oneLine: true, when: "Sunday", length: null, checkThis: 0, warnings: 0, mainNote: null, changes: [], steps: [], total: null },
    ],
    leftovers: [{ idea: "Sort the list", goal: "Readable", reason: "Not now", run: 10 }],
  };
  const kept = [9, 8].map((run) => ({ run, kind: run === 9 ? "Set aside" : "Rejected", reason: "Too large", idea: `Idea ${run}`, size: run * 1048576, canTryAgain: true, canPutBack: run === 8, hasSpec: true }));
  const project = (name) => ({ name, settings, missing: [], test: null, keepsServices: false, running: false, firstRun: null, goalsHint: null, passedOver: [], waiting: ["Run 14: Name the failed file"] });
  const commands = {
    state: () => ({ projects: world.projects.map(project), problems: [], startAtSignIn: false, askedAboutSignIn: true, update: world.update ?? null }),
    agent_list: () => [],
    check_project: () => [],
    project_branches: () => ["main"],
    version_suggestions: () => ({ files: [], changelog: true }),
    theme: () => {
      if (!world.theme) throw "No console.";
      return world.theme;
    },
    overview: () => world.overview,
    pause: () => (world.overview.pause = { words: "Paused until Friday 3:00 PM." }),
    resume: () => (world.overview.pause = null),
    run_now: ({ yes }) => {
      const [p] = world.overview.projects;
      if (!yes) return { result: "ask", words: "A run of another project is going and your usage is high. Run anyway?" };
      Object.assign(p, { press: true, state: "In line", place: 1, why: ["Waits for a free place."] });
      return { result: "inLine", words: "It is in line." };
    },
    take_back: () => {
      Object.assign(world.overview.projects[0], { press: false, state: "On", place: null, why: [] });
      return true;
    },
    run_view: () => (world.stopped ? views.stopped : views[world.moment ?? "building"]),
    screen: ({ from }) => {
      const bytes = from ? [] : [...new TextEncoder().encode("hello from the agent")];
      return { bytes, next: from + bytes.length, live: true };
    },
    stop_run: () => (world.stopped = true),
    answer_stop: () => null,
    carry_on: () => null,
    judge: () => (world.ended ? { ...judged(), waiting: false, canReject: false, status: "Rejected.", tryCopy: null } : world.judged ? { ...judged(), waiting: false, canReject: !world.inMain, status: "Approved.", tryCopy: null } : { ...judged(), otherRuns: world.otherRuns ?? judge.otherRuns, outside: world.outside ?? judge.outside }),
    try_run: () => {
      const copy = { path: "C:/copies/kiln-run-14", head: "abc", state: world.trySetup ? "settingUp" : "ready", setupCommand: "npm ci", includes: [], started: "", secs: 72 };
      world.judgeMore = { ...world.judgeMore, tryCopy: copy };
      return copy;
    },
    cancel_try: () => (world.judgeMore = { ...world.judgeMore, tryCopy: null }).tryCopy,
    open_try: () => null,
    remove_try: () => (world.judgeMore = { ...world.judgeMore, tryCopy: null }).tryCopy,
    changes: () => {
      if (world.changesFail) throw world.changesFail;
      return [{ path: "src/<img src=x>.js", status: "modified", added: 1, removed: 1 }];
    },
    infographic: () => {
      if (world.pictureFails) throw world.pictureFails;
      return world.picture;
    },
    file_diff: () => "diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-old line\n+new line\n",
    approval_plan: ({ runs }) => ({ runs, branch: "XSI-approved", needs: world.needsRun && !runs.includes(world.needsRun) ? [{ run: 14, needs: [world.needsRun] }] : [], mainNote: null }),
    suggest_release: ({ runs }) => ({ plan: { runs, branch: "XSI-approved", needs: [], mainNote: null }, version: "2.1.0", change: "minor", breaks: true, why: "A new message.", release: { token: runs.length } }),
    approve_runs: ({ branch, version }) => {
      if (world.approveFails) throw world.approveFails;
      world.judged = true;
      return { ok: true, branch, version, places: [{ file: "package.json", what: "version" }], unfilled: [], canPush: true, canPullRequest: false };
    },
    push_branch: () => "Everything up-to-date",
    newer_runs: () => [15, 16],
    reject_run: () => {
      if (world.rejectEnds) world.ended = true;
      return null;
    },
    answer_in_main: () => null,
    kept: () => kept.filter((r) => !world.gone?.includes(r.run)),
    delete_kept: ({ runs }) => (world.gone = runs),
    copy_spec: () => "C:/code/kiln/specs/run-9",
    log_view: () => log,
    delete_entry: ({ run }) => (log.entries = log.entries.filter((e) => e.run !== run)),
    save_log: () => "C:/logs/kiln.md",
    delete_leftover: () => (log.leftovers = []),
    move_leftover: () => (log.leftovers = []),
    app_settings: () => ({ runsAtOnce: 1, usageRule: true, usagePercent: 80, copiesFolder: "C:/copies", startAtSignIn: false, runGoing: true }),
    save_app_settings: () => null,
    remove_project: () => {
      world.projects = [];
      return { keptBytes: 3 * 1048576, keptRuns: ["refs/xsi/kiln/runs/14/removed"] };
    },
    delete_project_data: () => null,
    rebuild_copy: () => "The copy was rebuilt.",
    update_project: ({ patch }) => (Object.assign(settings, patch), project("kiln")),
    quit: () => null,
    // As commands.rs start_update: with a run going and no answer, ask first.
    start_update: ({ how }) => {
      if (world.runGoing && !how) return { ask: true };
      world.update = { ...world.update, updating: true };
      return { started: true, when: world.runGoing ? how : "now" };
    },
  };
  window.__TAURI__ = {
    core: {
      invoke: async (command, args = {}) => {
        world.calls.push([command, structuredClone(args)]);
        return structuredClone(await commands[command](args));
      },
    },
    event: {
      listen: async (name, act) => {
        world.listeners[name] = act;
      },
    },
  };
}

async function open(setup = {}) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 700 } });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript(standIn, setup);
  await page.goto(url);
  await page.locator("#overview-screen").waitFor();
  return { page, errors };
}

const changed = (page) => page.evaluate(() => window.world.listeners["xsi-changed"]());
const emit = (page, name, payload) => page.evaluate(([n, p]) => void window.world.listeners[n]({ payload: p }), [name, payload]);
/** The arguments of every call of one command. */
const calls = (page, command) => page.evaluate((c) => window.world.calls.filter(([name]) => name === c).map(([, args]) => args), command);
async function done(page, errors) {
  assert.deepEqual(errors, []);
  assert.equal(await page.locator("#alerts p").count(), 0, await page.textContent("#alerts"));
  await page.close();
}
async function judging(setup) {
  const opened = await open(setup);
  await opened.page.evaluate(() => window.world.overview.needs.push({ kind: "judge", project: "kiln", run: 14, words: "Run 14 is ready" }));
  await changed(opened.page);
  await opened.page.click("#need-judge-kiln-14");
  await opened.page.locator("#what").waitFor();
  return opened;
}

test("with nothing waiting the overview says so, and pauses and resumes", { skip }, async () => {
  const { page, errors } = await open();
  await page.getByText("You're all caught up.").waitFor();
  await page.getByText("Next turn: Today at 2:00 PM").waitFor();
  await page.click("#pause");
  await page.click("#pause-hours-go");
  await page.getByText("Paused until Friday 3:00 PM.").waitFor();
  assert.deepEqual(await calls(page, "pause"), [{ length: "hours", hours: 3 }]);
  await page.click("#resume");
  await page.locator("#pause").waitFor();
  await done(page, errors);
});

test("everything that waits is on the first screen with its reason", { skip }, async () => {
  const kinds = ["judge", "askInMain", "aside", "setupFailed", "agentTest", "ruleBroken", "gotOut", "stoppedAnswer", "carryLater", "outside"];
  const needs = kinds.map((kind, i) => ({ kind, project: "kiln", run: ["aside", "setupFailed", "agentTest"].includes(kind) ? null : 20 + i, words: `words of ${kind}` }));
  const waiting = { name: "kiln", on: true, state: "Waiting", step: "Build", run: 15, nextTurn: null, place: 2, why: ["Three runs wait for you."], press: false, skipped: ["5 turns skipped since Monday."], agentLimit: "Claude Code is at its limit, back at 5 PM." };
  const { page, errors } = await open({ overview: { pause: null, needs, projects: [waiting] } });
  for (const kind of kinds) await page.getByText(`words of ${kind}`).waitFor();
  for (const words of ["Three runs wait for you.", "5 turns skipped since Monday.", "back at 5 PM", "Number 2 in line"]) await page.getByText(words).waitFor();
  await page.click("#need-askInMain-kiln-21-yes");
  assert.deepEqual(await calls(page, "answer_in_main"), [{ name: "kiln", run: 21, inMain: true }]);
  await page.click("#need-stoppedAnswer-kiln-27");
  await page.click("#answer-carry-on-later");
  assert.deepEqual(await calls(page, "answer_stop"), [{ name: "kiln", answer: "carry-on-later" }]);
  await page.click("#need-aside-kiln-2");
  await page.locator("#kept-screen").waitFor();
  await done(page, errors);
});

test("Run now asks one question naming the reasons, and can be taken back", { skip }, async () => {
  const { page, errors } = await open();
  await page.click("#run-now-kiln");
  await page.getByText("another project is going and your usage is high").waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.id), "confirm-no");
  await page.click("#confirm-yes");
  await page.getByText("Waits for a free place.").waitFor();
  assert.deepEqual((await calls(page, "run_now")).map((c) => c.yes), [false, true]);
  await page.click("#take-back-kiln");
  await page.locator("#run-now-kiln").waitFor();
  await done(page, errors);
});

/** The Run going page for one moment of a run. */
async function going(moment, more = {}) {
  const opened = await open({ moment, ...more });
  await opened.page.evaluate(() => Object.assign(window.world.overview.projects[0], { state: "Running", run: 15, summaryLine: "Step 6 of 8 · Build, phase 3 of 4", bar: 0.6875 }));
  await changed(opened.page);
  await opened.page.click("#watch-kiln");
  await opened.page.locator("#run-screen #used").waitFor();
  return opened;
}
const text = (page, selector) => page.evaluate((s) => document.querySelector(s)?.textContent.replace(/\s+/g, " ").trim(), selector);

test("a run going shows the summary line, the bar, the fold and the large entry", { skip }, async () => {
  const { page, errors } = await going("running");
  assert.equal(await text(page, "#summary-line"), "Step 3 of 8 · Pathfinder");
  assert.equal(await text(page, "#used"), "1 h 15 min used of 6 h");
  assert.equal(await page.getAttribute("#run-bar", "aria-valuenow"), "25");
  assert.match(await text(page, "#finished > summary"), /2 steps finished/);
  assert.equal(await page.evaluate(() => document.getElementById("finished").open), false, "closed while the run goes");
  assert.equal(await page.locator("#now .spin").count(), 1);
  assert.equal(await page.getAttribute("#now", "aria-current"), "step");
  assert.match(await text(page, "#now"), /Pathfinder.*6 min 41 s.*About Pathfinder\./);
  assert.match(await text(page, "#to-come"), /Still to come.*Plan.*About Plan\..*Build/);
  assert.equal(await page.locator("#to-come button").count(), 0, "no Show screen for a step to come");
  assert.equal(await page.locator("#tries").count(), 0);
  assert.doesNotMatch(await text(page, "#run-screen"), /\btr(y|ies)\b/i, "nothing about tries with one try");
  await done(page, errors);
});

test("the going step's timer counts up in the page without a redraw", { skip }, async () => {
  const { page, errors } = await going("running");
  assert.equal(await text(page, "#now-time"), "6 min 41 s");
  const reads = () => page.evaluate(() => window.world.calls.filter(([c]) => c === "run_view").length);
  const before = await reads();
  await page.waitForFunction(() => document.getElementById("now-time").textContent !== "6 min 41 s", null, { timeout: 4000 });
  assert.equal(await reads(), before);
  await done(page, errors);
});

test("Build mid-phase lists its phases", { skip }, async () => {
  const { page, errors } = await going("building");
  assert.equal(await text(page, "#summary-line"), "Step 6 of 8 · Build, phase 3 of 4");
  assert.equal(await page.getAttribute("#run-bar", "aria-valuenow"), "69");
  const phases = await page.locator("#phases li").evaluateAll((li) => li.map((e) => [e.textContent.trim(), !!e.querySelector(".mark.done"), !!e.querySelector(".spin")]));
  assert.deepEqual(phases, [["Phase 1", true, false], ["Phase 2", true, false], ["Phase 3", false, true], ["Phase 4", false, false]]);
  await done(page, errors);
});

test("a second try shows its count and plain line, and one try shows none", { skip }, async () => {
  const { page, errors } = await going("second");
  assert.match(await text(page, "#tries"), /^Try 2 A try is one go at a step\./);
  assert.equal(await text(page, "#summary-line"), "Step 4 of 8 · Plan, 2nd try");
  await done(page, errors);
});

test("a run you stopped asks its three answers, or offers Carry on", { skip }, async () => {
  const { page, errors } = await going("stopped");
  assert.equal(await page.getAttribute("#held", "role"), "status");
  assert.match(await text(page, "#held"), /You stopped this run during Build\./);
  assert.equal(await page.locator("#held .answers button").count(), 3);
  assert.equal(await page.locator("#now .spin").count(), 0);
  assert.equal(await page.locator("#now > p .mark.paused").count(), 1);
  assert.equal(await page.locator("#now-time.counting").count(), 0, "no running timer");
  assert.equal(await page.locator("#stop-run").count(), 0);
  assert.equal(await text(page, "#used"), "1 h 15 min used of 6 h");
  assert.equal(await page.locator("#run-bar").count(), 1);
  await page.click("#held #answer-wrong-idea");
  assert.deepEqual(await calls(page, "answer_stop"), [{ name: "kiln", answer: "wrong-idea" }]);
  await done(page, errors);
  const later = await going("later");
  assert.match(await text(later.page, "#held"), /carries on when you ask/);
  assert.equal(await later.page.locator("#held .answers").count(), 0);
  await later.page.click("#carry-on");
  assert.equal((await calls(later.page, "carry_on")).length, 1);
  await done(later.page, later.errors);
});

test("a usage limit says when it carries on by itself, with no button", { skip }, async () => {
  const { page, errors } = await going("limit");
  assert.match(await text(page, "#held"), /usage limit.*4:00 PM/);
  assert.equal(await page.locator("#held button").count(), 0);
  assert.equal(await page.locator("#stop-run").count(), 1, "the run can still be stopped");
  await done(page, errors);
});

test("a run ready to judge has a green banner and Judge it opens the judging page", { skip }, async () => {
  const { page, errors } = await going("finished");
  assert.match(await page.getAttribute("#ended", "class"), /banner good/);
  assert.equal(await page.evaluate(() => document.getElementById("finished").open), true, "the fold is open");
  await page.click("#finished > summary");
  await changed(page);
  assert.equal(await page.evaluate(() => document.getElementById("finished").open), false, "a fold the person closed stays closed after a reload");
  await page.click("#finished > summary");
  assert.equal(await page.locator("#stop-run").count(), 0);
  assert.equal(await page.locator("#now").count(), 0);
  assert.equal(await page.locator("#ended button").count(), 1);
  await page.click("#judge-it");
  await page.locator("#judge-screen").waitFor();
  assert.deepEqual((await calls(page, "judge")).map((c) => c.run), [15]);
  await done(page, errors);
});

test("a run that did not work out shows the cross, its line and what was not reached", { skip }, async () => {
  const { page, errors } = await going("broke");
  assert.match(await page.getAttribute("#ended", "class"), /banner bad/);
  assert.match(await text(page, "#broke"), /Checks.*2 tests still failed\./);
  assert.equal(await page.locator("#broke .mark.broke").count(), 1);
  assert.equal(await page.locator("#broke #screen-checks").count(), 1);
  assert.match(await text(page, "#not-reached"), /Finalize.*not reached/);
  assert.equal(await page.locator("#not-reached button").count(), 0);
  await page.click("#see-why");
  await page.locator("#log-screen").waitFor();
  await done(page, errors);
});

test("a quiet ending has no warning color and no button", { skip }, async () => {
  const { page, errors } = await going("quiet");
  assert.match(await page.getAttribute("#ended", "class"), /\bquiet\b/);
  assert.doesNotMatch(await page.getAttribute("#ended", "class"), /bad|good/);
  assert.equal(await page.locator("#ended button").count(), 0);
  assert.equal(await page.locator("#stop-run").count(), 0);
  await done(page, errors);
});

test("Show screen opens in a dialog, read only, closes three ways, and survives a reload", { skip }, async () => {
  const { page, errors } = await going("building");
  assert.equal(await page.locator("#screen-checks").count(), 0, "a step that has not started has no button");
  await page.click("#screen-build");
  await page.locator("#dialog[open].wide").waitFor();
  assert.equal(await page.locator("#viewer").count(), 0, "no card on the page");
  await page.waitForFunction(() => document.querySelector("#dialog .term")?.textContent.replace(/\s/g, " ").includes("hello from the agent"));
  assert.match(await text(page, "#dialog-title"), /The agent’s screen: Build/);
  const before = await page.evaluate(() => window.world.calls.filter(([c]) => c !== "screen").length);
  await page.click("#dialog .term");
  await page.keyboard.type("rm -rf");
  await changed(page);
  assert.equal(await page.locator("#dialog .term").count(), 1, "the screen stays across a reload");
  assert.match(await page.evaluate(() => document.querySelector("#dialog .term").textContent.replace(/\s/g, " ")), /hello from the agent/);
  await page.focus("#dialog .term");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => !!document.activeElement.closest(".term")), false, "Tab leaves it");
  const sent = await page.evaluate((n) => window.world.calls.filter(([c]) => c !== "screen").slice(n).map(([c]) => c), before);
  assert.deepEqual(sent.filter((c) => !["state", "overview", "run_view"].includes(c)), []);

  await page.click("#dialog-close");
  await page.locator("#dialog[open]").waitFor({ state: "detached" });
  await page.waitForFunction(() => !document.querySelector(".term"));
  await page.click("#finished > summary");
  await page.click("#screen-plan");
  await page.waitForFunction(() => document.querySelector("#dialog .term")?.getAttribute("aria-label").includes("Plan"));
  await page.keyboard.press("Escape");
  await page.locator("#dialog[open]").waitFor({ state: "detached" });
  await page.click("#screen-build");
  await page.locator("#dialog[open].wide").waitFor();
  await page.waitForFunction(() => document.getElementById("dialog").getAnimations().every((a) => a.playState !== "running"));
  await page.mouse.click(3, 3);
  await page.locator("#dialog[open]").waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => window.world.calls.filter(([c]) => c === "answer_stop").length), 0, "closing it sends nothing to the run");
  await done(page, errors);
});

test("Stop asks, and closing the question means Not now", { skip }, async () => {
  const { page, errors } = await going("building");
  await page.click("#stop-run");
  assert.equal(await page.textContent("#dialog #answer-not-now"), "Not now (also if you close this)");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => window.world.calls.some(([c]) => c === "answer_stop"));
  assert.deepEqual(await calls(page, "answer_stop"), [{ name: "kiln", answer: "not-now" }]);
  await done(page, errors);
});

test("the Overview row shows the summary line and bar, and a run going is re-read every 5 seconds", { skip }, async () => {
  const { page, errors } = await open({ moment: "building" });
  await page.evaluate(() => Object.assign(window.world.overview.projects[0], { state: "Running", run: 15, step: "Build", summaryLine: "Step 6 of 8 · Build, phase 3 of 4", bar: 0.6875 }));
  await changed(page);
  assert.match(await text(page, "#row-kiln"), /Run 15 · Step 6 of 8 · Build, phase 3 of 4/);
  assert.equal(await page.getAttribute("#bar-kiln", "aria-valuenow"), "69");
  await page.evaluate(() => Object.assign(window.world.overview.projects[0], { summaryLine: null }));
  await changed(page);
  assert.equal(await page.locator("#bar-kiln").count(), 0, "a row without one is unchanged");
  await page.evaluate(() => Object.assign(window.world.overview.projects[0], { summaryLine: "Step 7 of 8 · Checks", bar: 0.75 }));
  await changed(page);

  const count = (command) => page.evaluate((c) => window.world.calls.filter(([name]) => name === c).length, command);
  const first = await count("overview");
  await page.waitForFunction((n) => window.world.calls.filter(([c]) => c === "overview").length > n, first, { timeout: 8000 });
  await page.click("#watch-kiln");
  await page.locator("#run-screen #used").waitFor();
  const seen = await count("run_view");
  await page.waitForFunction((n) => window.world.calls.filter(([c]) => c === "run_view").length > n, seen, { timeout: 8000 });
  await page.click("#nav-steps");
  await page.waitForTimeout(300);
  const after = await count("overview");
  await page.waitForTimeout(5600);
  assert.equal(await count("overview"), after, "it stops when the page is left");
  await done(page, errors);
});

test("the judging page reads account, files, then Check this, and Approve stays in view", { skip }, async () => {
  const { page, errors } = await judging();
  const text = await page.evaluate(() => document.getElementById("reading").textContent);
  const order = ["Name the failed file", "changed since it was built", "DIFFERENT words", "WHERE words", "Goal: Clearer errors", "Changed files, by area", "Names the file in each message.", "Check this", "DROPPED line", "WARNING left", "UNSURE line", "Q overruled", "AGAINST it", "Q notChallenged", "Q marked", "Q choice", "Q routine", "NOTE list", "Was that you?", "OUTSIDE file.txt", "STILL changelog", "FOOTER 12 min"];
  const at = order.map((words) => text.indexOf(words));
  assert.ok(at.every((n, i) => n >= 0 && (i === 0 || n > at[i - 1])), JSON.stringify(at));
  assert.equal(await page.isVisible("text=Q routine"), false, "routine choices are folded");
  assert.equal(await page.locator("#rail #approve").count(), 1);

  await page.click("#file-14-0 > summary");
  await page.getByText("new line").waitFor();
  await changed(page);
  await page.getByText("new line").waitFor();
  assert.equal(await page.locator("#main img, #main b").count(), 0, "agents' and files' words are text");
  for (const to of [0, 100000]) {
    await page.evaluate((top) => (document.getElementById("main").scrollTop = top), to);
    for (const id of ["#approve", "#reject"]) {
      const box = await page.locator(id).boundingBox();
      assert.ok(box.y > 0 && box.y + box.height <= 700, `${id} in view at ${to}: ${box.y}`);
    }
  }
  await done(page, errors);
});

const NO_DOUBTS = { flag: null, choices: [], warnings: [], dropped: [], unsure: [] };
const COPY = { path: "C:/copies/kiln-run-14", head: "abc", setupCommand: "npm ci", includes: [], started: "", secs: 72 };

test("no doubts: the account and goal, Nothing in the rail, no Check this card", { skip }, async () => {
  const { page, errors } = await judging({ judgeMore: NO_DOUBTS });
  const reading = await text(page, "#reading");
  for (const words of ["What is different", "DIFFERENT words", "Where to look", "WHERE words", "Goal: Clearer errors"]) assert.ok(reading.includes(words), words);
  assert.match(await text(page, "#rail-flag"), /Nothing/);
  assert.equal(await page.locator("#check-this").count(), 0);
  assert.equal(await page.locator("#to-check-this").count(), 0);
  await done(page, errors);
});

test("choices and warnings: the flag lands on Check this and its heading has focus", { skip }, async () => {
  const { page, errors } = await judging();
  assert.match(await text(page, "#to-check-this"), /4 choices to check, 1 warning/);
  await page.click("#to-check-this");
  await page.waitForFunction(() => document.activeElement?.id === "check-this-title");
  const box = await page.locator("#check-this-title").boundingBox();
  assert.ok(box.y >= 0 && box.y < 700, `in view: ${box.y}`);
  assert.equal(await page.isVisible("text=Q routine"), false, "routine choices stay folded");
  await done(page, errors);
});

test("no plain account shows the agent's summary and says so", { skip }, async () => {
  const { page, errors } = await judging({ judgeMore: { account: { different: "", whereToLook: "", missing: true }, summary: "Errors now name the <b>file</b>." } });
  assert.match(await text(page, "#account-missing"), /wrote no plain account/);
  assert.ok((await text(page, "#what")).includes("Errors now name the <b>file</b>."));
  assert.equal(await page.locator("#different, #where").count(), 0);
  assert.equal(await page.locator("#main b").count(), 0);
  await done(page, errors);
});

test("no file groups: XSI's split says so, and Other files is drawn like a group", { skip }, async () => {
  const path = "src/<img src=x>.js";
  const { page, errors } = await judging({ judgeMore: { groupsBy: "xsi", groups: [{ name: "Code", line: "", files: [path] }] } });
  assert.match(await text(page, "#groups-by-xsi"), /did not group its files/);
  assert.match(await text(page, "#groups"), /Code/);
  await page.evaluate((p) => { window.world.judgeMore = { groupsBy: "run", groups: [{ name: "Errors", line: "L", files: [p] }, { name: "Other files", line: "Not placed.", files: ["README.md"] }] }; }, path);
  await changed(page);
  await page.waitForFunction(() => document.getElementById("groups-by-xsi") === null);
  assert.match(await text(page, "#groups"), /Other files/);
  await done(page, errors);
});

const PICTURE = (outside) => `<!doctype html><html><head><style>h1 { color: rgb(1, 2, 3); }</style></head><body><h1 id="told">The idea, told</h1><svg viewBox="0 0 9 9"><circle r="4"/></svg>
<script>document.getElementById("told").textContent = "SCRIPT RAN";</script><img src="x" onerror="document.getElementById('told').textContent = 'HANDLER RAN'"><img src="${outside}/a.png"><style>body { background: url(${outside}/b.png); }</style></body></html>`;

test("the infographic opens over the whole window, locked, and closes with Close or Esc", { skip }, async () => {
  const reached = [];
  const outside = http.createServer((req, res) => {
    reached.push(req.url);
    res.end();
  });
  await new Promise((up) => outside.listen(0, "127.0.0.1", up));
  const { page, errors } = await judging({ judgeMore: { infographic: true }, picture: PICTURE(`http://127.0.0.1:${outside.address().port}`) });
  const [idea, button] = await Promise.all([page.locator("#idea").boundingBox(), page.locator("#see-infographic").boundingBox()]);
  assert.ok(button.y >= idea.y + idea.height, "the button is under the idea");
  assert.equal((await calls(page, "infographic")).length, 0, "read only when it is opened");

  await page.click("#see-infographic");
  const told = page.frameLocator("#infographic iframe").locator("#told");
  await told.waitFor();
  assert.equal(await told.textContent(), "The idea, told", "nothing in it runs");
  assert.equal(await told.evaluate((e) => getComputedStyle(e).color), "rgb(1, 2, 3)", "its own styles count");
  assert.deepEqual(await calls(page, "infographic"), [{ name: "kiln", run: 14 }]);
  const box = await page.locator("#dialog").boundingBox();
  assert.deepEqual([box.x, box.y, box.width, box.height], [0, 0, 1280, 700]);
  const frame = await page.locator("#infographic iframe").boundingBox();
  assert.ok(frame.width >= 1270 && frame.height >= 600, JSON.stringify(frame));

  // Reading the run again leaves it up.
  await changed(page);
  await told.waitFor();
  await page.click("#dialog-close");
  await page.waitForFunction(() => !document.getElementById("dialog").open && document.activeElement?.id === "see-infographic");

  // Esc closes it, also once the picture itself was clicked.
  for (const inside of [false, true]) {
    await page.click("#see-infographic");
    await told.waitFor();
    if (inside) await told.click();
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.getElementById("dialog").open);
  }
  // The next question is its usual size again.
  await page.click("#reject");
  await page.locator("#reject-cancel").waitFor();
  assert.ok((await page.locator("#dialog").boundingBox()).width < 600);
  await page.click("#reject-cancel");
  outside.close();
  assert.deepEqual(reached, [], "nothing is loaded from outside");
  await done(page, errors);
});

test("no infographic means no button, and one that cannot be read says so", { skip }, async () => {
  const none = await judging();
  assert.equal(await none.page.locator("#see-infographic").count(), 0);
  await done(none.page, none.errors);

  const { page, errors } = await judging({ judgeMore: { infographic: true }, pictureFails: "The infographic of run 14 could not be read." });
  await page.click("#see-infographic");
  await page.locator("#alerts p").waitFor();
  assert.match(await page.textContent("#alerts"), /could not be read/);
  assert.equal(await page.evaluate(() => document.getElementById("dialog").open), false);
  assert.deepEqual(errors, []);
  await page.close();
});

test("a file's diff is read only when its fold is first opened", { skip }, async () => {
  const { page, errors } = await judging();
  assert.deepEqual(await calls(page, "file_diff"), []);
  await page.click("#file-14-0 > summary");
  await page.getByText("new line").waitFor();
  await page.click("#file-14-0 > summary");
  await page.click("#file-14-0 > summary");
  await changed(page);
  await page.getByText("new line").waitFor();
  assert.equal((await calls(page, "file_diff")).length, 1);
  await done(page, errors);
});

test("the rail stays in view at 1280 and sits above the reading at 700", { skip }, async () => {
  const { page, errors } = await judging({ judgeMore: { notes: Array.from({ length: 40 }, (_, i) => `NOTE ${i}`) } });
  await page.evaluate(() => (document.getElementById("main").scrollTop = 100000));
  assert.ok(await page.evaluate(() => document.getElementById("main").scrollTop > 0), "the reading scrolled");
  const rail = await page.locator("#rail").boundingBox();
  assert.ok(rail.y >= 0 && rail.y + rail.height <= 700, `rail in view: ${rail.y}`);
  await page.setViewportSize({ width: 700, height: 700 });
  await page.evaluate(() => (document.getElementById("main").scrollTop = 0));
  const [narrow, reading] = [await page.locator("#rail").boundingBox(), await page.locator("#reading").boundingBox()];
  assert.ok(narrow.y + narrow.height <= reading.y + 1, `${narrow.y} above ${reading.y}`);
  await done(page, errors);
});

test("Try it makes the copy, and its path, Copy path, Open folder and Remove copy work", { skip }, async () => {
  const { page, errors } = await judging();
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: { writeText: async (t) => (window.copied = t) }, configurable: true }));
  await page.click("#try-it");
  await page.locator("#try-path").waitFor();
  assert.deepEqual(await calls(page, "try_run"), [{ name: "kiln", run: 14 }]);
  assert.equal(await text(page, "#try-path"), "C:/copies/kiln-run-14");
  assert.match(await text(page, "#never-kept"), /never kept/);
  await page.click("#copy-path");
  await page.getByText("Copied", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.copied), "C:/copies/kiln-run-14");
  await page.click("#open-folder");
  await page.waitForFunction(() => window.world.calls.some(([c]) => c === "open_try"));
  await page.click("#remove-copy");
  await page.locator("#try-it").waitFor();
  assert.equal((await calls(page, "remove_try")).length, 1);
  await done(page, errors);
});

test("a copy being set up shows the time passed and Cancel; the other states say what happened", { skip }, async () => {
  const { page, errors } = await judging({ judgeMore: { tryCopy: { ...COPY, state: "settingUp" } } });
  assert.equal(await text(page, "#try-time"), "1 min 12 s");
  await page.waitForFunction(() => document.getElementById("try-time").textContent !== "1 min 12 s", null, { timeout: 4000 });
  await page.click("#cancel-try");
  await page.locator("#try-it").waitFor();
  assert.equal((await calls(page, "cancel_try")).length, 1);
  const show = async (state) => {
    await page.evaluate(([c, s]) => { window.world.judgeMore = { tryCopy: { ...c, state: s } }; }, [COPY, state]);
    await changed(page);
  };
  await show("setupFailed");
  await page.locator("#setup-command").waitFor();
  assert.equal(await text(page, "#setup-command"), "npm ci");
  assert.equal(await page.locator("#copy-path").count(), 1);
  await show("cannotRemove");
  await page.locator("#cannot-remove").waitFor();
  assert.equal(await text(page, "#remove-copy"), "Try again");
  await done(page, errors);
});

test("a run stacked on earlier runs says so, and more runs waiting link to the next", { skip }, async () => {
  const words = "Built on runs 12 and 13, which also wait. Try it includes them.";
  const { page, errors } = await judging({ judgeMore: { builtOn: { runs: [12, 13], words }, waitingCount: 2, nextRun: 15 } });
  assert.equal(await text(page, "#built-on"), words);
  assert.equal(await text(page, "#more-wait"), "2 more runs wait");
  await page.evaluate(() => { window.world.judgeMore.waitingCount = 1; });
  await changed(page);
  await page.waitForFunction(() => document.getElementById("more-wait")?.textContent === "1 more run waits");
  await page.click("#more-wait");
  await page.waitForFunction(() => document.getElementById("page-title").textContent === "Run 15 of kiln");
  await done(page, errors);
});

test("after Reject the tab moves to the next run that waits, or shows nothing waits", { skip }, async () => {
  const { page, errors } = await judging({ rejectEnds: true, judgeMore: { waitingCount: 1, nextRun: 15 } });
  await page.click("#reject");
  await page.click("#reject-not-now");
  await page.waitForFunction(() => document.getElementById("page-title").textContent === "Run 15 of kiln");
  await done(page, errors);
  const none = await judging({ rejectEnds: true });
  await none.page.click("#reject");
  await none.page.click("#reject-not-now");
  await none.page.waitForFunction(() => document.getElementById("status")?.textContent === "Rejected.");
  assert.equal(await none.page.locator("#approve").count(), 0);
  assert.equal(await none.page.locator("#back-to-project").count(), 1);
  assert.match(await text(none.page, "#rail-decide"), /Decided/);
  await done(none.page, none.errors);
});

test("an approved run shows the green banner, Decided and the copy-removed line", { skip }, async () => {
  const { page, errors } = await judging({ judgeMore: { tryCopy: { ...COPY, state: "ready" } } });
  await page.click("#approve");
  await page.waitForFunction(() => document.getElementById("approve-go")?.disabled === false);
  await page.click("#approve-go");
  await page.getByText("Approved on the branch XSI-approved").waitFor();
  await page.click("#approve-close");
  await page.locator("#approved-banner").waitFor();
  assert.match(await text(page, "#approved-banner"), /XSI-approved/);
  assert.equal(await text(page, "#reject"), "Reject after all");
  assert.match(await text(page, "#rail-decide"), /Decided/);
  assert.match(await text(page, "#copy-removed"), /removed/);
  assert.equal(await page.locator("#approve, #try-it").count(), 0);
  await page.click("#show-approved");
  await page.getByText("Approved on the branch XSI-approved").waitFor();
  await done(page, errors);
});

test("two runs are approved with another version typed, which a reload keeps", { skip }, async () => {
  const { page, errors } = await judging();
  await page.click("#approve");
  await page.getByText("Suggested version: 2.1.0 (minor). A new message.").waitFor();
  await page.getByText("This breaks something that worked before.").waitFor();
  await page.check("#also-12");
  await page.waitForFunction(() => window.world.calls.filter(([c]) => c === "suggest_release").length === 2);
  await page.fill("#approve-version", "3.0.0");
  await changed(page);
  assert.equal(await page.inputValue("#approve-version"), "3.0.0");
  assert.equal(await page.isChecked("#also-12"), true);
  await page.click("#approve-go");
  await page.getByText("Approved on the branch XSI-approved, version 3.0.0.").waitFor();
  await page.getByText("package.json: version").waitFor();
  assert.deepEqual(await calls(page, "approve_runs"), [{ name: "kiln", runs: [12, 14], branch: "XSI-approved", version: "3.0.0", release: { token: 2 } }]);
  assert.equal(await page.locator("#pull-request").count(), 0);
  await page.click("#push");
  await page.getByText("Everything up-to-date").waitFor();
  await page.click("#approve-close");
  await page.getByText("Approved.", { exact: true }).waitFor();
  assert.equal(await page.locator("#approve").count(), 0);
  await done(page, errors);
});

test("a run judged since it was ticked is left out of the approval", { skip }, async () => {
  const { page, errors } = await judging();
  await page.click("#approve");
  await page.check("#also-12");
  await page.waitForFunction(() => window.world.calls.some(([c, a]) => c === "suggest_release" && a.runs.length === 2));
  await page.click("#approve-close");
  // Run 12 is rejected: it has no box any more.
  await page.evaluate(() => { window.world.otherRuns = []; });
  await changed(page);
  await page.click("#approve");
  await page.locator("#approve-go").waitFor();
  assert.equal(await page.locator("#also-12").count(), 0);
  await page.waitForFunction(() => !document.querySelector("#approve-go")?.disabled);
  await page.click("#approve-go");
  await page.waitForFunction(() => window.world.calls.some(([c]) => c === "approve_runs"));
  assert.deepEqual((await calls(page, "approve_runs"))[0].runs, [14]);
  await done(page, errors);
});

test("a run that needs an approved one gets a box for it", { skip }, async () => {
  const { page, errors } = await judging();
  await page.evaluate(() => { Object.assign(window.world, { needsRun: 11, otherRuns: [{ run: 11, idea: "Base idea", approved: true }, { run: 10, idea: "Not needed", approved: true }] }); });
  await changed(page);
  await page.click("#approve");
  await page.getByText("Run 14 needs run 11: tick it too.").waitFor();
  await page.getByText("Include run 11 again (approved already, not in main yet): Base idea").waitFor();
  assert.equal(await page.locator("#also-10").count(), 0);
  assert.equal(await page.isDisabled("#approve-go"), true);
  await page.check("#also-11");
  await page.waitForFunction(() => !document.querySelector("#approve-go")?.disabled);
  assert.equal(await page.isChecked("#also-11"), true);
  await page.click("#approve-go");
  await page.waitForFunction(() => window.world.calls.some(([c]) => c === "approve_runs"));
  assert.deepEqual((await calls(page, "approve_runs"))[0].runs, [11, 14]);
  await done(page, errors);
});

test("Reject names the newer runs and says that skipping means never again", { skip }, async () => {
  const { page, errors } = await judging();
  await page.click("#reject");
  await page.getByText("Runs 15, 16 are newer and touch the same files.").waitFor();
  assert.match(await page.textContent("#reject-skipped"), /never tried again/);
  await page.keyboard.press("Escape");
  assert.deepEqual(await calls(page, "reject_run"), []);
  await page.click("#reject");
  await page.click("#reject-badly-built");
  await page.waitForFunction(() => window.world.calls.some(([c]) => c === "reject_run"));
  assert.deepEqual(await calls(page, "reject_run"), [{ name: "kiln", run: 14, reason: "badly-built" }]);
  await done(page, errors);
});

test("a run whose changes cannot be read is rejected from its page all the same", { skip }, async () => {
  const { page, errors } = await judging({ changesFail: "This run's commits are no longer in the repository." });
  await page.getByText("commits are no longer in the repository").waitFor();
  await page.click("#reject");
  await page.click("#reject-not-now");
  await page.waitForFunction(() => window.world.calls.some(([c]) => c === "reject_run"));
  assert.deepEqual(await calls(page, "reject_run"), [{ name: "kiln", run: 14, reason: "not-now" }]);
  await done(page, errors);
});

test("an approved run is found again from its project, and rejected there", { skip }, async () => {
  const { page, errors } = await open({ judged: true });
  await page.evaluate(() => { window.world.overview.projects[0].approved = [14]; });
  await changed(page);
  await page.click("#open-kiln");
  assert.equal(await page.textContent("#nav-judge-14"), "Approved run 14");
  await page.click("#nav-judge-14");
  await page.click("#reject");
  await page.click("#reject-not-now");
  await page.waitForFunction(() => window.world.calls.some(([c]) => c === "reject_run"));
  await done(page, errors);
});

test("a run approved, rejected and put back is approved again without a restart", { skip }, async () => {
  const { page, errors } = await judging();
  const approve = async () => {
    await page.click("#approve");
    await page.waitForFunction(() => document.getElementById("approve-go")?.disabled === false);
    await page.click("#approve-go");
    await page.getByText("Approved on the branch XSI-approved").waitFor();
    await page.click("#approve-close");
  };
  await approve();
  await page.click("#reject");
  await page.click("#reject-not-now");
  await page.waitForFunction(() => window.world.calls.some(([c]) => c === "reject_run"));
  // Put back, and on the branch again after the next rebuild.
  await page.evaluate(() => { window.world.judged = false; });
  await changed(page);
  await approve();
  assert.equal((await calls(page, "approve_runs")).length, 2);
  await done(page, errors);
});

test("an error while a question is open is shown in it and can be closed there", { skip }, async () => {
  const { page, errors } = await judging({ approveFails: "The disk is full." });
  await page.click("#approve");
  await page.waitForFunction(() => document.getElementById("approve-go")?.disabled === false);
  await page.click("#approve-go");
  await page.locator("#dialog #alerts p", { hasText: "The disk is full." }).waitFor();
  await page.click("#alerts button");
  assert.equal(await page.locator("#alerts p").count(), 0);
  // Left open, it stays readable when the question is closed.
  await page.click("#approve-go");
  await page.locator("#dialog #alerts p").waitFor();
  await page.keyboard.press("Escape");
  await page.locator("body > #alerts p").waitFor();
  await page.click("#alerts button");
  await done(page, errors);
});

test("a very long error can still be closed with the mouse", { skip }, async () => {
  const { page, errors } = await judging({ approveFails: Array.from({ length: 80 }, (_, i) => `line ${i} of the hook`).join("\n") });
  await page.click("#approve");
  await page.waitForFunction(() => document.getElementById("approve-go")?.disabled === false);
  await page.click("#approve-go");
  await page.locator("#dialog #alerts p").waitFor();
  const box = await page.locator("#alerts").boundingBox();
  assert.ok(box.y >= 0, `the top is in view: ${box.y}`);
  await page.click("#alerts button");
  await done(page, errors);
});

test("an error with a long path keeps its Close button inside the box", { skip }, async () => {
  const { page, errors } = await judging({ approveFails: `C:\\Users\\${"longname".repeat(12)}\\project.json could not be read` });
  await page.click("#approve");
  await page.waitForFunction(() => document.getElementById("approve-go")?.disabled === false);
  await page.click("#approve-go");
  await page.locator("#dialog #alerts p").waitFor();
  const box = await page.locator("#alerts").boundingBox();
  const close = await page.locator("#alerts button").boundingBox();
  assert.ok(close.x + close.width <= box.x + box.width, `${close.x + close.width} is inside ${box.x + box.width}`);
  await page.click("#alerts button");
  await done(page, errors);
});

test("many changes in the person's own folder are folded, with their number", { skip }, async () => {
  const { page, errors } = await open();
  await page.evaluate(() => {
    window.world.overview.needs.push({ kind: "judge", project: "kiln", run: 14, words: "Run 14 is ready" });
    window.world.outside = Array.from({ length: 30 }, (_, i) => `During the build step: file${i}.txt changed. Was that you?`);
  });
  await changed(page);
  await page.click("#need-judge-kiln-14");
  await page.getByText("Show all 30 changes").waitFor();
  assert.equal(await page.getByText("file29.txt").isVisible(), false);
  await page.getByText("Show all 30 changes").click();
  assert.equal(await page.getByText("file29.txt").isVisible(), true);
  await done(page, errors);
});

test("an approved run can still be rejected, until it is in main", { skip }, async () => {
  const { page, errors } = await judging();
  await page.evaluate(() => { window.world.judged = true; });
  await changed(page);
  await page.getByText("Approved.", { exact: true }).waitFor();
  assert.equal(await page.locator("#approve").count(), 0);
  await page.click("#reject");
  await page.getByText("The branch it was approved onto stays as it is.").waitFor();
  await page.click("#reject-not-now");
  await page.waitForFunction(() => window.world.calls.some(([c]) => c === "reject_run"));
  assert.deepEqual(await calls(page, "reject_run"), [{ name: "kiln", run: 14, reason: "not-now" }]);
  await page.evaluate(() => { window.world.inMain = true; });
  await changed(page);
  await page.waitForFunction(() => !document.getElementById("reject"));
  await done(page, errors);
});

test("kept runs, the log and leftovers are read and deleted only on a yes", { skip }, async () => {
  const { page, errors } = await open();
  await page.click("#open-kiln");
  await page.click("#nav-kept");
  await page.getByText("Run 9 · Set aside · 9.0 MB").waitFor();
  await page.click("#copy-9");
  await page.getByText("Copied to C:/code/kiln/specs/run-9").waitFor();
  await page.check("#kept-9");
  await page.check("#kept-8");
  await changed(page);
  await page.click("#delete-ticked");
  await page.getByText("Run 8: Idea 8 (8.0 MB)").waitFor();
  await page.getByText("so do the run’s commits, under refs/xsi/").waitFor();
  await page.click("#confirm-no");
  assert.deepEqual(await calls(page, "delete_kept"), []);
  await page.click("#delete-ticked");
  await page.click("#confirm-yes");
  await page.getByText("Nothing is kept.").waitFor();
  assert.deepEqual(await calls(page, "delete_kept"), [{ name: "kiln", runs: [9, 8] }]);

  await page.click("#nav-log");
  await page.getByText("usually takes 40 to 60 minutes").waitFor();
  await page.click("#entry-13 > summary");
  await page.getByText("1.2M tokens").first().waitFor();
  await page.click("#save-log");
  await page.getByText("Saved to C:/logs/kiln.md").waitFor();
  await page.click("#delete-entry-13");
  await page.getByText("The idea may be tried again.").waitFor();
  await page.click("#confirm-yes");
  await page.locator("#delete-entry-13").waitFor({ state: "detached" });
  await page.click("#delete-leftover-0");
  assert.deepEqual(await calls(page, "delete_leftover"), []);
  await page.click("#confirm-yes");
  await page.locator("#delete-leftover-0").waitFor({ state: "detached" });
  await done(page, errors);
});

test("settings, quitting, and removing a project with No first", { skip }, async () => {
  const { page, errors } = await open();
  await page.click("#app-settings");
  await page.locator("#runs-at-once").waitFor();
  assert.equal(await page.isDisabled("#move-copies"), true);
  await page.selectOption("#runs-at-once", "2");
  assert.deepEqual(await calls(page, "save_app_settings"), [{ patch: { runsAtOnce: 2 } }]);
  await page.click("#settings-close");

  await emit(page, "xsi-ask-quit", null);
  await page.getByText("A run is going.").waitFor();
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => window.world.calls.some(([c]) => c === "quit"));
  assert.deepEqual(await calls(page, "quit"), [{ how: "cancel" }]);
  // No run, but an approval or a repair is at work.
  await emit(page, "xsi-ask-quit", { run: false });
  await page.getByText("XSI is still working on something you asked for.").waitFor();
  await page.click("#quit-when-done");
  await page.waitForFunction(() => window.world.calls.filter(([c]) => c === "quit").length === 2);
  assert.deepEqual((await calls(page, "quit"))[1], { how: "when-done" });

  await page.click("#open-kiln");
  await page.getByText("brings no changelog entries").waitFor();
  await page.click("#nav-settings");
  await page.click("#rebuild-copy");
  await page.getByText("The copy was rebuilt.").waitFor();
  await page.click("#remove-project");
  await page.getByText("Runs waiting for you leave XSI for good, also when you add the project again: Run 14: Name the failed file.").waitFor();
  await page.click("#confirm-yes");
  await page.getByText("The commits of its waiting runs are kept under refs/xsi/kiln/runs/14/removed.").waitFor();
  await page.getByText("Also delete its saved specs and log (3.0 MB)?").waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.id), "confirm-no");
  await page.keyboard.press("Enter");
  await page.locator("#add-screen").waitFor();
  assert.deepEqual(await calls(page, "delete_project_data"), []);
  await done(page, errors);
});

test("the update line says what to press, and Update asks after the run or now while one goes", { skip }, async () => {
  const line = "XSI is on 3.5.0 and the skills on 3.4.4. Press Update to bring them level; no runs start until then.";
  const { page, errors } = await open({ update: { kind: "mismatch", line, updating: false, problem: null }, runGoing: true });
  await page.getByText(line).waitFor();
  // On every page, not only the overview.
  await page.click("#open-kiln");
  await page.locator("#update-line").getByText(line).waitFor();
  await page.click("#update-press");
  await page.locator("#dialog[open] #update-after").waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.id), "update-cancel");
  await page.keyboard.press("Escape");
  assert.deepEqual(await calls(page, "start_update"), [{ how: null }]);
  await page.click("#update-press");
  await page.click("#update-after");
  await page.waitForFunction(() => window.world.calls.filter(([c]) => c === "start_update").length === 3);
  assert.deepEqual((await calls(page, "start_update"))[2], { how: "after" });
  await changed(page);
  await page.getByText("Updating. XSI quits and starts again by itself.").waitFor();
  assert.equal(await page.locator("#update-press").count(), 0);
  await done(page, errors);
});

test("with no run going Update starts at once, and with nothing to update there is no line", { skip }, async () => {
  const line = "Plan2Code 3.6.0 is out (XSI is on 3.5.0). Press Update to update all of Plan2Code; runs go on with this version until then.";
  const { page, errors } = await open({ update: { kind: "release", line, updating: false, problem: null } });
  await page.click("#update-press");
  await page.waitForFunction(() => window.world.calls.some(([c]) => c === "start_update"));
  assert.equal(await page.locator("#dialog[open]").count(), 0);
  await changed(page);
  await page.getByText("Updating. XSI quits and starts again by itself.").waitFor();
  await page.evaluate(() => (window.world.update = { kind: null, line: null, updating: false, problem: null }));
  await changed(page);
  await page.locator("#update-line").waitFor({ state: "detached" });
  await done(page, errors);
});

test("the keyboard alone goes from what needs you to the judgment", { skip }, async () => {
  const needs = [{ kind: "judge", project: "kiln", run: 14, words: "Run 14 is ready." }];
  const { page, errors } = await open({ overview: { pause: null, needs, projects: [] } });
  const tabTo = async (id) => {
    for (let i = 0; i < 60; i += 1) {
      if ((await page.evaluate(() => document.activeElement?.id)) === id) return;
      await page.keyboard.press("Tab");
    }
    assert.fail(`Tab never reached #${id}`);
  };
  await tabTo("need-judge-kiln-14");
  await page.keyboard.press("Enter");
  await page.locator("#what").waitFor();
  await tabTo("approve");
  await page.keyboard.press("Enter");
  await page.locator("#dialog[open] #approve-go:enabled").waitFor();
  await page.keyboard.press("Escape");
  await tabTo("nav-overview");
  await page.keyboard.press("Enter");
  await page.locator("#overview-screen").waitFor();
  await done(page, errors);
});

for (const mode of ["light", "dark"]) {
  test(`the overview and the judging page are readable in ${mode} and fit at 960`, { skip }, async () => {
    const accent = ["#17597f", "#e0f0f8", "#ffffff", "#9cc6dc"];
    const needs = [{ kind: "judge", project: "kiln", run: 14, words: "Run 14 is ready." }];
    const overview = { pause: null, needs, projects: [] };
    const { page, errors } = await open({ theme: { mode, accent: { light: accent, dark: accent }, values: null }, overview });
    await page.locator(`html[data-theme="${mode}"]`).waitFor();
    await page.setViewportSize({ width: 960, height: 700 });
    const check = async () => {
      const seen = await page.evaluate(() => {
        const canvas = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true });
        const light = (color) => {
          canvas.fillStyle = color;
          canvas.fillRect(0, 0, 1, 1);
          const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data].map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const card = document.querySelector("#main .card");
        const [a, b] = [light(getComputedStyle(card.querySelector("h2")).color), light(getComputedStyle(card).backgroundColor)];
        const main = document.getElementById("main");
        return { ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), over: main.scrollWidth - main.clientWidth };
      });
      assert.ok(seen.ratio >= 4.5 && seen.over === 0, JSON.stringify(seen));
    };
    await check();
    await page.click("#need-judge-kiln-14");
    await page.locator("#what").waitFor();
    await check();
    await done(page, errors);
  });
}

test("the one dialog closes on a click outside only when asked, and Esc closes both", { skip }, async () => {
  const { page, errors } = await open();
  const ask = (options) =>
    page.evaluate(async (opts) => {
      const { app } = await import("/app.js");
      window.dismissed ??= 0;
      app.ask(
        () => [document.createTextNode("A question")],
        () => void (window.dismissed += 1),
        opts,
      );
    }, options);
  const clickOutside = async () => {
    const box = await page.locator("#dialog").boundingBox();
    await page.mouse.click(box.x - 10, box.y - 10);
  };
  const inside = async () => {
    const box = await page.locator("#dialog").boundingBox();
    await page.mouse.click(box.x + 4, box.y + 4);
  };

  await ask({ closeOutside: true, wide: true });
  await page.locator("#dialog[open].wide").waitFor();
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running"));
  await inside();
  assert.equal(await page.locator("#dialog[open]").count(), 1, "a click on its own padding keeps it open");
  await clickOutside();
  await page.waitForFunction(() => window.dismissed === 1);
  assert.equal(await page.evaluate(() => window.dismissed), 1, "dismiss ran once");
  assert.equal(await page.evaluate(() => document.getElementById("dialog").classList.contains("wide")), false, "wide went with it");

  await ask({});
  await page.locator("#dialog[open]").waitFor();
  assert.equal(await page.evaluate(() => document.getElementById("dialog").classList.contains("wide")), false);
  await clickOutside();
  assert.equal(await page.locator("#dialog[open]").count(), 1, "without closeOutside the click does nothing");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => window.dismissed === 2);

  await ask({ closeOutside: true, wide: true });
  await page.locator("#dialog[open].wide").waitFor();
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => window.dismissed === 3);
  assert.equal(await page.evaluate(() => window.dismissed), 3, "Esc ran dismiss for both");

  await ask({ wide: true });
  await page.evaluate(async () => (await import("/app.js")).app.close());
  assert.equal(await page.evaluate(() => document.getElementById("dialog").classList.contains("wide")), false, "app.close() drops wide");
  await done(page, errors);
});
