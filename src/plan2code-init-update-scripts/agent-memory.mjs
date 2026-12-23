#!/usr/bin/env node
// agent-memory.mjs: the notes an agent keeps about this project outside it.
//
// Update AGENTS.md's memory step finds those notes, moves the ones worth
// sharing into the repository and deletes the rest on the person's yes. What a
// note is worth is the agent's judgment; which folder belongs to this project,
// what changes and every write is decided here. Nothing outside the repository
// is touched without a plan file, `--confirm`, an unchanged hash and a backup.
//
// The per-agent facts (the `memory` field) are data in agents.json, shipped
// beside this script; the naming rules they name are code, below.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT, HERE, eol, fail, isoDate, now, out, parseArgs, readText, run } from "./common.mjs";
import { findAgent, loadAgentList } from "./agent-lookup.mjs";
import { checkText, masked, maskPart } from "./secrets.mjs";

const USAGE = `
agent-memory.mjs: the notes agents keep about this project. JSON on stdout.

  node agent-memory.mjs find [--root <dir>] [--folder <path>] [--guess <path>]
      Every agent in agents.json with status local, cloud, none or unknown,
      and for a local one its notes folders: current (this path), worktree
      (another worktree, gone), guess (a moved folder tied only by its name:
      only counted until the person says yes and --guess <its path> names it),
      live-worktree (only counted, sort it from
      there) and named (--folder, for this run only). A secret in a note's
      text is cut to four characters. Also deletes backups over 30 days old.

  node agent-memory.mjs plan --file <decisions.json> --out <dir>
                             [--root <dir>] [--folder <path>] [--guess <path>]
      Checks the decisions and writes <dir>/memory.diff and
      <dir>/memory-plan.json. Changes no project file and no note. Pass the
      same --folder and --guess as find. <dir> is outside the project.

  node agent-memory.mjs apply --plan <memory-plan.json> [--confirm]
      Without --confirm, prints what it would do. With it: the project's
      edits, then a backup of every notes file it changes, then the deletes.
      A file changed since the plan stops the run before anything is written.
      Running it again picks up what was left.

  node agent-memory.mjs restore --backup <dir> [--force]
      Puts the notes files and index lines of one backup back. --force also
      overwrites a note written since; a changed index only gets its lines back.

Exit: 0 ok · 2 bad arguments · 3 not found · 4 invalid decisions or plan ·
5 refused (a secret, a changed file, a link, or a path outside the folders);
"left" then names what was not done.
`;

const INDEX = "MEMORY.md";
const DIFF_FILE = "memory.diff";
const PLAN_FILE = "memory-plan.json";
const KEEP_DAYS = 30;
const WINDOWS = process.platform === "win32";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const fold = (p) => (WINDOWS ? p.toLowerCase() : p);
const samePath = (a, b) => fold(path.resolve(a)) === fold(path.resolve(b));
const isInside = (dir, p) => {
  const r = path.relative(fold(path.resolve(dir)), fold(path.resolve(p)));
  return r === "" || (!path.isAbsolute(r) && r !== ".." && !r.startsWith(".." + path.sep));
};
const plainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const message = (err) => String((err && err.message) || err).split("\n")[0];

function lstat(p) {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
    throw err;
  }
}

// Where macOS and Linux put a drive that can be taken out.
const MOUNT = /^\/(?:Volumes|mnt|(?:run\/)?media\/[^/]+)\/[^/]+/;

/** Whether the drive `p` is on is there. A mount point left missing or empty is a drive that is not. */
function driveIsIn(p) {
  const at = path.resolve(p);
  const mount = WINDOWS ? null : MOUNT.exec(at);
  if (!mount) return fs.existsSync(path.parse(at).root);
  try {
    return fs.readdirSync(mount[0]).length > 0;
  } catch {
    return false;
  }
}

/** Whether nothing is at `p` any more. On a drive that is not plugged in, that cannot be told: not gone. */
const isGone = (p) => !fs.existsSync(p) && driveIsIn(p);

function git(root, ...args) {
  return spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
}

/* --------------------------------------------------------------- blake3 */

// Grok Build names a folder with BLAKE3, which Node does not have. One chunk
// (1,024 bytes) covers any `org/repo` and any path it hashes.
const B3_IV = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
const B3_ORDER = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];
const B3_MIX = [
  [0, 4, 8, 12], [1, 5, 9, 13], [2, 6, 10, 14], [3, 7, 11, 15],
  [0, 5, 10, 15], [1, 6, 11, 12], [2, 7, 8, 13], [3, 4, 9, 14],
];
const CHUNK_START = 1;
const CHUNK_END = 2;
const ROOT = 8;

/** BLAKE3 (default key, 32-byte output) of 0 to 1,024 bytes, as hex. */
export function blake3Hex(bytes) {
  const input = Buffer.from(bytes);
  if (input.length > 1024) throw new RangeError(`blake3Hex takes at most 1024 bytes, got ${input.length}`);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  const blocks = Math.max(1, Math.ceil(input.length / 64));
  let cv = B3_IV;
  for (let b = 0; b < blocks; b++) {
    const part = input.subarray(b * 64, b * 64 + 64);
    const padded = Buffer.alloc(64);
    part.copy(padded);
    let words = Array.from({ length: 16 }, (_, i) => padded.readUInt32LE(i * 4));
    const flags = (b === 0 ? CHUNK_START : 0) | (b === blocks - 1 ? CHUNK_END | ROOT : 0);
    const v = [...cv, ...B3_IV.slice(0, 4), 0, 0, part.length, flags];
    for (let round = 0; round < 7; round++) {
      B3_MIX.forEach(([a, x, c, d], i) => {
        v[a] = (v[a] + v[x] + words[i * 2]) | 0;
        v[d] = rotr(v[d] ^ v[a], 16);
        v[c] = (v[c] + v[d]) | 0;
        v[x] = rotr(v[x] ^ v[c], 12);
        v[a] = (v[a] + v[x] + words[i * 2 + 1]) | 0;
        v[d] = rotr(v[d] ^ v[a], 8);
        v[c] = (v[c] + v[d]) | 0;
        v[x] = rotr(v[x] ^ v[c], 7);
      });
      words = B3_ORDER.map((i) => words[i]);
    }
    cv = v.slice(0, 8).map((x, i) => x ^ v[i + 8]);
  }
  const digest = Buffer.alloc(32);
  cv.forEach((x, i) => digest.writeUInt32LE(x >>> 0, i * 4));
  return digest.toString("hex");
}

/* --------------------------------------------------------- naming rules */

/** A path the way Claude Code names its project folder. */
const flatten = (p) => p.replace(/[^A-Za-z0-9-]/g, "-");

/** `org/repo` from a remote URL, host and protocol stripped; null when it has none. */
function repoIdentity(url) {
  const m = /^[^/:]*@[^/:]+:(.*)$/.exec(url) || /^[a-z][a-z0-9+.-]*:\/\/[^/]*\/(.*)$/i.exec(url);
  if (!m) return null;
  const cleaned = m[1].replace(/(?:\.git)+$/, "").replace(/^\/+|\/+$/g, "");
  return cleaned.includes("/") ? cleaned : null;
}

const slugOf = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40).replace(/^-+|-+$/g, "") || "workspace";

