// Plan2Code Web Console - the skills a repository keeps for itself
// (.claude/skills/, .agents/skills/), for the dashboard scan and a local-skill
// launch. Reads repo text (each SKILL.md's frontmatter only) and never writes.
// Another agent's project folder is a one-line add to LOCAL_SKILL_DIRS.

import fs from "node:fs";
import path from "node:path";

// Order matters: a name found in both folders lists once, from the first.
export const LOCAL_SKILL_DIRS = Object.freeze([".claude/skills", ".agents/skills"]);
export const MAX_LOCAL_SKILLS = 50;
// Only the head of each SKILL.md is read, so a long file never slows the scan.
export const FRONTMATTER_BYTES = 8192;

const KEYS = new Set(["name", "description", "argument-hint", "user-invocable"]);
const KEY_LINE = /^([A-Za-z0-9_-]+):(?:[ \t]+(.*))?$/;
const BLOCK = /^([>|])(-?)$/;

/* ---------------------------------------------------------- frontmatter */

// One pair of matching quotes comes off; `\"` inside double quotes and `''`
// inside single quotes are unescaped. Anything else stays as written.
function unquote(value) {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) return value.slice(1, -1).replace(/\\"/g, '"');
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'");
  return value;
}

const indentOf = (line) => line.length - line.trimStart().length;

// Paths compare case-folded where the file system folds case, as removeSpec() does.
const fold = (p) => (process.platform === "win32" || process.platform === "darwin" ? p.toLowerCase() : p);

// The lines of a `>` or `|` value: every line after the key until the first
// non-blank line indented no more than the key. Returns the value and the
// index of the first line after the block.
function readBlock(lines, start, keyIndent, style) {
  const body = [];
  let i = start;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() && indentOf(line) <= keyIndent) break;
    body.push(line);
  }
  if (style === ">") {
    return { value: body.map((l) => l.trim()).filter(Boolean).join(" "), next: i };
  }
  const first = body.find((l) => l.trim());
  const cut = first === undefined ? 0 : indentOf(first);
  return { value: body.map((l) => (l.trim() ? l.slice(Math.min(cut, indentOf(l))) : "")).join("\n").trim(), next: i };
}

