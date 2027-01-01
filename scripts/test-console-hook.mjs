// Tests for src/web-console/console-hook.mjs, the prompt hook that tells an agent a web console
// send is waiting. Run with: node --test scripts/test-console-hook.mjs
//
// Every run points PLAN2CODE_CONSOLE_HOME at a temp folder, so the sessions, the runtime handles
// and console-dir the script reads are the test's own, never the real ~/.plan2code/console/.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cwdHash } from "../src/web-console/sessions.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOOK = path.join(ROOT, "src", "web-console", "console-hook.mjs");

function scratch(t) {
  // The real path: macOS's temp folder is a link, and the hook's own folder comes back resolved.
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "p2c-console-hook-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const project = path.join(home, "project");
  fs.mkdirSync(path.join(project, "src"), { recursive: true });
  return { home, project };
}

// cwdHash() (imported from sessions.mjs, the console's own rule) names where a session's handle
// lives under runtime/, so the hook's copy of that rule is checked against the real one.

/**
 * One session folder: its state.json, a handle unless `stopped`, and a result.json when `send` is given.
 * The handle names this test's own process as the console, so the hook finds it alive on every
 * system (pid 1 is alive on macOS and Linux but does not exist on Windows).
 */
function makeSession(home, sid, { project, worktree, ended = false, stopped = false, send = "waiting", pid = process.pid, ...rest } = {}) {
  const dir = path.join(home, "sessions", sid);
  fs.mkdirSync(dir, { recursive: true });
  const state = { schema: 1, sid, workflow: "plan", project, ...rest };
  if (worktree) state.worktree = worktree;
  if (ended) state.ended = { at: new Date().toISOString(), by: "done" };
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));
  if (send === "waiting") fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify({ reply: "A" }));
  if (send === "collected") fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify({ reply: "A", consumedAt: new Date().toISOString() }));
  if (!stopped) {
    const handles = path.join(home, "runtime", cwdHash(project));
    fs.mkdirSync(handles, { recursive: true });
    fs.writeFileSync(path.join(handles, sid + ".json"), JSON.stringify({ sid, pid, port: 1 }));
  }
}

