#!/usr/bin/env node
// themes.mjs: the Themes skill's mechanical steps.
//
// Listing, checking, tidying, saving, restoring, exporting and importing a theme
// are one correct answer each, so they live here and the skill keeps the
// judgment (what to make, what to ask). The theme rules are the web console's
// own: checkTheme() in themes/check.mjs, the store's naming and its
// move-into-.previous/ delete, loaded through consoleModule(), so the page, the
// server and this script can never disagree about what a theme is. This script
// is the only writer of theme files for the skill, and it never removes one
// outright: a replaced theme is moved into THEMES_DIR/.previous/.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT, consoleModule, fail, now, out, parseArgs, run } from "./common.mjs";

const USAGE = `
themes.mjs: the Themes skill's mechanical steps. One JSON object on stdout.
Exit: 0 ok, 2 bad arguments, 3 not found, 4 invalid or a failed check (or
an export folder inside the repository), 5 refused (a name clash, a built-in).

  node themes.mjs list
      Every built-in and every one of Yours: { ok, themes: [{ id, name, group,
      broken, warnings }], previous: [<file name in .previous/>] }.

  node themes.mjs check <file>
      Checks the file as it is. { ok, broken, warnings, clashes }; exit 4 when
      broken (ok false, broken is the reason).

  node themes.mjs tidy <file> [--out <file>]
      Drops what editors add to SVG art (the <?xml?> line, a DOCTYPE, comments,
      sodipodi:, inkscape:, rdf:, cc: and dc: parts, the metadata element) from
      every art place and sky shape, never anything the allow list accepts.
      Writes to --out, or prints the tidied theme as "theme". A file that is not
      JSON exits 4.

  node themes.mjs template [--from <id>]
      A starting theme: { ok, from, theme }. Default's shape, or a copy of a
      built-in or one of Yours named "<name> (copy)".

  node themes.mjs save <file> [--replace <id> | --as-new "<name>"]
      Tidies and checks, then writes into Yours: { ok, id, file }. A broken
      theme exits 4 and nothing is written. A name that is one of Yours already
      exits 5 with clash { id, name }: ask Replace or Save as a new theme, then
      run again with --replace <id> (the old file moves into .previous/) or
      --as-new "<name>". A built-in's name never clashes.

  node themes.mjs restore <previous file name>
      Moves a file from .previous/ back into Yours: { ok, id }.

  node themes.mjs export <id> [--to <folder>]
      Writes <name>.plan2code-theme.json into --to (default: Downloads):
      { ok, file }. A broken theme, or a folder inside the repository, exits 4.

  node themes.mjs import <file> [--on-clash replace|keep-both|cancel]
      Tidies, checks, upgrades an older format and writes into Yours:
      { ok, id, file }. An oversized, hostile or newer-format file exits 4 and
      writes nothing. A name clash without --on-clash exits 5 with clash { id,
      name }: ask Replace, Keep both or Cancel. cancel prints { ok, canceled }.
`;

const MAX_READ = 8 * 1024 * 1024;
const EDITOR_PREFIXES = ["sodipodi", "inkscape", "rdf", "cc", "dc"];

/* --------------------------------------------------------- the console core */

async function load() {
  const [check, store, names, files] = await Promise.all([
    consoleModule("themes/check.mjs"),
    consoleModule("themes/store.mjs"),
    consoleModule("themes/names.mjs"),
    consoleModule("files.mjs"),
  ]);
  return { check, store, names, files };
}

/* ------------------------------------------------------------------- files */

function readInput(file) {
  if (!file) fail(EXIT.USAGE, "missing-file", "This command needs a file.", "Run with --help for usage.");
  const full = path.resolve(process.cwd(), file);
  let st;
  try {
    st = fs.statSync(full);
  } catch {
    fail(EXIT.NOT_FOUND, "file-not-found", `${file} was not found.`, "Check the path and try again.");
  }
  if (!st.isFile()) fail(EXIT.NOT_FOUND, "file-not-found", `${file} is not a file.`, "Pass the theme file itself.");
  if (st.size > MAX_READ) fail(EXIT.INVALID, "too-large", "Larger than 300 KB", "A theme file is never that large; nothing was read.");
  const buf = fs.readFileSync(full);
  return { full, buf, text: buf.toString("utf8").replace(/^﻿/, "") };
}