// The frontmatter fields the dashboard uses, from a block opened by `---` on
// the first line and closed by the next `---` line. Unknown keys and nested
// lines are ignored; no frontmatter, or an unclosed one, reads as {}.
export function readFrontmatter(text) {
  try {
    if (typeof text !== "string") return {};
    const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
    if (lines[0] !== "---") return {};
    const end = lines.indexOf("---", 1);
    if (end < 0) return {};
    const head = lines.slice(1, end);
    const out = {};
    let i = 0;
    while (i < head.length) {
      const line = head[i];
      const m = indentOf(line) === 0 ? KEY_LINE.exec(line.trimEnd()) : null;
      if (!m) {
        i++;
        continue;
      }
      const key = m[1];
      const raw = (m[2] ?? "").trim();
      const block = BLOCK.exec(raw);
      let value;
      if (block) {
        const read = readBlock(head, i + 1, 0, block[1]);
        value = read.value;
        i = read.next;
      } else {
        value = unquote(raw);
        i++;
      }
      if (!KEYS.has(key)) continue;
      if (key === "user-invocable") {
        if (value === "true") out[key] = true;
        else if (value === "false") out[key] = false;
        continue;
      }
      out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

// At most FRONTMATTER_BYTES of a file as UTF-8, or null when it cannot be read.
function readHead(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(FRONTMATTER_BYTES);
    const n = fs.readSync(fd, buf, 0, FRONTMATTER_BYTES, 0);
    return buf.toString("utf8", 0, n);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

/* ---------------------------------------------------------------- scan */

const text = (v) => (typeof v === "string" ? v : "");

// Every skill folder one level under each of LOCAL_SKILL_DIRS that holds a
// SKILL.md: [{ dir, name, description, hint }], `dir` project-relative with
// forward slashes. Dot folders, links and `user-invocable: false` skills are
// left out; a file with no readable frontmatter lists by its folder name. Any
// unexpected error returns [], so the scan never fails a dashboard open.
export function scanLocalSkills(root) {
  try {
    const base = path.resolve(root);
    const realBase = fs.realpathSync.native(base);
    const kept = [];
    const seen = new Set();
    for (const folder of LOCAL_SKILL_DIRS) {
      let names;
      try {
        // A skills folder reached through a link out of its place (a linked
        // `.claude` or `.claude/skills`) is skipped, as resolveLocalSkill() refuses it.
        const at = path.join(base, ...folder.split("/"));
        if (fold(fs.realpathSync.native(at)) !== fold(path.join(realBase, ...folder.split("/")))) continue;
        names = fs.readdirSync(at);
      } catch {
        continue;
      }
      const found = [];
      for (const entry of names) {
        if (entry.startsWith(".")) continue;
        const skillDir = path.join(base, ...folder.split("/"), entry);
        const file = path.join(skillDir, "SKILL.md");
        try {
          // lstat: a link (or a Windows junction) is neither a folder nor a file here.
          if (!fs.lstatSync(skillDir).isDirectory()) continue;
          if (!fs.lstatSync(file).isFile()) continue;
        } catch {
          continue;
        }
        const head = readHead(file);
        const fm = head === null ? {} : readFrontmatter(head);
        if (fm["user-invocable"] === false) continue;
        found.push({
          dir: `${folder}/${entry}`,
          name: text(fm.name).trim() || entry,
          description: text(fm.description),
          hint: text(fm["argument-hint"]),
        });
      }
      found.sort((a, b) => a.name.localeCompare(b.name) || a.dir.localeCompare(b.dir));
      for (const skill of found) {
        const key = skill.name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        kept.push(skill);
        if (kept.length >= MAX_LOCAL_SKILLS) return kept;
      }
    }
    return kept;
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------- resolve */

// The real path of the SKILL.md a local-skill launch names, checked the way
// removeSpec() in scan.mjs checks a folder: `dir` must be in the session's
// own scan, be `<one of LOCAL_SKILL_DIRS>/<name>`, be no link, and its
// SKILL.md must really sit in that folder. Throws a plain reason otherwise.
export function resolveLocalSkill(root, dir, list) {
  if (typeof dir !== "string" || !Array.isArray(list) || !list.some((s) => s && s.dir === dir)) {
    throw new Error(`${dir} is not a local skill this dashboard found`);
  }
  const cut = dir.lastIndexOf("/");
  const folder = dir.slice(0, cut);
  const name = dir.slice(cut + 1);
  if (cut < 0 || !LOCAL_SKILL_DIRS.includes(folder) || !name || name.includes("..") || name.includes("\\")) {
    throw new Error(`${dir} is not a folder in ${LOCAL_SKILL_DIRS.join(" or ")}`);
  }
  const skillDir = path.join(path.resolve(root), ...folder.split("/"), name);
  const file = path.join(skillDir, "SKILL.md");
  let dirStat;
  let fileStat;
  try {
    dirStat = fs.lstatSync(skillDir);
    fileStat = fs.lstatSync(file);
  } catch {
    throw new Error(`there is no SKILL.md in ${dir}`);
  }
  if (dirStat.isSymbolicLink() || fileStat.isSymbolicLink()) throw new Error(`${dir} is a link, so it is not run from here`);
  if (!fileStat.isFile()) throw new Error(`${dir}/SKILL.md is not a file`);
  const real = fs.realpathSync.native(file);
  // The folder itself must really be <root>/<folder>/<name>: a linked
  // `.claude` or `.claude/skills` would otherwise lead outside the project.
  const expected = path.join(fs.realpathSync.native(path.resolve(root)), ...folder.split("/"), name);
  const realDir = fs.realpathSync.native(skillDir);
  if (fold(realDir) !== fold(expected) || fold(path.dirname(real)) !== fold(realDir)) {
    throw new Error(`${dir}/SKILL.md resolves outside its folder, so it is not run from here`);
  }
  return real;
}