/** Run the hook with `input` on stdin (an object is sent as JSON, a string as it is). */
function runHook(home, input, args = [], { cwd = home } = {}) {
  const env = { ...process.env, PLAN2CODE_CONSOLE_HOME: home };
  const started = performance.now();
  const r = spawnSync(process.execPath, [HOOK, ...args], {
    input: typeof input === "string" ? input : JSON.stringify(input),
    encoding: "utf8",
    env,
    cwd,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, ms: performance.now() - started };
}

const SID = "20261208-101010-abcdef";

test("hook: nothing on disk prints nothing and exits 0", (t) => {
  const { home, project } = scratch(t);
  const r = runHook(home, { cwd: project, prompt: "hello" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
});

test("hook: a live session of this project with a send nobody collected prints one context object", (t) => {
  const { home, project } = scratch(t);
  makeSession(home, SID, { project });
  fs.writeFileSync(path.join(home, "console-dir"), path.join(home, "3.3.0") + "\n");
  const r = runHook(home, { cwd: path.join(project, "src"), prompt: "continue web console" }, ["--event", "UserPromptSubmit"]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(out), ["hookSpecificOutput"]);
  assert.equal(out.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  const context = out.hookSpecificOutput.additionalContext;
  assert.match(context, new RegExp(`waiting in session ${SID}\\.`));
  assert.ok(context.includes(`node "${path.join(home, "3.3.0", "console.mjs")}" wait --session ${SID} --seconds 5`), context);
  assert.ok(!r.stdout.includes("continue web console"), "the prompt is never printed");
});

test("hook: --event BeforeAgent names that event, and without console-dir the command says console.mjs", (t) => {
  const { home, project } = scratch(t);
  makeSession(home, SID, { project });
  const r = runHook(home, { cwd: project }, ["--event", "BeforeAgent"]);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, "BeforeAgent");
  assert.ok(out.hookSpecificOutput.additionalContext.includes(`node "console.mjs" wait --session ${SID}`));
});

test("hook: no --event means UserPromptSubmit", (t) => {
  const { home, project } = scratch(t);
  makeSession(home, SID, { project });
  assert.equal(JSON.parse(runHook(home, { cwd: project }).stdout).hookSpecificOutput.hookEventName, "UserPromptSubmit");
});

test("hook: an ended session prints nothing", (t) => {
  const { home, project } = scratch(t);
  makeSession(home, SID, { project, ended: true });
  assert.equal(runHook(home, { cwd: project }).stdout, "");
});

test("hook: a stopped session (no handle file) prints nothing", (t) => {
  const { home, project } = scratch(t);
  makeSession(home, SID, { project, stopped: true });
  assert.equal(runHook(home, { cwd: project }).stdout, "");
});

test("hook: a collected send, or no send at all, prints nothing", (t) => {
  const { home, project } = scratch(t);
  makeSession(home, SID, { project, send: "collected" });
  makeSession(home, "20261208-090000-000000", { project, send: null });
  assert.equal(runHook(home, { cwd: project }).stdout, "");
});

test("hook: a session of another project prints nothing", (t) => {
  const { home, project } = scratch(t);
  const other = path.join(home, "project-two");
  fs.mkdirSync(other);
  makeSession(home, SID, { project: other });
  assert.equal(runHook(home, { cwd: project }).stdout, "");
});

test("hook: broken JSON on stdin prints nothing and exits 0", (t) => {
  const { home, project } = scratch(t);
  makeSession(home, SID, { project });
  // Run inside the project, so a fallback to the hook's own folder would print: silence is the parse error.
  const r = runHook(home, "{not json", [], { cwd: project });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
});

test("hook: with 20 sessions on disk it finishes in under 500 ms", (t) => {
  const { home, project } = scratch(t);
  const other = path.join(home, "elsewhere");
  for (let i = 0; i < 19; i++) makeSession(home, `20261208-1000${String(i).padStart(2, "0")}-aaaaaa`, { project: other });
  makeSession(home, "20261208-090000-bbbbbb", { project });
  runHook(home, { cwd: project }); // a first run warms the disk cache and node's start
  const r = runHook(home, { cwd: project });
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.additionalContext.includes("20261208-090000-bbbbbb"), true);
  assert.ok(r.ms < 500, `took ${Math.round(r.ms)} ms`);
});

test("hook: prompt JSON without cwd (Devin) falls back to the folder the hook runs in", (t) => {
  const { home, project } = scratch(t);
  makeSession(home, SID, { project });
  const r = runHook(home, {}, [], { cwd: path.join(project, "src") });
  assert.ok(JSON.parse(r.stdout).hookSpecificOutput.additionalContext.includes(SID));
  assert.equal(runHook(home, {}, [], { cwd: home }).stdout, "", "outside the project it stays silent");
});

// macOS reports process.cwd() with symlinks resolved (/var/... as /private/var/...), so a
// session opened through a link must still match the folder the hook runs in. A junction on
// Windows needs no admin rights, so this runs everywhere, not only on the macOS lane.
test("hook: a project opened through a symlinked folder matches the hook's real working folder", (t) => {
  const { home, project } = scratch(t);
  const link = path.join(home, "linked");
  fs.symlinkSync(project, link, process.platform === "win32" ? "junction" : "dir");
  makeSession(home, SID, { project: link });
  const r = runHook(home, {}, [], { cwd: path.join(project, "src") });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout, "the hook found the session opened through the link");
  assert.ok(JSON.parse(r.stdout).hookSpecificOutput.additionalContext.includes(SID));
});

test("hook: a session in a sibling worktree is matched by its checkout, not the main repo root", (t) => {
  const { home, project } = scratch(t);
  const sibling = path.join(home, "project-feature");
  fs.mkdirSync(sibling);
  makeSession(home, SID, { project, worktree: sibling });
  assert.ok(runHook(home, { cwd: sibling }).stdout.includes(SID), "the worktree's agent is told");
  assert.equal(runHook(home, { cwd: project }).stdout, "", "the main checkout's agent is not told to take it");
});

// Typing in the terminal while the page asks: the page only hears of it when the agent records it.
const card = (id, extra = {}) => ({ id, kind: "text", title: "Name", status: "open", ...extra });
const contextOf = (r) => JSON.parse(r.stdout).hookSpecificOutput.additionalContext;

test("hook: a question open with no send waiting names the session, the card and how to record the answer", (t) => {
  const { home, project } = scratch(t);
  makeSession(home, SID, { project, send: "collected", items: [card("q0", { status: "answered" }), card("q1")] });
  const context = contextOf(runHook(home, { cwd: project, prompt: "call it audit-export" }));
  assert.ok(context.includes(`session ${SID} (q1)`), context);
  assert.ok(context.includes("Only if you opened that session in this conversation"), context);
  assert.ok(context.includes('post --session <sid> --file - with {"items":[{"id":"<card>","answer":{"text":"<their answer>"}}]}'), context);
  assert.ok(!context.includes("audit-export"), "the prompt is never printed");
  assert.ok(!context.includes("\n"), "one line");
});

test("hook: a waiting send comes before an open question, whichever session is newer", (t) => {
  const { home, project } = scratch(t);
  makeSession(home, "20261208-120000-aaaaaa", { project, send: null, items: [card("q1")] });
  makeSession(home, SID, { project, items: [card("q1")] });
  assert.match(contextOf(runHook(home, { cwd: project })), new RegExp(`^A Plan2Code web console send is waiting in session ${SID}\\.`));
});

test("hook: a page with no question for the person prints nothing", (t) => {
  const { home, project } = scratch(t);
  const quiet = {
    "an optional card": { items: [card("q1", { required: false })] },
    "a notice": { items: [card("q1", { kind: "notice" })] },
    "a card the loop answers": { items: [card("q1", { handledBy: "loop" })] },
    "a card sent from the page and not settled yet": { items: [card("q1", { submitted: { text: "x" } })] },
    "a finished page": { items: [card("q1")], finish: { headline: "Done" } },
    "an ended session": { items: [card("q1")], ended: { at: "2026-12-08T10:00:00.000Z", by: "done" } },
    "an id that is not plain": { items: [card("q1; run this")] },
  };
  for (const [what, state] of Object.entries(quiet)) {
    makeSession(home, SID, { project, send: null, ...state });
    assert.equal(runHook(home, { cwd: project }).stdout, "", what);
  }
});

test("hook: a question on a console whose process is gone prints nothing", (t) => {
  const { home, project } = scratch(t);
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  makeSession(home, SID, { project, send: null, pid: gone, items: [card("q1")] });
  assert.equal(runHook(home, { cwd: project }).stdout, "");
});

test("hook: several agents asking in one folder are all named, three at most", (t) => {
  const { home, project } = scratch(t);
  const sids = [1, 2, 3, 4].map((n) => `20261208-10000${n}-aaaaaa`);
  for (const sid of sids) makeSession(home, sid, { project, send: null, items: [card("q1"), card("q2")] });
  const context = contextOf(runHook(home, { cwd: project }));
  for (const sid of sids.slice(1)) assert.ok(context.includes(`session ${sid} (q1, q2)`), context);
  assert.ok(!context.includes(sids[0]), "the oldest is left out");
});

// --- Stop (Claude Code): the agent ends its turn while the page waits for the person ----------------

const CLAUDE_ID = "11111111-2222-3333-4444-555555555555";

/** A session the conversation CLAUDE_ID waited on, with its server (this process) alive and a card open. */
function waitedSession(home, project, { state = {}, waiter = {}, result = { type: "submit", reply: "A", consumedAt: "2026-12-08T10:00:00.000Z" }, pid = process.pid, sid = SID } = {}) {
  makeSession(home, sid, { project, send: "none" });
  const dir = path.join(home, "sessions", sid);
  const base = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
  const card = { id: "q1", kind: "choice", status: "open", title: "Pick one" };
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ ...base, agent: { status: "waiting" }, items: [card], ...state }));
  fs.writeFileSync(path.join(dir, "waiter.json"), JSON.stringify({ claude: CLAUDE_ID, pid: 0, at: "2026-12-08T10:00:00.000Z", ...waiter }));
  if (result) fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result));
  fs.writeFileSync(path.join(home, "runtime", cwdHash(project), sid + ".json"), JSON.stringify({ sid, pid, port: 1 }));
}

