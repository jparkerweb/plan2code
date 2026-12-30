#!/usr/bin/env node
// agents-md.mjs: the shape of a project's AGENTS.md, read from disk.
//
// Init and Init Update both start by establishing facts about AGENTS.md: does
// it exist, how long is it, which sections does it have, is it a single file
// or an index over .agents-docs/, which section files exist, which links are
// broken, which section files nothing links to. All of that is mechanical;
// what to write about it is not. Finding the hard-worded lines is mechanical
// too; whether each should stay hard is not.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { EXIT, fail, out, parseArgs, run, readText, isDir } from "./common.mjs";

const USAGE = `
agents-md.mjs: inspect AGENTS.md and .agents-docs/. JSON on stdout.

  node agents-md.mjs inspect [--root <dir>]
      exists, line count against the 500-line budget, structure
      (progressive or single-file), every ## section with its line count and
      its Details link, the always-inline sections, .agents-docs/ files with
      their breadcrumb check, broken links, orphan section files (no link from
      AGENTS.md). With no AGENTS.md yet (Init's first run, so it is said
      once), "notices" warns when .gitignore keeps specs--completed/ out of
      git: finished specs archived there are not backed up.

  node agents-md.mjs hard-lines [--root <dir>]
      Every hard-worded line in AGENTS.md and .agents-docs/*.md: Never,
      Always, Must, Do not or Don't (capitalized or all caps anywhere, any
      case at a sentence start), CRITICAL, IMPORTANT, or a run of three or
      more all-caps words. Fenced code, inline code, headings and table
      header rows are skipped. Each entry: id (hash of file plus text), file,
      section, line, text, words.

  node agents-md.mjs filename "<Section Name>"
      The detail file for a section: AGENTS-<kebab-case>.md, its link line
      and its two header lines.

Exit: 0 ok (check "exists") · 2 bad arguments.
`;

const LIMIT = 500;
const ALWAYS_INLINE = ["Project Overview", "How to Use This File", "Keeping this file current", "Failure log"];
const BREADCRUMB = "> Part of [AGENTS.md](../AGENTS.md) — project guidance for AI coding agents.";

function kebab(name) {
  return name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function lineCount(text) {
  return text ? text.replace(/\r?\n$/, "").split(/\r?\n/).length : 0;
}

// True for a fence mark and every line inside the fence. A backtick fence's info
// string holds no backtick (```x``` in a line is inline code), and only a bare
// run of the same character, at least as long, closes it.
function fenceSkipper() {
  let fence = null;
  return (line) => {
    const mark = line.match(/^\s*(`{3,}(?!.*`)|~{3,})(.*)$/);
    if (fence) {
      if (mark && mark[1].startsWith(fence) && !mark[2].trim()) fence = null;
      return true;
    }
    if (mark) fence = mark[1];
    return !!mark;
  };
}