/** The folder that holds an agent's per-project folders. */
function agentRoot(memory, { home, env }) {
  const parts = memory.root.split("/");
  // `~/.grok/x` with GROK_HOME set: the variable replaces the `~/.grok` part.
  const moved = memory.rootEnv && env[memory.rootEnv];
  if (moved) return path.join(moved, ...parts.slice(2));
  return parts[0] === "~" ? path.join(home, ...parts.slice(1)) : path.normalize(memory.root);
}

/** Gemini CLI's registry: `[[project path, folder name], ...]`. */
function geminiProjects(memory, ctx) {
  let projects;
  try {
    projects = JSON.parse(readText(path.join(path.dirname(agentRoot(memory, ctx)), "projects.json"))).projects;
  } catch {}
  if (!plainObject(projects)) return [];
  // The name becomes a path: only Gemini's own shape, so "../x" is never followed.
  return Object.entries(projects).filter(([, slug]) => typeof slug === "string" && /^[a-z0-9-]+$/.test(slug));
}

const NAMING = {
  "claude-path": (memory, repo) => flatten(repo),
  "gemini-projects": (memory, repo, ctx) => {
    const hit = geminiProjects(memory, ctx).find(([p]) => samePath(p, repo));
    return hit ? hit[1] : null;
  },
  "grok-origin": (memory, repo, ctx) => {
    const identity = ctx.origin ? repoIdentity(ctx.origin) : null;
    let source = identity;
    if (!source) {
      try {
        source = fs.realpathSync.native(repo);
      } catch {
        source = repo;
      }
    }
    // A name too long to hash in one chunk means no folder, never a wrong one.
    if (Buffer.byteLength(source) > 1024) return null;
    return `${slugOf(identity ? identity.split("/").pop() : path.basename(source))}-${blake3Hex(source).slice(0, 8)}`;
  },
};

/**
 * Where `agent` keeps its notes for the project at `repo` (an absolute path),
 * or null when its rule finds no folder. `ctx`: `home`, `env` and the `origin`
 * remote URL.
 */
export function folderFor(agent, repo, { home = os.homedir(), env = process.env, origin = null } = {}) {
  const memory = agent.memory;
  const ctx = { home, env, origin };
  const name = NAMING[memory.naming] ? NAMING[memory.naming](memory, repo, ctx) : null;
  return name ? path.join(agentRoot(memory, ctx), name, memory.notes || "") : null;
}

/**
 * Which path a flattened name stands for: `-` may be a separator or any other
 * character, so the disk is walked along every reading. `exists` true: a folder
 * there still has that name. `exists` null: it cannot be told. Otherwise
 * `guess` is the deepest reading found, the rest as written.
 */
function unflatten(flat) {
  const drive = /^([A-Za-z])--(.*)$/.exec(flat);
  let start;
  if (WINDOWS && drive) start = [`${drive[1]}:\\`, drive[2]];
  else if (!WINDOWS && flat.startsWith("-")) start = ["/", flat.slice(1)];
  else return { exists: null };
  // A drive that is not plugged in says nothing about what is on it.
  if (!driveIsIn(start[0])) return { exists: null };
  let guess = start;
  let unsure = false;
  const walk = (dir, rest) => {
    if (rest.length < guess[1].length) guess = [dir, rest];
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (err) {
      if (err.code !== "ENOENT" && err.code !== "ENOTDIR") unsure = true;
      return false;
    }
    return names.some((n) => {
      const f = fold(flatten(n));
      const want = fold(rest);
      if (want === f) return true;
      return want.startsWith(f + "-") && walk(path.join(dir, n), rest.slice(f.length + 1));
    });
  };
  if (walk(...start)) return { exists: true };
  // Off Windows the walk must have reached such a drive before it can say so.
  if (!WINDOWS && /^-(?:Volumes|mnt|(?:run-)?media)-/.test(flat) && !(MOUNT.test(guess[0]) && driveIsIn(guess[0]))) unsure = true;
  return unsure ? { exists: null } : { exists: false, guess: path.join(...guess) };
}

/* ----------------------------------------------------------------- find */

/** The text with every secret cut to four characters, its line count unchanged. */
function maskText(text) {
  const cut = (s) => maskPart(s.trim()) + "\n".repeat((s.match(/\n/g) || []).length);
  // The shared pattern matches a key's first line only; the key is what follows.
  const s = text.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, cut);
  return masked(s, cut);
}

/** The part of `target` below `root` that is a link, or null. */
function linkBelow(root, target) {
  let at = root;
  for (const part of path.relative(root, target).split(path.sep).filter(Boolean)) {
    at = path.join(at, part);
    if (lstat(at)?.isSymbolicLink()) return at;
  }
  return null;
}

/** One notes folder read: null when there is none, `unreadable` when it cannot be. */
function readFolder(folder, root) {
  const found = { notes: [], index: null, skipped: [] };
  try {
    const link = root ? linkBelow(root, folder) : lstat(folder)?.isSymbolicLink() && folder;
    if (link) return { ...found, unreadable: `${link} is a link, and links are never followed` };
    const st = lstat(folder);
    if (!st) return null;
    if (!st.isDirectory()) return { ...found, unreadable: "it is not a folder" };
    const names = fs.readdirSync(folder, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith(".md")).map((e) => e.name).sort();
    for (const file of names) {
      let bytes;
      try {
        bytes = fs.readFileSync(path.join(folder, file));
      } catch (err) {
        // One file nobody may read does not hide the others.
        found.skipped.push({ file, reason: message(err) });
        continue;
      }
      const raw = bytes.toString("utf8");
      const entry = { file, text: maskText(raw), hash: sha256(bytes) };
      if (file === INDEX) {
        found.index = entry;
        continue;
      }
      const { refused, flags } = checkText(raw);
      const shown = flags.filter((f) => FLAGGED.includes(f.pattern)).map((f) => ({ kind: f.pattern }));
      found.notes.push({
        id: sha256(`${folder}\0${file}`).slice(0, 12),
        ...entry,
        ...(refused ? { secret: { kind: refused.pattern, part: refused.part } } : {}),
        ...(shown.length ? { flags: shown } : {}),
      });
    }
    return found;
  } catch (err) {
    return { ...found, unreadable: message(err) };
  }
}

// The personal details that start a note on Personal; names and handles do not.
const FLAGGED = ["email", "phone"];

/** The project: its top folder, the other worktrees and the origin remote. */
function project(rootArg) {
  const given = path.resolve(rootArg || ".");
  if (!lstat(given)) fail(EXIT.NOT_FOUND, "no-root", `There is no folder at ${given}.`, "Pass --root <the project's folder>.");
  const top = git(given, "rev-parse", "--show-toplevel");
  const root = top.status === 0 && top.stdout.trim() ? path.resolve(top.stdout.trim()) : given;
  const origin = git(root, "remote", "get-url", "origin");
  const worktrees = [];
  const list = git(root, "worktree", "list", "--porcelain");
  for (const block of list.status === 0 ? list.stdout.split(/\r?\n\r?\n/) : []) {
    const at = /^worktree (.+)$/m.exec(block);
    if (!at || /^bare$/m.test(block) || samePath(at[1], root)) continue;
    const p = path.resolve(at[1]);
    // A locked worktree may sit on a drive that is not plugged in: not gone.
    worktrees.push({ path: p, gone: isGone(p) && !/^locked/m.test(block) });
  }
  return { root, worktrees, home: os.homedir(), env: process.env, origin: origin.status === 0 ? origin.stdout.trim() : null };
}

