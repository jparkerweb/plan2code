// Plan2Code Web Console - the board places: the two folders a project's boards live in, and the only source of a path to write in a project.
//
//   private  ~/.plan2code/boards/<project key>/   this machine only (PLAN2CODE_BOARDS_DIR moves the root, for tests)
//   kept     <project>/.plan2code/boards/         with the repository, the person's to commit; nothing moves it
//
// A repository is other people's input: a pulled link could point a write
// anywhere on this machine. So keptTarget() gives out no path in a project
// before it has looked at every step on the way, and whoever writes asks right
// before each write.
//
// This file knows folders and paths, and nothing about what is in a board.
// Node built-ins only. No build step.

import fs from "node:fs";
import path from "node:path";

import { PLAN2CODE_DIR, projectKey } from "./files.mjs";

const BOARDS_ROOT = process.env.PLAN2CODE_BOARDS_DIR || path.join(PLAN2CODE_DIR, "boards");
const EXT = ".canvas";
const PICTURES_RE = /^[a-f0-9]{16}\.pictures$/;
const PICTURE_RE = /^[a-f0-9]{16}\.jpg$/;
const FOLDS_CASE = process.platform === "win32" || process.platform === "darwin";

/** A change that was turned down: stale, changed, locked, newer, missing, full, tooBig, notJpeg, outside, kept, notKept or engine. Nothing was written. */
export class BoardRefusal extends Error {
  constructor(reason) {
    super(`the board change was refused: ${reason}`);
    this.name = "BoardRefusal";
    this.reason = reason;
    this.refused = reason;
  }
}

export const boardsRoot = () => BOARDS_ROOT;

/** The project's boards on this machine only, as { kept, dir }. */
export const privatePlace = (project) => ({ kept: false, dir: path.join(BOARDS_ROOT, projectKey(project)) });

// The folders on the way to the kept boards, outermost first.
function keptLevels(project) {
  const top = path.join(path.resolve(String(project || "")), ".plan2code");
  return [top, path.join(top, "boards")];
}

/** The project's boards kept with the repository, as { kept, dir }, whether or not the folder is there. */
export const keptPlace = (project) => ({ kept: true, dir: keptLevels(project)[1] });

const look = (p) => fs.lstatSync(p, { throwIfNoEntry: false });
const samePath = (a, b) => (FOLDS_CASE ? a.toLowerCase() === b.toLowerCase() : a === b);

/**
 * "outside" when the kept folder is not a plain folder of this project: a link
 * or a junction on the way, or a real path that is somewhere else. Null when it
 * is, or is not there yet. One that cannot be looked at counts as outside.
 */
export function keptFolderProblem(project) {
  const levels = keptLevels(project);
  try {
    for (const dir of levels) {
      const there = look(dir);
      if (!there) return null;
      if (there.isSymbolicLink() || !there.isDirectory()) return "outside";
    }
    const real = fs.realpathSync.native(path.resolve(String(project || "")));
    return samePath(fs.realpathSync.native(levels[1]), path.join(real, ".plan2code", "boards")) ? null : "outside";
  } catch (err) {
    return err.code === "ENOENT" ? null : "outside"; // gone since it was looked at
  }
}

/** Where a project's boards are now: the kept folder first, when it is there and sound, then the private one. */
export function placesOf(project) {
  const kept = keptPlace(project);
  const usable = keptFolderProblem(project) === null && fs.existsSync(kept.dir);
  return usable ? [kept, privatePlace(project)] : [privatePlace(project)];
}

/**
 * Whether a board file among the kept ones may have this name: one bare name,
 * nothing that leaves the folder, hides the file, or that Windows would read as
 * another name.
 */
export function isBoardName(name) {
  if (!name.endsWith(EXT)) return false;
  const stem = name.slice(0, -EXT.length);
  return stem !== "" && !/[/\\:\0]/.test(stem) && !stem.startsWith(".") && !/[. ]$/.test(stem);
}

function isAllowed(parts) {
  if (!parts.every((p) => typeof p === "string")) return false;
  if (parts.length === 1) return isBoardName(parts[0]) || PICTURES_RE.test(parts[0]);
  return parts.length === 2 && PICTURES_RE.test(parts[0]) && PICTURE_RE.test(parts[1]);
}

/**
 * The path of a board file, a pictures folder or a picture among the kept
 * boards, checked: the only way any code gets a path to write or remove in a
 * project. Throws BoardRefusal("outside") for every other name, and when
 * anything on the way is a link. Ask right before the write, not earlier.
 *
 *   keptTarget(project, "ideas.canvas")
 *   keptTarget(project, "<id>.pictures", "<16 hex>.jpg", { make: true })
 *
 * With `make`, the folders on the way are made too, a pictures folder included.
 */
export function keptTarget(project, ...parts) {
  const { make = false } = typeof parts.at(-1) === "object" ? (parts.pop() ?? {}) : {};
  const refuse = () => {
    throw new BoardRefusal("outside");
  };
  const sound = () => keptFolderProblem(project) === null || refuse();
  const noLink = (p) => {
    if (look(p)?.isSymbolicLink()) refuse();
  };
  // One level, never `recursive`: that would make folders behind a link.
  const makeOne = (dir) => {
    try {
      fs.mkdirSync(dir);
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
  };

  if (!isAllowed(parts)) refuse();
  sound();
  if (make) {
    for (const dir of keptLevels(project)) {
      makeOne(dir);
      sound();
    }
  }
  const { dir } = keptPlace(project);
  const file = path.join(dir, ...parts);
  if (PICTURES_RE.test(parts[0])) {
    const pictures = path.join(dir, parts[0]);
    noLink(pictures);
    if (make) {
      makeOne(pictures);
      noLink(pictures);
    }
  } else noLink(`${file}.${process.pid}.tmp`); // where writeTextAtomic() writes first
  noLink(file);
  return file;
}