function parseSource(text) {
  try {
    return JSON.parse(text);
  } catch (err) {
    return fail(EXIT.INVALID, "not-json", `Not a theme file: ${err.message}`, "A theme is a JSON file.");
  }
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/* -------------------------------------------------------------------- tidy */

const isEditorName = (name) => name === "metadata" || EDITOR_PREFIXES.some((p) => name.startsWith(`${p}:`));
const isEditorAttr = (name) => EDITOR_PREFIXES.some((p) => name.startsWith(`${p}:`) || name === `xmlns:${p}`);

// End index (past the ">") of a DOCTYPE starting at i, or -1. An internal
// subset in [ ] may hold quotes, ">" and comments.
function doctypeEnd(s, i) {
  let depth = 0;
  let quote = "";
  for (let j = i + 9; j < s.length; j += 1) {
    const c = s[j];
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (s.startsWith("<!--", j)) {
      const e = s.indexOf("-->", j + 4);
      if (e === -1) return -1;
      j = e + 2;
    } else if (c === "[") depth += 1;
    else if (c === "]") depth -= 1;
    else if (c === ">" && depth <= 0) return j + 1;
  }
  return -1;
}

const TAG_START = /<(\/?)([A-Za-z_:][A-Za-z0-9_.:-]*)/y;

// Splits SVG text into text, tag and dropped pieces. Anything it cannot read
// (an unterminated comment or tag) stays as text, for the checker to refuse.
function tokenize(s) {
  const toks = [];
  let text = "";
  let i = 0;
  const flush = () => {
    if (text) toks.push({ t: "text", raw: text });
    text = "";
  };
  while (i < s.length) {
    const lt = s.indexOf("<", i);
    if (lt === -1) {
      text += s.slice(i);
      break;
    }
    text += s.slice(i, lt);
    i = lt;
    if (s.startsWith("<!--", i)) {
      const e = s.indexOf("-->", i + 4);
      if (e === -1) {
        text += s.slice(i);
        break;
      }
      flush();
      toks.push({ t: "comment" });
      i = e + 3;
    } else if (s.startsWith("<![CDATA[", i)) {
      const e = s.indexOf("]]>", i);
      const end = e === -1 ? s.length : e + 3;
      text += s.slice(i, end);
      i = end;
    } else if (s.startsWith("<?", i)) {
      const e = s.indexOf("?>", i + 2);
      if (e === -1) {
        text += s.slice(i);
        break;
      }
      flush();
      toks.push({ t: "declaration" });
      i = e + 2;
    } else if (s.slice(i, i + 9).toLowerCase() === "<!doctype") {
      const end = doctypeEnd(s, i);
      if (end === -1) {
        text += s.slice(i);
        break;
      }
      flush();
      toks.push({ t: "doctype" });
      i = end;
    } else {
      TAG_START.lastIndex = i;
      const m = TAG_START.exec(s);
      if (!m) {
        text += "<";
        i += 1;
        continue;
      }
      let j = TAG_START.lastIndex;
      let quote = "";
      for (; j < s.length; j += 1) {
        const c = s[j];
        if (quote) {
          if (c === quote) quote = "";
        } else if (c === '"' || c === "'") quote = c;
        else if (c === ">") break;
      }
      if (j >= s.length) {
        text += s.slice(i);
        break;
      }
      const attrs = s.slice(TAG_START.lastIndex, j);
      flush();
      toks.push({ t: "tag", raw: s.slice(i, j + 1), closing: m[1] === "/", self: attrs.trimEnd().endsWith("/"), name: m[2], attrs });
      i = j + 1;
    }
  }
  flush();
  return toks;
}

const ATTR = /([^\s=/>"']+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?/g;

// One SVG string without editor leftovers. Returns { svg, removed } where
// removed counts what was dropped.
export function tidySvg(svg) {
  const removed = { declarations: 0, doctypes: 0, comments: 0, elements: 0, attributes: 0 };
  let skip = 0;
  let result = "";
  for (const tok of tokenize(svg)) {
    if (skip > 0) {
      if (tok.t === "tag") {
        if (tok.closing) skip -= 1;
        else if (!tok.self) skip += 1;
      }
      continue;
    }
    if (tok.t === "text") result += tok.raw;
    else if (tok.t === "comment") removed.comments += 1;
    else if (tok.t === "declaration") removed.declarations += 1;
    else if (tok.t === "doctype") removed.doctypes += 1;
    else if (isEditorName(tok.name)) {
      removed.elements += 1;
      if (!tok.closing && !tok.self) skip = 1;
    } else if (tok.closing) result += tok.raw;
    else {
      const kept = [];
      let dropped = 0;
      for (const m of tok.attrs.matchAll(ATTR)) {
        if (isEditorAttr(m[1])) dropped += 1;
        else kept.push(m[0]);
      }
      if (!dropped) result += tok.raw;
      else {
        removed.attributes += dropped;
        result += `<${tok.name}${kept.map((a) => ` ${a}`).join("")}${tok.self ? "/" : ""}>`;
      }
    }
  }
  const changed = Object.values(removed).some((n) => n > 0);
  return { svg: changed ? result.trim() : svg, removed };
}

// A copy of the theme with every SVG in it tidied.
function tidyTheme(source) {
  const theme = JSON.parse(JSON.stringify(source));
  const total = { declarations: 0, doctypes: 0, comments: 0, elements: 0, attributes: 0 };
  const apply = (svg) => {
    const r = tidySvg(svg);
    for (const k of Object.keys(total)) total[k] += r.removed[k];
    return r.svg;
  };
  if (isObject(theme) && isObject(theme.art)) {
    for (const piece of Object.values(theme.art)) {
      if (isObject(piece) && typeof piece.svg === "string") piece.svg = apply(piece.svg);
    }
  }
  if (isObject(theme) && isObject(theme.sky) && Array.isArray(theme.sky.shapes)) {
    theme.sky.shapes = theme.sky.shapes.map((s) => (typeof s === "string" ? apply(s) : s));
  }
  return { theme, removed: total, changed: Object.values(total).some((n) => n > 0) };
}

/* ------------------------------------------------------------ check + write */

// Tidy, then check what would be written. Never returns a broken theme: a
// broken one exits 4 with the checker's reason.
function prepare(core, file, { name } = {}) {
  const { text } = readInput(file);
  const source = parseSource(text);
  const { theme, removed, changed } = tidyTheme(source);
  if (name !== undefined && isObject(theme)) theme.name = name;
  // Checked as it will be written (writeJsonAtomic's two-space JSON), so the
  // size cap holds for the file the store will read. A file that is not a
  // theme object yet goes to the checker as it is, for its own reason.
  const final = isObject(theme) && Number.isInteger(theme.format) && theme.format >= 1 && theme.format <= core.names.FORMAT ? upgraded(core, theme) : theme;
  const body = JSON.stringify(final, null, 2);
  const result = core.check.checkTheme(body, { bytes: Buffer.byteLength(body) });
  if (result.broken) {
    fail(EXIT.INVALID, "broken-theme", result.broken, "Nothing was written. Fix the theme and try again.", { broken: result.broken });
  }
  return { theme: final, result, removed, changed };
}

// The theme as the source has it, upgraded step by step to the newest format.
// Defaults the source left out are not added (the checker's normalized copy
// is only for judging).
function upgraded(core, theme) {
  let t = theme;
  for (let n = t.format; n < core.names.FORMAT; n += 1) t = core.names.upgradeSteps[n](t);
  return { ...t, format: core.names.FORMAT };
}

const nameKey = (name) => String(name).trim().toLowerCase();

// The one of Yours that has this name (any case), or null. Built-ins never clash.
function findClash(core, name, exceptId) {
  const key = nameKey(name);
  const hit = core.store.listThemes().find((e) => e.group === "yours" && e.id !== exceptId && nameKey(e.name) === key);
  return hit ? { id: hit.id, name: hit.name } : null;
}

function refuseClash(clash, next) {
  fail(EXIT.REFUSED, "name-clash", `One of Yours is already named "${clash.name}".`, next, { clash });
}

function writeNew(core, theme, fileName) {
  core.files.ensureDir(core.files.THEMES_DIR);
  const file = path.join(core.files.THEMES_DIR, fileName);
  core.files.writeJsonAtomic(file, theme);
  return { id: `yours/${fileName}`, file };
}

// The new theme in place of one of Yours: the old file moves into .previous/,
// the new one takes its file name.
function writeReplacing(core, theme, id) {
  core.store.deleteTheme(id, now());
  return writeNew(core, theme, id.slice("yours/".length));
}

function nameWithSuffix(name, suffix) {
  return `${name.slice(0, 40 - suffix.length).trimEnd()}${suffix}`;
}

function yoursEntry(core, id) {
  if (!core.store.isThemeId(id)) fail(EXIT.USAGE, "bad-id", `${id} is not a theme id.`, "Ids look like yours/<file>.json or builtin/<name>.");
  if (id.startsWith("builtin/")) fail(EXIT.REFUSED, "builtin", "A built-in theme is read-only and cannot be replaced.", "Save it as a new theme instead.");
  const entry = core.store.readThemeById(id);
  if (!entry) fail(EXIT.NOT_FOUND, "theme-not-found", `${id} was not found.`, "Run list to see the themes.");
  return entry;
}

function rawOf(core, entry) {
  return JSON.parse(fs.readFileSync(core.store.themePath(entry.id), "utf8"));
}

function entryById(core, id) {
  if (!core.store.isThemeId(id)) fail(EXIT.USAGE, "bad-id", `${id} is not a theme id.`, "Ids look like yours/<file>.json or builtin/<name>.");
  const entry = core.store.readThemeById(id);
  if (!entry) fail(EXIT.NOT_FOUND, "theme-not-found", `${id} was not found.`, "Run list to see the themes.");
  return entry;
}

/* ---------------------------------------------------------------- commands */

async function cmdList() {
  const core = await load();
  const themes = core.store.listThemes().map((e) => ({ id: e.id, name: e.name, group: e.group, broken: e.broken, warnings: e.warnings }));
  let previous = [];
  try {
    previous = fs.readdirSync(path.join(core.files.THEMES_DIR, ".previous")).filter((n) => n.endsWith(".json")).sort();
  } catch {}
  out({ ok: true, themes, previous });
}

async function cmdCheck(args) {
  const core = await load();
  const { buf, text } = readInput(args._[1]);
  const result = core.check.checkTheme(text, { bytes: buf.length });
  const body = { ok: !result.broken, broken: result.broken, warnings: result.warnings, clashes: result.clashes || null };
  out(body);
  if (result.broken) process.exitCode = EXIT.INVALID;
}

async function cmdTidy(args) {
  const { text } = readInput(args._[1]);
  const source = parseSource(text);
  const { theme, removed, changed } = tidyTheme(source);
  if (args.out) {
    const target = path.resolve(process.cwd(), args.out);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(theme, null, 2)}\n`);
    fs.renameSync(tmp, target);
    out({ ok: true, changed, removed, file: target });
  } else {
    out({ ok: true, changed, removed, theme });
  }
}

async function cmdTemplate(args) {
  const core = await load();
  const id = args.from || "builtin/default";
  const entry = entryById(core, id);
  if (entry.broken) fail(EXIT.INVALID, "broken-theme", entry.broken, "Pick another theme to start from.", { broken: entry.broken });
  const theme = upgraded(core, rawOf(core, entry));
  if (args.from) theme.name = nameWithSuffix(entry.name, " (copy)");
  out({ ok: true, from: id, theme });
}

async function cmdSave(args) {
  if (args.replace && args["as-new"] !== undefined) fail(EXIT.USAGE, "bad-flags", "Use --replace or --as-new, not both.", "Run with --help for usage.");
  const core = await load();
  const asNew = args["as-new"] === undefined ? undefined : String(args["as-new"]).trim();
  const { theme, removed } = prepare(core, args._[1], { name: asNew });
  let written;
  let replaced;
  if (args.replace) {
    yoursEntry(core, args.replace);
    const clash = findClash(core, theme.name, args.replace);
    if (clash) refuseClash(clash, "Pick a different name, or replace that theme instead.");
    written = writeReplacing(core, theme, args.replace);
    replaced = args.replace;
  } else {
    const clash = findClash(core, theme.name);
    if (clash) refuseClash(clash, "Ask: Replace it or Save as a new theme. Then run save again with --replace <id> or --as-new \"<name>\".");
    written = writeNew(core, theme, core.store.freeFileName(theme.name));
  }
  out({ ok: true, ...written, ...(replaced ? { replaced } : {}), removed });
}

async function cmdRestore(args) {
  const core = await load();
  const name = args._[1];
  if (!name || name.includes("/") || name.includes("\\") || name.includes("..") || !name.endsWith(".json")) {
    fail(EXIT.USAGE, "bad-name", "Give a bare file name from .previous/ (list shows them).", "Run list for the previous file names.");
  }
  const source = path.join(core.files.THEMES_DIR, ".previous", name);
  let st;
  try {
    st = fs.lstatSync(source);
  } catch {}
  if (!st || !st.isFile()) fail(EXIT.NOT_FOUND, "previous-not-found", `${name} is not in .previous/.`, "Run list for the previous file names.");
  const stamped = /^(.+?)-\d{8}-\d{6}(?:-\d+)?\.json$/.exec(name);
  const stem = stamped ? stamped[1] : name.slice(0, -".json".length);
  if (!core.store.isThemeId(`yours/${stem}.json`)) fail(EXIT.INVALID, "bad-name", `${name} cannot be restored under a valid file name.`, "Rename it first.");
  let fileName = `${stem}.json`;
  for (let n = 2; fs.existsSync(path.join(core.files.THEMES_DIR, fileName)); n += 1) fileName = `${stem}-${n}.json`;
  core.files.ensureDir(core.files.THEMES_DIR);
  fs.renameSync(source, path.join(core.files.THEMES_DIR, fileName));
  out({ ok: true, id: `yours/${fileName}`, file: path.join(core.files.THEMES_DIR, fileName) });
}

function realResolve(p) {
  const full = path.resolve(p);
  let probe = full;
  const rest = [];
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) return full;
    rest.unshift(path.basename(probe));
    probe = parent;
  }
  return path.join(fs.realpathSync.native(probe), ...rest);
}

function gitRoot(start) {
  let dir = start;
  for (;;) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function cmdExport(args) {
  const core = await load();
  const id = args._[1];
  if (!id) fail(EXIT.USAGE, "missing-id", "export needs a theme id.", "Run list for the ids.");
  const entry = entryById(core, id);
  if (entry.broken) fail(EXIT.INVALID, "broken-theme", entry.broken, "A broken theme is not exported.", { broken: entry.broken });
  const folder = realResolve(args.to || path.join(os.homedir(), "Downloads"));
  const cwd = fs.realpathSync.native(process.cwd());
  // Never inside the project: the git root of the working folder. With no
  // repository, only a --to named inside the working folder is refused, so a
  // plain export run from the home folder still lands in Downloads.
  const root = gitRoot(cwd);
  const inside = root ? isInside(root, folder) : Boolean(args.to) && isInside(cwd, folder);
  if (inside) {
    fail(EXIT.INVALID, "inside-repo", `${folder} is inside the project (${root || cwd}), where a theme file could be committed.`, "Pick a folder outside the project, such as Downloads.");
  }
  fs.mkdirSync(folder, { recursive: true });
  const slug = entry.name.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "").replace(/-+/g, "-").replace(/^-|-$/g, "") || "theme";
  let file = path.join(folder, `${slug}.plan2code-theme.json`);
  for (let n = 2; fs.existsSync(file); n += 1) file = path.join(folder, `${slug}-${n}.plan2code-theme.json`);
  core.files.writeJsonAtomic(file, upgraded(core, rawOf(core, entry)));
  out({ ok: true, file });
}

const CLASH_CHOICES = ["replace", "keep-both", "cancel"];

async function cmdImport(args) {
  const choice = args["on-clash"];
  if (choice !== undefined && !CLASH_CHOICES.includes(choice)) {
    fail(EXIT.USAGE, "bad-on-clash", `--on-clash takes ${CLASH_CHOICES.join(", ")}.`, "Run with --help for usage.");
  }
  const core = await load();
  const { theme, removed } = prepare(core, args._[1]);
  const clash = findClash(core, theme.name);
  let written;
  let replaced;
  if (!clash) {
    written = writeNew(core, theme, core.store.freeFileName(theme.name));
  } else if (choice === undefined) {
    refuseClash(clash, "Ask: Replace, Keep both or Cancel. Then run import again with --on-clash replace, keep-both or cancel.");
  } else if (choice === "cancel") {
    out({ ok: true, canceled: true });
    return;
  } else if (choice === "replace") {
    written = writeReplacing(core, theme, clash.id);
    replaced = clash.id;
  } else {
    const taken = new Set(core.store.listThemes().filter((e) => e.group === "yours").map((e) => nameKey(e.name)));
    let name;
    for (let n = 2; ; n += 1) {
      name = nameWithSuffix(theme.name, ` (${n})`);
      if (!taken.has(nameKey(name))) break;
    }
    written = writeNew(core, { ...theme, name }, core.store.freeFileName(name));
  }
  out({ ok: true, ...written, ...(replaced ? { replaced } : {}), removed });
}

const COMMANDS = {
  list: { fn: cmdList, values: [] },
  check: { fn: cmdCheck, values: [] },
  tidy: { fn: cmdTidy, values: ["out"] },
  template: { fn: cmdTemplate, values: ["from"] },
  save: { fn: cmdSave, values: ["replace", "as-new"] },
  restore: { fn: cmdRestore, values: [] },
  export: { fn: cmdExport, values: ["to"] },
  import: { fn: cmdImport, values: ["on-clash"] },
};

async function main(argv) {
  const command = argv[0];
  const spec = command && Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : null;
  if (!spec) fail(EXIT.USAGE, "unknown-command", `Unknown command${command ? ` ${command}` : ""}.`, `Commands: ${Object.keys(COMMANDS).join(", ")}. Run with --help for usage.`);
  await spec.fn(parseArgs(argv, { values: spec.values }));
}

// Run as a script; imported (the tests import tidySvg), do nothing.
const isMain = (() => {
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isMain) run(USAGE, main);