/** Folders tied to this project only by its name: `[{ path, belongsTo }]`. */
function guesses(agent, ctx) {
  const memory = agent.memory;
  const base = fold(flatten(path.basename(ctx.root)));
  if (!base) return [];
  if (memory.naming === "gemini-projects") {
    return geminiProjects(memory, ctx)
      .filter(([p]) => fold(flatten(path.basename(p))) === base && isGone(p))
      .map(([p, slug]) => ({ path: path.join(agentRoot(memory, ctx), slug, memory.notes || ""), belongsTo: p }));
  }
  if (memory.naming !== "claude-path") return [];
  const root = agentRoot(memory, ctx);
  let names = [];
  try {
    names = fs.readdirSync(root);
  } catch {}
  const found = [];
  for (const name of names) {
    if (!fold(name).endsWith("-" + base) || !lstat(path.join(root, name, memory.notes || ""))) continue;
    const old = unflatten(name);
    if (old.exists === false) found.push({ path: path.join(root, name, memory.notes || ""), belongsTo: old.guess });
  }
  return found;
}

/** This script as the person would run it. */
const command = (...args) => ["node", fileURLToPath(import.meta.url), ...args].map((a) => (/^[\w.-]+$/.test(a) ? a : `"${a}"`)).join(" ");

/**
 * Every agent and its notes folders, plus `allowed`: the folders `apply` may
 * change, by path. A live worktree's folder is never one of them, and a guessed
 * one only when `confirmed` names it.
 */
function sweep(ctx, named = [], confirmed = []) {
  const { builtins, templates, warnings } = loadAgentList({ dir: HERE });
  const known = [...builtins, ...templates];
  if (!known.length) fail(EXIT.NOT_FOUND, "no-agent-list", `The agent list beside this script cannot be read: ${warnings.join("; ")}.`, "The skill install is incomplete; reinstall the Plan2Code skills.");
  const allowed = new Map();
  const seen = new Set();
  const add = (folders, folder, label, belongsTo, pathGone, agent, root) => {
    if (!folder || seen.has(fold(folder))) return;
    seen.add(fold(folder));
    const read = readFolder(folder, root);
    if (!read && label !== "named") return;
    const entry = { path: folder, label, belongsTo, pathGone };
    const said = label === "guess" && confirmed.some((c) => fold(c) === fold(folder));
    const flags = () => (label === "named" ? ["--folder", folder] : said ? ["--guess", folder] : []);
    const unreadable = read ? read.unreadable : "there is no folder here";
    if (unreadable) entry.unreadable = { reason: unreadable, command: command("find", "--root", ctx.root, ...flags()) };
    if (read?.skipped.length) entry.skipped = read.skipped.map((s) => ({ ...s, command: command("find", "--root", ctx.root, ...flags()) }));
    // Another project's notes may sit there: counted, never read out, until the person says.
    if (label === "live-worktree" || (label === "guess" && !said)) {
      if (read.notes.length || unreadable || entry.skipped) folders.push({ ...entry, noteCount: read.notes.length });
      return;
    }
    if (!unreadable) allowed.set(fold(folder), { agent: agent ? agent.id : "named", indexKind: agent ? agent.memory.index : "none" });
    const notes = read ? read.notes : [];
    // A leftover folder with nothing in it is not worth a question.
    if (!notes.length && !unreadable && !entry.skipped && (label === "worktree" || label === "guess")) return;
    folders.push({ ...entry, noteCount: notes.length, index: read ? read.index : null, notes });
  };

  const agents = known.map((agent) => {
    const memory = agent.memory;
    const entry = { id: agent.id, name: agent.name, status: memory ? memory.where : "unknown", folders: [] };
    if (entry.status === "cloud" && findAgent(agent).state !== "missing") {
      entry.reviewUrl = memory.reviewUrl;
      if (memory.unconfirmed) entry.unconfirmed = true;
    }
    if (entry.status !== "local") return entry;
    entry.index = memory.index;
    const root = agentRoot(memory, ctx);
    add(entry.folders, folderFor(agent, ctx.root, ctx), "current", ctx.root, false, agent, root);
    for (const w of ctx.worktrees) {
      // Two paths can flatten to one name: a live folder's notes are not this worktree's.
      if (w.gone && memory.naming === "claude-path" && unflatten(flatten(w.path)).exists) continue;
      add(entry.folders, folderFor(agent, w.path, ctx), w.gone ? "worktree" : "live-worktree", w.path, w.gone, agent, root);
    }
    for (const g of guesses(agent, ctx)) add(entry.folders, g.path, "guess", g.belongsTo, true, agent, root);
    return entry;
  });

  // The person's own agents: one that is a known agent under another name is not new.
  let custom;
  try {
    custom = JSON.parse(readText(path.join(ctx.home, ".plan2code", "agents.json"))).agents;
  } catch {}
  for (const c of Array.isArray(custom) ? custom : []) {
    if (!plainObject(c) || typeof c.id !== "string" || known.some((k) => k.id === c.id || k.command === c.command)) continue;
    agents.push({ id: c.id, name: String(c.name || c.id), status: "unknown", folders: [] });
  }

  if (named.length) {
    const entry = { id: "named", name: "The folder you named", status: "local", index: "none", folders: [] };
    for (const folder of named) {
      if (isInside(realish(ctx.root), realish(folder))) fail(EXIT.REFUSED, "folder-in-project", `${folder} is inside the project, so its files are not an agent's own notes.`, "Name the folder outside the project where the agent keeps its notes.");
      add(entry.folders, folder, "named", folder, false, null, null);
    }
    agents.push(entry);
  }
  return { agents, allowed };
}

const resolved = (list) => (list || []).map((f) => path.resolve(f.replace(/^~(?=$|[\\/])/, os.homedir())));

function findCommand(args) {
  const ctx = project(args.root);
  const { agents } = sweep(ctx, resolved(args.folder), resolved(args.guess));
  const log = git(ctx.root, "log", "--format=%ae");
  const authors = log.status === 0 ? new Set(log.stdout.toLowerCase().split(/\r?\n/).filter(Boolean)).size : 0;
  out({ ok: true, root: ctx.root, agents, authors, swept: sweepBackups() });
}

/* -------------------------------------------------------------- backups */

const backupsDir = () => path.join(os.homedir(), ".plan2code", "memory-backups");
const BACKUP_NAME = /^(\d{4})-(\d{2})-(\d{2})-.*[^. ]$/;

/** Delete backup folders over 30 days old by both their name and their age. */
function sweepBackups() {
  const dir = backupsDir();
  const swept = [];
  let names = [];
  try {
    if (lstat(dir)?.isDirectory()) names = fs.readdirSync(dir);
  } catch {}
  const oldest = now().getTime() - KEEP_DAYS * 24 * 60 * 60 * 1000;
  for (const name of names) {
    const m = BACKUP_NAME.exec(name);
    const at = path.join(dir, name);
    try {
      const st = lstat(at);
      if (!m || !st || !st.isDirectory() || new Date(+m[1], +m[2] - 1, +m[3]).getTime() >= oldest || st.mtimeMs >= oldest) continue;
      fs.rmSync(at, { recursive: true });
      swept.push(at);
    } catch {}
  }
  return swept;
}

function readManifest(dir) {
  try {
    const m = JSON.parse(readText(path.join(dir, "manifest.json")));
    return plainObject(m) && Array.isArray(m.files) ? m : null;
  } catch {
    return null;
  }
}

