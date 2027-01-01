// Plan2Code Web Console - the board watcher: tells the server when a canvas board or its lock changes, whoever changed it.
//
// The page, the agent's script, another window's server, a hand edit and git all
// write the same two folders, so the folders are what is watched: the private
// one, and the project's own once there is one (a pull or a branch switch may
// bring it, or take it away). A name fs.watch
// gives is only a hint of where to look (Windows reports one rename twice, and
// some files by a short 8.3 name): after a quiet moment the folder is read
// again, and only a board that differs from what was last told is told.
//
// Best effort: with no watch the page's own check every few seconds still
// notices. Node built-ins only.

import fs from "node:fs";
import path from "node:path";

import { settleMoves } from "./board-moves.mjs";
import { keptFolderProblem, keptPlace } from "./board-places.mjs";
import { boardsDir, fingerprint, listBoards, localDir, lockState } from "./board-store.mjs";
import { ensureDir, fileStamp } from "./files.mjs";
import { parseBoard } from "./public/canvas/board-core.js";

const QUIET_MS = 300;
const KEPT_LOOK_MS = 2000; // how often to see whether the project's boards folder came or went
const LOCAL_FILE = /^([a-f0-9]{16})\.(?:lock|sets)\.json$/;

// Watching a folder spelled with an 8.3 short name can abort the process on
// Windows: see WIN_SHORT_NAME in server.mjs.
const SHORT_NAME = /(^|[\\/])[^\\/]*~\d/;

/**
 * Calls `onChange({ id, fingerprint, lock, gone })` once for each change to a
 * board of this project, private or kept, and returns a function that stops it.
 * Makes the private boards folder, which a watch needs, and never the project's
 * own: that one is looked for every 2 seconds, and followed while it is there.
 */
export function watchBoards(project, onChange) {
  const dir = boardsDir(project);
  const keptDir = keptPlace(project).dir;
  const local = localDir(project);
  ensureDir(local);

  let ids = new Map(); // board file, with its folder -> board id, as last read
  const told = new Map(); // board id -> what was last told of it, as one string
  const waiting = new Map(); // board id, or a file not known yet -> { timer, files }

  // A file that is there but is no board right now. One overwritten with a copy
  // of another board reads fine, and what it was before is gone.
  function unreadable(file) {
    try {
      return !parseBoard(fs.readFileSync(file, "utf8")).board;
    } catch (err) {
      return err.code !== "ENOENT" && err.code !== "ENOTDIR";
    }
  }

  // Every board there is now, as id -> file. `ids` is brought up to date, and
  // keeps a file that is still there but not readable as a board right now: a
  // hand edit halfway, not a board gone.
  function readFolders({ readOnly = false } = {}) {
    if (!readOnly) settleMoves(project);
    const boards = listBoards(project, { readOnly }).filter((b) => b.id);
    const now = new Map(boards.map((b) => [b.file, b.id]));
    for (const [file, id] of ids) if (!now.has(file) && unreadable(file)) now.set(file, id);
    ids = now;
    return new Map(boards.map((b) => [b.id, b.file]));
  }

  // A stale lock holds nobody off, so it is told as none, as readBoard() does.
  function look(id, file) {
    const lock = lockState(project, id);
    const now = { id, fingerprint: fingerprint(fs.readFileSync(file)), lock: lock?.stale ? null : lock, gone: false };
    // The record counts too: an Undo that keeps every card changes only that. So
    // does the folder: a board that was kept or moved back has the same content.
    const mark = [path.dirname(file), now.fingerprint, now.lock?.by, now.lock?.since, fileStamp(path.join(local, `${id}.sets.json`))].join(" ");
    return { now, mark };
  }

  function tell(id, file) {
    if (!file) {
      if (told.delete(id)) onChange({ id, fingerprint: null, lock: null, gone: true });
      return;
    }
    const { now, mark } = look(id, file);
    if (told.get(id) === mark) return;
    told.set(id, mark);
    onChange(now);
  }

  function settle(key, files) {
    const before = ids;
    const boards = readFolders();
    const changed = new Set(LOCAL_FILE.test(`${key}.lock.json`) ? [key] : []);
    for (const file of files) for (const id of [before.get(file), ids.get(file)]) if (id) changed.add(id);
    // A name that says nothing, such as a short one: look at them all.
    if (!changed.size) for (const id of [...boards.keys(), ...told.keys()]) changed.add(id);
    const there = new Set(ids.values());
    for (const id of changed) {
      if (!boards.has(id) && there.has(id)) continue; // not readable right now
      try {
        tell(id, boards.get(id));
      } catch {} // being replaced right now, which is another change
    }
  }

  function touch(key, file) {
    const wait = waiting.get(key) ?? { files: new Set() };
    clearTimeout(wait.timer);
    if (file) wait.files.add(file);
    wait.timer = setTimeout(() => {
      waiting.delete(key);
      try {
        settle(key, wait.files);
      } catch {}
    }, QUIET_MS);
    wait.timer.unref();
    waiting.set(key, wait);
  }

  const inFolder = (folder) => (_event, name) => {
    if (!name) return touch("*");
    const file = path.join(folder, name);
    if (name.endsWith(".canvas") || (/~\d/.test(name) && !/\.tmp$/i.test(name))) touch(ids.get(file) ?? file, file);
  };

  function inLocal(_event, name) {
    if (!name) return touch("*");
    const id = LOCAL_FILE.exec(name)?.[1];
    if (id) touch(id);
  }

  function watch(folder, heard) {
    try {
      const real = fs.realpathSync.native(folder);
      if (process.platform === "win32" && SHORT_NAME.test(real)) return null;
      const watcher = fs.watch(real, { persistent: false }, heard);
      watcher.on("error", () => watcher.close());
      return watcher;
    } catch {
      return null;
    }
  }

  // The folder a watch follows is the one it was opened on: one that went away
  // and came back is another. So which folder is there is what is compared, with
  // when it was made: Linux gives a new folder the number of one just removed.
  let followed = "";
  let keptWatcher = null;
  function followKept() {
    const stat = fs.statSync(keptDir, { bigint: true, throwIfNoEntry: false });
    const there = stat?.isDirectory() && !keptFolderProblem(project) ? `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` : "";
    if (there === followed) return false;
    keptWatcher?.close();
    keptWatcher = there ? watch(keptDir, inFolder(keptDir)) : null;
    followed = there;
    return true;
  }
  const looking = setInterval(() => {
    try {
      if (followKept()) touch("*");
    } catch {} // looked for again in 2 seconds
  }, KEPT_LOOK_MS);
  looking.unref();

  const watchers = [watch(dir, inFolder(dir)), watch(local, inLocal)];
  try {
    followKept();
  } catch {}
  // What is there now is not news. A board made by hand gets its id from the
  // first listing, not from a server that only starts.
  try {
    for (const [id, file] of readFolders({ readOnly: true })) {
      try {
        told.set(id, look(id, file).mark);
      } catch {}
    }
  } catch {} // the caller still needs stop(): each board is told once at its next change

  return function stop() {
    clearInterval(looking);
    for (const watcher of [...watchers, keptWatcher]) watcher?.close();
    for (const { timer } of waiting.values()) clearTimeout(timer);
    waiting.clear();
  };
}
