// Plan2Code Web Console - the board moves: Keep, Stop keeping, finishing a move that was cut short, a private copy, and the safety copy of an open kept board's pictures.
//
// The two folders can be on different drives, so a board is never renamed from
// one to the other: it is copied, the copy is read back and compared, and only
// then does the original go. `.local/<id>.move.json` says a move is under way:
//
//   { to: "kept" | "private", fingerprint, at, pictures, folder }
//
// `fingerprint` is boardMark() of the board that moves. `pictures` names the
// ones this move brings, and `folder` says it made their folder, so taking a
// move back never removes what was there before it.
//
// Whatever stops a move, settleMoves() finds the note and carries on or tidies
// up. Until then the repository's file is the board, as find() has it.
//
// Nothing here stages or commits. Node built-ins only. No build step.

import fs from "node:fs";
import path from "node:path";

import { BoardRefusal, keptPlace, keptTarget, placesOf, privatePlace } from "./board-places.mjs";
import { BoardProblems, deleteBoard, fingerprint, localDir, picturePath, pieces, readBoard, withBoardLock } from "./board-store.mjs";
import { ensureDir, nowIso, readJson, writeJsonAtomic } from "./files.mjs";
import { boardGitFacts, everCommitted } from "./project-files.mjs";
import { STARTER_IDS, TITLE_MAX, parseBoard, writeBoard } from "./public/canvas/board-core.js";

const { PICTURE_GRACE_MS, addFile, brokenSetsFile, filesIn, find, findIn, isCopyOf, newId, pictureNames, remove, setsFile, target, titleIn } = pieces;

const NOTE_RE = /^([a-f0-9]{16})\.move\.json$/;
const HELD_RE = /^([a-f0-9]{16})\.held$/;
const TEMP_RE = /^(.+\.canvas)\.\d+\.tmp$/;
const TEMP_AGE_MS = 60 * 60 * 1000;
const TOUCH_MS = 20000; // a sign of life this often, on a slow drive
const RETRY_MS = 10000; // after a move that could not be finished
const HELD_KEPT_MS = 30 * 24 * 60 * 60 * 1000; // a safety copy stays this long after its board was last seen
const HELD_MARK_MS = 24 * 60 * 60 * 1000; // and is marked as still in use this often
const COPY_SUFFIX = ", private copy";

/** A move that could not be made. The board is where it was, and `message` is one plain sentence with the reason. */
export class MoveProblem extends Error {
  constructor(message, cause) {
    super(message, { cause });
    this.name = "MoveProblem";
  }
}

const REASONS = {
  ENOSPC: "There is no room left on the disk.",
  EDQUOT: "There is no room left on the disk.",
  EROFS: "The disk cannot be written to.",
  EBUSY: "Another program is using one of the board's files.",
  EPERM: "Plan2Code may not change the files there, or another program is using one of them.",
  EACCES: "Plan2Code may not change the files there, or another program is using one of them.",
};

// A refusal keeps its word; anything else becomes a sentence for the person.
const plainly = (err) =>
  err instanceof BoardRefusal || err instanceof MoveProblem ? err : new MoveProblem(REASONS[err.code] ?? "The board's files could not be copied.", err);

const picturesName = (id) => `${id}.pictures`;
const noteFile = (project, id) => path.join(localDir(project), `${id}.move.json`);
const heldDir = (project, id) => path.join(localDir(project), `${id}.held`);

