// Plan2Code Web Console - the board store: every canvas board on disk, its lock, the record of the agent's changes and its pictures.
//
// A board lives in one of two places (board-places.mjs): the project's own
// .plan2code/boards/, kept with the repository, or this machine's folder for
// the project, where everything else about both kinds stays:
//
//   ~/.plan2code/boards/<project key>/
//     <title>.canvas               a board, in board-core.js's fixed shape
//     <board id>.pictures/         its pasted pictures, <16 hex>.jpg
//     .local/<board id>.lock.json  who is changing it: { by, pid, token, since, seen }
//     .local/<board id>.sets.json  the agent's last sets of changes, newest first
//     .local/<board id>.sets.json.broken  one that could not be read, set aside
//     .local/<board id>.loose.json  since when nothing names a kept picture: { <16 hex>.jpg: ms }
//     .local/<board id>.move.json  a move between the two places under way (board-moves.mjs)
//     .local/<board id>.held/      an open kept board's pictures, should its file go away (board-moves.mjs)
//     .local/ui.json               which boards the page has open, and where it was looking
//
// Every function finds the board first and works in the place it was found in.
// A path to write among the kept boards comes from keptTarget(), asked for
// right before the write. Looking at a kept board never changes a byte of it.
//
// The server and the agent's script both change a board through here, often from
// two processes at once, so nothing about a lock lives in memory. The lock is
// not withStateLock(): it refuses at once, says who holds it, and other windows
// watch it. PLAN2CODE_BOARDS_DIR moves the folder, for tests.
//
// Node built-ins only. No build step.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { BoardRefusal, boardsRoot, isBoardName, keptTarget, placesOf, privatePlace } from "./board-places.mjs";
import { ensureDir, nowIso, readJson, sleepSync, withStateLock, writeJsonAtomic, writeTextAtomic } from "./files.mjs";
import { applyOps, compare, fileNameFor, isArrow, parseBoard, titleOf, writeBoard } from "./public/canvas/board-core.js";

const EXT = ".canvas";
const ID_RE = /^[a-f0-9]{16}$/;
const PICTURE_RE = /^[a-f0-9]{16}\.jpg$/;
const NAMES_LOCK = "names.lock"; // held while a file name is chosen and taken

export const LOCK_QUIET_MS = 120000; // no sign of life for this long lets a lock go
export const TAKE_BACK_AFTER_MS = 20000; // then the person may take the board back
export const SETS_KEPT = 20;
export const PICTURES_MAX = 200;
export const PICTURE_MAX_BYTES = 4 * 1024 * 1024;
const RECENT_KEPT = 8;
const OPEN_KEPT = 12;
const PICTURE_GRACE_MS = 10 * 60 * 1000; // a picture this new may be about to be added
// Git may bring back a kept board that names one (a stash, another branch), and
// may never have been given the picture itself. Counted from the sweep that first
// found it unnamed: the picture's own age says nothing about that.
const KEPT_PICTURE_GRACE_MS = 30 * 24 * 60 * 60 * 1000;

export { BoardRefusal, boardsRoot };

/** Operations that do not fit the board, as applyOps() lists them. Nothing was written. */
export class BoardProblems extends Error {
  constructor(problems) {
    super(problems.map((p) => p.message).join("; "));
    this.name = "BoardProblems";
    this.problems = problems;
  }
}

const newId = () => crypto.randomBytes(8).toString("hex");
const isId = (id) => typeof id === "string" && ID_RE.test(id);

/** The project's private boards. */
export const boardsDir = (project) => privatePlace(project).dir;
export const localDir = (project) => path.join(boardsDir(project), ".local");
const lockFile = (project, id) => path.join(localDir(project), `${id}.lock.json`);
const setsFile = (project, id) => path.join(localDir(project), `${id}.sets.json`);
const looseFile = (project, id) => path.join(localDir(project), `${id}.loose.json`);
const picturesDir = (place, id) => path.join(place.dir, `${id}.pictures`);

// The path to write or remove a file at in a place, right now.
const target = (project, place, ...parts) => (place.kept ? keptTarget(project, ...parts) : path.join(place.dir, ...parts));

// Removes a file or a folder, waiting out the short holds Windows scanners take.
const remove = (p) => fs.rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });

// A few milliseconds of work on this machine's own files, one process at a time.
const alone = (project, name, fn) => withStateLock(ensureDir(localDir(project)), fn, name);

/* ------------------------------------------------------------------ read */

