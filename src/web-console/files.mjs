// Plan2Code Web Console - where the console's files live, how they are written safely, and the argument parser both command lines share.
//
// Two directories with deliberately different durability:
//
//   runtime handle  os.tmpdir()/plan2code-console[-<uid>]/<cwd-hash>/<sid>.json (0700 folder, 0600 file: it holds the session token)
//                   port, pid, token, url. Losing it on reboot is correct,
//                   because the server is gone too. (Jupyter's jpserver-<pid>.json pattern.)
//
//   session state   ~/.plan2code/console/sessions/<sid>/
//                   the request, the human's draft, the result, the event log.
//                   Deliberately NOT under specs/: that keeps the console clear of
//                   the metrics confidence scraper and completion-marker parsers,
//                   and it survives a `git clean`.
//
// Node built-ins only. No build step.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { pidAlive } from "./sessions.mjs";

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PUBLIC_DIR = path.join(HERE, "public");

export const HOME_DIR =
  process.env.PLAN2CODE_CONSOLE_HOME ||
  path.join(os.homedir(), ".plan2code", "console");
export const SESSIONS_DIR = path.join(HOME_DIR, "sessions");

// The person's own settings (colors, theme), shared by every session. Lives in
// HOME_DIR rather than beside a session precisely because it is NOT session
// state: a browser ties localStorage to the origin, and the origin carries the
// ephemeral port, so the file under this dir is the only copy of a preference
// that survives the next session's new port.
// Model menus for the `plan2code` launcher. The shipped list (bin/models.json) is the
// authors' and is overwritten by every install; the user's additions (models.json) are
// theirs. The launcher reads both. PLAN2CODE_MODELS_DIR moves them, for tests.
export const PLAN2CODE_DIR = process.env.PLAN2CODE_MODELS_DIR || path.join(os.homedir(), ".plan2code");
export const SHIPPED_MODELS_FILE = path.join(PLAN2CODE_DIR, "bin", "models.json");
// The shipped agent list (builtins + starter templates), same override
// mechanism: install.js drops it in bin/ beside models.json.
export const SHIPPED_AGENTS_FILE = path.join(PLAN2CODE_DIR, "bin", "agents.json");
export const USER_MODELS_FILE = path.join(PLAN2CODE_DIR, "models.json");
// The person's custom agent CLIs (agents.mjs has the rules). The console is its only
// writer, from User Preferences; the launcher and the desktop app read it.
export const USER_AGENTS_FILE = path.join(PLAN2CODE_DIR, "agents.json");
// The person's own themes (themes/store.mjs), one JSON file each, plus the
// .previous/ folder Delete moves files into. PLAN2CODE_THEMES_DIR moves it, for tests.
export const THEMES_DIR = process.env.PLAN2CODE_THEMES_DIR || path.join(PLAN2CODE_DIR, "themes");
// Visual overview pictures kept on this machine (a plan before its spec
// exists, an X-ray answer), one folder per project under its projectKey().
// PLAN2CODE_OVERVIEWS_DIR moves it, for tests.
export const OVERVIEWS_DIR = process.env.PLAN2CODE_OVERVIEWS_DIR || path.join(PLAN2CODE_DIR, "overviews");

// A copy of ui-prototype-drafts.mjs fold() and projectKey(): a built skill has
// no console source beside it to import, so the two must stay the same (a test
// holds them to it). A resolved path, lowercased where the file system ignores case.
const FOLDS_CASE = process.platform === "win32" || process.platform === "darwin";
const fold = (p) => {
  const resolved = path.resolve(String(p || ""));
  return FOLDS_CASE ? resolved.toLowerCase() : resolved;
};

/** A project's folder name on this machine: `<slug>-<12 hex>` (the folder's base name, then a hash of its path). */
export function projectKey(root) {
  const slug =
    path
      .basename(path.resolve(String(root || "")))
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .replace(/-+$/, "") || "folder";
  const hash = crypto.createHash("sha256").update(fold(root)).digest("hex").slice(0, 12);
  return `${slug}-${hash}`;
}

export const LOOKS_FILE = path.join(HOME_DIR, "looks.json");

// The newest Plan2Code release tag, as last asked of GitHub (update-check.mjs),
// so every session within the hour reuses one lookup.
export const UPDATE_CHECK_FILE = path.join(HOME_DIR, "update-check.json");

// Where the person likes skills to run: "web" (this console) or "terminal".
// One file for the user, read by every skill in every project, and kept apart
// from looks.json because the page rewrites that one from its own copy and
// would put back a stale value. Written only by `console.mjs interface --set`.
export const INTERFACE_FILE = path.join(HOME_DIR, "interface.json");
export const INTERFACES = Object.freeze(["web", "terminal"]);