/** `base`, or `base-2` and up when another run already holds it. */
function backupFor(base, planId) {
  for (let n = 1; ; n++) {
    const dir = n === 1 ? base : `${base}-${n}`;
    if (!lstat(dir) || (planId && readManifest(dir)?.plan === planId)) return dir;
  }
}

/* ----------------------------------------------------------- repo edits */

// Lines keep their own line ending, so an edit never touches its neighbors.
const rawLines = (text) => text.match(/[^\n]*\n|[^\n]+$/g) || [];
const bare = (line) => line.replace(/\r?\n$/, "");
const textLines = (text) => text.replace(/^(?:[ \t]*\r?\n)+|\s+$/g, "").split(/\r?\n/);
const isBlank = (line) => !line.trim();
const isItem = (line) => /^\s*(?:[-*+]|\d+[.)])\s/.test(line);

/** Every heading outside a code fence: `[{ at, level, text }]`. */
function headings(lines) {
  const found = [];
  let fence = null;
  lines.forEach((raw, at) => {
    const line = bare(raw).replace(/^\uFEFF/, "");
    const mark = /^\s*(`{3,}(?!.*`)|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (mark && mark[1].startsWith(fence) && !mark[2].trim()) fence = null;
    } else if (mark) fence = mark[1];
    else {
      const h = /^(#{1,6})\s+\S/.exec(line);
      if (h) found.push({ at, level: h[1].length, text: line.trim() });
    }
  });
  return found;
}

/** The new text of `lines` under `edits`, and the operations a diff shows. */
function render(lines, edits) {
  const nl = eol(lines.join(""));
  const at = new Map(edits.map((e) => [e.line, e]));
  const ops = [];
  // Only the last line of a list may go without a line ending, never one before it.
  const put = (list, end) => list.forEach((s, k) => ops.push(["+", s + (end || (k < list.length - 1 ? nl : ""))]));
  put(at.get(-1)?.insert || [], nl);
  lines.forEach((raw, i) => {
    const e = at.get(i);
    const end = raw.slice(bare(raw).length);
    const insert = e?.insert || [];
    // A last line with no line ending gains one before anything can follow it.
    if (e && (e.replace || (!end && insert.length))) {
      ops.push(["-", raw]);
      put(e.replace || [raw], end || (insert.length ? nl : ""));
    } else ops.push([" ", raw]);
    put(insert, end || nl);
  });
  return { ops, text: ops.filter(([t]) => t !== "-").map(([, s]) => s).join("") };
}

/** One file's unified diff, secrets cut. */
function fileDiff(file, ops, created) {
  // Each side is masked whole, so a key over several lines is cut on all of them.
  const shown = ops.map(([, s]) => s);
  for (const side of ["-", "+"]) {
    const on = ops.map((o, i) => [o, i]).filter(([[t]]) => t === " " || t === side);
    const masked = maskText(on.map(([[, s]]) => bare(s)).join("\n")).split("\n");
    on.forEach(([[, s], i], k) => {
      if (masked[k] !== bare(s)) shown[i] = masked[k] + s.slice(bare(s).length);
    });
  }
  const near = ops.map((_, i) => ops.slice(Math.max(0, i - 3), i + 4).some(([t]) => t !== " "));
  let text = `diff --git a/${file} b/${file}\n${created ? "new file mode 100644\n--- /dev/null" : `--- a/${file}`}\n+++ b/${file}\n`;
  let [oldNo, newNo] = [1, 1];
  for (let i = 0; i < ops.length; ) {
    if (!near[i]) {
      oldNo++;
      newNo++;
      i++;
      continue;
    }
    let j = i;
    while (j < ops.length && near[j]) j++;
    const hunk = ops.slice(i, j);
    const olds = hunk.filter(([t]) => t !== "+").length;
    const news = hunk.filter(([t]) => t !== "-").length;
    text += `@@ -${olds ? oldNo : oldNo - 1},${olds} +${news ? newNo : newNo - 1},${news} @@\n`;
    hunk.forEach(([t], k) => {
      const line = shown[i + k];
      text += t + bare(line) + "\n" + (line.endsWith("\n") ? "" : "\\ No newline at end of file\n");
    });
    oldNo += olds;
    newNo += news;
    i = j;
  }
  return text;
}

/** The line edits for one file's inserts and replacements; problems are added to `problems`. */
function editsFor(file, lines, inserts, replaces, isPersonal, problems) {
  const edits = new Map();
  const edit = (line) => edits.get(line) || edits.set(line, { line }).get(line);
  for (const { where, before, after } of replaces) {
    let hits = lines.flatMap((l, i) => (bare(l) === before ? [i] : []));
    // hard-lines prints a line without its indent, so that form is found too.
    if (!hits.length) hits = lines.flatMap((l, i) => (l.trim() && l.trim() === before.trim() ? [i] : []));
    if (hits.length !== 1) {
      problems.push(`${where}: "before" is in ${file} ${hits.length} times, not once`);
      continue;
    }
    const e = edit(hits[0]);
    if (e.replace) {
      problems.push(`${where}: another entry already replaces that line of ${file}`);
      continue;
    }
    const old = bare(lines[hits[0]]);
    const indent = old === before || /^\s/.test(after) ? "" : /^\s*/.exec(old)[0];
    e.replace = after === "" ? [] : after.replace(/\s+$/, "").split(/\r?\n/).map((l, i) => (i ? l : indent + l));
  }
  const all = headings(lines);
  for (const { where, heading, text } of inserts) {
    let last = lines.length - 1;
    let floor = -1;
    if (heading) {
      const hits = all.filter((h) => h.text === heading.trim());
      if (hits.length !== 1) {
        problems.push(`${where}: the heading "${maskText(heading)}" is in ${file} ${hits.length} times, not once`);
        continue;
      }
      const next = all.find((h) => h.at > hits[0].at && h.level <= hits[0].level);
      if (next) last = next.at - 1;
      floor = hits[0].at;
    } else if (!isPersonal) {
      problems.push(`${where}: insert.heading is missing`);
      continue;
    }
    while (last > floor && isBlank(lines[last])) last--;
    const e = edit(last);
    const add = textLines(text);
    const before = e.insert ? e.insert[e.insert.length - 1] : last >= 0 ? bare(lines[last]) : "";
    // An item joins the list it follows; anything else starts its own block.
    const joins = isItem(add[0]) && (isItem(before) || (/^\s+\S/.test(before) && last > floor));
    e.insert = [...(e.insert || []), ...(joins || !before ? [] : [""]), ...add];
  }
  for (const e of edits.values()) {
    if (e.insert && lines[e.line + 1] !== undefined && !isBlank(lines[e.line + 1])) e.insert.push("");
  }
  return [...edits.values()].sort((a, b) => a.line - b.line);
}

/** Why `file` (project-relative) may not be written, or null. */
function repoPathProblem(root, file) {
  try {
    const at = path.join(root, file);
    if (!isInside(root, at)) return "is outside the project";
    const link = linkBelow(root, at);
    if (link) return "is a link or sits behind one";
    const st = lstat(at);
    if (!st) return null;
    if (!st.isFile()) return "is not a file";
    if (!fs.readdirSync(path.dirname(at)).includes(path.basename(at))) return "is spelled with other capitals on disk";
    return null;
  } catch (err) {
    return `cannot be read (${message(err)})`;
  }
}

/** A UTF-8 file's text, or null when writing it back would change other bytes. */
function utf8(bytes) {
  const text = bytes.toString("utf8");
  return Buffer.from(text, "utf8").equals(bytes) ? text : null;
}