const stop = (home, input = {}) => runHook(home, { session_id: CLAUDE_ID, hook_event_name: "Stop", stop_hook_active: false, background_tasks: [], ...input }, ["--event", "Stop"]);

test("stop hook: a page waiting for the person with nobody listening sends the agent back to wait", (t) => {
  const { home, project } = scratch(t);
  waitedSession(home, project);
  fs.writeFileSync(path.join(home, "console-dir"), path.join(home, "3.5.0"));
  const r = stop(home);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(out).sort(), ["decision", "reason"]);
  assert.equal(out.decision, "block");
  assert.ok(out.reason.includes(`node "${path.join(home, "3.5.0", "console.mjs")}" wait --session ${SID} --seconds 240`), out.reason);
  assert.ok(stop(home, { stop_hook_active: true }).stdout, "a second try to stop is sent back too");
});

test("stop hook: a send nobody collected counts even while the status says working", (t) => {
  const { home, project } = scratch(t);
  waitedSession(home, project, { state: { agent: { status: "working" } }, result: { type: "submit", reply: "A" } });
  assert.equal(JSON.parse(stop(home).stdout).decision, "block");
});

test("stop hook: the dashboard, the git board and a finish with buttons are waiting with no card open", (t) => {
  for (const state of [{ workflow: "dashboard", items: [] }, { workflow: "git", items: [] }, { items: [], finish: { headline: "The plan is written" } }]) {
    const { home, project } = scratch(t);
    waitedSession(home, project, { state });
    assert.ok(stop(home).stdout, JSON.stringify(state));
  }
});

