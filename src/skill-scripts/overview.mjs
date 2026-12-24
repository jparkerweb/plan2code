#!/usr/bin/env node
// overview.mjs: draws a Visual overview. The drawer writes a short JSON data
// file; this script checks it, lays the page out in the console's look,
// writes it with hidden tags and a footer stamp, then counts the page against
// the data and the sources. A page with gaps is written anyway, with a banner
// listing them. `move` carries a picture from the folder on this machine into
// its spec once the spec folder exists.

import fs from "node:fs";
import path from "node:path";
import { EXIT, fail, out, parseArgs, run, now, rel } from "./common.mjs";
import { checkData, PICTURES, PICTURE_NAMES } from "./overview-data.mjs";
import { renderPage } from "./overview-page.mjs";
import { scanTags, checkPage, unknownSources } from "./overview-check.mjs";
import { placeFor, specFolder, overviewsDirOf, machineDir, writeAtomic, AREA_RE } from "./overview-place.mjs";

const USAGE = `
overview.mjs: draw and move Visual overview pages. JSON on stdout.

  node overview.mjs draw --picture <p> --data <file.json> [--spec specs/<name>]
                         [--area <slug>] [--source <path> ...] [--root <dir>]
      Check the data file, draw the page, count it against the data and the
      sources, and write it: into specs/<name>/overviews/ when that folder
      exists, otherwise (plan, xray-explain, xray-spots only) into
      ~/.plan2code/overviews/<project key>/. <p> is map, plan, build,
      xray-explain, xray-spots or diagnose. A build picture needs --spec and
      takes exactly one --source, that spec's own overview.md. --source names a file the picture is drawn
      from (repeat it; paths are relative to --root, the current folder by
      default); none means drawn from the conversation. --area names the
      code area of an X-ray picture (xray-<area>.html). Prints
      { ok, file, path, where, drawn, check: { passed, gaps } }. A page with
      gaps is still written, with a banner listing them.

  node overview.mjs move --spec specs/<name> [--area <slug>] [--root <dir>]
      Move plan.html (or, with --area, xray-<area>.html and its
      xray-<area>.answer.md) from the folder on this machine into
      specs/<name>/overviews/. When the spec already holds the file, the
      newer of the two is kept. Prints { ok, moved, kept }.

Exit: 0 ok, 1 crash, 2 bad arguments, 3 not found (a data or source file,
a spec folder; needs-spec for a map, build or diagnosis picture with no spec
folder), 4 invalid data (problems lists each one), 5 refused (a --spec
outside specs/, a map --source other than that spec's pathfinder/map.md).
`;

/** Line and column of a JSON.parse failure, from its message. */
function jsonPlace(text, err) {
  const msg = String(err && err.message ? err.message : err);
  const lc = /line (\d+) column (\d+)/i.exec(msg);
  if (lc) return { line: +lc[1], column: +lc[2], msg };
  const pos = /position (\d+)/i.exec(msg);
  if (pos) {
    const before = text.slice(0, +pos[1]);
    const lines = before.split("\n");
    return { line: lines.length, column: lines[lines.length - 1].length + 1, msg };
  }
  return { line: 1, column: 1, msg };
}

const rootOf = (args) => path.resolve(args.root || ".");

function readData(file) {
  const abs = path.resolve(file);
  let text;
  try {
    text = fs.readFileSync(abs, "utf8");
  } catch {
    fail(EXIT.NOT_FOUND, "not-found", `The data file ${file} was not found.`, "Write the data file first, then pass its path with --data.");
  }
  try {
    return JSON.parse(text.replace(/^﻿/, ""));
  } catch (err) {
    const p = jsonPlace(text, err);
    const problems = [{ path: "(file)", message: `not valid JSON at line ${p.line}, column ${p.column}` }];
    fail(EXIT.INVALID, "invalid-data", `The data file is not valid JSON (line ${p.line}, column ${p.column}).`, "Fix the JSON at that spot and draw again.", { problems });
  }
}