/* ----------------------------------------------------------------- plan */

const CHOICES = { notes: ["repo", "personal", "leave", "delete"], hardLines: ["soften", "keep", "leave"] };
const filled = (v) => typeof v === "string" && v.trim() !== "";

/** The decisions file's entries in one shape, with every problem named. */
function readDecisions(file, notes, problems) {
  const text = readText(path.resolve(file));
  if (text === null) fail(EXIT.NOT_FOUND, "no-decisions", `There is no decisions file at ${file}.`, "Write it first, outside the project.");
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    // The parser's own message quotes the text, which may hold a secret.
    fail(EXIT.INVALID, "bad-decisions", "The decisions file is not valid JSON.", "Write it again.", { problems: ["not valid JSON"] });
  }
  if (!plainObject(data)) fail(EXIT.INVALID, "bad-decisions", "The decisions file is not an object.", "Write { notes, hardLines, personal }.", { problems: ["not an object"] });
  const list = (key) => {
    if (data[key] === undefined) return [];
    if (Array.isArray(data[key])) return data[key];
    problems.push(`${key} is not a list`);
    return [];
  };

  let personal = null;
  if (data.personal !== undefined && data.personal !== null) {
    const p = data.personal;
    const at = plainObject(p) && filled(p.path) ? path.posix.normalize(p.path.replace(/\\/g, "/")) : "";
    const inGit = at.split("/").some((s) => s.toLowerCase() === ".git");
    if (!/^[\p{L}\p{N}._/ -]+\.md$/u.test(at) || inGit || at.startsWith("/") || at.startsWith("../")) problems.push("personal.path must name a .md file inside the project");
    // Only the default name is excused there, so another would later be offered for removal.
    else if (/^\.agents-docs\//i.test(at) && at !== ".agents-docs/AGENTS-personal.md") problems.push("personal.path in .agents-docs/ must be AGENTS-personal.md");
    else personal = { path: at, create: p.create === true, gitignore: p.gitignore === true };
  }

  const edits = [];
  const target = (where, value, isPersonal) => {
    const f = path.posix.normalize(String(value).replace(/\\/g, "/"));
    if (isPersonal ? personal && f === personal.path : f === "AGENTS.md" || /^\.agents-docs\/[^/]+\.md$/.test(f)) return f;
    problems.push(isPersonal ? `${where}: a personal note goes into personal.path` : `${where}: ${f} is not AGENTS.md or a file in .agents-docs/`);
    return null;
  };
  const replacement = (where, r, by, isPersonal) => {
    if (!plainObject(r) || !filled(r.file) || !filled(r.before) || typeof r.after !== "string" || /\n/.test(r.before)) {
      problems.push(`${where}: replace needs file, before (one line) and after`);
      return;
    }
    const f = target(where, r.file, isPersonal);
    if (f) edits.push({ where, by, file: f, before: r.before, after: r.after, isPersonal });
  };

  const gone = [];
  const taken = new Set();
  list("notes").forEach((n, i) => {
    const where = `notes[${i}]`;
    if (!plainObject(n) || !CHOICES.notes.includes(n.choice)) return problems.push(`${where}: choice must be one of ${CHOICES.notes.join(", ")}`);
    if (!notes.has(n.note)) return problems.push(`${where}: find lists no note with id ${JSON.stringify(n.note)}`);
    if (taken.has(n.note)) return problems.push(`${where}: note ${n.note} is decided twice`);
    taken.add(n.note);
    if (n.choice !== "leave" && n.hash === undefined) return problems.push(`${where}: note ${n.note} needs the hash find gave it`);
    if (n.choice !== "leave" && n.hash !== notes.get(n.note)) return problems.push(`${where}: note ${n.note} changed since find; show it again`);
    if (n.choice === "leave" || n.choice === "delete") {
      if (n.insert || n.replace) problems.push(`${where}: ${n.choice} takes no insert or replace`);
      if (n.choice === "delete") gone.push(n.note);
      return;
    }
    gone.push(n.note);
    const isPersonal = n.choice === "personal";
    if (Boolean(n.insert) === Boolean(n.replace)) return problems.push(`${where}: ${n.choice} needs either insert or replace`);
    if (n.replace) return replacement(where, n.replace, { note: n.note }, isPersonal);
    if (!plainObject(n.insert) || !filled(n.insert.file) || !filled(n.insert.text) || (n.insert.heading !== undefined && !filled(n.insert.heading))) {
      return problems.push(`${where}: insert needs file, heading and text`);
    }
    const f = target(where, n.insert.file, isPersonal);
    if (f) edits.push({ where, by: { note: n.note }, file: f, heading: n.insert.heading, text: n.insert.text, isPersonal });
  });
  list("hardLines").forEach((h, i) => {
    const where = `hardLines[${i}]`;
    if (!plainObject(h) || !filled(h.line) || !CHOICES.hardLines.includes(h.choice)) return problems.push(`${where}: needs line, and choice as one of ${CHOICES.hardLines.join(", ")}`);
    if (h.choice !== "leave") replacement(where, h.replace, { line: h.line }, false);
  });
  return { edits, gone, personal };
}

const ignoreLines = (root) => (readText(path.join(root, ".gitignore")) || "").split(/\r?\n/).map((l) => l.trim());

/** Whether git leaves `file` out: `now`, and `after` once its .gitignore line is added. */
function ignored(root, file, adding) {
  const r = git(root, "check-ignore", "-v", "--", file);
  if (r.status !== 0 && r.status !== 1) {
    const listed = ignoreLines(root).includes(file);
    return { now: listed, after: listed || adding };
  }
  // A file git already tracks stays tracked, whatever .gitignore says.
  const tracked = git(root, "ls-files", "--error-unmatch", "--", file).status === 0;
  // -v names the deciding pattern, a "!" one that brings the file back included.
  const kept = r.status === 0 && /:\d+:!/.test(r.stdout);
  const listed = r.status === 0 && !kept;
  return { now: listed && !tracked, after: !tracked && !kept && (listed || adding) };
}

function personalTemplate(file) {
  const up = path.posix.relative(path.posix.dirname(file), "AGENTS.md");
  return `# Personal notes\n> Part of [AGENTS.md](${up}): project guidance for AI coding agents. This file is yours alone and stays out of git.\n`;
}