// The saved interface, or null when there is none or the file is unreadable.
export function savedInterface() {
  const saved = readJson(INTERFACE_FILE, null);
  return saved && INTERFACES.includes(saved.interface) ? saved.interface : null;
}

// Whether the person hid Finalize's "Rate this run" question (User Preferences,
// Appearance). Only a saved true hides it: anything else means ask.
export function hidesRating() {
  return readJson(LOOKS_FILE, null)?.looks?.hideRating === true;
}

// The runtime dir has to follow PLAN2CODE_CONSOLE_HOME too. Without that, a
// test run (or a second sandboxed instance) shares one handle directory with
// the real thing, and `stop --all` reaches outside its own world and kills a
// session someone is actually using.
export const RUNTIME_DIR = process.env.PLAN2CODE_CONSOLE_HOME
  ? path.join(process.env.PLAN2CODE_CONSOLE_HOME, "runtime")
  : path.join(os.tmpdir(), "plan2code-console" + (typeof process.getuid === "function" ? "-" + process.getuid() : ""));

export const SCHEMA = 1;

/* ------------------------------------------------------------------ args */

export function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > -1) out[a.slice(2, eq)] = a.slice(eq + 1);
      else if (argv[i + 1] && !argv[i + 1].startsWith("--")) out[a.slice(2)] = argv[++i];
      else out[a.slice(2)] = true;
    } else out._.push(a);
  }
  return out;
}

/* ------------------------------------------------------------------- fs */

export function ensureDir(dir, mode) {
  fs.mkdirSync(dir, mode === undefined ? { recursive: true } : { recursive: true, mode });
  return dir;
}

// Atomic replace. The waiter polls result.json and WILL land mid-write eventually.
//
// The retry loop is not paranoia: on Windows, antivirus and the search indexer
// hold transient locks that surface as EPERM/EBUSY from rename. It is intermittent,
// unreproducible on demand, and looks exactly like a logic bug. Retry from day one.
export function writeJsonAtomic(file, data, mode) {
  const body = JSON.stringify(data, null, 2);
  writeTextAtomic(file, body, mode);
  return body;
}

// The same write for plain text, as UTF-8 (a Buffer is written as is): a temp
// file beside the target, fsync, then a rename, retried while Windows still
// holds the old file. `beforeRename` runs once the temp file is whole; what it
// throws leaves the old file as it was.
export function writeTextAtomic(file, text, mode, beforeRename) {
  const tmp = file + "." + process.pid + ".tmp";
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const fd = mode === undefined ? fs.openSync(tmp, "w") : fs.openSync(tmp, "w", mode);
      try {
        fs.writeFileSync(fd, text, "utf8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      beforeRename?.();
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      lastErr = err;
      if (err.code !== "EPERM" && err.code !== "EBUSY" && err.code !== "EACCES") break;
      sleepSync(40 * (attempt + 1));
    }
  }
  try {
    fs.rmSync(tmp, { force: true });
  } catch {}
  throw lastErr;
}

// A cheap "has this file changed?" fingerprint: one stat instead of a read and
// a parse. An atomic write replaces the file, so a new write always moves at
// least one of these. "" for a file that is not there.
export function fileStamp(file) {
  try {
    const st = fs.statSync(file, { throwIfNoEntry: false });
    return st ? `${st.mtimeMs}:${st.size}:${st.ino}` : "";
  } catch {
    return "";
  }
}