/** The SHA-256 of a board file's bytes, as lowercase hex. */
export function fingerprint(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

// The board files, shortest name first, so a copy made by hand ("ideas - Copy")
// comes after the board it was made from.
function boardNames(place) {
  let entries;
  try {
    entries = fs.readdirSync(place.dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  const names = entries.filter((e) => e.isFile() && e.name.endsWith(EXT)).map((e) => e.name);
  return names.sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
}

// A kept board nobody changed here yet may have no id: it goes by this one,
// the same at every look, until its first change stores it.
const idFromName = (name) => crypto.createHash("sha256").update(`kept-board:${name}`).digest("hex").slice(0, 16);

// One board file as { place, name, file, bytes, board, id, stored }: `board` is
// null when it cannot be read as one, `bytes` when not even those can be, `id`
// when it has none that can name a file, and `stored` is false for an id worked
// out from the name. Null when gone. A kept file under a name keptTarget()
// refuses is not read as a board.
function load(place, name) {
  const file = path.join(place.dir, name);
  const unreadable = { place, name, file, bytes: null, board: null, id: null, stored: false };
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (err) {
    return err.code === "ENOENT" ? null : unreadable;
  }
  if (place.kept && !isBoardName(name)) return { ...unreadable, bytes };
  const { board } = parseBoard(bytes.toString("utf8"));
  const stored = Boolean(board) && isId(board.meta.id);
  const id = stored ? board.meta.id : board && place.kept ? idFromName(name) : null;
  return { place, name, file, bytes, board, id, stored };
}

// Every board file in the folder, those that cannot be read as a board too.
const filesIn = (place) => boardNames(place).map((name) => load(place, name)).filter(Boolean);

// Every name in the folder, so a new file never lands on one that is not listed
// (a name ending in .CANVAS, where case is ignored).
const takenNames = (place) => fs.readdirSync(place.dir);

// A stored id comes before one worked out from a name: a file may since have
// taken the name another board got its id from.
function findIn(place, id) {
  let unstored = null;
  for (const name of boardNames(place)) {
    const found = load(place, name);
    if (found?.id !== id) continue;
    if (found.stored) return found;
    unstored = found;
  }
  return unstored;
}

// A board that is in both places is the repository's.
function find(project, id) {
  if (!isId(id)) return null;
  for (const place of placesOf(project)) {
    const found = findIn(place, id);
    if (found) return found;
  }
  return null;
}

const nameTitle = (name) => [...name.slice(0, -EXT.length).trim()].slice(0, 80).join("").trim() || "Board";
const titleIn = (meta, name) => (typeof meta.title === "string" && meta.title.trim() ? meta.title : nameTitle(name));

// Gives a private board another tool or a person made an id and a title. A kept
// one gets them with its first change (openForChange).
function adopt(project, name) {
  const place = privatePlace(project);
  return alone(project, NAMES_LOCK, () => {
    const found = load(place, name); // another window may have done it by now
    if (!found?.board || found.id) return found;
    found.board.meta.id = newId();
    found.board.meta.title = titleIn(found.board.meta, name);
    saveBoard(project, found.board, { fingerprint: fingerprint(found.bytes), found });
    return load(place, name);
  });
}

// A stale lock holds nobody off, so it is not shown as one.
function heldLock(project, id) {
  const lock = lockState(project, id);
  return lock && !lock.stale ? lock : null;
}

/**
 * Every board of a project, the kept ones first. `broken` marks a file that
 * cannot be opened: it is not a board, or it carries an id another file has (a
 * copy made by hand). It is listed by its file name with no id, and never
 * changed or deleted. So is a private board with no id yet under `readOnly`,
 * which writes nothing at all. A board that is in both places is listed once.
 */
export function listBoards(project, { readOnly = false } = {}) {
  const out = [];
  const elsewhere = new Set(); // the ids of the places before
  for (const place of placesOf(project)) {
    const listed = listPlace(project, place, elsewhere, readOnly);
    for (const { id } of listed) if (id) elsewhere.add(id);
    out.push(...listed);
  }
  return out;
}

// The id a board file that cannot be read still says it has (a git conflict
// leaves that line alone as a rule), so a link can tell broken from gone.
const idInText = (bytes) => /"plan2code"\s*:\s*\{[^{}]*?"id"\s*:\s*"([0-9a-f]{16})"/.exec(bytes?.toString("utf8") ?? "")?.[1];

function listPlace(project, place, elsewhere, readOnly) {
  const out = [];
  const files = boardNames(place).map((name) => load(place, name));
  const stored = new Set(files.filter((f) => f?.stored).map((f) => f.id));
  const seen = new Set();
  for (let found of files) {
    if (!found) continue;
    const { name, file } = found;
    if (!place.kept && found.board && !found.id && !found.board.readOnly && !readOnly) {
      try {
        found = adopt(project, name);
      } catch {} // listed as broken, and tried again at the next listing
    }
    let changed;
    try {
      changed = fs.statSync(file).mtime.toISOString();
    } catch {
      continue; // gone since the folder was read
    }
    if (!found) continue;
    const { board, id } = found;
    if (id && elsewhere.has(id)) continue;
    const entry = { id, title: name, feature: null, file, kept: place.kept, counts: { cards: 0, arrows: 0, regions: 0 }, changed, locked: null, lockedSince: null, readOnly: Boolean(board?.readOnly) };
    // As findIn() has it: a worked-out id gives way to the board that stores it.
    if (!id || seen.has(id) || (!found.stored && stored.has(id))) {
      const lostId = board ? undefined : idInText(found.bytes);
      out.push({ ...entry, id: null, broken: true, ...(lostId && { lostId }) });
      continue;
    }
    seen.add(id);
    const regions = board.nodes.filter((n) => n.type === "group").length;
    const lock = heldLock(project, id);
    out.push({
      ...entry,
      title: titleIn(board.meta, name),
      feature: board.meta.feature ?? null,
      counts: { cards: board.nodes.length - regions, arrows: board.edges.length, regions },
      locked: lock?.by ?? null,
      lockedSince: lock?.since ?? null,
    });
  }
  return out;
}

/** One board by its hidden id, or null. */
export function readBoard(project, id) {
  const found = find(project, id);
  if (!found) return null;
  found.board.meta.id = id; // a kept one may not store it yet
  return {
    board: found.board,
    title: titleIn(found.board.meta, found.name),
    fingerprint: fingerprint(found.bytes),
    file: found.file,
    kept: found.place.kept,
    lock: heldLock(project, id),
    sets: readSets(project, id),
    refused: found.board.refused,
  };
}

/* ----------------------------------------------------------------- write */

/**
 * Writes a board over the copy with this fingerprint, and returns the new one.
 * Both checks run once the new text is on disk, right before it takes the
 * file's place. `mine` is the lock's, when one is held, and `found` the board
 * as find() gave it.
 */
export function saveBoard(project, board, { fingerprint: expected, mine, found = find(project, board.meta.id) } = {}) {
  if (!found) throw new BoardRefusal("missing");
  const text = writeBoard(board);
  const here = () => target(project, found.place, found.name);
  const file = here();
  writeTextAtomic(file, text, undefined, () => {
    here(); // still no link on the way
    let now;
    try {
      now = fs.readFileSync(file);
    } catch (err) {
      if (err.code === "ENOENT") throw new BoardRefusal("missing");
      throw err;
    }
    if (fingerprint(now) !== expected) throw new BoardRefusal("stale");
    if (mine && !mine()) throw new BoardRefusal("locked");
  });
  return fingerprint(text);
}

/** A new, empty board, always a private one, as readBoard() gives it. With `dryRun` it is only described: nothing is written. */
export function createBoard(project, { title, feature, dryRun = false } = {}) {
  const id = newId();
  const place = privatePlace(project);
  const empty = parseBoard(JSON.stringify({ plan2code: { id }, nodes: [], edges: [] })).board;
  // The core's own rules for a title and a feature.
  const made = applyOps(empty, [{ op: "board", title: title ?? "", feature: feature ?? undefined }], { newId });
  if (!made.ok) throw new BoardProblems(made.problems);
  if (dryRun) {
    const { board } = made;
    const name = fileNameFor(board.meta.title, fs.existsSync(place.dir) ? takenNames(place) : []);
    return { board, title: board.meta.title, fingerprint: fingerprint(writeBoard(board)), file: path.join(place.dir, name), kept: false, lock: null, sets: [], refused: [] };
  }
  addFile(project, place, made.board.meta.title, writeBoard(made.board));
  return readBoard(project, id);
}

// Writes a board's bytes as a new file in a place, under a free name made from
// the title, and returns that name. `mine` is the lock's, when one is held.
function addFile(project, place, title, bytes, mine) {
  return alone(project, NAMES_LOCK, () => {
    const name = fileNameFor(title, fs.existsSync(place.dir) ? takenNames(place) : []);
    const here = () => (place.kept ? keptTarget(project, name, { make: true }) : path.join(place.dir, name));
    const file = here();
    writeTextAtomic(file, bytes, undefined, () => {
      here(); // still no link on the way
      if (fs.existsSync(file)) throw new Error("another file took the board's name");
      if (mine && !mine()) throw new BoardRefusal("locked");
    });
    return name;
  });
}

// Whether a file is a copy of this board: it holds the same id, or shows the
// board's own pictures. One that only links to it holds the id too, and is not.
// One that cannot be read as a board counts when it names the id anywhere, and
// when its text cannot be had at all: a picture too many costs less than one gone.
const isCopyOf = (id) => (f) => {
  if (!f.bytes) return true;
  if (!f.board) return f.bytes.includes(id);
  return (f.stored && f.id === id) || f.bytes.includes(`${id}.pictures`);
};

// Whether a board in the other place shows a picture that is only in this one:
// picturePath() looks in both, so a copy made without its pictures still does.
// A private copy (board-moves.mjs) has the same picture names under its own id.
function neededElsewhere(project, place, id) {
  return placesOf(project).filter((other) => other.dir !== place.dir).some((other) => {
    const own = pictureNames(other, id);
    const only = pictureNames(place, id).filter((n) => !own.includes(n));
    return only.length > 0 && filesIn(other).some((f) => !f.bytes || (isCopyOf(id)(f) && only.some((n) => f.bytes.includes(n))));
  });
}

/** Removes a board, its pictures and its record. */
export function deleteBoard(project, id) {
  withBoardLock(project, id, "page", ({ mine }) => {
    const found = find(project, id);
    if (!found) throw new BoardRefusal("missing");
    if (!mine()) throw new BoardRefusal("locked");
    const { place, name } = found;
    const pictures = () => target(project, place, `${id}.pictures`);
    pictures(); // refused before anything is gone
    remove(target(project, place, name));
    // A copy made by hand holds the same id: it is the board now, and shows
    // these pictures. One that cannot be read right now (git's conflict marks)
    // counts by its text. A file that only took the board's old name is no copy.
    if (filesIn(place).some(isCopyOf(id))) return;
    if (neededElsewhere(project, place, id)) return;
    remove(pictures());
    // The record is one for both places, so it stays with a board in the other.
    if (placesOf(project).flatMap(filesIn).some(isCopyOf(id))) return;
    // Everything but the locks: this one goes when the work is done.
    for (const name of fs.readdirSync(localDir(project))) {
      if (name.startsWith(`${id}.`) && !/\.lock(\.json)?$/.test(name)) remove(path.join(localDir(project), name));
    }
  });
}

// Names the file after a new title. The board is already saved, and a file
// under its old name still works, so a name that cannot be taken is left. So is
// the name of a board with a copy made by hand: find() takes the shortest name
// for an id, and a longer one here would open the copy in its place.
function renameFor(project, found, title, mine) {
  try {
    const { place } = found;
    alone(project, NAMES_LOCK, () => {
      const name = fileNameFor(title, takenNames(place).filter((n) => n !== found.name));
      if (name === found.name) return;
      const isCopy = (other) => Boolean(other?.stored) && other.id === found.id;
      if (boardNames(place).some((n) => n !== found.name && isCopy(load(place, n)))) return;
      for (let attempt = 1; mine(); attempt++) {
        try {
          fs.renameSync(target(project, place, found.name), target(project, place, name));
          return;
        } catch (err) {
          if (attempt >= 4) throw err;
          sleepSync(40 * attempt);
        }
      }
    });
  } catch {}
}

/* ------------------------------------------------------------------ lock */

// The same check as sessions.mjs pidAlive(): a process we may not signal still runs.
function running(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

function readLock(project, id) {
  try {
    return JSON.parse(fs.readFileSync(lockFile(project, id), "utf8"));
  } catch {
    return null;
  }
}

/** Who holds a board, as { by, since, seen, stale, takeBack }, or null. */
export function lockState(project, id) {
  if (!isId(id)) return null;
  let written;
  try {
    written = fs.statSync(lockFile(project, id)).mtime.toISOString();
  } catch {
    return null;
  }
  const lock = readLock(project, id);
  // A file with no holder in it is one between its create and its write, or
  // whose holder died there: only its age can tell.
  const whole = Number.isInteger(lock?.pid) && lock.pid > 0 && Number.isFinite(Date.parse(lock.seen)) && Number.isFinite(Date.parse(lock.since));
  const { by, since, seen } = whole ? lock : { by: "page", since: written, seen: written };
  const age = (at) => Date.now() - Date.parse(at);
  return { by, since, seen, stale: age(seen) > LOCK_QUIET_MS || (whole && !running(lock.pid)), takeBack: age(since) > TAKE_BACK_AFTER_MS };
}

// Whether the way is clear to try for the lock. Looked at again while alone, so
// of two writers that both see a stale lock the slower never removes the new one.
function clearStale(project, id) {
  if (lockState(project, id)?.stale === false) return false;
  return alone(project, `${id}.break.lock`, () => {
    const lock = lockState(project, id);
    if (lock?.stale) remove(lockFile(project, id));
    return !lock || lock.stale;
  });
}

function takeLock(project, id, by) {
  ensureDir(localDir(project));
  const at = nowIso();
  const lock = { by, pid: process.pid, token: newId(), since: at, seen: at };
  for (let attempt = 1; ; attempt++) {
    try {
      fs.writeFileSync(lockFile(project, id), JSON.stringify(lock), { flag: "wx" });
      return lock;
    } catch (err) {
      if (err.code === "EEXIST") {
        if (!clearStale(project, id)) throw new BoardRefusal("locked");
      } else if (["EPERM", "EACCES", "EBUSY"].includes(err.code) && attempt < 5) {
        sleepSync(20 * attempt); // Windows, on a lock that is just being deleted
      } else throw err;
    }
  }
}

/**
 * Runs `fn({ touch, mine })` while holding a board, for "agent" or "page", or
 * refuses at once when someone else does. `touch()` shows a sign of life;
 * `mine()` says whether the board is still this holder's, and every write asks
 * it first. `fn` may return a promise: the board is held until it settles.
 *
 * A set of changes is recorded as unfinished and marked done only after it is
 * saved, so one whose holder stopped already reads as unfinished when its lock
 * is let go: nothing has to be marked then.
 */
export function withBoardLock(project, id, by, fn) {
  if (!isId(id)) throw new BoardRefusal("missing");
  if (by !== "agent" && by !== "page") throw new Error(`a board is held by "agent" or "page", not ${JSON.stringify(by)}`);
  const lock = takeLock(project, id, by);
  const mine = () => readLock(project, id)?.token === lock.token;
  const touch = () => {
    if (mine()) writeJsonAtomic(lockFile(project, id), { ...lock, seen: nowIso() });
  };
  // The work is over, so a lock that cannot be deleted never changes how it
  // ended: it is aged instead, and the next writer clears it.
  const release = () => {
    if (!mine()) return;
    try {
      remove(lockFile(project, id));
    } catch {
      try {
        fs.writeFileSync(lockFile(project, id), JSON.stringify({ ...lock, seen: new Date(0).toISOString() }));
      } catch {}
    }
  };
  let result;
  try {
    result = fn({ touch, mine });
  } catch (err) {
    release();
    throw err;
  }
  if (typeof result?.then === "function") return Promise.resolve(result).finally(release);
  release();
  return result;
}

/** Lets a lock go whatever its age, and returns the lock state after. A late write of its holder is refused. */
export function takeBack(project, id) {
  if (!isId(id)) throw new BoardRefusal("missing");
  remove(lockFile(project, id));
  return lockState(project, id);
}

/* --------------------------------------------------------------- changes */

// The board about to be changed, when it may be: `seen` is the fingerprint of
// the copy the change was made from.
function openForChange(project, id, seen) {
  const found = find(project, id);
  if (!found) throw new BoardRefusal("missing");
  if (found.board.readOnly) throw new BoardRefusal("newer");
  found.fingerprint = fingerprint(found.bytes);
  // One made by hand may have neither: it is changed from the id and the title
  // it is shown by, and stores both with this change.
  found.board.meta.id = id;
  found.board.meta.title = titleIn(found.board.meta, found.name);
  if (seen !== undefined && seen !== found.fingerprint) throw new BoardRefusal("stale");
  return found;
}

// An add-only list leaves what was there as the person arranged it: every item
// that is not new stays as it was, except that a region may grow.
function checkAddOnly(before, after) {
  const grew = ({ change, before: a, after: b }) => change === "resized" && a.type === "group" && b.width >= a.width && b.height >= a.height;
  const others = compare(before, after).cards.filter((c) => c.change !== "added" && !grew(c));
  const message = (c) => `addOnly: "${titleOf(c.before)}" (${c.id}) would be ${c.change}; only new items may be added, and a region may only grow`;
  const problems = others.map((c) => ({ message: message(c) }));
  // The starter may be set: the title and the feature are the person's.
  const board = boardChange(before, after)?.after ?? {};
  for (const key of ["title", "feature"]) {
    if (key in board) problems.push({ message: `addOnly: the board's ${key} would change; only new items may be added` });
  }
  if (problems.length) throw new BoardProblems(problems);
}

/**
 * The one way a board changes: a list of the core's operations, whole or not at
 * all. The agent's are recorded as a set. `set` is that set's id, and null for
 * the page's or when nothing on the board changed. With `addOnly`, a list that
 * would do more than add items and grow regions is refused.
 */
export function saveOps(project, id, { fingerprint: seen, ops, by, say, addOnly } = {}) {
  return withBoardLock(project, id, by, ({ mine }) => {
    const was = openForChange(project, id, seen);
    const done = applyOps(was.board, ops, { newId });
    if (!done.ok) throw new BoardProblems(done.problems);
    const { board, touched, names } = done;
    if (addOnly) checkAddOnly(was.board, board);
    if (writeBoard(board) === writeBoard(was.board)) return { fingerprint: was.fingerprint, touched, names, set: null };
    const set = by === "agent" ? recordSet(project, id, { say, by, before: was.board, after: board }) : null;
    let saved;
    try {
      saved = saveBoard(project, board, { fingerprint: was.fingerprint, mine, found: was });
    } catch (err) {
      // Nothing reached the board, so there is no set to show or undo.
      try {
        if (set) updateSets(project, id, (sets) => sets.filter((s) => s.id !== set));
      } catch {} // the refusal is what matters
      throw err;
    }
    if (set) markSaved(project, id, set, "done", mine);
    if (board.meta.title !== was.board.meta.title) renameFor(project, was, board.meta.title, mine);
    sweepPictures(project, id);
    return { fingerprint: saved, touched, names, set };
  });
}

/** What saveOps() would do for the agent now, as { touched, names, summary }, with no lock taken and nothing written. */
export function previewOps(project, id, { fingerprint: seen, ops, addOnly } = {}) {
  const was = openForChange(project, id, seen);
  const done = applyOps(was.board, ops, { newId });
  if (!done.ok) throw new BoardProblems(done.problems);
  if (addOnly) checkAddOnly(was.board, done.board);
  return { touched: done.touched, names: done.names, summary: changesOf(was.board, done.board).summary };
}

/* ---------------------------------------------------------------- record */

const brokenSetsFile = (project, id) => `${setsFile(project, id)}.broken`;

// The sets in a record's text, or null when it is no record.
function parseSets(text) {
  try {
    const sets = JSON.parse(text);
    return Array.isArray(sets) ? sets.filter((s) => s && isId(s.id) && Array.isArray(s.cards)) : null;
  } catch {
    return null;
  }
}

/** The agent's remembered sets of changes to a board, newest first. An unreadable file reads as none. */
export function readSets(project, id) {
  if (!isId(id)) return [];
  try {
    return parseSets(fs.readFileSync(setsFile(project, id), "utf8")) ?? [];
  } catch {
    return [];
  }
}

// The sets, for a change that writes them back. A read that fails never counts
// as none here, or the write would wipe the record: a busy file is tried again
// and then refused, and a damaged one is set aside.
function setsToChange(project, id) {
  const file = setsFile(project, id);
  for (let attempt = 1; ; attempt++) {
    try {
      const sets = parseSets(fs.readFileSync(file, "utf8"));
      if (!sets) fs.renameSync(file, brokenSetsFile(project, id));
      return sets ?? [];
    } catch (err) {
      if (err.code === "ENOENT") return [];
      if (!["EPERM", "EACCES", "EBUSY"].includes(err.code) || attempt === 5) throw err;
      sleepSync(20 * attempt);
    }
  }
}

function updateSets(project, id, fn) {
  alone(project, `${id}.sets.lock`, () => {
    writeJsonAtomic(setsFile(project, id), fn(setsToChange(project, id)).slice(0, SETS_KEPT));
  });
}

// What a set changed of the board itself, as { before, after } with only the
// values that differ (null for none), or undefined.
function boardChange(was, now) {
  const keys = ["title", "feature", "starter"].filter((k) => !isDeepStrictEqual(was.meta[k], now.meta[k]));
  const side = ({ meta }) => Object.fromEntries(keys.map((k) => [k, meta[k] ?? null]));
  return keys.length ? { before: side(was), after: side(now) } : undefined;
}

// The counted sentence, with what happened to the board itself at its end.
function summaryWith(summary, change) {
  const parts = [summary];
  if (change && "title" in change.after) parts.push("renamed the board");
  if (change && "feature" in change.after) parts.push("changed the board's feature");
  // Said only when it is all there is: beside added cards it tells the person nothing.
  if (change && "starter" in change.after && !parts.some(Boolean)) parts.push("changed the board's starter");
  const sentence = parts.filter(Boolean).join(", ");
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

// What a set changed, from the board before and after it: both as the file gives
// them back, so a card can be compared with the board later.
function changesOf(before, after) {
  const [was, now] = [before, after].map((board) => parseBoard(writeBoard(board)).board);
  const { cards, summary } = compare(was, now);
  const board = boardChange(was, now);
  return { was, now, cards, board, summary: summaryWith(summary, board) };
}

/** Records one set, not yet done, from the board before and after it, and returns its id. */
export function recordSet(project, id, { say, by, before, after }) {
  const { was, now, cards, board, summary } = changesOf(before, after);
  // An added or removed item has a place in the board's order to go back to.
  const place = (c) => {
    const list = isArrow(c.before || c.after) ? "edges" : "nodes";
    return (c.before ? was : now)[list].findIndex((item) => item.id === c.id);
  };
  const set = {
    id: newId(),
    at: nowIso(),
    say: String(say ?? "").trim(),
    by,
    state: "unfinished",
    summary,
    board, // left out of the file when the board itself did not change
    cards: cards.map((c) => (c.before && c.after ? c : { ...c, place: place(c) })),
  };
  updateSets(project, id, (sets) => [set, ...sets]);
  return set.id;
}

const setState = (project, id, setId, state) =>
  updateSets(project, id, (sets) => sets.map((s) => (s.id === setId ? { ...s, state } : s)));
export const markDone = (project, id, setId) => setState(project, id, setId, "done");
export const markUnfinished = (project, id, setId) => setState(project, id, setId, "unfinished");

// Marks a set once its board is saved, or a save failed. A mark that
// cannot be written is no failure: the set keeps a state Undo still works from.
// Once the board was taken back, the set may be another window's to mark.
function markSaved(project, id, setId, state, mine) {
  try {
    if (mine()) setState(project, id, setId, state);
  } catch {}
}

// Turns each card of a set from its `from` state to its `to` state, on a copy.
// A card in neither state was changed since: it stays and is named in `kept`.
// So does a card that a later arrow joins, and an arrow whose card is gone.
// The board's own title, feature and starter go the same way, named in `kept` as the board.
// `already` counts what was in its `to` state before.
function turn(board, { cards, board: change }, from, to) {
  const meta = { ...board.meta };
  const nodes = [...board.nodes];
  const edges = [...board.edges];
  const kept = [];
  let already = 0;
  const listOf = (c) => (isArrow(c.before || c.after) ? edges : nodes);
  const nowOf = (c) => listOf(c).find((item) => item.id === c.id) ?? null;
  const keep = (c) => {
    const now = nowOf(c);
    kept.push({ id: c.id, title: now ? titleOf(now) : c.title });
  };
  const ready = cards.filter((c) => {
    if (isDeepStrictEqual(nowOf(c), c[from])) return true;
    if (isDeepStrictEqual(nowOf(c), c[to])) already++;
    else keep(c);
    return false;
  });
  const drop = (c) => listOf(c).splice(listOf(c).indexOf(nowOf(c)), 1);
  const put = (c) => listOf(c).splice(c.place, 0, c[to]);

  for (const c of ready.filter((c) => c[from] && c[to])) listOf(c)[listOf(c).indexOf(nowOf(c))] = c[to];
  const going = ready.filter((c) => !c[to]);
  going.filter((c) => listOf(c) === edges).forEach(drop);
  for (const c of going.filter((c) => listOf(c) === nodes)) {
    if (edges.some((e) => e.fromNode === c.id || e.toNode === c.id)) keep(c);
    else drop(c);
  }
  // Lowest place first, so each lands where it was among the others.
  const coming = ready.filter((c) => !c[from]).sort((a, b) => a.place - b.place);
  coming.filter((c) => listOf(c) === nodes).forEach(put);
  for (const c of coming.filter((c) => listOf(c) === edges)) {
    const joins = [c[to].fromNode, c[to].toNode].every((end) => nodes.some((n) => n.id === end));
    if (joins) put(c);
    else keep(c);
  }
  let boardKept = false;
  for (const key of Object.keys(change?.[to] ?? {})) {
    const now = meta[key] ?? null;
    if (isDeepStrictEqual(now, change[from][key])) {
      if (change[to][key] === null) delete meta[key];
      else meta[key] = change[to][key];
    } else if (isDeepStrictEqual(now, change[to][key])) already++;
    else boardKept = true;
  }
  if (boardKept) kept.push({ id: meta.id, title: meta.title });
  return { board: { ...board, meta, nodes, edges }, kept, already };
}

function setOf(project, id, setId) {
  const set = readSets(project, id).find((s) => s.id === setId);
  if (!set) throw new BoardRefusal("missing");
  return set;
}

/**
 * Takes back one set and nothing else, done or unfinished, and marks it undone.
 * `kept` names the cards left as they are because they changed since.
 */
export function undoSet(project, id, setId, { fingerprint: seen } = {}) {
  return withBoardLock(project, id, "page", ({ mine }) => {
    const was = openForChange(project, id, seen);
    const set = setOf(project, id, setId);
    if (set.state === "undone") throw new BoardRefusal("stale");
    const { board, kept } = turn(was.board, set, "after", "before");
    const saved = saveBoard(project, board, { fingerprint: was.fingerprint, mine, found: was });
    markSaved(project, id, setId, "undone", mine);
    if (board.meta.title !== was.board.meta.title) renameFor(project, was, board.meta.title, mine);
    return { fingerprint: saved, kept };
  });
}

// The board with an undone set put back, or null when a card of it is no
// longer as the Undo left it.
function restored(board, set) {
  if (set.state !== "undone") return null;
  const { board: next, kept, already } = turn(board, set, "before", "after");
  return kept.length || already ? null : next;
}

/** Whether this set can go back on this board, for a caller that has read both. */
export const fitsBack = (board, set) => !board.readOnly && restored(board, set) !== null;

/** Whether putBack() would work now. */
export function canPutBack(project, id, setId) {
  const found = find(project, id);
  const set = readSets(project, id).find((s) => s.id === setId);
  return Boolean(found && set && fitsBack(found.board, set));
}

/** Puts an undone set back as it was, while none of its cards changed since. */
export function putBack(project, id, setId, { fingerprint: seen } = {}) {
  return withBoardLock(project, id, "page", ({ mine }) => {
    const was = openForChange(project, id, seen);
    const board = restored(was.board, setOf(project, id, setId));
    if (!board) throw new BoardRefusal("stale");
    // Unfinished while it is being saved, as a new set is: a stop at any point
    // leaves a set that Undo takes back.
    markUnfinished(project, id, setId);
    let saved;
    try {
      saved = saveBoard(project, board, { fingerprint: was.fingerprint, mine, found: was });
    } catch (err) {
      markSaved(project, id, setId, "undone", mine);
      throw err;
    }
    markSaved(project, id, setId, "done", mine);
    if (board.meta.title !== was.board.meta.title) renameFor(project, was, board.meta.title, mine);
    return { fingerprint: saved, kept: [] };
  });
}

/* ------------------------------------------------- what the page remembers */

const uiFile = (project) => path.join(localDir(project), "ui.json");
const isMap = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

// Only what belongs in the file, for the boards in `ids`, with every key there.
// `askOpen` is null until the person has chosen.
function cleanUi(saved, ids) {
  const ui = isMap(saved) ? saved : {};
  const there = new Set(ids.filter(isId));
  const list = (v) => (Array.isArray(v) ? [...new Set(v)].filter((id) => there.has(id)) : []);
  const map = (v) => Object.fromEntries(Object.entries(isMap(v) ? v : {}).filter(([id]) => there.has(id)));
  return {
    last: there.has(ui.last) ? ui.last : null,
    open: list(ui.open).slice(-OPEN_KEPT), // a tab opened last is at the end
    recent: list(ui.recent).slice(0, RECENT_KEPT), // the newest is first
    seen: map(ui.seen),
    views: map(ui.views),
    askOpen: typeof ui.askOpen === "boolean" ? ui.askOpen : null,
  };
}

const idsOf = (project) => listBoards(project, { readOnly: true }).map((b) => b.id);

// Every id a saved file names.
const namedIn = (saved) => {
  const ui = isMap(saved) ? saved : {};
  const list = (v) => (Array.isArray(v) ? v : []);
  return [ui.last, ...list(ui.open), ...list(ui.recent), ...Object.keys(isMap(ui.seen) ? ui.seen : {}), ...Object.keys(isMap(ui.views) ? ui.views : {})];
};

/**
 * What the page remembers for a project on this machine, without the boards
 * that are gone. `ids` are the ones there are, for a caller that just listed them.
 */
export const readUi = (project, ids = idsOf(project)) => cleanUi(readJson(uiFile(project)), ids);

/**
 * Saves the keys of `patch` over what is remembered, and returns all of it.
 * `seen` and `views` are merged board by board, so two windows looking at two
 * boards never drop each other's place.
 */
export function saveUi(project, patch) {
  return alone(project, "ui.lock", () => {
    const ids = idsOf(project);
    const saved = readJson(uiFile(project));
    // A file with no id may be a board that is half-written right now, so
    // nothing remembered is dropped for good while there is one.
    const keep = ids.includes(null) ? [...ids, ...namedIn(saved), ...namedIn(patch)] : ids;
    const was = cleanUi(saved, keep);
    const ui = cleanUi({ ...was, ...patch, seen: { ...was.seen, ...patch.seen }, views: { ...was.views, ...patch.views } }, keep);
    writeJsonAtomic(uiFile(project), ui);
    return cleanUi(ui, ids);
  });
}

/* -------------------------------------------------------------- pictures */

function pictureNames(place, id) {
  try {
    return fs.readdirSync(picturesDir(place, id)).filter((n) => PICTURE_RE.test(n));
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
}

// Since when the sweeps have found each kept picture unnamed. One that cannot be
// read starts the time again, which only keeps a picture longer.
function looseSince(project, id) {
  const saved = readJson(looseFile(project, id));
  return isMap(saved) ? saved : {};
}

// The pictures a board holds now. One that only waits to be swept takes no room.
function picturesHeld(project, place, id) {
  const loose = looseSince(project, id);
  return pictureNames(place, id).filter((n) => !Object.hasOwn(loose, n)).length;
}

/** How many more pictures a board takes, or a new board when no id is given. */
export function pictureRoom(project, id) {
  if (id === undefined) return PICTURES_MAX;
  const found = find(project, id);
  if (!found) throw new BoardRefusal("missing");
  return PICTURES_MAX - picturesHeld(project, found.place, id);
}

/** Takes away pictures just added that no card came to name, as addPicture() gave them. */
export function removePictures(project, id, files) {
  const found = find(project, id);
  if (!found || !files.length) return;
  const { place } = found;
  for (const file of files) {
    const name = file.slice(`${id}.pictures/`.length);
    if (PICTURE_RE.test(name)) remove(target(project, place, `${id}.pictures`, name));
  }
  try {
    fs.rmdirSync(target(project, place, `${id}.pictures`));
  } catch {} // it holds others
}

/** Saves a JPEG beside its board. `file` is what an image card stores. */
export function addPicture(project, id, buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 3 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) throw new BoardRefusal("notJpeg");
  if (buf.length > PICTURE_MAX_BYTES) throw new BoardRefusal("tooBig");
  const found = find(project, id);
  if (!found) throw new BoardRefusal("missing");
  const { place } = found;
  if (picturesHeld(project, place, id) >= PICTURES_MAX) throw new BoardRefusal("full");
  const name = `${newId()}.jpg`;
  const file = place.kept ? keptTarget(project, `${id}.pictures`, name, { make: true }) : path.join(ensureDir(picturesDir(place, id)), name);
  try {
    fs.writeFileSync(file, buf, { flag: "wx" });
  } catch (err) {
    // The file is made before its bytes are written, as on a full disk.
    if (err.code !== "EEXIST") {
      try {
        remove(file);
      } catch {}
    }
    throw err;
  }
  return { file: `${id}.pictures/${name}` };
}

/** The pieces of this file that board-moves.mjs builds a move from. For no other caller. */
export const pieces = { PICTURE_GRACE_MS, addFile, brokenSetsFile, filesIn, find, findIn, isCopyOf, newId, pictureNames, remove, setsFile, target, titleIn };

/** One picture's path on disk, or null. */
export function picturePath(project, id, name) {
  if (!isId(id) || typeof name !== "string" || !PICTURE_RE.test(name)) return null;
  // By the picture alone: its name is used once, and a board shows many.
  for (const place of placesOf(project)) {
    try {
      const file = target(project, place, `${id}.pictures`, name);
      if (fs.existsSync(file)) return file;
    } catch (err) {
      if (!(err instanceof BoardRefusal)) throw err; // else it is behind a link
    }
  }
  return null;
}

/**
 * Deletes the pictures nothing names any more, and returns their names. The text
 * of every board file, readable as a board or not, and of the record is searched
 * for the name, so any mention keeps a picture: a stray one costs a little disk,
 * a missing one breaks a card and its Undo. A kept one goes only once it has been
 * unnamed for KEPT_PICTURE_GRACE_MS.
 */
export function sweepPictures(project, id, now = Date.now()) {
  try {
    const places = placesOf(project);
    const age = (place, n) => now - fs.statSync(path.join(picturesDir(place, id), n)).mtimeMs;
    const old = places.flatMap((place) => pictureNames(place, id).filter((n) => age(place, n) > PICTURE_GRACE_MS).map((n) => ({ place, n })));
    if (!old.length) return [];
    const files = places.flatMap(filesIn);
    if (files.some((f) => !f.bytes)) return []; // what it names cannot be told right now
    // A folder whose own copy cannot be read as a board may still need its pictures.
    const sure = old.filter(({ place }) => files.some((f) => f.place === place && f.id === id));
    if (!sure.length) return [];
    const records = [setsFile(project, id), brokenSetsFile(project, id)].filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f, "utf8"));
    const text = [...files.map((f) => f.bytes.toString("utf8")), ...records].join("");
    const unused = sure.filter(({ n }) => !text.includes(n));
    const was = looseSince(project, id);
    const since = (n) => (Number.isFinite(was[n]) ? was[n] : now);
    const isDue = ({ place, n }) => !place.kept || now - since(n) > KEPT_PICTURE_GRACE_MS;
    const due = unused.filter(isDue);
    for (const { place, n } of due) remove(target(project, place, `${id}.pictures`, n));
    // One that is named again is left out, so its time starts over.
    const loose = Object.fromEntries(unused.filter((u) => !isDue(u)).map(({ n }) => [n, since(n)]));
    if (!isDeepStrictEqual(loose, was)) writeJsonAtomic(looseFile(project, id), loose);
    return due.map(({ n }) => n);
  } catch {
    return []; // the next save sweeps again
  }
}