/** The project's edits as plan entries plus the diff that shows them. */
function planRepo(root, { edits, personal }, problems) {
  const files = new Map();
  for (const e of edits) files.set(e.file, [...(files.get(e.file) || []), e]);
  if (personal?.create && !files.has(personal.path)) files.set(personal.path, []);
  const repo = [];
  let diff = "";
  // The plan holds the edits, not the file: a secret already in it is not copied.
  const entry = (file, bytes, ops, text, edits, start) => {
    diff += fileDiff(file, ops, bytes === null);
    repo.push({ file, sha256: bytes === null ? null : sha256(bytes), after: sha256(text), edits, ...(bytes === null ? { start } : {}) });
  };
  for (const [file, list] of files) {
    const bad = repoPathProblem(root, file);
    if (bad) {
      problems.push(`${file} ${bad}`);
      continue;
    }
    const isPersonal = file === personal?.path;
    const missing = !lstat(path.join(root, file));
    if (missing && !(isPersonal && personal.create)) {
      problems.push(isPersonal ? `${file} does not exist: set personal.create` : `${file} does not exist`);
      continue;
    }
    const bytes = missing ? null : fs.readFileSync(path.join(root, file));
    let text = missing ? personalTemplate(file) : utf8(bytes);
    if (text === null) {
      problems.push(`${file} is not UTF-8 text`);
      continue;
    }
    if (missing) {
      // A new file has no sections yet: it gets the ones its notes ask for.
      const asked = new Set(list.filter((e) => e.heading).map((e) => e.heading.trim()));
      asked.delete("# Personal notes");
      for (const h of asked) text += `\n${h}\n`;
    }
    const lines = rawLines(text);
    const fileEdits = editsFor(file, lines, list.filter((e) => e.text !== undefined), list.filter((e) => e.before !== undefined), isPersonal, problems);
    if (!missing && !fileEdits.length) continue;
    const done = render(lines, fileEdits);
    entry(file, bytes, missing ? rawLines(done.text).map((l) => ["+", l]) : done.ops, done.text, fileEdits, text);
  }
  if (personal?.gitignore && !ignored(root, personal.path, false).now && !ignoreLines(root).includes(personal.path)) {
    const bad = repoPathProblem(root, ".gitignore");
    const bytes = !bad && lstat(path.join(root, ".gitignore")) ? fs.readFileSync(path.join(root, ".gitignore")) : null;
    const text = bytes === null ? "" : utf8(bytes);
    if (bad || text === null) problems.push(`.gitignore ${bad || "is not UTF-8 text"}`);
    else {
      const lines = rawLines(text);
      const edits = [{ line: lines.length - 1, insert: [personal.path] }];
      const done = render(lines, edits);
      entry(".gitignore", bytes, done.ops, done.text, edits, text);
    }
  }
  return { repo, diff };
}

/** The one index line that names a note: `{ line, sha256, text }` (text masked), `{ reason }`, or null for none. */
function indexLine(lines, file, others) {
  const names = (line, f) =>
    [f, encodeURI(f)].some((n) => new RegExp(`(?<![\\p{L}\\p{N}_./\\\\-])(?:\\./)?${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_-])`, "u").test(line));
  const hits = lines.flatMap((l, i) => (names(l, file) ? [i] : []));
  if (!hits.length) return null;
  if (hits.length > 1) return { reason: `${hits.length} lines name it` };
  const text = bare(lines[hits[0]]);
  if (lines.filter((l) => bare(l) === text).length > 1) return { reason: "its line is there more than once" };
  if (others.some((o) => names(text, o))) return { reason: "its line also names a note that stays" };
  return { line: hits[0] + 1, sha256: sha256(text), text: maskText(text) };
}

/** Per folder, the notes files to delete and the index lines that go with them. */
function planOutside(agents, gone) {
  const outside = [];
  for (const agent of agents) {
    for (const f of agent.folders) {
      const going = (f.notes || []).filter((n) => gone.includes(n.id));
      if (!going.length) continue;
      const entry = { agent: agent.id, folder: f.path, label: f.label, belongsTo: f.belongsTo, pathGone: f.pathGone, files: going.map((n) => ({ file: n.file, sha256: n.hash })), index: null, indexKept: [] };
      const noIndex = (f.skipped || []).find((s) => s.file === INDEX);
      if (agent.index === "hand-kept" && noIndex) entry.indexKept = going.map((n) => ({ file: n.file, reason: `the index cannot be read (${noIndex.reason})` }));
      if (agent.index === "hand-kept" && f.index) {
        const text = utf8(fs.readFileSync(path.join(f.path, INDEX)));
        const lines = rawLines(text || "");
        // A note that could not be read stays too.
        const staying = [...f.notes.filter((n) => !gone.includes(n.id)), ...(f.skipped || [])].map((n) => n.file);
        const drop = [];
        for (const n of going) {
          const hit = text === null ? { reason: "the index is not UTF-8 text" } : indexLine(lines, n.file, staying);
          if (hit?.reason) entry.indexKept.push({ file: n.file, reason: hit.reason });
          // One line may name two notes that both go.
          else if (hit) {
            const same = drop.find((d) => d.line === hit.line);
            if (same) same.for.push(n.file);
            else drop.push({ ...hit, for: [n.file] });
          }
        }
        if (drop.length) entry.index = { file: INDEX, sha256: f.index.hash, lines: drop };
      }
      outside.push(entry);
    }
  }
  return outside;
}

const summary = (plan) => ({
  planFile: plan.planFile,
  diff: plan.diff,
  repo: plan.repo.map((r) => r.file),
  outside: plan.outside.map((o) => ({
    agent: o.agent,
    folder: o.folder,
    belongsTo: o.belongsTo,
    pathGone: o.pathGone,
    files: o.files.map((f) => f.file),
    indexLines: o.index ? o.index.lines.map((l) => l.text) : [],
    indexKept: o.indexKept,
  })),
  backup: plan.backup,
  refused: [],
  flagged: plan.flagged,
});

const planId = ({ id, ...rest }) => sha256(JSON.stringify(rest)).slice(0, 16);

/** A path as it really is, through its nearest folder that exists. */
function realish(p) {
  let at = path.resolve(p);
  const rest = [];
  while (!fs.existsSync(at) && path.dirname(at) !== at) {
    rest.unshift(path.basename(at));
    at = path.dirname(at);
  }
  return path.join(fs.existsSync(at) ? fs.realpathSync.native(at) : at, ...rest);
}

function planCommand(args) {
  if (!args.file || !args.out) fail(EXIT.USAGE, "missing-flag", "plan needs --file <decisions.json> and --out <dir>.", "Run with --help for usage.");
  const ctx = project(args.root);
  const outDir = path.resolve(args.out);
  if (isInside(realish(ctx.root), realish(outDir))) fail(EXIT.REFUSED, "out-in-project", "--out is inside the project, and a plan is never saved there.", "Use the console's session folder or the OS temp folder.");
  const named = resolved(args.folder);
  const guessed = resolved(args.guess);
  const { agents, allowed } = sweep(ctx, named, guessed);
  if ([...allowed.keys()].some((f) => isInside(realish(f), realish(outDir)))) fail(EXIT.REFUSED, "out-in-notes", "--out is inside a notes folder.", "Use the console's session folder or the OS temp folder.");

  const notes = new Map(agents.flatMap((a) => a.folders.flatMap((f) => (f.notes || []).map((n) => [n.id, n.hash]))));
  const problems = [];
  const decisions = readDecisions(args.file, notes, problems);
  const { personal } = decisions;

  const refused = [];
  const flagged = [];
  const staysPrivate = personal && ignored(ctx.root, personal.path, personal.gitignore).after;
  for (const e of decisions.edits) {
    if (e.isPersonal && staysPrivate) continue;
    // A new file gets the heading written into it too. Each is checked alone.
    const seen = [e.text ?? e.after, e.heading].filter(Boolean).map(checkText);
    const secret = seen.find((s) => s.refused)?.refused;
    if (secret) refused.push({ ...e.by, kind: secret.pattern, part: secret.part });
    for (const f of seen.flatMap((s) => s.flags)) {
      if (FLAGGED.includes(f.pattern) && !flagged.some((x) => x.kind === f.pattern && (x.note || x.line) === (e.by.note || e.by.line))) flagged.push({ ...e.by, kind: f.pattern });
    }
  }
  if (refused.length) {
    fail(EXIT.REFUSED, "secret", `${refused.length} text(s) headed for a checked-in file hold a secret.`, "Reword each one, or pick Personal, Leave or Delete for it, then plan again.", { refused, flagged });
  }

  const { repo, diff } = planRepo(ctx.root, decisions, problems);
  if (problems.length) fail(EXIT.INVALID, "bad-decisions", `The decisions file has ${problems.length} problem(s).`, "Fix each one and plan again.", { problems });

  const outside = planOutside(agents, decisions.gone);
  const plan = {
    v: 1,
    root: ctx.root,
    named,
    guessed,
    repo,
    outside,
    backup: outside.length ? backupFor(path.join(backupsDir(), `${isoDate()}-${(path.basename(ctx.root) || "project").replace(/[. ]+$/, "")}`)) : null,
    flagged,
    planFile: path.join(outDir, PLAN_FILE),
    diff: diff ? path.join(outDir, DIFF_FILE) : null,
  };
  plan.id = planId(plan);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, DIFF_FILE), diff);
  fs.writeFileSync(plan.planFile, JSON.stringify(plan, null, 2) + "\n", { mode: 0o600 });
  out({ ok: true, ...summary(plan) });
}