// The newest mtime of anything under `p`, never following a symlink. A folder
// counts by its files, since rewriting a file never touches its folder's
// mtime; an empty folder counts by its own. Anything unreadable on the way
// down answers Infinity, so it reads as just touched and stays. Cleanup ages
// sessions, strays, completed specs and notepads by it.
export function newestMtime(p) {
  let st;
  try {
    st = fs.lstatSync(p);
  } catch {
    return Infinity;
  }
  if (!st.isDirectory()) return st.mtimeMs;
  let entries;
  try {
    entries = fs.readdirSync(p);
  } catch {
    return Infinity;
  }
  if (!entries.length) return st.mtimeMs;
  let newest = 0;
  for (const name of entries) newest = Math.max(newest, newestMtime(path.join(p, name)));
  return newest;
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

export function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

export function appendEvent(dir, event) {
  const line = JSON.stringify({ at: nowIso(), ...event });
  fs.appendFileSync(path.join(dir, "events.ndjson"), line + "\n");
  return line;
}

/* ----------------------------------------------------- the state lock */

// state.json has two writers in two processes: console.mjs (`open` and `post`,
// the agent's side) and the server (`/submit` stamps the phase and records
// what was sent on each item). Each writer reads the file, changes it and
// writes it back, so two of them overlapping lose whichever wrote first. Every
// read-modify-write of state.json therefore runs under this lock, a file
// created with O_EXCL beside it. The sections it guards are a read, a merge
// and a write, milliseconds long, so a lock whose holder has died is a crash
// left behind and is broken; age alone breaks one only when no live holder is
// named (lockStale below). The wait runs past the stale age, so a writer
// always gets in once the holder is done or gone.
export const STATE_LOCK_FILE = "state.json.lock";
const LOCK_STALE_MS = 5000;
// A pile-up of many writers (a burst of concurrent `post`s) queues behind
// each other's hold, milliseconds long apiece; 7s left too little headroom
// for that queue to drain under real machine load, throwing "busy" on a
// writer that was never going to be denied, just slow to get its turn.
const LOCK_WAIT_MS = 20000;

// The holder's pid decides first: a lock whose holder is still running is
// held, however old it looks (a writer under a heavy machine can sit past the
// stale age, and breaking its lock lets two writers in at once), and one whose
// holder is gone is free at once. Age decides only when the pid cannot: an
// empty file (the holder is between its create and its write, or died there)
// or this process's own pid (a hold is synchronous, so a lock naming us while
// we wait for it is a leftover from a process that had our number).
export function lockStale(lock) {
  try {
    const st = fs.statSync(lock);
    const old = Date.now() - st.mtimeMs > LOCK_STALE_MS;
    const pid = Number.parseInt(fs.readFileSync(lock, "utf8"), 10);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return old;
    return !pidAlive(pid);
  } catch (err) {
    // Gone between the failed create and this look: free, so try again.
    return err.code === "ENOENT";
  }
}

// Run fn while holding the session's state lock, and release it however fn
// ends. fn must not call process.exit(): the release would never run, and the
// next writer would wait out the stale age.
export function withStateLock(dir, fn, lockName = STATE_LOCK_FILE) {
  const lock = path.join(dir, lockName);
  const deadline = Date.now() + LOCK_WAIT_MS;
  let fd = null;
  for (let attempt = 0; fd === null; attempt++) {
    try {
      fd = fs.openSync(lock, "wx");
    } catch (err) {
      // EPERM / EACCES: on Windows, a lock being deleted still blocks a create.
      if (!["EEXIST", "EPERM", "EACCES", "EBUSY"].includes(err.code)) throw err;
      if (Date.now() > deadline) throw new Error(`${lockName.replace(/.lock$/, "")} is busy with another writer; try again`);
      if (err.code === "EEXIST" && lockStale(lock)) {
        try {
          fs.rmSync(lock, { force: true });
        } catch {}
        continue;
      }
      sleepSync(Math.min(5 * (attempt + 1), 50));
    }
  }
  try {
    try {
      fs.writeSync(fd, String(process.pid));
    } finally {
      fs.closeSync(fd);
    }
    return fn();
  } finally {
    try {
      fs.rmSync(lock, { force: true });
    } catch {}
  }
}

// The one way to change state.json: under the lock, read it fresh, hand it to
// fn (null when there is no state yet, with the raw text beside it), and write
// back whatever fn returns. A null return writes nothing. Returns the written
// state and its text, or null.
export function updateState(dir, fn) {
  const file = path.join(dir, "state.json");
  return withStateLock(dir, () => {
    let text = null;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {}
    let state = null;
    try {
      state = text === null ? null : JSON.parse(text);
    } catch {}
    const next = fn(state, text);
    if (!next) return null;
    return { state: next, text: writeJsonAtomic(file, next) };
  });
}

export function sleepSync(ms) {
  // Node built-ins only, and this runs in short one-shot CLI commands.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function nowIso() {
  return new Date().toISOString();
}

// Every whole, parsable object line of an ndjson file, in order.
export function readJsonLines(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const lines = text.split("\n");
  lines.pop(); // "" after a complete last line, or the half-written one
  const out = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry === "object") out.push(entry);
    } catch {}
  }
  return out;
}

// Append one JSON line to an ndjson file, returning what was stored.
export function appendJsonLine(file, stored) {
  let lead = "";
  try {
    const st = fs.statSync(file);
    // A fragment left by a crash mid-append must not swallow this line too.
    if (st.size > 0) {
      const fd = fs.openSync(file, "r");
      try {
        const b = Buffer.alloc(1);
        fs.readSync(fd, b, 0, 1, st.size - 1);
        if (b[0] !== 0x0a) lead = "\n";
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {}
  const line = lead + JSON.stringify(stored) + "\n";
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.appendFileSync(file, line);
      return stored;
    } catch (err) {
      lastErr = err;
      if (err.code !== "EPERM" && err.code !== "EBUSY" && err.code !== "EACCES") break;
      sleepSync(40 * (attempt + 1));
    }
  }
  throw lastErr;
}