function namesIn(dir) {
  try {
    return fs.readdirSync(dir);
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
}

/* ------------------------------------------------------ comparing boards */

const hasTitle = ({ meta }) => typeof meta.title === "string" && meta.title.trim() !== "";
// Without an id or a title of its own a board goes by its file name, which a move may change.
const isWhole = (file) => file.stored && hasTitle(file.board);

// A board with the id and the title it is shown by, in the one fixed shape.
const wholeText = ({ board, id, name }) => writeBoard({ ...board, meta: { ...board.meta, id, title: titleIn(board.meta, name) } });

// Not of the raw bytes: git may give a pulled file other line endings.
const boardMark = (file) => fingerprint(wholeText(file));

/* -------------------------------------------------------------- pictures */

// Whole on disk before it counts, since the original is removed because of it.
function writeWhole(file, bytes) {
  const fd = fs.openSync(file, "wx");
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Puts a name on the disk, not only the bytes behind it. A folder cannot be opened for this on Windows.
function flush(p, flags) {
  try {
    const fd = fs.openSync(p, flags);
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {} // as far as this system goes
}

// The other folder can be on another drive, where a removal may reach the disk
// first: a copy and the folders that name it are flushed before the original goes.
function flushCopy(project, place, id, name) {
  flush(target(project, place, name), "r+");
  flush(target(project, place, picturesName(id)), "r");
  const folders = [place.dir, path.dirname(place.dir), path.dirname(path.dirname(place.dir))];
  for (const dir of folders) flush(dir, "r");
}

const pictureIn = (project, place, id, name) => target(project, place, picturesName(id), name);

const bytesOf = (file) => {
  try {
    return fs.readFileSync(file);
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
};

const samePicture = (project, id, name, a, b) => {
  const [one, other] = [a, b].map((place) => bytesOf(pictureIn(project, place, id, name)));
  return Boolean(one && other?.equals(one));
};

// Copies one picture unless `to` has it. One of `ours` may have been cut short by a stop, and is written again.
function carryPicture(project, id, name, from, to, ours = []) {
  if (samePicture(project, id, name, from, to)) return;
  const bytes = fs.readFileSync(pictureIn(project, from, id, name));
  if (to.kept) keptTarget(project, picturesName(id), name, { make: true });
  else ensureDir(path.join(to.dir, picturesName(id)));
  if (ours.includes(name)) remove(pictureIn(project, to, id, name));
  writeWhole(pictureIn(project, to, id, name), bytes);
}

// Whether every picture of a board in one place is in the other too, byte for byte.
const allCarried = (project, id, from, to) => pictureNames(from, id).every((n) => samePicture(project, id, n, from, to));

function dropFolder(project, place, id) {
  try {
    fs.rmdirSync(target(project, place, picturesName(id)));
  } catch {} // not there, or something else is in it
}

// Another window saves a picture before the card that shows it.
const isNew = (file) => Date.now() - (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0) < PICTURE_GRACE_MS;

// Removes a moved board's pictures from the place it left: the ones the other
// place has too, and the ones nothing names, unless just pasted. A copy made by
// hand holds the same id and shows these pictures, so they all stay while there is one.
function dropPictures(project, id, from, to) {
  if (filesIn(from).some(isCopyOf(id))) return;
  const records = [setsFile(project, id), brokenSetsFile(project, id)].map((f) => bytesOf(f)).filter(Boolean);
  const named = [...filesIn(to).filter(isCopyOf(id)).map((f) => f.bytes), ...records];
  for (const name of pictureNames(from, id)) {
    const file = pictureIn(project, from, id, name);
    if (samePicture(project, id, name, from, to) || (!isNew(file) && !named.some((text) => !text || text.includes(name)))) remove(file);
  }
  dropFolder(project, from, id);
}

/* -------------------------------------------------------------- the move */

// Right before an original goes: it is still the one that was copied, and still ours to move.
function unchanged(project, file, mine) {
  const now = bytesOf(target(project, file.place, file.name));
  if (!now?.equals(file.bytes)) throw new BoardRefusal("stale");
  if (!mine()) throw new BoardRefusal("locked");
}

// Takes away what a move brought. The note goes last, so a stop in here is tidied up later.
function undoCopies(project, id, to, { pictures = [], folder = false }) {
  for (const name of pictures) remove(pictureIn(project, to, id, name));
  if (folder) dropFolder(project, to, id);
  remove(noteFile(project, id));
}

/**
 * Moves one board to the other place, and returns it as readBoard() does.
 * `after(step)` is called once each step is done; what it throws ends the move
 * there with nothing tidied, as a crash would (for tests).
 */
function moveBoard(project, id, toKept, { fingerprint: seen, after = () => {} }) {
  withBoardLock(project, id, "page", ({ touch, mine }) => {
    const was = find(project, id);
    if (!was) throw new BoardRefusal("missing");
    if (was.place.kept === toKept) throw new BoardRefusal(toKept ? "kept" : "notKept");
    if (fingerprint(was.bytes) !== seen) throw new BoardRefusal("stale");
    // One from a newer Plan2Code moves as it is, or not at all.
    if (!isWhole(was) && was.board.readOnly) throw new BoardRefusal("newer");
    const from = was.place;
    // That copy would be the board from then on, and undo the move at the next look.
    if (!toKept && filesIn(from).some((f) => f.stored && f.id === id && f.name !== was.name)) {
      throw new MoveProblem("Another file in the project's boards folder is a copy of this board. Remove that copy first.");
    }
    const to = toKept ? keptPlace(project) : privatePlace(project);
    for (const place of [from, to]) target(project, place, picturesName(id)); // refused before anything is written
    // Two files with one id in a folder: only one of them could be opened.
    const beside = filesIn(to);
    const unread = beside.find((f) => !f.board && isCopyOf(id)(f));
    if (unread) {
      throw new MoveProblem(`${unread.name} in ${toKept ? "the project's" : "this machine's"} boards folder cannot be read and may hold this board. Repair or remove that file first.`);
    }
    if (beside.some((f) => f.stored && f.id === id)) {
      throw new MoveProblem("Another version of this board on this machine is still being set apart. Try again in a moment.");
    }

    const text = isWhole(was) ? was.bytes : Buffer.from(wholeText(was));
    const there = pictureNames(to, id);
    const pictures = pictureNames(from, id).filter((n) => !there.includes(n));
    const note = { to: toKept ? "kept" : "private", fingerprint: boardMark(was), at: nowIso(), pictures, folder: !fs.existsSync(target(project, to, picturesName(id))) };
    let name = null; // the copy's, once it is there

    let alive = Date.now();
    const step = (what, work) => {
      try {
        // First: once the original is gone, nothing here may fail any more.
        if (Date.now() - alive > TOUCH_MS) {
          touch();
          alive = Date.now();
        }
        if (!mine()) throw new BoardRefusal("locked");
        work();
      } catch (err) {
        try {
          // Whoever holds the board now may be finishing this very move, from the
          // copy. And with the original gone (a branch switch), the copy is the board.
          if (mine() && fs.existsSync(was.file)) {
            if (name) remove(target(project, to, name));
            undoCopies(project, id, to, note);
          }
        } catch {} // the note is still there, and the next look at the boards goes by it
        throw plainly(err);
      }
      after(what);
    };

    step("note", () => {
      ensureDir(localDir(project));
      writeJsonAtomic(noteFile(project, id), note);
    });
    for (const picture of pictureNames(from, id)) {
      step(`picture ${picture}`, () => carryPicture(project, id, picture, from, to));
    }
    step("board", () => {
      name = addFile(project, to, titleIn(was.board.meta, was.name), text, mine);
    });
    const copied = () => {
      if (!bytesOf(target(project, to, name))?.equals(text)) throw new MoveProblem("The copy did not match the board.");
    };
    step("check", () => {
      copied();
      if (!allCarried(project, id, from, to)) throw new MoveProblem("The copy did not match the board.");
      flushCopy(project, to, id, name);
    });
    step("original", () => {
      unchanged(project, was, mine);
      copied(); // again: it may have gone while the pictures were compared
      remove(target(project, from, was.name));
    });
    // The board has moved. What cannot be tidied now is at the next look.
    const tidy = (what, work) => {
      try {
        work();
      } catch {
        return;
      }
      after(what);
    };
    tidy("pictures", () => dropPictures(project, id, from, to));
    tidy("end", () => remove(noteFile(project, id)));
  });
  return readBoard(project, id);
}

/** Moves a private board into the project's own boards folder, pictures included. */
export const keepBoard = (project, id, options = {}) => moveBoard(project, id, true, options);

/** Moves a kept board back to this machine only, with its pictures. Its change record was here all along. */
export function unkeepBoard(project, id, options = {}) {
  const board = moveBoard(project, id, false, options);
  releasePictures(project, id); // only a kept board's file can go away with a branch
  return board;
}

/* ------------------------------------------------------ after a cut-short move */

const failedAt = new Map(); // note file -> when finishing that move failed here

// The boards with a note, and the ones that are in both places.
function unsettled(project) {
  const ids = new Set(namesIn(localDir(project)).map((name) => NOTE_RE.exec(name)?.[1]).filter(Boolean));
  const places = placesOf(project);
  if (places.length > 1) {
    const [kept, own] = places.map((place) => new Set(filesIn(place).map((f) => f.id).filter(Boolean)));
    for (const id of kept) if (own.has(id)) ids.add(id);
  }
  return ids;
}

function sides(project, id) {
  const kept = placesOf(project).find((place) => place.kept);
  return { kept: kept ? findIn(kept, id) : null, own: findIn(privatePlace(project), id) };
}

function settleOne(project, id, mine) {
  const { kept, own } = sides(project, id);
  if (!kept && !own) return;
  const saved = readJson(noteFile(project, id));
  const note = saved && ["kept", "private"].includes(saved.to) ? { ...saved, pictures: Array.isArray(saved.pictures) ? saved.pictures : [] } : null;
  // `stays` is the board that is left: looked at again, since its file may have gone meanwhile.
  const dropOriginal = (file, stays) => {
    const to = stays.place;
    flushCopy(project, to, id, stays.name);
    if (!bytesOf(target(project, to, stays.name))?.equals(stays.bytes)) throw new BoardRefusal("stale");
    unchanged(project, file, mine);
    remove(target(project, file.place, file.name));
    dropPictures(project, id, file.place, to);
  };

  if (note) {
    const toKept = note.to === "kept";
    const [original, copy] = toKept ? [own, kept] : [kept, own];
    const [from, to] = toKept ? [privatePlace(project), keptPlace(project)] : [keptPlace(project), privatePlace(project)];
    const asNoted = (file) => boardMark(file) === note.fingerprint;
    if (copy && (!original || (asNoted(original) && asNoted(copy)))) {
      for (const name of pictureNames(from, id)) carryPicture(project, id, name, from, to, note.pictures);
      if (original) dropOriginal(original, copy);
      else dropPictures(project, id, from, to);
      remove(noteFile(project, id));
      return;
    }
    // Nothing was copied but pictures, unless a file there cannot be read right now.
    if (!copy && !filesIn(to).some(isCopyOf(id))) undoCopies(project, id, to, note);
  }
  remove(noteFile(project, id));
  if (!kept || !own) return;
  // The repository's file is the board. A private one that differs becomes a board of its own.
  if (wholeText(kept) !== wholeText(own)) {
    const title = `${[...titleIn(own.board.meta, own.name)].slice(0, TITLE_MAX - COPY_SUFFIX.length).join("").trimEnd()}${COPY_SUFFIX}`;
    const picturesFrom = (name) => {
      const beside = pictureIn(project, own.place, id, name);
      return fs.existsSync(beside) ? beside : picturePath(project, id, name);
    };
    const made = copyAsPrivate(project, { ...own.board, meta: { ...own.board.meta, id } }, { title, picturesFrom });
    try {
      dropOriginal(own, kept);
    } catch (err) {
      // Or the next look would make one more.
      if (fs.existsSync(own.file)) removeCopy(project, made.id);
      throw err;
    }
    return;
  }
  dropOriginal(own, kept);
}

// Whether half-written text is the only copy of a board: a power cut can undo
// the rename that gave it its name.
function onlyCopy(project, file) {
  const id = parseBoard(fs.readFileSync(file, "utf8")).board?.meta.id;
  return Boolean(id) && !placesOf(project).some((place) => findIn(place, id));
}

// A crash in the middle of a save leaves its half-written text beside the board.
function clearOldTemps(project) {
  const kept = placesOf(project).find((place) => place.kept);
  for (const name of kept ? namesIn(kept.dir) : []) {
    const board = TEMP_RE.exec(name)?.[1];
    if (!board) continue;
    try {
      const file = path.join(path.dirname(target(project, kept, board)), name);
      const stat = fs.lstatSync(file);
      if (stat.isFile() && Date.now() - stat.mtimeMs > TEMP_AGE_MS && !onlyCopy(project, file)) remove(file);
    } catch {} // gone, or not one of ours
  }
}

/**
 * Finishes every move that was cut short, and parts a board that is in both
 * places. Called before the boards are read; with nothing to do it takes no
 * lock and writes nothing. It never throws: a board someone holds, or one that
 * cannot be moved right now, waits for the next look. An unattended run's
 * script never calls it (board.mjs). It does not ask the environment itself: a
 * console server a loop's agent opened has PLAN2CODE_UNATTENDED for good, and
 * the person goes on using that server.
 */
export function settleMoves(project) {
  try {
    clearOldTemps(project);
    for (const id of unsettled(project)) {
      const key = noteFile(project, id);
      const { kept, own } = sides(project, id);
      // Taking a lock wakes the watcher, which looks here again: never for nothing.
      if ((!kept && !own) || Date.now() - (failedAt.get(key) ?? 0) < RETRY_MS) continue;
      try {
        withBoardLock(project, id, "page", ({ mine }) => settleOne(project, id, mine));
        failedAt.delete(key);
      } catch (err) {
        if (err.reason !== "locked") failedAt.set(key, Date.now());
      }
    }
  } catch {} // a folder that cannot be read now: the listing itself says so
}

/* -------------------------------------------------------- a private copy */

function removeCopy(project, id) {
  const place = privatePlace(project);
  const made = findIn(place, id);
  if (made) remove(made.file);
  remove(path.join(place.dir, picturesName(id)));
}

/**
 * A new private board with the content of `board` (its old id in `meta.id`) and
 * an id of its own. Its image cards point at the new pictures folder.
 * `picturesFrom(name)` gives the path of a picture, or null. Returns the new id,
 * and in `missing` how many pictures could not be brought along: their cards stay.
 */
export function copyAsPrivate(project, board, { title, picturesFrom }) {
  const id = newId();
  const place = privatePlace(project);
  const old = `${picturesName(board.meta.id)}/`;
  const names = new Set();
  const nodes = board.nodes.map((node) => {
    if (node.type !== "file" || typeof node.file !== "string" || !node.file.startsWith(old)) return node;
    names.add(node.file.slice(old.length));
    return { ...node, file: `${picturesName(id)}/${node.file.slice(old.length)}` };
  });
  let missing = 0;
  try {
    for (const name of names) {
      const from = /^[a-f0-9]{16}\.jpg$/.test(name) ? picturesFrom(name) : null;
      const bytes = from ? bytesOf(from) : null;
      if (bytes) writeWhole(path.join(ensureDir(path.join(place.dir, picturesName(id))), name), bytes);
      else missing++;
    }
    addFile(project, place, title, writeBoard({ ...board, meta: { ...board.meta, id, title }, nodes }));
  } catch (err) {
    try {
      removeCopy(project, id);
    } catch {} // what went wrong first is what matters
    throw err;
  }
  return { id, missing };
}

/**
 * Saves what an open tab still shows of a kept board whose file is gone as a
 * new private board: `{ title, feature, nodes, edges }`, with the pictures from
 * the safety copy. Returns it as readBoard() does, with `picturesMissing`.
 */
export function saveCopy(project, id, { title, feature, starter, nodes, edges } = {}) {
  const meta = { id, title: [...String(title ?? "").trim()].slice(0, TITLE_MAX).join("").trim() || "Board" };
  if (typeof feature === "string" && feature.trim()) meta.feature = feature;
  if (STARTER_IDS.includes(starter)) meta.starter = starter;
  const { board, problems } = parseBoard(JSON.stringify({ plan2code: meta, nodes, edges }));
  if (!board) throw new BoardProblems(problems.map((message) => ({ message })));
  // One only the private folder has was never in the safety copy.
  const picturesFrom = (name) => {
    const held = path.join(heldDir(project, id), name);
    return fs.existsSync(held) ? held : picturePath(project, id, name);
  };
  let made;
  try {
    made = copyAsPrivate(project, board, { title: meta.title, picturesFrom });
  } catch (err) {
    throw plainly(err);
  }
  return { ...readBoard(project, made.id), picturesMissing: made.missing };
}

/* ------------------------------------------ an open kept board's pictures */

/** Copies the pictures of a kept board that are not in its safety copy yet. A picture's name is made for its bytes, so one that is there is never copied again. */
export function holdPictures(project, id) {
  try {
    const kept = placesOf(project).find((place) => place.kept);
    const names = kept ? pictureNames(kept, id) : [];
    const dir = heldDir(project, id);
    const held = new Set(namesIn(dir));
    for (const name of names.filter((n) => !held.has(n))) {
      const temp = path.join(ensureDir(dir), `${name}.${process.pid}.tmp`);
      fs.copyFileSync(pictureIn(project, kept, id, name), temp);
      fs.renameSync(temp, path.join(dir, name));
    }
    // releaseClosed() reads this as when the board was last here.
    const marked = fs.statSync(dir, { throwIfNoEntry: false })?.mtimeMs ?? Infinity;
    if (Date.now() - marked > HELD_MARK_MS && kept && findIn(kept, id)) fs.utimesSync(dir, new Date(), new Date());
  } catch {} // the board is what was asked for; the next look tries again
}

/** Lets go of a board's safety copy: it is deleted or private now, or was not seen for a long time. */
export function releasePictures(project, id) {
  try {
    remove(heldDir(project, id));
  } catch {} // the next closed tab tries again
}

/**
 * Lets go of the safety copies of boards that are not in `open`, one window's
 * open tabs, once the board was not seen for 30 days. Never sooner: another
 * window may have the board in a tab that is not on show, which asks for nothing
 * and so would not make the copy again before the board's file goes away.
 */
export function releaseClosed(project, open, now = Date.now()) {
  let names = [];
  try {
    names = namesIn(localDir(project));
  } catch {} // the next closed tab tries again
  for (const name of names) {
    const id = HELD_RE.exec(name)?.[1];
    if (!id || open.includes(id)) continue;
    try {
      const last = fs.statSync(heldDir(project, id)).mtimeMs;
      if (now - last > HELD_KEPT_MS) releasePictures(project, id);
    } catch {} // the next closed tab tries again
  }
}

/* ---------------------------------------------- what to say first, Delete */

/**
 * What the page says before Keep or Delete. For a private board
 * `{ pictures, bytes, ignored, noGit }`: what goes along, and whether git takes
 * files from the project's boards folder. For a kept one `{ everCommitted }`.
 */
export function keepFacts(project, id) {
  const found = find(project, id);
  if (!found) throw new BoardRefusal("missing");
  if (found.place.kept) return { everCommitted: everCommitted(project, `.plan2code/boards/${found.name}`) };
  const names = pictureNames(found.place, id);
  const bytes = names.reduce((sum, name) => sum + (fs.statSync(pictureIn(project, found.place, id, name), { throwIfNoEntry: false })?.size ?? 0), 0);
  const { ignored, noGit } = boardGitFacts(project);
  return { pictures: names.length, bytes, ignored, noGit };
}

/**
 * Deletes a board, its pictures and its safety copy. A private board with the
 * same id, still waiting to be parted from a kept one, is made a board of its own first.
 */
export function removeBoard(project, id) {
  settleMoves(project);
  deleteBoard(project, id);
  releasePictures(project, id);
}