/* ---------------------------------------------------------------- apply */

function readPlan(file) {
  const text = readText(path.resolve(file));
  if (text === null) fail(EXIT.NOT_FOUND, "no-plan", `There is no plan file at ${file}.`, "Run plan first.");
  let plan;
  try {
    plan = JSON.parse(text);
  } catch {}
  if (!plainObject(plan) || plan.v !== 1 || plan.id !== planId(plan)) fail(EXIT.INVALID, "bad-plan", "The plan file is not one this script wrote, or was changed since.", "Run plan again.");
  return plan;
}

/** `{ sha }` (null when the file is missing) or `{ error }` when it cannot be read. */
function stateOf(file) {
  try {
    return { sha: lstat(file) ? sha256(fs.readFileSync(file)) : null };
  } catch (err) {
    return { error: message(err) };
  }
}

/** Why a notes file may not be written or deleted, or null: checked right before each one. */
function outsideProblem(allowed, folder, file) {
  if (!allowed.has(fold(folder))) return "its folder is not one of this project's notes folders";
  if (file !== path.basename(file) || !file.endsWith(".md")) return "it is not a notes file directly in the folder";
  try {
    const st = lstat(path.join(folder, file));
    if (!st) return "it is no longer there";
    if (st.isSymbolicLink()) return "it is a link";
    if (!st.isFile()) return "it is not a regular file";
    if (!samePath(fs.realpathSync.native(path.join(folder, file)), path.join(fs.realpathSync.native(folder), file))) return "it is really somewhere else";
    return null;
  } catch (err) {
    return message(err);
  }
}