function sectionsOf(text) {
  const lines = text.split(/\r?\n/);
  const outList = [];
  const fenced = fenceSkipper();
  lines.forEach((l, i) => {
    if (fenced(l)) return;
    const m = l.match(/^## +(.+?)\s*$/);
    if (m) outList.push({ name: m[1].trim(), line: i + 1 });
  });
  outList.forEach((s, i) => {
    const end = i + 1 < outList.length ? outList[i + 1].line - 1 : lines.length;
    const body = lines.slice(s.line, end).join("\n");
    s.lines = end - s.line + 1;
    const link = body.match(/\]\((\.\/)?\.agents-docs\/([^)\s#]+)/);
    s.details = link ? `.agents-docs/${link[2]}` : null;
  });
  return outList;
}

// A .gitignore line that keeps specs--completed/ out of git: the folder
// itself, or a specs* pattern that takes it along.
const IGNORES_COMPLETED_RE = /^\/?(?:specs--completed|specs-\*|specs\*)\/?(?:\*\*?)?$/;

/** The one-time notices for a project Init is about to set up. */
function firstRunNotices(root) {
  const lines = (readText(path.join(root, ".gitignore")) || "").split(/\r?\n/).map((l) => l.trim());
  if (!lines.some((l) => IGNORES_COMPLETED_RE.test(l))) return [];
  return [
    {
      code: "specs-not-backed-up",
      message: "specs--completed/ is gitignored, so finished specs archived there are not in git and not backed up. Copy that folder somewhere safe, or remove its .gitignore line to commit it.",
    },
  ];
}

const PERSONAL = ".agents-docs/AGENTS-personal.md";

/** Is the personal file kept out of git here? Ask git; without it, read .gitignore. */
function personalIgnored(root) {
  const r = spawnSync("git", ["check-ignore", "-q", PERSONAL], { cwd: root, stdio: "ignore", windowsHide: true });
  if (r.status === 0 || r.status === 1) return r.status === 0;
  return (readText(path.join(root, ".gitignore")) || "").split(/\r?\n/).some((l) => l.trim() === PERSONAL);
}

// A word ends where no letter, digit, "_" or "-" follows: "Must-have" is not "Must".
const WORD_START = "(?<![\\p{L}\\p{N}_-])";
const WORD_END = "(?![\\p{L}\\p{N}_-])";
const HARD_WORD_RE = new RegExp(`${WORD_START}(?:never|always|must|do[ \\t]+not|don['\u2019]t)${WORD_END}`, "giu");
const SHOUTED_RE = new RegExp(`${WORD_START}(?:CRITICAL|IMPORTANT)${WORD_END}`, "gu");
// A and I are the only one-letter words a run may hold, so "A B C" is no run.
const CAPS = "(?:\\p{Lu}{2,}(?:['\u2019]\\p{Lu}+)?|[AI])";
const CAPS_RUN_RE = new RegExp(`${WORD_START}(?<!['\u2019])${CAPS}(?:[ \\t]+${CAPS}){2,}(?!['\u2019]\\p{L})${WORD_END}`, "gu");
// What may stand between a sentence's start and its first word: quote marks,
// list markers, a task box, emphasis and opening brackets or quotes.
const LEAD = "(?:[\\s>*_~\"'(\\[\u2018\u201c]|[-+][ \\t]|\\d+[.)][ \\t]|\\[[ xX?!-]\\][ \\t])*";
// A sentence starts at the line's start, at a table cell's start, or after . ! ?
const SENTENCE_START_RE = new RegExp(`(?:^|\\||[.!?][)\\]"'*_\u2019\u201d]*[ \\t])${LEAD}$`, "u");

/** The hard words on one line, as written, in the order they appear. */
function hardWords(line) {
  // Inline code names things, it does not tell the reader anything.
  const prose = line.replace(/(`+)[\s\S]*?\1/g, (m) => "`".repeat(m.length));
  const found = [];
  for (const m of prose.matchAll(HARD_WORD_RE)) {
    const w = m[0];
    const asListed = /^\p{Lu}/u.test(w);
    if (asListed || SENTENCE_START_RE.test(prose.slice(0, m.index))) found.push([m.index, w]);
  }
  for (const re of [SHOUTED_RE, CAPS_RUN_RE]) {
    for (const m of prose.matchAll(re)) found.push([m.index, m[0]]);
  }
  return [...new Set(found.sort((a, b) => a[0] - b[0]).map((f) => f[1]))];
}

const TABLE_RULE_RE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

function hardLinesIn(file, text) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const found = [];
  const fenced = fenceSkipper();
  let section = null;
  lines.forEach((l, i) => {
    if (fenced(l)) return;
    const h2 = l.match(/^## +(.+?)\s*$/);
    if (h2) section = h2[1].trim();
    if (/^ {0,3}#{1,6}(\s|$)/.test(l)) return;
    const next = lines[i + 1] || "";
    if (l.includes("|") && next.includes("|") && TABLE_RULE_RE.test(next)) return;
    // A line underlined with === or --- is a heading too.
    if (/^ {0,3}(=+|-{2,})\s*$/.test(next) && !/^\s*([-*+>|]|\d+[.)])/.test(l)) return;
    const words = hardWords(l);
    if (!words.length) return;
    const trimmed = l.trim();
    const id = createHash("sha256").update(`${file}\0${trimmed}`).digest("hex").slice(0, 12);
    const seen = found.find((f) => f.id === id);
    if (seen) (seen.also ||= []).push(i + 1);
    else found.push({ id, file, section, line: i + 1, text: trimmed, words });
  });
  return found;
}

function hardLines(root) {
  const docsDir = path.join(root, ".agents-docs");
  const docs = isDir(docsDir)
    ? fs.readdirSync(docsDir).filter((n) => n.toLowerCase().endsWith(".md")).sort().map((n) => `.agents-docs/${n}`)
    : [];
  return {
    ok: true,
    root,
    lines: ["AGENTS.md", ...docs].flatMap((f) => hardLinesIn(f, readText(path.join(root, f)) || "")),
  };
}

function inspect(root) {
  const file = path.join(root, "AGENTS.md");
  const text = readText(file);
  const docsDir = path.join(root, ".agents-docs");
  const hasDocs = isDir(docsDir);
  const docFiles = hasDocs
    ? fs.readdirSync(docsDir).filter((n) => n.toLowerCase().endsWith(".md")).sort().map((n) => {
        const t = readText(path.join(docsDir, n)) || "";
        const lines = t.split(/\r?\n/);
        const h1 = lines.find((l) => /^# /.test(l));
        return {
          path: `.agents-docs/${n}`,
          lines: lineCount(t),
          title: h1 ? h1.replace(/^# +/, "").trim() : null,
          breadcrumb: lines.slice(0, 6).some((l) => l.trim() === BREADCRUMB || /^> Part of \[AGENTS\.md\]\(\.\.\/AGENTS\.md\)/.test(l.trim())),
          namedLikeConvention: /^AGENTS-[a-z0-9]+(-[a-z0-9]+)*\.md$/.test(n),
        };
      })
    : [];
  if (text === null) {
    return { ok: true, root, exists: false, notices: firstRunNotices(root), hasAgentsDocs: hasDocs, agentsDocs: docFiles, otherFiles: ["CLAUDE.md", "README.md", "PROJECT.md", "GEMINI.md", ".cursorrules", ".github/copilot-instructions.md"].filter((f) => fs.existsSync(path.join(root, f))) };
  }
  const sections = sectionsOf(text);
  const linked = new Set();
  for (const m of text.matchAll(/\]\((?:\.\/)?(\.agents-docs\/[^)\s#]+)/g)) linked.add(m[1]);
  // The personal file is each person's own: a gitignored one may well be absent.
  const broken = [...linked].filter((l) => !fs.existsSync(path.join(root, l)) && !(l === PERSONAL && personalIgnored(root)));
  // A section file nothing in AGENTS.md links to is an orphan, unless another
  // section file links to it: that one is reached indirectly, and deleting it
  // would break a link, so it is reported apart and never offered for removal.
  const fromDocs = new Set();
  for (const d of docFiles) {
    const t = readText(path.join(root, d.path)) || "";
    for (const m of t.matchAll(/\]\((?:\.\/)?([^)\s#]+\.md)/g)) {
      const target = path.posix.normalize(path.posix.join(".agents-docs", m[1]));
      if (target !== d.path) fromDocs.add(target);
    }
  }
  // A gitignored personal file is nobody's orphan: it is in no history to get back from.
  const unlinked = docFiles.map((d) => d.path).filter((p) => !linked.has(p) && !(p === PERSONAL && personalIgnored(root)));
  const orphans = unlinked.filter((p) => !fromDocs.has(p));
  const indirect = unlinked.filter((p) => fromDocs.has(p));
  const inline = ALWAYS_INLINE.map((name) => {
    const s = sections.find((x) => x.name.toLowerCase() === name.toLowerCase());
    return { name, present: !!s, splitOut: !!(s && s.details) };
  });
  const count = lineCount(text);
  return {
    ok: true,
    root,
    exists: true,
    lines: count,
    budget: `${count}/${LIMIT}`,
    nearLimit: count > LIMIT * 0.9,
    overLimit: count > LIMIT,
    // A folder holding only the personal file is not a split AGENTS.md.
    structure: hasDocs && !(docFiles.length && docFiles.every((d) => d.path === PERSONAL)) ? "progressive" : "single-file",
    sections,
    alwaysInline: inline,
    hasAgentsDocs: hasDocs,
    agentsDocs: docFiles,
    brokenLinks: broken,
    orphans,
    indirect,
    problems: [
      ...broken.map((b) => `AGENTS.md links to ${b}, which does not exist`),
      ...orphans.map((o) => `${o} has no link from AGENTS.md (orphan: offer to remove it)`),
      ...inline.filter((s) => s.splitOut).map((s) => `${s.name} must stay inline in AGENTS.md but links out to a section file`),
      ...docFiles.filter((d) => !d.breadcrumb).map((d) => `${d.path} lacks the "> Part of [AGENTS.md](../AGENTS.md)" breadcrumb`),
      ...docFiles.filter((d) => !d.namedLikeConvention).map((d) => `${d.path} is not named AGENTS-<kebab-case>.md`),
    ],
  };
}

run(USAGE, async (argv) => {
  const args = parseArgs(argv, { values: ["root"] });
  const cmd = args._[0];
  if (cmd === "inspect") {
    out(inspect(path.resolve(args.root || ".")));
    return;
  }
  if (cmd === "hard-lines") {
    out(hardLines(path.resolve(args.root || ".")));
    return;
  }
  if (cmd === "filename") {
    const name = args._.slice(1).join(" ").trim();
    if (!name) fail(EXIT.USAGE, "missing-name", "Give the section name.", 'Example: filename "Development Commands"');
    const slug = kebab(name);
    if (!slug) fail(EXIT.USAGE, "bad-name", `"${name}" has no letters or digits to name a file from.`, "Use the section's heading text.");
    const file = `.agents-docs/AGENTS-${slug}.md`;
    out({ ok: true, section: name, file, link: `Details: [${name}](./${file})`, header: [`# ${name}`, BREADCRUMB] });
    return;
  }
  fail(EXIT.USAGE, "unknown-command", cmd ? `Unknown command "${cmd}".` : "No command given.", "Commands: inspect, hard-lines, filename. Run with --help.");
});