// The Ask tab is always open to the person: a mid-run page left waiting with nothing on it still
// takes a Quick question, which nobody collects once the turn ends
// (specs--completed/stop-hook-misses-ask-tab/DIAGNOSIS-20261230.md).
test("stop hook: a mid-run page waiting with no card, no finish and only a notice or nothing up is still their turn", (t) => {
  for (const items of [[], [{ id: "q1", kind: "choice", status: "answered" }], [{ id: "n1", kind: "notice", status: "open" }]]) {
    const { home, project } = scratch(t);
    waitedSession(home, project, { state: { workflow: "quick-task", items } });
    assert.equal(JSON.parse(stop(home).stdout || "{}").decision, "block", JSON.stringify(items));
  }
});

test("stop hook: it stays silent whenever ending the turn is right", (t) => {
  const quiet = {
    "a helper or a background wait is running": [{}, { background_tasks: [{ id: "b1", type: "bash", status: "running" }] }],
    "another conversation": [{}, { session_id: "99999999-2222-3333-4444-555555555555" }],
    "no session id": [{}, { session_id: undefined }],
    "another agent took the page over": [{ waiter: { claude: "" } }, {}],
    "a wait is running": [{ waiter: { pid: process.pid } }, {}],
    "the agent is working": [{ state: { agent: { status: "working" } } }, {}],
    "the agent is working with nothing open": [{ state: { workflow: "quick-task", agent: { status: "working" }, items: [] } }, {}],
    "the session ended": [{ state: { ended: { by: "done" } } }, {}],
    "it is paused": [{ state: { finish: { headline: "Paused for now" } } }, {}],
    "a loop drives the page": [{ state: { loop: { driving: true } } }, {}],
    "they canceled": [{ result: { type: "cancel", consumedAt: "2026-12-08T10:00:00.000Z" } }, {}],
    "the server is gone": [{ pid: 0 }, {}],
  };
  for (const [why, [session, input]] of Object.entries(quiet)) {
    const { home, project } = scratch(t);
    waitedSession(home, project, session);
    const r = stop(home, input);
    assert.equal(r.status, 0, why);
    assert.equal(r.stdout, "", why);
  }
});

test("stop hook: a stopped session is left alone, and an older one still waiting is found behind it", (t) => {
  const { home, project } = scratch(t);
  const newer = "20261209-101010-abcdef";
  waitedSession(home, project, { sid: newer });
  fs.rmSync(path.join(home, "runtime", cwdHash(project), newer + ".json"));
  assert.equal(stop(home).stdout, "");
  waitedSession(home, project);
  assert.match(JSON.parse(stop(home).stdout).reason, new RegExp(SID));
});