function applyCommand(args) {
  if (!args.plan) fail(EXIT.USAGE, "missing-flag", "apply needs --plan <memory-plan.json>.", "Run with --help for usage.");
  const plan = readPlan(args.plan);
  if (!args.confirm) return out({ ok: true, dryRun: true, ...summary(plan) });

  const { root } = plan;
  const backup = plan.backup && backupFor(plan.backup, plan.id);
  const manifest = (backup && readManifest(backup)) || { v: 1, plan: plan.id, root, written: now().toISOString(), files: [] };
  const saved = (p) => manifest.files.find((f) => f.original === p);

  // Everything is checked before anything is written. A file already in its
  // finished state landed on an earlier, interrupted run.
  const changed = [];
  const repo = plan.repo.filter((r) => {
    const { sha, error } = stateOf(path.join(root, r.file));
    if (sha === r.after) return false;
    if (error || sha !== r.sha256) changed.push(r.file);
    return true;
  });
  const outside = plan.outside.map((o) => {
    const pending = (file, sha) => {
      const at = path.join(o.folder, file);
      const s = stateOf(at);
      // An earlier run of this plan left it that way: a note gone, an index shorter.
      const landed = !s.error && s.sha !== sha && saved(at)?.after === s.sha;
      if (!s.error && s.sha !== sha && !landed) changed.push(at);
      return { sha: s.sha, landed };
    };
    const files = o.files.filter((f) => !pending(f.file, f.sha256).landed);
    return { ...o, files, indexSha: o.index && pending(INDEX, o.index.sha256).sha };
  });
  if (changed.length) fail(EXIT.REFUSED, "changed-since-plan", `${changed.length} file(s) changed since the plan, so nothing was written.`, "Run plan again and show the person the new change.", { changed, landed: [], left: [] });

  const landed = [];
  const left = [];
  const retry = command("apply", "--plan", path.resolve(args.plan), "--confirm");
  const leave = (p, reason) => left.push({ path: p, reason, command: retry });
  const finish = () => {
    const result = { landed, left, backup: manifest.files.length ? backup : null, restore: manifest.files.length ? command("restore", "--backup", backup) : null };
    if (left.length) fail(EXIT.REFUSED, "left-some", `${left.length} part(s) were left undone.`, "Tell the person what was left and why; each entry's command tries it again.", result);
    out({ ok: true, ...result });
  };

  for (const r of repo) {
    const at = path.join(root, r.file);
    try {
      const bad = repoPathProblem(root, r.file);
      if (bad) throw new Error(`${r.file} ${bad}`);
      const start = r.sha256 === null ? r.start : fs.readFileSync(at, "utf8");
      const { text } = render(rawLines(start), r.edits);
      if (sha256(text) !== r.after) throw new Error("it changed while this ran");
      fs.mkdirSync(path.dirname(at), { recursive: true });
      fs.writeFileSync(at, text);
      landed.push({ path: r.file, did: r.sha256 === null ? "created" : "edited" });
    } catch (err) {
      leave(r.file, message(err));
    }
  }
  // A note leaves its folder only once every project edit is on disk.
  if (left.length) {
    for (const o of outside) for (const f of o.files) leave(path.join(o.folder, f.file), "not deleted, because a project edit did not land");
    return finish();
  }

  const { allowed } = sweep(project(root), plan.named, plan.guessed);
  const save = () => fs.writeFileSync(path.join(backup, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
  // Copies one file as it is now, unless an earlier run already has it.
  const copy = (o, n, file, sha) => {
    const original = path.join(o.folder, file);
    const bad = outsideProblem(allowed, o.folder, file);
    if (bad) throw new Error(bad);
    const bytes = fs.readFileSync(original);
    if (sha256(bytes) !== sha) throw new Error("it changed while this ran");
    if (saved(original)) return;
    const name = `${n + 1}-${o.agent}/${file}`;
    // A note may hold a secret, so its copy is for this person's eyes only.
    fs.mkdirSync(path.join(backup, path.dirname(name)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(backup, name), bytes, { mode: 0o600 });
    // `after` is what the run leaves behind: nothing for a note, a hash for the index.
    manifest.files.push({ copy: name, original, folder: o.folder, agent: o.agent, kind: file === INDEX ? "index" : "note", sha256: sha, mode: fs.statSync(original).mode & 0o777, after: sha, removed: [] });
  };

  // Every copy first, across all folders, then the first delete.
  const ready = outside.map((o, n) => {
    const files = [];
    let index = Boolean(o.index);
    for (const f of o.files) {
      try {
        copy(o, n, f.file, f.sha256);
        files.push(f);
      } catch (err) {
        leave(path.join(o.folder, f.file), message(err));
      }
    }
    try {
      if (index) copy(o, n, INDEX, o.indexSha);
    } catch (err) {
      leave(path.join(o.folder, INDEX), message(err));
      index = false;
    }
    return { ...o, files, index: index ? o.index : null };
  });
  if (manifest.files.length) {
    try {
      save();
    } catch (err) {
      for (const o of ready) for (const f of o.files) leave(path.join(o.folder, f.file), `the backup could not be written (${message(err)})`);
      return finish();
    }
  }

  for (const o of ready) {
    for (const f of o.files) {
      const at = path.join(o.folder, f.file);
      try {
        const bad = outsideProblem(allowed, o.folder, f.file);
        if (bad) throw new Error(bad);
        if (stateOf(at).sha !== f.sha256) throw new Error("it changed while this ran");
        saved(at).after = null;
        save();
        fs.unlinkSync(at);
        landed.push({ path: at, did: "deleted" });
      } catch (err) {
        if (saved(at) && lstat(at)) saved(at).after = saved(at).sha256;
        leave(at, message(err));
      }
    }
    if (!o.index) continue;
    const at = path.join(o.folder, INDEX);
    try {
      // A line goes only when every note it names is gone.
      const due = o.index.lines.filter((l) => l.for.every((f) => !lstat(path.join(o.folder, f))));
      const lines = rawLines(fs.readFileSync(at, "utf8"));
      const drop = due.map((l) => ({ ...l, at: lines.flatMap((x, i) => (sha256(bare(x)) === l.sha256 ? [i] : [])) })).filter((l) => l.at.length === 1);
      if (!drop.length) continue;
      const bad = outsideProblem(allowed, o.folder, INDEX);
      if (bad) throw new Error(bad);
      if (stateOf(at).sha !== o.indexSha) throw new Error("it changed while this ran");
      const text = lines.filter((_, i) => !drop.some((d) => d.at[0] === i)).join("");
      const entry = saved(at);
      entry.removed.push(...drop.map((d) => ({ line: d.line, text: bare(lines[d.at[0]]) })));
      entry.after = sha256(text);
      save();
      fs.writeFileSync(at, text);
      landed.push({ path: at, did: `removed ${drop.length} line(s)` });
    } catch (err) {
      leave(at, message(err));
    }
  }
  if (manifest.files.length) save();
  finish();
}

/* -------------------------------------------------------------- restore */

/** The index with its removed lines put back after the line each one followed. */
function putLinesBack(text, original, removed) {
  const lines = rawLines(text);
  const was = rawLines(original).map(bare);
  const nl = eol(original);
  for (const r of [...removed].sort((a, b) => a.line - b.line)) {
    if (lines.some((l) => bare(l) === r.text)) continue;
    let at = -1;
    let i = r.line - 1;
    while (at < 0 && --i >= 0) if (was[i].trim()) at = lines.findIndex((l) => bare(l) === was[i]);
    // Past the blank lines that stood between the two.
    for (i++; at >= 0 && i < r.line - 1 && lines[at + 1] !== undefined && isBlank(lines[at + 1]); i++) at++;
    if (at >= 0 && !lines[at].endsWith("\n")) lines[at] += nl;
    lines.splice(at + 1, 0, r.text + nl);
  }
  return lines.join("");
}

function restoreCommand(args) {
  if (!args.backup) fail(EXIT.USAGE, "missing-flag", "restore needs --backup <dir>.", "Run with --help for usage.");
  const dir = path.resolve(args.backup);
  if (!samePath(path.dirname(dir), backupsDir()) || !BACKUP_NAME.test(path.basename(dir))) {
    fail(EXIT.REFUSED, "not-a-backup", `${dir} is not a backup folder in ${backupsDir()}.`, "Pass the folder the run's summary named.");
  }
  const st = lstat(dir);
  if (!st) fail(EXIT.NOT_FOUND, "no-backup", `There is no backup at ${dir}.`, "Backups are kept 30 days.");
  if (!st.isDirectory()) fail(EXIT.REFUSED, "not-a-backup", `${dir} is a link or a file, not a backup folder.`, "Pass the folder the run's summary named.");
  const manifest = readManifest(dir);
  if (!manifest) fail(EXIT.INVALID, "bad-manifest", `${dir} has no readable manifest.json.`, "Copy the files back by hand.");

  const { builtins, templates } = loadAgentList({ dir: HERE });
  const ctx = { home: os.homedir(), env: process.env };
  const restored = [];
  const refused = [];
  for (const f of manifest.files) {
    try {
      const agent = [...builtins, ...templates].find((a) => a.id === f.agent && a.memory?.where === "local");
      const root = agent && agentRoot(agent.memory, ctx);
      const name = path.basename(f.original);
      // The delete's own checks, in reverse: only a notes file, only in its folder.
      if (!agent && f.agent !== "named") throw new Error("its agent is not known");
      if (!name.endsWith(".md") || !samePath(path.dirname(f.original), f.folder) || (root && (samePath(root, f.folder) || !isInside(root, f.folder)))) throw new Error("it is outside the agent's notes folders");
      const link = root ? linkBelow(root, f.original) : [f.folder, f.original].find((p) => lstat(p)?.isSymbolicLink());
      if (link) throw new Error(`${link} is a link`);
      const from = path.join(dir, f.copy);
      if (!isInside(dir, from) || linkBelow(dir, from)) throw new Error("its copy is outside the backup");
      const bytes = fs.readFileSync(from);
      if (sha256(bytes) !== f.sha256) throw new Error("its copy in the backup was changed");
      const { sha, error } = stateOf(f.original);
      if (error) throw new Error(error);
      // Already as it was, or never changed by that run.
      if (sha === f.sha256 || f.after === f.sha256) continue;
      const asLeft = sha === null || sha === f.after;
      if (!asLeft && !args.force) throw new Error("it was changed since the backup; --force restores it anyway");
      fs.mkdirSync(f.folder, { recursive: true });
      // A changed index keeps what was added to it since.
      if (!asLeft && f.kind === "index") fs.writeFileSync(f.original, putLinesBack(fs.readFileSync(f.original, "utf8"), bytes.toString("utf8"), f.removed));
      else fs.writeFileSync(f.original, bytes, { mode: f.mode });
      restored.push(f.original);
    } catch (err) {
      refused.push({ path: f.original, reason: message(err) });
    }
  }
  if (refused.length) fail(EXIT.REFUSED, "refused-some", `${refused.length} file(s) were not restored.`, "Tell the person which and why.", { restored, refused });
  out({ ok: true, restored, refused });
}

/* ------------------------------------------------------------- commands */

const COMMANDS = {
  find: [findCommand, { values: ["root"], lists: ["folder", "guess"] }],
  plan: [planCommand, { values: ["root", "file", "out"], lists: ["folder", "guess"] }],
  apply: [applyCommand, { values: ["plan"], booleans: ["confirm"] }],
  restore: [restoreCommand, { values: ["backup"], booleans: ["force"] }],
};

// Run only as a script: the tests import the naming rules without starting it.
const isMain = (() => {
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isMain) {
  run(USAGE, async (argv) => {
    const [name, ...rest] = argv;
    const found = Object.hasOwn(COMMANDS, name || "") ? COMMANDS[name] : null;
    if (!found) fail(EXIT.USAGE, "unknown-command", name ? `Unknown command "${name}".` : "No command given.", "Commands: find, plan, apply, restore. Run with --help.");
    const args = parseArgs(rest, found[1]);
    if (args._.length) fail(EXIT.USAGE, "extra-argument", `Unexpected "${args._[0]}".`, "Run with --help for usage.");
    found[0](args);
  });
}
