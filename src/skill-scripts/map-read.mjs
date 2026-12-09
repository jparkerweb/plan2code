// map-read.mjs: the Pathfinder map and question parsers, shared by
// pathfinder.mjs and the Visual overview's map picture (overview-map.mjs), so
// the overview check counts exactly what Pathfinder itself reads. Moved here
// from pathfinder.mjs unchanged.

import fs from "node:fs";
import path from "node:path";
import { readText, isDir } from "./common.mjs";

export const BANNER = "> Pathfinder planning note - decisions, not implementation work. Archive with the spec; do not delete.";
export const DIMENSIONS = [
  { key: "Requirements-clarity", word: "Requirements" },
  { key: "Feasibility-technical", word: "Feasibility" },
  { key: "Integration-points", word: "Integration" },
  { key: "Risk-assessment", word: "Risk" },
];

/* -------------------------------------------------------------- parsing */

/**
 * "## Heading" -> body text (until the next ## heading). Headings inside a
 * fenced code block are content, not structure: a paper sketch in ## Evidence
 * may well quote a "## Answer". The first occurrence of a heading wins.
 */
function sections(text) {
  const map = new Map();
  const hits = [];
  let fence = null;
  let offset = 0;
  for (const line of text.split("\n")) {
    const f = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (f) {
      if (!fence) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
    } else if (!fence) {
      const h = line.match(/^## +(.+?)\s*$/);
      if (h) hits.push({ index: offset, length: line.length, name: h[1].trim() });
    }
    offset += line.length + 1;
  }
  hits.forEach((h, i) => {
    const start = h.index + h.length;
    const end = i + 1 < hits.length ? hits[i + 1].index : text.length;
    const key = h.name.toLowerCase();
    if (!map.has(key)) map.set(key, { heading: h.name, start: h.index, bodyStart: start, end, body: text.slice(start, end) });
  });
  return map;
}

function stripComments(s) {
  return s.replace(/<!--[\s\S]*?-->/g, "");
}

function hasContent(sec) {
  return !!sec && stripComments(sec.body).trim().length > 0;
}

function parseGist(answerBody) {
  const lines = answerBody.split(/\r?\n/);
  const i = lines.findIndex((l) => /^\s*\*\*Gist:\*\*/.test(l));
  if (i === -1) return null;
  const parts = [lines[i].replace(/^\s*\*\*Gist:\*\*\s*/, "")];
  for (let j = i + 1; j < lines.length && lines[j].trim() && !/^\s*(\*\*|#|[-*] )/.test(lines[j]); j++) parts.push(lines[j].trim());
  return parts.join(" ").replace(/\s+/g, " ").trim() || null;
}

// "02, 04" -> ["02", "04"]. Only the leading list of numbers counts, so a
// trailing note ("02 (needs the Phase 2 answer)") adds nothing; duplicates drop.
export function parseBlockers(v) {
  if (!v || /^none$/i.test(v.trim())) return [];
  const lead = (v.match(/^[\s\d,]+/) || [""])[0];
  return [...new Set((lead.match(/\d+/g) || []).map((n) => n.padStart(2, "0")))];
}

export function parseQuestion(file, text) {
  // NN is zero-padded wherever it is compared (findQ, Blocked by:), so a
  // "1-export.md" is question 01, not a question nobody can name (lint flags it).
  const rawNN = path.basename(file).match(/^(\d+)-/)[1];
  const nn = rawNN.padStart(2, "0");
  const firstSection = text.search(/^## /m);
  const header = firstSection === -1 ? text : text.slice(0, firstSection);
  const fields = {};
  for (const line of header.split(/\r?\n/)) {
    const m = line.match(/^(Type|State|Blocked by|Claimed|Resolved|Locked):\s*(.*?)\s*$/);
    if (m && !(m[1] in fields)) fields[m[1]] = m[2];
  }
  const secs = sections(text);
  const answer = secs.get("answer");
  const evidence = secs.get("evidence");
  const question = secs.get("question");
  const name = ((text.match(/^# +(.+?)\s*$/m) || [])[1] || path.basename(file, ".md")).trim();
  const type = fields.Type || null;
  return {
    nn,
    rawNN,
    file: path.basename(file),
    name,
    fields,
    type,
    kind: type ? type.split("·")[0].trim().toLowerCase() : null,
    state: (fields.State || "").toLowerCase() || null,
    blockedBy: parseBlockers(fields["Blocked by"]),
    claimed: fields.Claimed && !/^none$/i.test(fields.Claimed) ? fields.Claimed : null,
    resolved: fields.Resolved && !/^none$/i.test(fields.Resolved) ? fields.Resolved : null,
    locked: /^yes$/i.test(fields.Locked || ""),
    hasAnswer: hasContent(answer),
    answerBody: answer ? answer.body : "",
    gist: answer ? parseGist(answer.body) : null,
    // Consequences under any of the names the playbooks use: a grill's
    // "Consequences", a research answer's "What this implies", or a stated
    // "breaks if reversed" for a locked decision.
    hasConsequences: answer ? /\*\*(Consequences|What this implies)\b|^#{2,6}\s*(Consequences|What this implies)\b|^\s*Consequences\s*[:\u2014-]|\bif (this is |it is )?reversed\b|breaks if reversed/im.test(answer.body) : false,
    hasEvidence: hasContent(evidence),
    researchComplete: evidence ? (evidence.body.match(/\*\*Research complete:\*\*\s*(\d{4}-\d{2}-\d{2})/) || [])[1] || null : null,
    questionText: question ? stripComments(question.body).trim() : "",
    banner: text.trimStart().startsWith(BANNER),
  };
}

export function loadQuestions(loc) {
  if (!isDir(loc.qDir)) return [];
  return fs
    .readdirSync(loc.qDir)
    .filter((n) => /^\d+-.*\.md$/i.test(n))
    .sort((a, b) => parseInt(a, 10) - parseInt(b, 10) || a.localeCompare(b))
    .map((n) => {
      const full = path.join(loc.qDir, n);
      return { ...parseQuestion(full, readText(full) || ""), path: full };
    });
}

// The name is non-greedy and anchored on the link, so a name with a "]" in it
// ("Retention [legal] hold") still parses back to the row rowFor wrote.
const ROW_RE = /^\s*[-*] \[(.)\]\s*\[(.+?)\]\(\.?\/?questions\/([^)\s]+)\)(.*)$/;
const ROW_START = /^\s*[-*] \[.\]/;
const CONTINUATION = /^\s{2,}\S/;
const LINK_DONE = /\]\(\.?\/?questions\/[^)\s]*\)/;
// An indented line that opens its own item: an author's sub-bullet or note,
// never a wrapped piece of the row.
const OWN_ITEM = /^\s*([-*+] |\d+[.)] |>|<!--)/;

/**
 * Checklist rows as blocks: the row line plus its wrapped, indented
 * continuation lines (a long name or gist wraps, sometimes inside the link),
 * then any indented lines the author hung under it (`extra`: sub-bullets,
 * notes), which belong to the row but are never regenerated. Once the link is
 * finished, an indented line that opens its own item starts `extra`; so does
 * everything after it. The row part is matched as one joined line.
 * Returns [{ start, lines, rowLines, extra, m }]; `lines` is the whole block.
 */
export function rowBlocks(lines, from, to) {
  const blocks = [];
  for (let i = from; i < to; i++) {
    if (!ROW_START.test(lines[i])) continue;
    const start = i;
    const rowLines = [lines[i]];
    const extra = [];
    const joined = () => rowLines.map((l, k) => (k ? l.trim() : l)).join(" ");
    while (i + 1 < to && CONTINUATION.test(lines[i + 1]) && !ROW_START.test(lines[i + 1])) {
      const next = lines[++i];
      if (!extra.length && (!LINK_DONE.test(joined()) || !OWN_ITEM.test(next))) rowLines.push(next);
      else extra.push(next);
    }
    blocks.push({ start, lines: [...rowLines, ...extra], rowLines, extra, m: joined().match(ROW_RE) });
  }
  return blocks;
}

export function checklistRange(lines) {
  const h = lines.findIndex((l) => /^## +Question Checklist\s*$/i.test(l));
  if (h === -1) return null;
  let end = lines.findIndex((l, i) => i > h && /^## /.test(l));
  if (end === -1) end = lines.length;
  return { head: h, end };
}

export function parseMap(text) {
  const secs = sections(text);
  const field = (k) => ((text.match(new RegExp(`^\\*\\*${k}:\\*\\*\\s*(.+?)\\s*$`, "m")) || [])[1] || null);
  const status = field("Status");
  const confLine = field("Confidence");
  let scores = null;
  if (confLine) {
    scores = {};
    for (const d of DIMENSIONS) {
      const m = confLine.match(new RegExp(`${d.key}\\s+(\\d{1,2})\\s*/\\s*25`, "i"));
      scores[d.word] = m ? Number(m[1]) : null;
    }
    if (Object.values(scores).every((v) => v === null)) scores = null;
  }
  const bullets = (sec) =>
    sec
      ? stripComments(sec.body)
          .split(/\r?\n(?=\s*[-*] )/)
          .map((b) => b.trim())
          .filter((b) => /^[-*] /.test(b))
          .map((b) => b.replace(/^[-*] /, "").replace(/\s*\r?\n\s*/g, " ").trim())
      : [];
  const checklist = secs.get("question checklist");
  const allLines = text.split(/\r?\n/);
  const range = checklistRange(allLines);
  const rows = range
    ? rowBlocks(allLines, range.head + 1, range.end)
        .filter((b) => b.m)
        .map(({ m }) => ({ marker: m[1], name: m[2].replace(/\s+/g, " ").trim(), file: m[3], rest: m[4] }))
    : [];
  const groundRules = bullets(secs.get("ground rules"));
  // The canonical line is "`AGENTS.md` is absent." (chart.md); the skill's own
  // gate wording ("No `AGENTS.md`.") and plain variants count too.
  const agentsAbsent = groundRules.some((b) => /AGENTS\.md/.test(b) && (/\b(absent|missing|not present|does not exist|without)\b/i.test(b) || /\bno\s+`?AGENTS\.md\b/i.test(b)) && !/\bexists and governs\b/i.test(b));
  return {
    status: status ? status.replace(/\*+/g, "").trim() : null,
    updated: field("Updated"),
    plan: field("Plan"),
    confidenceLine: confLine,
    scores,
    destination: secs.get("destination") ? stripComments(secs.get("destination").body).trim() : null,
    groundRules,
    agentsAbsent,
    fog: bullets(secs.get("not yet specified")),
    outOfScope: bullets(secs.get("out of scope")),
    rows,
    hasChecklist: !!checklist,
  };
}
