#!/usr/bin/env node
// The console's hooks for the agent: the prompt hook, and Claude Code's end-of-turn hook.
//
// Stop (Claude Code only): the agent is ending its turn. When the page it last waited on still
// waits for the person and nobody listens there, it prints `decision: "block"` with the `wait` to
// run, so an answer never sits unread until the person types something in the terminal.
//
// Every other event tells an agent, as hidden context, that a web console send is waiting, or
// that a question is still open on the page while the person types in the terminal.
// Claude Code, Codex and Devin run it on UserPromptSubmit, Gemini CLI on BeforeAgent. It reads
// the agent's prompt JSON on stdin (only `cwd`), looks through ~/.plan2code/console/ for a live,
// not ended session of this project holding a send nobody collected, else for the ones with a
// question still open, and prints one hookSpecificOutput object naming what it found, or nothing
// at all. It never prints the prompt, never
// writes a file and never calls the server, and every way out is exit 0: a hook must never block
// or fail a prompt.
//
// It runs from ~/.plan2code/bin/, away from the console folder, so it imports nothing but node:
// modules and repeats the few rules it needs (HOME_DIR and RUNTIME_DIR in files.mjs, cwdHash()
// and runtimeDirFor() in sessions.mjs, resultWaiting() and pidAlive() in sessions.mjs, isOpen()
// in patches.mjs).

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// How many session folders it looks at, newest first: the hook runs on every prompt.
const MAX_SESSIONS = 50;
// How many sessions with an open question one line names, newest first: several agents can work
// in one folder, and only the one that opened a session acts on it.
const MAX_ASKING = 3;

function eventName(argv) {
  const i = argv.indexOf("--event");
  const value = i >= 0 ? argv[i + 1] : "";
  return value && !value.startsWith("--") ? value : "UserPromptSubmit";
}

