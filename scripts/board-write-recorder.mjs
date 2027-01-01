// Test helper: records every path a piece of code writes, makes, moves or
// removes inside one project folder, through any of node:fs's three families
// (sync, promises, callback), and says which of them no board code may touch.
// The rule it holds is that the console writes nothing in a project but its
// kept boards. Used by test-board-places.mjs, and by each later suite whose
// code writes there.

import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Which arguments of each function name what it changes.
const WRITERS = {
  appendFile: [0],
  chmod: [0],
  copyFile: [1],
  cp: [1],
  link: [1],
  mkdir: [0],
  mkdtemp: [0],
  rename: [0, 1],
  rm: [0],
  rmdir: [0],
  symlink: [1],
  truncate: [0],
  unlink: [0],
  utimes: [0],
  writeFile: [0],
};
const readsOnly = (flags) => flags === undefined || flags === null || typeof flags === "function" || flags === "r" || flags === "rs" || flags === fs.constants.O_RDONLY;

const ALLOWED = [/^\.plan2code$/, /^\.plan2code\/boards$/, /^\.plan2code\/boards\/[^/]+\.canvas(\.\d+\.tmp)?$/, /^\.plan2code\/boards\/[a-f0-9]{16}\.pictures(\/[a-f0-9]{16}\.jpg)?$/];

/** The recorded paths that are neither the kept boards folder nor a board or a picture in it. */
export const strayWrites = (paths) => paths.filter((p) => !ALLOWED.some((ok) => ok.test(p)));

/**
 * Starts recording. `paths` fills with what is touched in `project`, relative
 * to it, with forward slashes and "" for the folder itself. Call stop() in a
 * finally: node:fs is patched for the whole process until then.
 */
export function recordWrites(project) {
  const root = path.resolve(project);
  const paths = [];
  const undo = [];
  const note = (p) => {
    if (p instanceof URL) p = fileURLToPath(p);
    if (Buffer.isBuffer(p)) p = p.toString("utf8");
    if (typeof p !== "string") return; // an open file: its open was noted
    const rel = path.relative(root, path.resolve(p.replace(/^\\\\\?\\/, "")));
    if (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) paths.push(rel.split(path.sep).join("/"));
  };
  const wrap = (owner, name, before) => {
    const real = owner[name];
    if (typeof real !== "function") return;
    owner[name] = function (...args) {
      before(args);
      return real.apply(this, args);
    };
    undo.push(() => (owner[name] = real));
  };
  for (const [name, at] of Object.entries(WRITERS)) {
    const before = (args) => at.forEach((i) => note(args[i]));
    wrap(fs, `${name}Sync`, before);
    wrap(fs, name, before);
    wrap(fs.promises, name, before);
  }
  const opened = (args) => readsOnly(args[1]) || note(args[0]);
  wrap(fs, "openSync", opened);
  wrap(fs, "open", opened);
  wrap(fs.promises, "open", opened);
  wrap(fs, "createWriteStream", (args) => note(args[0]));
  syncBuiltinESMExports();
  return {
    paths,
    stop() {
      while (undo.length) undo.pop()();
      syncBuiltinESMExports();
    },
  };
}