function cmdDraw(args) {
  if (!args.picture) fail(EXIT.USAGE, "missing-picture", "--picture is required.", `Pass one of ${PICTURE_NAMES.join(", ")}.`);
  if (!PICTURE_NAMES.includes(args.picture)) fail(EXIT.USAGE, "unknown-picture", `Unknown picture "${args.picture}".`, `Pictures: ${PICTURE_NAMES.join(", ")}.`);
  if (!args.data) fail(EXIT.USAGE, "missing-data", "--data is required.", "Pass the data file the drawer wrote, as --data <file.json>.");
  if (args.area !== undefined && !AREA_RE.test(args.area)) fail(EXIT.USAGE, "bad-area", `--area must be lowercase letters, digits and hyphens (got "${args.area}").`, "Name the code area as a short slug.");
  const root = rootOf(args);
  const picture = args.picture;

  const sources = [];
  for (const s of args.source || []) {
    const abs = path.resolve(root, s);
    let st;
    try {
      st = fs.statSync(abs);
    } catch {}
    if (!st || !st.isFile()) fail(EXIT.NOT_FOUND, "not-found", `The source file ${s} was not found.`, "Pass files that exist, relative to the project root.");
    sources.push({ abs, path: rel(root, abs), mtime: st.mtime });
  }

  const data = readData(args.data);
  const problems = checkData(data, picture);
  if (problems.length) {
    fail(EXIT.INVALID, "invalid-data", `The data file has ${problems.length} problem${problems.length === 1 ? "" : "s"}.`, "Fix every problem listed and draw again.", { problems });
  }

  const place = placeFor({ root, spec: args.spec, picture, area: args.area });
  const entry = PICTURES[picture];
  // A picture saved with its spec learns the spec folder (the map checks its source against it);
  // every picture learns the folder and file it is written to (an X-ray picture kept on this
  // machine checks its answer sits beside it).
  const model = entry.read(sources.map((s) => s.abs), root, { specDir: place.where === "spec" ? path.dirname(place.dir) : null, dir: place.dir, file: place.file });
  const blocks = entry.blocks(data, model);
  const drawn = now();
  const stampFacts = { drawn, sources: sources.map(({ path: p, mtime }) => ({ path: p, mtime })), fromConversation: sources.length === 0 };

  let html = renderPage({ data, blocks, stamp: stampFacts, gaps: [], entry, model });
  const gaps = [...checkPage(scanTags(html), data), ...entry.counts(scanTags(html), data, model), ...unknownSources(data, entry, model)];
  if (gaps.length) html = renderPage({ data, blocks, stamp: stampFacts, gaps, entry, model });

  writeAtomic(place.path, html);
  out({ ok: true, file: place.file, path: place.path, where: place.where, drawn: drawn.toISOString(), check: { passed: gaps.length === 0, gaps } });
}

/** Move a file, across drives too, keeping its modification time. */
function moveFile(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
    return;
  } catch (err) {
    if (err.code !== "EXDEV" && err.code !== "EPERM") throw err;
  }
  const st = fs.statSync(from);
  const temp = path.join(path.dirname(to), `.${path.basename(to)}.${process.pid}.tmp`);
  fs.copyFileSync(from, temp);
  fs.utimesSync(temp, st.atime, st.mtime);
  fs.renameSync(temp, to);
  fs.rmSync(from, { force: true });
}

function cmdMove(args) {
  if (!args.spec) fail(EXIT.USAGE, "missing-spec", "--spec is required.", "Pass the spec folder, as --spec specs/<name>.");
  if (args.area !== undefined && !AREA_RE.test(args.area)) fail(EXIT.USAGE, "bad-area", `--area must be lowercase letters, digits and hyphens (got "${args.area}").`, "Name the code area as a short slug.");
  const root = rootOf(args);
  const folder = specFolder(root, args.spec);
  if (!folder) fail(EXIT.NOT_FOUND, "not-found", `The spec folder ${args.spec} does not exist yet.`, "Move the picture once the spec folder has been created.");
  const names = args.area ? [`xray-${args.area}.html`, `xray-${args.area}.answer.md`] : ["plan.html"];
  const from = machineDir(root);
  const into = overviewsDirOf(folder);
  const moved = [];
  let kept = null;
  for (const name of names) {
    const src = path.join(from, name);
    let srcSt;
    try {
      srcSt = fs.statSync(src);
    } catch {
      continue;
    }
    if (!srcSt.isFile()) continue;
    const dest = path.join(into, name);
    let destSt = null;
    try {
      destSt = fs.statSync(dest);
    } catch {}
    let side;
    if (destSt && destSt.isFile() && destSt.mtimeMs > srcSt.mtimeMs) {
      fs.rmSync(src, { force: true });
      side = "spec";
    } else {
      moveFile(src, dest);
      // Reported from the root as given: the spec folder is a real path, which
      // differs from root when the project sits behind a link.
      moved.push(rel(root, path.join(root, "specs", folder.name, "overviews", name)));
      side = "machine";
    }
    kept ||= side;
  }
  out(kept ? { ok: true, moved, kept } : { ok: true, moved });
}

run(USAGE, async (argv) => {
  const args = parseArgs(argv, { values: ["picture", "data", "spec", "area", "root"], lists: ["source"] });
  const cmd = args._[0];
  const commands = { draw: cmdDraw, move: cmdMove };
  if (!commands[cmd]) {
    fail(EXIT.USAGE, "unknown-command", cmd ? `Unknown command "${cmd}".` : "No command given.", "Commands: draw, move. Run with --help.");
  }
  commands[cmd](args);
});