function readStdin() {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// The same home and runtime folders the console uses (files.mjs).
function consoleHome(env) {
  return env.PLAN2CODE_CONSOLE_HOME || path.join(os.homedir(), ".plan2code", "console");
}

function runtimeDir(env) {
  return env.PLAN2CODE_CONSOLE_HOME
    ? path.join(env.PLAN2CODE_CONSOLE_HOME, "runtime")
    : path.join(os.tmpdir(), "plan2code-console" + (typeof process.getuid === "function" ? "-" + process.getuid() : ""));
}

// cwdHash() in sessions.mjs: a handle lives in runtime/<hash of the project>/<sid>.json.
function cwdHash(dir) {
  return crypto.createHash("sha1").update(dir.toLowerCase()).digest("hex").slice(0, 8);
}

// The project is `cwd` itself or one of its parents (case-insensitive on Windows). Both sides
// are compared as real paths: process.cwd(), the fallback when the prompt JSON has no `cwd`,
// comes back with symlinks resolved (macOS reports /var/... as /private/var/...), while a
// session's project keeps the path it was opened with. A path that cannot be resolved (gone,
// unreadable) is compared as it is.
function holds(project, cwd) {
  const fold = (p) => {
    let resolved = path.resolve(p);
    try {
      resolved = fs.realpathSync.native(resolved);
    } catch {
      // Keep the plain path.
    }
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const rel = path.relative(fold(project), fold(cwd));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

// The cards still waiting on the person: open, required, not sent from the page already, and not
// one the loop answers. The ids go into the line, so only plain ones do.
function openCards(state) {
  if (state.finish || !Array.isArray(state.items)) return [];
  return state.items
    .filter((i) => i && (i.status === "open" || i.status === "reopened") && i.required !== false && i.kind !== "notice" && !i.submitted && !i.handledBy)
    .map((i) => i.id)
    .filter((id) => typeof id === "string" && /^[\w.:-]{1,64}$/.test(id));
}

/** `{ sid }` for the newest session with a send waiting, else `{ asking: [{ sid, cards }] }`. */
function findSessions(cwd, env) {
  const asking = [];
  const sessions = path.join(consoleHome(env), "sessions");
  let sids = [];
  try {
    sids = fs.readdirSync(sessions).sort().reverse().slice(0, MAX_SESSIONS);
  } catch {
    return { asking };
  }
  for (const sid of sids) {
    const dir = path.join(sessions, sid);
    const state = readJson(path.join(dir, "state.json"));
    if (!state || typeof state.project !== "string" || !state.project) continue;
    if (state.ended) continue;
    // `project` is the main repo root; `worktree` is the checkout the session runs in (open
    // refreshes it), so a sibling worktree's agent finds its own session and never another's.
    const checkout = typeof state.worktree === "string" && state.worktree ? state.worktree : state.project;
    if (!holds(checkout, cwd)) continue;
    // No handle file: the agent stopped the session, so nobody will ever wait on it again.
    const handleFile = path.join(runtimeDir(env), cwdHash(state.project), sid + ".json");
    if (!fs.existsSync(handleFile)) continue;
    const result = readJson(path.join(dir, "result.json"));
    if (result && !result.consumedAt) return { sid };
    if (asking.length >= MAX_ASKING) continue;
    const cards = openCards(state);
    // A send is worth collecting from a console that died; a question nobody can see is not.
    if (cards.length && alive((readJson(handleFile) || {}).pid)) asking.push({ sid, cards });
  }
  return { asking };
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/**
 * Whether the page waits for the person: a send to collect, or a page set to waiting. Waiting is
 * theirs in any workflow, with or without a card open, since the Ask tab takes a Quick question
 * at any time. markWaiting() in cmd-post-wait.mjs leaves a working page with nothing open working,
 * so an agent that set itself working is not sent back. The status can still read waiting while
 * an agent works (an Ask-tab chat send never flips it): then a stop is blocked, which is the
 * intended bias, since the page is open and nobody listens.
 */
function theirTurn(state, result) {
  if (result && !result.consumedAt) return true;
  return !!state.agent && state.agent.status === "waiting";
}

// The session conversation `claude` waited on last (waiter.json, written by `wait`) that waits for
// the person with nobody listening. Silent on anything unsure: a loop's page has no person's
// turn, a cancel or a pause hands the talk back to the terminal, and a dead server needs a resume.
function unheardSession(claude, env) {
  const sessions = path.join(consoleHome(env), "sessions");
  let sids = [];
  try {
    sids = fs.readdirSync(sessions).sort().reverse().slice(0, MAX_SESSIONS);
  } catch {
    return null;
  }
  for (const sid of sids) {
    const dir = path.join(sessions, sid);
    const waiter = readJson(path.join(dir, "waiter.json"));
    if (!waiter || waiter.claude !== claude || alive(waiter.pid)) continue;
    const state = readJson(path.join(dir, "state.json"));
    if (!state || typeof state.project !== "string" || state.ended || state.loop) continue;
    if (state.finish && /^\s*paused\b/i.test(String(state.finish.headline || ""))) continue;
    const result = readJson(path.join(dir, "result.json"));
    if (result && result.type === "cancel") continue;
    if (!theirTurn(state, result)) continue;
    const handle = readJson(path.join(runtimeDir(env), cwdHash(state.project), sid + ".json"));
    if (!handle || !alive(handle.pid)) continue;
    return sid;
  }
  return null;
}

function stopTurn(input) {
  const claude = input && typeof input.session_id === "string" ? input.session_id : "";
  if (!claude) return;
  // A helper or a background wait still runs: Claude Code wakes the agent when it is done.
  if (Array.isArray(input.background_tasks) && input.background_tasks.length) return;
  const sid = unheardSession(claude, process.env);
  if (!sid) return;
  const reason =
    `The Plan2Code page (session ${sid}) is waiting for the person and nobody is listening. ` +
    `Run in the foreground, with a tool timeout of 300000 ms: node "${consoleScript(process.env)}" wait --session ${sid} --seconds 240. ` +
    "On exit 10 run it again, without limit. Do not ask the person to type anything here.";
  process.stdout.write(JSON.stringify({ decision: "block", reason }) + "\n");
}

function consoleScript(env) {
  try {
    const dir = fs.readFileSync(path.join(consoleHome(env), "console-dir"), "utf8").trim();
    if (dir) return path.join(dir, "console.mjs");
  } catch {}
  return "console.mjs";
}

function main() {
  const event = eventName(process.argv.slice(2));
  // Input that does not parse is an error like any other: silence. A prompt JSON without `cwd`
  // (Devin's docs do not promise one) falls back to the folder the agent ran the hook in.
  const input = JSON.parse(readStdin());
  if (event === "Stop") return stopTurn(input);
  const cwd = input && typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd();
  const { sid, asking } = findSessions(cwd, process.env);
  if (!sid && !asking.length) return;
  const script = consoleScript(process.env);
  const context = sid
    ? `A Plan2Code web console send is waiting in session ${sid}. ` +
      `If you opened that session in this conversation, run before answering: node "${script}" wait --session ${sid} --seconds 5, and handle it first.`
    : `Plan2Code web console questions still open on the page: ${asking.map((s) => `session ${s.sid} (${s.cards.join(", ")})`).join("; ")}. ` +
      `Only if you opened that session in this conversation: when these words answer a card, record it so the page stops asking, ` +
      `node "${script}" post --session <sid> --file - with {"items":[{"id":"<card>","answer":{"text":"<their answer>"}}]}, and end your turn on a wait, never on text.`;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: context } }) + "\n");
}

try {
  main();
} catch {}
process.exitCode = 0;
