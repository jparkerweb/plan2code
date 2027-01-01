// Plan2Code Web Console - the project's own files, read only: the docs, pages and pictures a board shows, the search for them, and what git says of files.
//
// It only reads. Every question to git goes through git() in git-repo.mjs,
// which keeps git from refreshing its index, and gives up after 3 seconds, since
// the page waits for the answer. projectFile() is the one way any route reaches
// a project file: it compares real paths, so a link that stays inside the
// project works and one that leads out does not.
//
// Node built-ins only. No build step.

import fs from "node:fs";
import path from "node:path";

import { git } from "./git-repo.mjs";
import { fileKind, pathProblem } from "./public/canvas/board-core.js";

const LIMIT_MS = 3000;
const IGNORED_MS = 30_000; // how long an answer about the same paths is kept
const LIST_MS = 10_000; // how long the search's file list is kept
const WALK_MAX = 20_000; // files walked in a project without git
const FOUND_MAX = 50;
const TITLE_BYTES = 64 * 1024;
const TITLE_MAX = 120;
const CACHE_MAX = 200; // entries of each small cache
const FACT_KIND = { image: "picture" };
const SPEC_FOLDERS = ["specs", "specs--completed"];
const BOARDS = ".plan2code/boards";

const ask = (project, args, more) => git(args, project, { raw: true, timeout: LIMIT_MS, ...more });

/**
 * Which of these project paths git ignores, as a Set. They need not exist. Empty
 * outside a git repository, and for a path git tracks although a rule names it.
 */
export function ignoredPaths(project, paths) {
  if (!paths.length) return new Set();
  // It exits 1 when it ignores none of them.
  const res = ask(project, ["check-ignore", "-z", "--stdin"], { input: `${paths.join("\0")}\0` });
  if (res.ok) return new Set(res.out.split("\0").filter(Boolean));
  // One path git will not take, such as one inside a submodule, fails the whole
  // question, so it is asked again in halves. With no git, or a slow one, it is not.
  if (paths.length < 2 || !res.err || /not a git repository|did not finish within|ENOENT/.test(res.err)) return new Set();
  const half = Math.ceil(paths.length / 2);
  return new Set([...ignoredPaths(project, paths.slice(0, half)), ...ignoredPaths(project, paths.slice(half))]);
}

// The board file or the pictures folder a path from git is about. git status
// names paths from the repository's top folder, which may be above the project.
const boardPart = (file) => /^(?:.*\/)?\.plan2code\/boards\/([^/]+)/is.exec(file)?.[1];

const partsOf = (files) => new Set(files.map(boardPart).filter(Boolean));

// The paths of `git status --porcelain=v1 -z`: a rename or a copy carries the
// path it came from as one more field.
function changedFiles(text) {
  const files = [];
  const fields = text.split("\0");
  for (let i = 0; i < fields.length; i++) {
    if (!fields[i]) continue;
    files.push(fields[i].slice(3));
    if (/[RC]/.test(fields[i].slice(0, 2))) files.push(fields[++i] ?? "");
  }
  return files;
}

/**
 * What git knows of the boards kept in this project, as { noGit, ignored,
 * changed, tracked }. `changed` and `tracked` are Sets of names in the boards
 * folder: board files, and `<board id>.pictures` for any picture in it, so a
 * changed picture can be counted for its board.
 */
export function boardGitFacts(project) {
  const none = { noGit: true, ignored: false, changed: new Set(), tracked: new Set() };
  const status = ask(project, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", BOARDS]);
  // A slow git is no missing one: nothing is claimed about the boards then.
  if (!status.ok) return { ...none, noGit: !/did not finish within/.test(status.err) };
  const tracked = ask(project, ["ls-files", "-z", "--", BOARDS]);
  return {
    noGit: false,
    ignored: ignoredPaths(project, [`${BOARDS}/board.canvas`]).size > 0,
    changed: partsOf(changedFiles(status.out)),
    tracked: partsOf(tracked.out.split("\0")),
  };
}

/** Whether a commit that HEAD reaches holds this project path. False when git cannot say. */
export function everCommitted(project, file) {
  // The name is read as it is, never as a pattern.
  const res = ask(project, ["--literal-pathspecs", "log", "-1", "--format=%H", "--", file]);
  return res.ok && res.out.trim() !== "";
}

/* --------------------------------------------------------- the files */

const hasGitPart = (p) => p.split(/[\\/]/).some((part) => part.toLowerCase() === ".git");
const isInside = (root, file) => {
  const from = path.relative(root, file);
  return from !== "" && from !== ".." && !from.startsWith(`..${path.sep}`) && !path.isAbsolute(from);
};

/**
 * One project path looked at: { file, stat } with the real path of a regular
 * file inside the project, else { refused: "outside" } for a path no route may
 * reach, or { refused: "missing" } when there is no such file.
 */
export function locateFile(project, file) {
  if (pathProblem(file) || file.includes("\0") || hasGitPart(file)) return { refused: "outside" };
  try {
    const root = fs.realpathSync.native(path.resolve(project));
    const real = fs.realpathSync.native(path.join(root, file));
    // Again on the real path: a short name or a link can spell .git another way.
    if (!isInside(root, real) || hasGitPart(path.relative(root, real))) return { refused: "outside" };
    const stat = fs.statSync(real);
    return stat.isFile() ? { file: real, stat } : { refused: "missing" };
  } catch {
    return { refused: "missing" };
  }
}

/** The real path of a project file a route may read, or null. */
export const projectFile = (project, file) => locateFile(project, file).file ?? null;

// The modified time and size as one string: another one says the file changed.
export const stampOf = (stat) => `${Math.floor(stat.mtimeMs)}-${stat.size}`;

function remember(cache, key, value) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  return value;
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "\u2013", mdash: "\u2014", hellip: "\u2026", copy: "\u00a9", middot: "\u00b7" };

const decode = (text) =>
  text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, name) => {
    if (name[0] !== "#") return Object.hasOwn(ENTITIES, name.toLowerCase()) ? ENTITIES[name.toLowerCase()] : all;
    const code = name[1].toLowerCase() === "x" ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });

/** The first `max` bytes of a file, as a Buffer. */
export function readStart(file, max) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(max);
    let read = 0;
    for (let n = 1; n > 0 && read < max; read += n) n = fs.readSync(fd, buf, read, max - read, read);
    return buf.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

const titles = new Map(); // real path -> { stamp, title }

function pageTitle(file, stamp) {
  const known = titles.get(file);
  if (known?.stamp === stamp) return known.title;
  let title = "";
  try {
    const text = readStart(file, TITLE_BYTES).toString("utf8");
    const found = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(text)?.[1] ?? "";
    title = [...decode(found).replace(/\s+/g, " ").trim()].slice(0, TITLE_MAX).join("");
  } catch {} // gone or unreadable: no title
  return remember(titles, file, { stamp, title }).title;
}

const ignoreAnswers = new Map(); // project and paths -> { at, ignored }

// ignoredPaths() for the paths of one board, asked again only when the list
// changed or the answer is old. A path behind a linked folder is left out, since
// git fails the whole question over one.
function ignoredAmong(project, paths) {
  const key = JSON.stringify([project, paths]);
  const known = ignoreAnswers.get(key);
  if (known && Date.now() - known.at < IGNORED_MS) return known.ignored;
  const direct = (p) => {
    const parts = p.split("/").slice(0, -1);
    return !parts.some((_, i) => fs.lstatSync(path.join(project, ...parts.slice(0, i + 1)), { throwIfNoEntry: false })?.isSymbolicLink());
  };
  const askable = paths.filter((p) => !pathProblem(p) && !p.includes("\0") && !hasGitPart(p) && direct(p));
  return remember(ignoreAnswers, key, { at: Date.now(), ignored: ignoredPaths(project, askable) }).ignored;
}

/**
 * What a board shows about its files, one entry per path: { path, kind, title,
 * stamp, missing, ignored }. `title` is a page's own, "" for every other.
 */
export function fileFacts(project, paths) {
  const ignored = paths.length ? ignoredAmong(project, paths) : new Set();
  return paths.map((p) => {
    const found = locateFile(project, p);
    const kind = fileKind(p);
    const stamp = found.file ? stampOf(found.stat) : "";
    return {
      path: p,
      kind: FACT_KIND[kind] ?? kind,
      title: found.file && kind === "page" ? pageTitle(found.file, stamp) : "",
      stamp,
      missing: !found.file,
      ignored: ignored.has(p),
    };
  });
}

/* -------------------------------------------------------- the search */

const BOARD_PATH = /(?:^|\/)\.plan2code\/boards\//i;

// Every file under `from`, as project paths, never following a linked folder.
// `skip` says which folder names are not entered.
function walk(project, from, skip, into, max) {
  const waiting = [from];
  for (let i = 0; i < waiting.length && into.size < max; i++) {
    let entries;
    try {
      entries = fs.readdirSync(path.join(project, waiting[i]), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const at = waiting[i] ? `${waiting[i]}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!skip(entry.name)) waiting.push(at);
      } else if (into.size < max) into.add(at);
    }
  }
}

const lists = new Map(); // project -> { at, files }

// The docs, pages and pictures of the project. git names them, with specs/
// walked too, which many projects ignore; without git the project is walked.
function fileList(project) {
  const known = lists.get(project);
  if (known && Date.now() - known.at < LIST_MS) return known.files;
  const all = new Set();
  const res = ask(project, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  if (res.ok) {
    for (const file of res.out.split("\0")) if (file) all.add(file);
    for (const folder of SPEC_FOLDERS) walk(project, folder, (name) => name === ".git", all, Infinity);
  } else {
    walk(project, "", (name) => name === "node_modules" || name.startsWith("."), all, WALK_MAX);
  }
  const files = [...all].filter((f) => fileKind(f) !== "other" && !BOARD_PATH.test(f));
  return remember(lists, project, { at: Date.now(), files }).files;
}

const plain = (text) => text.normalize("NFC").toLowerCase();

/**
 * The docs, pages and pictures whose path holds every word, whatever the case:
 * at most 50 as { path, kind }, a match in the file's name first, then the
 * shortest path, then by name. Boards and their pictures are never listed.
 */
export function findFiles(project, words) {
  const wanted = plain(String(words ?? "")).split(/\s+/).filter(Boolean);
  const matches = [];
  for (const file of fileList(project)) {
    const whole = plain(file);
    if (!wanted.every((w) => whole.includes(w))) continue;
    const name = whole.slice(whole.lastIndexOf("/") + 1);
    matches.push({ file, name, inName: wanted.every((w) => name.includes(w)) });
  }
  matches.sort((a, b) => b.inName - a.inName || a.file.length - b.file.length || a.name.localeCompare(b.name, "en") || a.file.localeCompare(b.file, "en"));
  const found = [];
  for (const { file } of matches) {
    if (found.length === FOUND_MAX) break;
    // git lists a file that is deleted and not staged, and a link may lead out.
    if (!projectFile(project, file)) continue;
    const kind = fileKind(file);
    found.push({ path: file, kind: FACT_KIND[kind] ?? kind });
  }
  return found;
}
