// overview-plan.mjs: the plan picture at its three moments. With no --source
// it is the early picture, drawn from the conversation before any draft is
// written (FR-14); with a PLAN-DRAFT as its --source it is the sign-off
// picture (FR-13); with a spec's overview.md it is the revised picture, drawn
// from the spec files with build progress and this revision's marks (FR-15).
// One picture name, one file (plan.html), three count sets (FR-19).

import fs from "node:fs";
import path from "node:path";
import { EXIT, fail, consoleModule } from "./common.mjs";
import { esc, cardHtml, flowBlock, GLOSSARY_TAB } from "./overview-page.mjs";
import { fileFor } from "./overview-place.mjs";
import { sourceRules } from "./overview-check.mjs";

// The spec readers the dashboard and specs.mjs share. Loaded once; a missing
// console only matters to the revised picture, which says so.
let SPEC_FILES = null;
try {
  SPEC_FILES = await consoleModule("spec-files.mjs");
} catch {}

// Plan's bar: 90 percent overall, so 90 percent of each 25-point dimension.
const DIMENSIONS = ["Requirements", "Feasibility", "Integration", "Risk"];
const GAUGES = [{ label: "Confidence", of: 100, bar: 90 }, ...DIMENSIONS.map((label) => ({ label, of: 25, bar: 22.5 }))];
const PLAN_SRC_RE = /^(step-\d+|FR-\d+|NFR-\d+|risk-\d+|sc-\d+|oq-\d+|phase-\d+)$/;
const SECTION_IDS = ["requirements", "architecture", "flow", "risks", "criteria", "phases", "assumptions"];
const SECTION_NAMES = {
  requirements: "Requirements",
  architecture: "Architecture",
  flow: "How it works",
  risks: "Risks",
  criteria: "Success criteria",
  phases: "Phases",
  assumptions: "Assumptions",
};
// The card kinds each section holds, for a section marked not reached.
const SECTION_SRC = { requirements: /^N?FR-\d+$/, flow: /^step-\d+$/, risks: /^risk-\d+$/, criteria: /^sc-\d+$/, phases: /^phase-\d+$/ };
const LEVEL = { low: 1, medium: 2, high: 3 };
const NO_REQUIREMENTS = "No requirements list in this spec";
const DRAFT_RE = /^PLAN-DRAFT-\d{8}\.md$/i;
const DATE_RE = /\d{4}-\d{2}-\d{2}/;

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const squash = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const noTicks = (s) => squash(String(s ?? "").replace(/`/g, ""));
const word = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const cut = (g) => (g.length > 200 ? `${g.slice(0, 197)}...` : g);

/* ---------------------------------------------------------------- readers */

/** Every numbered heading: [{ at, level, num, title }]. */
function headings(lines) {
  const out = [];
  lines.forEach((l, at) => {
    const m = /^(#{1,6})\s+(\d+(?:\.\d+)*)\.?\s+(.*?)\s*#*\s*$/.exec(l);
    if (m) out.push({ at, level: m[1].length, num: m[2], title: m[3] });
  });
  return out;
}

/**
 * The body lines of the section numbered `num` whose title holds `word`
 * (extra words allowed), up to the next heading of the same or a higher
 * level; null when there is none.
 */
function section(lines, heads, num, wordRe) {
  const h = heads.find((x) => x.num === num && wordRe.test(x.title));
  if (!h) return null;
  let end = lines.length;
  for (let i = h.at + 1; i < lines.length; i++) {
    const m = /^(#{1,6})\s/.exec(lines[i]);
    if (m && m[1].length <= h.level) {
      end = i;
      break;
    }
  }
  return lines.slice(h.at + 1, end);
}

const stripComments = (lines) => lines.join("\n").replace(/<!--[\s\S]*?-->/g, "").split("\n");

/** List items (bullets, numbers, checkboxes) in a section, the marker removed. */
function listItems(lines) {
  if (!lines) return [];
  return stripComments(lines)
    .map((l) => /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX/?!]\]\s+)?(.*\S)\s*$/.exec(l))
    .filter(Boolean)
    .map((m) => m[1].trim());
}

/** The first table in a section: rows as objects keyed by lowercased header. */
function table(lines) {
  if (!lines) return { headers: [], rows: [] };
  const split = (l) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
  const at = lines.findIndex((l, i) => /^\s*\|/.test(l) && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1] || ""));
  if (at < 0) return { headers: [], rows: [] };
  const headers = split(lines[at]).map((h) => h.replace(/[*_`]/g, "").toLowerCase());
  const rows = [];
  for (let i = at + 2; i < lines.length && /^\s*\|/.test(lines[i]); i++) {
    const cells = split(lines[i]);
    rows.push(Object.fromEntries(headers.map((h, k) => [h, cells[k] ?? ""])));
  }
  return { headers, rows };
}

/** `- [ ] **FR-3:** text` lines: [{ id, text }]. */
function idItems(lines, prefix) {
  if (!lines) return [];
  const re = new RegExp(`^\\s*(?:[-*+]|\\d+[.)])\\s+(?:\\[[ xX/?!]\\]\\s+)?\\*\\*(${prefix}-\\d+)\\s*:?\\*\\*:?\\s*(.*\\S)?\\s*$`);
  return stripComments(lines)
    .map((l) => re.exec(l))
    .filter(Boolean)
    .map((m) => ({ id: m[1], text: (m[2] || "").trim() }));
}

const hasContent = (lines) => !!lines && stripComments(lines).some((l) => l.trim() && !/^\s*-{3,}\s*$/.test(l));
const levelOf = (w) => LEVEL[String(w || "").replace(/[*_`]/g, "").trim().toLowerCase()] || 0;
const noMitigation = (m) => /^(?:none|n\/a|tbd|-+|—)?\.?$/i.test(squash(m));

/** A PLAN-DRAFT's text as the plan picture's model (Task 3.1). */
export function readDraft(text) {
  const lines = String(text || "").replace(/^﻿/, "").split(/\r?\n/);
  const heads = headings(lines);
  const sec = (num, re) => section(lines, heads, num, re);

  const confidence = { total: null, scores: { Requirements: null, Feasibility: null, Integration: null, Risk: null } };
  const confLine = lines.find((l) => /\*\*Confidence:?\*\*/i.test(l));
  if (confLine) {
    const total = /\*\*Confidence:?\*\*:?\s*(\d{1,3}(?:\.\d+)?)\s*%/i.exec(confLine);
    if (total) confidence.total = Number(total[1]);
    for (const d of DIMENSIONS) {
      const m = new RegExp(`\\b${d}[\\w-]*\\s+(\\d+(?:\\.\\d+)?)\\s*/\\s*25`, "i").exec(confLine);
      if (m) confidence.scores[d] = Number(m[1]);
    }
  }

  const parts = {
    1: sec("1", /summary/i),
    "2.1": sec("2.1", /functional/i),
    "2.2": sec("2.2", /non-?functional/i),
    "2.3": sec("2.3", /scope/i),
    4: sec("4", /architecture/i),
    4.3: sec("4.3", /components/i),
    5: sec("5", /phases/i),
    6: sec("6", /risks/i),
    7: sec("7", /success/i),
    8: sec("8", /open/i),
    9: sec("9", /assumptions/i),
  };

  const summary = parts[1] ? squash(stripComments(parts[1]).filter((l) => !/^\s*\*\*Prototypes\b/i.test(l)).join(" ")) : "";

  const comp = table(parts["4.3"]);
  const compKey = comp.headers.find((h) => /component/.test(h)) || comp.headers[0];
  const components = compKey ? comp.rows.map((r) => noTicks(r[compKey])).filter(Boolean) : [];

  const phases = [];
  if (parts[5]) {
    let current = null;
    for (const l of parts[5]) {
      const ph = /^#{2,6}\s+Phase\s+(\d+)\s*[:.\-–—]?\s*(.*?)\s*$/i.exec(l);
      if (ph) {
        current = { n: Number(ph[1]), name: ph[2].trim(), tasks: [] };
        phases.push(current);
        continue;
      }
      const t = /^\s*(?:[-*+]|\d+[.)])\s+\[.\]\s+\*\*Task\s+(\d+\.\d+[a-z]*)\s*:?\*\*:?\s*(.*\S)?\s*$/i.exec(l);
      if (t && current) current.tasks.push({ id: t[1], text: (t[2] || "").trim() });
    }
  }

  const riskTable = table(parts[6]);
  const col = (re) => riskTable.headers.find((h) => re.test(h));
  const [rCol, lCol, iCol, mCol] = [col(/^risk/), col(/likelihood|probability/), col(/impact/), col(/mitigation/)];
  const risks = riskTable.rows
    .filter((r) => squash(r[rCol]))
    .map((r, i) => ({ n: i + 1, text: squash(r[rCol]), likelihood: squash(r[lCol]), impact: squash(r[iCol]), mitigation: squash(r[mCol]) }));

  const reached = new Set();
  for (const [num, body] of Object.entries(parts)) if (hasContent(body)) reached.add(String(num));

  return {
    confidence,
    summary,
    frs: idItems(parts["2.1"], "FR"),
    nfrs: idItems(parts["2.2"], "NFR"),
    outOfScope: listItems(parts["2.3"]),
    components,
    phases,
    risks,
    criteria: listItems(parts[7]),
    openQuestions: listItems(parts[8]),
    assumptions: listItems(parts[9]),
    reached,
  };
}

const readFile = (file) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

/** This phase file's revision marks: [{ task, kind, date }], every date. */
function marksIn(text) {
  const lines = String(text || "").split(/\r?\n/);
  const out = [];
  lines.forEach((line, i) => {
    const m = SPEC_FILES.TASK_ID_RE.exec(line);
    if (!m) return;
    // A mark inside a code span is a task talking about marks, not one.
    const bare = line.replace(/`[^`]*`/g, "");
    const kind = /\bREVISED\b/.test(bare) ? "revised" : /\bADDED\b/.test(bare) ? "added" : null;
    if (!kind) return;
    let date = null;
    for (let j = i + 1; j < lines.length; j++) {
      if (/^#{1,6}\s/.test(lines[j]) || SPEC_FILES.TASK_ID_RE.test(lines[j]) || !/^\s+\S/.test(lines[j])) break;
      const d = new RegExp(`^\\s+(?:[-*]\\s+)?${kind === "revised" ? "Changed" : "Added"}:\\s*(${DATE_RE.source})`).exec(lines[j]);
      if (d) {
        date = d[1];
        break;
      }
    }
    out.push({ task: `${m[2]}.${m[3]}${m[4] || ""}`, kind, date });
  });
  return out;
}

/** The `**Plan change` lines of one phase file: [{ state, text, date, line }]. */
function briefsIn(text) {
  const lines = String(text || "").split(/\r?\n/);
  const out = [];
  let paused = null;
  lines.forEach((line, i) => {
    const p = /^#{1,6}\s+Paused\s+(\d{4}-\d{2}-\d{2})/i.exec(line);
    if (p) paused = p[1];
    // The label opens its line, as Implementation Mode writes it; one quoted mid-sentence is not a brief.
    const m = /^\s*(?:[-*>]\s+)?\*\*Plan change(?:\s*\((applied|dropped)\s+(\d{4}-\d{2}-\d{2})\))?:\*\*\s*(.*)$/i.exec(line);
    if (!m) return;
    out.push({ state: m[1] ? m[1].toLowerCase() : "waiting", text: squash(m[3]), date: m[2] || paused, line: i });
  });
  return out;
}

/** A spec folder as the revised picture's model (Task 3.2). */
export function readSpec(specDir) {
  if (!SPEC_FILES) fail(EXIT.NOT_FOUND, "console-module-missing", "The web console's spec-files.mjs could not be loaded.", "The skill install is incomplete; reinstall the Plan2Code skills (node install.js).");
  const overview = readFile(path.join(specDir, "overview.md")) || "";
  const checklist = SPEC_FILES.phaseChecklist(overview);

  let draft = null;
  let source = null;
  const srcLine = overview.split(/\r?\n/).find((l) => /\*\*Source:?\*\*/i.test(l)) || "";
  const named = /\(([^)\s]*PLAN-DRAFT-[^)\s]*\.md)\)/i.exec(srcLine) || /(PLAN-DRAFT-[\w-]+\.md)/i.exec(srcLine);
  if (named) {
    const base = path.basename(named[1].replace(/\\/g, "/"));
    if (/^PLAN-DRAFT-[\w-]+\.md$/i.test(base)) {
      source = base;
      const text = readFile(path.join(specDir, base));
      if (text !== null) draft = readDraft(text);
    }
  }

  let names = [];
  try {
    names = fs.readdirSync(specDir);
  } catch {}
  const files = SPEC_FILES.pickPhaseFiles(names);
  const read = [...files.entries()].sort((a, b) => a[0] - b[0]).map(([n, name]) => ({ n, text: readFile(path.join(specDir, name)) || "" }));

  let brief = { state: "none", text: "", date: null };
  let best = null;
  read.forEach(({ text }, fi) => {
    for (const b of briefsIn(text)) {
      const key = `${b.date || ""}|${String(fi).padStart(4, "0")}|${String(b.line).padStart(6, "0")}`;
      if (!best || key > best.key) best = { key, b };
    }
  });
  if (best) brief = { state: best.b.state, text: best.b.text, date: best.b.date || null };

  // Revise plan writes its marks only after approval, in the step that marks
  // the brief applied. While a brief still waits, marks dated on or before it
  // belong to an earlier revision; this one's are only proposed.
  const after = brief.state === "waiting" && brief.date ? brief.date : null;
  const allMarks = read.flatMap((p) => marksIn(p.text).map((m) => ({ ...m, n: p.n })));
  const dates = allMarks.map((m) => m.date).filter((d) => d && (!after || d > after)).sort();
  const revision = dates.length ? dates[dates.length - 1] : null;

  const phases = read.map(({ n, text }) => {
    const row = checklist.find((r) => r.number === n);
    const h1 = /^#\s+Phase\s+\d+\s*[:.\-–—]?\s*(.*?)\s*$/im.exec(text);
    const counted = SPEC_FILES.countTasks(text);
    const reopened = !!revision && [...text.replace(/`[^`\n]*`/g, "").matchAll(/<!--\s*Re-opened:\s*(\d{4}-\d{2}-\d{2})/gi)].some((m) => m[1] === revision);
    return {
      n,
      name: (row && row.name) || (h1 && h1[1]) || `Phase ${n}`,
      done: counted.done,
      total: counted.total,
      reopened,
      marks: allMarks.filter((m) => m.n === n && m.date && m.date === revision).map(({ task, kind, date }) => ({ task, kind, date })),
    };
  });

  // Proposed: a waiting brief with nothing of this revision on disk yet.
  const proposed = brief.state === "waiting" && !revision;
  return { revision, proposed, source, phases, brief, draft };
}

/** The model for the --source given (Task 3.3). */
function read(sources, root) {
  const usage = () =>
    fail(
      EXIT.USAGE,
      "bad-source",
      "A plan picture takes no --source (drawn from the conversation), one PLAN-DRAFT-<date>.md (the sign-off picture), or one spec's overview.md (the revised picture).",
      "Pass nothing, --source specs/<name>/PLAN-DRAFT-<YYYYMMDD>.md, or --source specs/<name>/overview.md."
    );
  if (!sources.length) return { mode: "conversation" };
  if (sources.length > 1) usage();
  const [src] = sources;
  const base = path.basename(src);
  if (DRAFT_RE.test(base)) return { mode: "draft", draft: readDraft(readFile(src) || "") };
  // Only a spec's own overview.md: specs/<name>/overview.md under the project root.
  const relPath = path.relative(path.resolve(root || "."), src).split(path.sep).join("/");
  if (/^specs\/[a-z0-9]+(?:-[a-z0-9]+)*\/overview\.md$/i.test(relPath)) return { mode: "revised", ...readSpec(path.dirname(src)) };
  return usage();
}

/* ----------------------------------------------------------------- fields */

const FIELDS = {
  required: [],
  allowed: {
    ...sourceRules((src) => PLAN_SRC_RE.test(src), "must be step-N, FR-N, NFR-N, risk-N, sc-N, oq-N or phase-N in a plan picture"),
    banner: (b, p, add) => {
      if (isObj(b) && b.kind !== undefined && b.kind !== "summary" && b.kind !== "change") add(`${p}.kind`, "must be summary, or change in a revised plan picture");
    },
    gauges: (list, p, add) => {
      if (!Array.isArray(list)) return;
      if (list.length !== GAUGES.length) add(p, `must hold exactly ${GAUGES.length} gauges: ${GAUGES.map((g) => g.label).join(", ")}`);
      const seen = new Set();
      list.forEach((g, i) => {
        if (!isObj(g) || typeof g.label !== "string") return;
        const want = GAUGES.find((x) => x.label === g.label);
        if (!want) return add(`${p}[${i}].label`, `must be one of ${GAUGES.map((x) => x.label).join(", ")}`);
        if (seen.has(g.label)) add(`${p}[${i}].label`, `duplicates the ${g.label} gauge`);
        seen.add(g.label);
        if (g.of !== want.of) add(`${p}[${i}].of`, `must be ${want.of}`);
        if (g.bar !== want.bar) add(`${p}[${i}].bar`, `must be ${want.bar}, Plan's bar`);
      });
    },
    cards: (list, p, add) => {
      if (!Array.isArray(list)) return;
      list.forEach((card, i) => {
        if (!isObj(card)) return;
        const at = `${p}[${i}]`;
        if (typeof card.src === "string" && !PLAN_SRC_RE.test(card.src)) add(`${at}.src`, "must be step-N, FR-N, NFR-N, risk-N, sc-N, oq-N or phase-N in a plan picture");
        if (typeof card.src === "string" && /^step-\d+$/.test(card.src) && !(typeof card.badge === "string" && card.badge.trim())) add(`${at}.badge`, "is required on a step: name the component that does it");
      });
    },
    links: (list, p, add, data) => {
      if (!Array.isArray(list)) return;
      const cards = new Map((Array.isArray(data && data.cards) ? data.cards : []).filter(isObj).map((c) => [c.id, c]));
      list.forEach((l, i) => {
        if (!isObj(l)) return;
        const at = `${p}[${i}]`;
        if (l.kind !== undefined && l.kind !== "unblocks" && l.kind !== "fails-to") add(`${at}.kind`, "must be unblocks or fails-to in a plan picture");
        for (const end of ["from", "to"]) {
          const c = cards.get(l[end]);
          if (c && typeof c.src === "string" && !/^step-\d+$/.test(c.src)) add(`${at}.${end}`, "must name a step card (src step-N)");
        }
        const to = cards.get(l.to);
        if (l.kind === "fails-to" && to && to.state !== "warn") add(`${at}.to`, "must name a step with state warn (a failure branch)");
      });
    },
    sections: (list, p, add) => {
      if (!Array.isArray(list)) return;
      const seen = new Set();
      list.forEach((s, i) => {
        if (!isObj(s) || typeof s.id !== "string") return;
        if (!SECTION_IDS.includes(s.id)) add(`${p}[${i}].id`, `must be one of ${SECTION_IDS.join(", ")}`);
        else if (seen.has(s.id)) add(`${p}[${i}].id`, `duplicates the ${s.id} section`);
        seen.add(s.id);
      });
    },
  },
};

/* ----------------------------------------------------------------- blocks */

const tagAttr = (kind, src) => ` data-ov="${esc(kind)}" data-ov-src="${esc(src)}"`;
const flag = (text) => `<div class="ov-warning" style="margin-top:0.375rem"><span class="ov-icon" aria-hidden="true">⚠</span><p>${esc(text)}</p></div>`;
const heading = (text) => `<h2>${esc(text)}</h2>`;
const notReached = (data) => new Set((data.sections || []).filter((s) => s.state === "not-reached").map((s) => s.id));
const fillsIn = (data, id) => ((data.sections || []).find((s) => s.id === id) || {}).fillsIn;
const placeholderHtml = (id, text) => `<div class="ov-placeholder"${tagAttr("placeholder", `section:${id}`)}>${esc(text)}</div>`;
const sectionPlaceholder = (data, id) => placeholderHtml(id, `${SECTION_NAMES[id]}: comes in ${fillsIn(data, id) || "a later phase"}`);
const mentions = (card, id) => {
  const re = new RegExp(`(^|[^\\w-])${id.replace(/-/g, "\\-")}(?!\\d)`);
  const texts = [card.title, card.gist, card.badge, ...(card.fold ? [card.fold.title, ...card.fold.items] : [])];
  return texts.some((t) => typeof t === "string" && re.test(t));
};

/** The how-it-works flow: step cards, failure branches drawn dashed. */
function flowHtml(data, warned) {
  const steps = (data.cards || []).filter((c) => /^step-\d+$/.test(c.src));
  if (!steps.length) return "";
  const ids = new Set(steps.map((c) => c.id));
  const links = (data.links || []).filter((l) => ids.has(l.from) && ids.has(l.to)).map((l) => (l.kind === "fails-to" ? { ...l, dashed: true } : l));
  const html = flowBlock(steps, links, undefined, warned);
  return html.replace('<section class="ov-block ov-flowbox">', '<section class="ov-flowbox">').replace("<h2>How it connects</h2>", "<h2>How it works</h2>").replace("<title>How the cards connect</title>", "<title>How it works, step by step</title>");
}

/** One row per FR and NFR card, with what delivers it, or a warning when nothing does. */
function coverageHtml(data, warned, model) {
  const reqs = (data.cards || []).filter((c) => /^N?FR-\d+$/.test(c.src));
  const placeholder = model && model.mode === "revised" && !model.draft ? placeholderHtml("requirements", NO_REQUIREMENTS) : "";
  if (!reqs.length && !placeholder) return "";
  const deliverers = (data.cards || []).filter((c) => /^(step|phase)-\d+$/.test(c.src));
  const rows = reqs
    .map((r) => {
      const by = deliverers.filter((d) => mentions(d, r.src));
      const right = by.length
        ? `<div class="ov-panel" style="font-size:0.8125rem"><b>Delivered by</b><ul style="margin:0.25rem 0 0;padding-left:1.125rem">${by.map((d) => `<li>${esc(d.title)}</li>`).join("")}</ul></div>`
        : deliverers.length
          ? flag("Nothing delivers this")
          : "";
      return `<div${tagAttr("coverage", r.src)} style="display:grid;grid-template-columns:minmax(0,1.4fr) minmax(0,1fr);gap:0.75rem;align-items:start">${cardHtml(r, { warned: warned.has(r.id) })}${right}</div>`;
    })
    .join("");
  return `${heading("Requirement coverage")}${placeholder}${rows ? `<div style="display:grid;gap:0.625rem">${rows}</div>` : ""}`;
}

const gridOf = (items) => `<div class="ov-grid">${items.join("")}</div>`;

/** Risk cards worst first by likelihood times impact (ties keep table order), a flag on an unmitigated one. */
function risksHtml(data, warned, draft) {
  const risks = (data.cards || []).filter((c) => /^risk-\d+$/.test(c.src));
  if (!risks.length) return "";
  const byN = new Map(((draft && draft.risks) || []).map((r) => [`risk-${r.n}`, r]));
  const score = (c) => {
    const r = byN.get(c.src);
    return r ? levelOf(r.likelihood) * levelOf(r.impact) : 0;
  };
  const sorted = risks.map((c, i) => ({ c, i, s: score(c) })).sort((a, b) => b.s - a.s || a.i - b.i);
  const items = sorted.map(({ c }) => {
    const r = byN.get(c.src);
    return `<div>${cardHtml(c, { warned: warned.has(c.id) })}${r && noMitigation(r.mitigation) ? flag("No mitigation") : ""}</div>`;
  });
  return `${heading("Risks, worst first")}${gridOf(items)}`;
}

function cardsHtml(data, warned, re, title) {
  const cards = (data.cards || []).filter((c) => re.test(c.src));
  if (!cards.length) return "";
  return `${heading(title)}${gridOf(cards.map((c) => cardHtml(c, { warned: warned.has(c.id) })))}`;
}

function assumptionsHtml(model) {
  const draft = model && model.draft;
  const list = (draft && draft.assumptions) || [];
  if (!list.length) return "";
  return `<details class="ov-panel"><summary style="cursor:pointer;font-weight:600">${esc(`Assumptions (${list.length})`)}</summary><ul style="margin:0.5rem 0 0;padding-left:1.25rem">${list.map((a) => `<li>${esc(a)}</li>`).join("")}</ul></details>`;
}

/** Phases as one compact line each; in a revision, done work this revision puts at risk is flagged. */
function phasesHtml(data, warned, model) {
  const phases = (data.cards || []).filter((c) => /^phase-\d+$/.test(c.src));
  if (!phases.length) return "";
  const spec = model && model.mode === "revised" ? new Map(model.phases.map((p) => [`phase-${p.n}`, p])) : null;
  const lines = phases.map((c) => {
    const p = spec && spec.get(c.src);
    const atRisk = p && p.marks.length && p.done > 0 ? flag(`${word(p.done, "done task", "done tasks")} in this phase may need rework after this revision`) : "";
    return `<div>${cardHtml(c, { warned: warned.has(c.id) })}${atRisk}</div>`;
  });
  return `${heading("Phases")}<div style="display:grid;gap:0.5rem">${lines.join("")}</div>`;
}

/**
 * The page order of FR-13 (and FR-14 under a progress strip, FR-15 with the
 * change banner): summary, gauges beside warnings, the flow, coverage, risks,
 * success criteria, open questions, the rail, assumptions, phases. A section
 * marked not reached is a gray placeholder in its place.
 */
function blocks(data, model) {
  const m = model || { mode: "conversation" };
  const draft = m.mode === "draft" ? m.draft : m.mode === "revised" ? m.draft : null;
  const warned = new Set((data.warnings || []).filter((w) => w.on).map((w) => w.on));
  const waiting = notReached(data);
  const out = [];
  const put = (tab, block) => out.push({ tab, block });
  const own = (tab, kind, html) => html && put(tab, { kind, html });
  const part = (tab, id, html) => {
    const ph = waiting.has(id) ? sectionPlaceholder(data, id) : "";
    own(tab, id, `${ph}${html || ""}`);
  };

  if (data.progress) put("overview", "progress");
  if (data.banner) put("overview", "banner");
  put("overview", { row: ["gauges", "warnings"] });
  if (waiting.has("architecture")) own("how", "architecture", sectionPlaceholder(data, "architecture"));
  part("how", "flow", flowHtml(data, warned));
  part("requirements", "requirements", coverageHtml(data, warned, m));
  part("requirements", "risks", risksHtml(data, warned, draft));
  part("requirements", "criteria", cardsHtml(data, warned, /^sc-\d+$/, "Success criteria"));
  // Open questions are drawn as warnings whatever the data's own warnings say.
  const questions = (data.cards || []).filter((c) => /^oq-\d+$/.test(c.src)).map((c) => c.id);
  own("requirements", "open-questions", cardsHtml(data, new Set([...warned, ...questions]), /^oq-\d+$/, "Open questions"));
  if (data.rail && data.rail.length) put("requirements", "rail");
  part("phases", "assumptions", assumptionsHtml({ draft }));
  part("phases", "phases", phasesHtml(data, warned, m));
  return out;
}

/** The confidence score, from the Confidence gauge. */
function ring(data) {
  const g = (data.gauges || []).find((x) => x.label === "Confidence");
  return g ? { done: g.score, of: g.of, label: "Confidence" } : null;
}

/* ----------------------------------------------------------------- counts */

/** Rules every mode shares: what only the early or the revised picture may show. */
function modeGaps(data, mode) {
  const gaps = [];
  const banner = data.banner && data.banner.kind;
  if (mode === "revised" && banner !== "change") gaps.push("A revised plan picture needs a change banner naming the plan change");
  if (mode !== "revised" && banner === "change") gaps.push("The change banner belongs to a revised plan picture; use a summary banner");
  if (mode !== "conversation" && data.progress) gaps.push("The progress strip belongs to the picture drawn from the conversation");
  if (mode !== "revised") {
    for (const c of data.cards || []) {
      if (c.state === "revised" || c.state === "added") gaps.push(`Card ${c.src} is marked ${c.state}, which only a revised plan picture shows`);
      if (c.dashed) gaps.push(`Card ${c.src} is dashed, which only a revised plan picture shows`);
    }
  }
  return gaps;
}

const cardTagCount = (outside, src) => outside.filter((t) => t.kind === "card" && t.src === src).length;
const cardText = (data, src) => (data.cards || []).filter((c) => c.src === src);
const textMatches = (cards, text) => cards.some((c) => squash(c.title) === squash(text) || squash(c.gist) === squash(text));
const tasksIn = (c) => {
  for (const t of [c.gist, c.title, c.badge]) {
    const m = /(\d+)\s+tasks?\b/i.exec(String(t || ""));
    if (m && !/\bof\s+\d+\s+tasks?\b/i.test(String(t))) return Number(m[1]);
  }
  return null;
};
const doneIn = (c) => {
  for (const t of [c.gist, c.title, c.badge]) {
    const m = /(\d+)\s+of\s+(\d+)\s+tasks?\s+done/i.exec(String(t || ""));
    if (m) return { done: Number(m[1]), total: Number(m[2]) };
  }
  return null;
};

/** Every FR and NFR of the draft has a card or a coverage row with its id. */
function coverageGaps(outside, draft) {
  const gaps = [];
  for (const r of [...draft.frs, ...draft.nfrs]) {
    const found = outside.some((t) => (t.kind === "card" || t.kind === "coverage") && t.src === r.id);
    if (!found) gaps.push(`${r.id} has no card or coverage row`);
  }
  return gaps;
}

/** The sign-off picture against its PLAN-DRAFT (Task 3.8). */
function draftCounts(outside, data, draft) {
  const gaps = [];
  const steps = (data.cards || []).filter((c) => /^step-\d+$/.test(c.src));
  const components = new Set(draft.components.map(noTicks));
  for (const s of steps) {
    if (!components.has(noTicks(s.badge))) gaps.push(`Step ${s.src}'s badge "${s.badge}" names no row of the components table`);
  }
  if (steps.length) gaps.push(...coverageGaps(outside, draft));

  const named = [
    ...draft.risks.map((r) => ({ src: `risk-${r.n}`, text: r.text, what: `Risk ${r.n}` })),
    ...draft.openQuestions.map((t, i) => ({ src: `oq-${i + 1}`, text: t, what: `Open question ${i + 1}` })),
    ...draft.criteria.map((t, i) => ({ src: `sc-${i + 1}`, text: t, what: `Success criterion ${i + 1}` })),
  ];
  for (const n of named) {
    if (!cardTagCount(outside, n.src)) gaps.push(`${n.what} has no card`);
    else if (!textMatches(cardText(data, n.src), n.text)) gaps.push(`${n.what}'s card does not carry its text as written`);
  }

  const { total, scores } = draft.confidence;
  const want = { Confidence: total, ...scores };
  if (total === null) gaps.push("The PLAN-DRAFT has no Confidence line to draw the gauges from");
  else {
    const gaugeTags = outside.filter((t) => t.kind === "gauge").length;
    if (gaugeTags !== GAUGES.length) gaps.push(`The page has ${word(gaugeTags, "gauge", "gauges")}, not ${GAUGES.length}`);
    for (const g of GAUGES) {
      const got = (data.gauges || []).find((x) => x.label === g.label);
      if (want[g.label] === null || want[g.label] === undefined) gaps.push(`The Confidence line has no ${g.label} score`);
      else if (got && got.score !== want[g.label]) gaps.push(`The ${g.label} gauge shows ${got.score}, the PLAN-DRAFT says ${want[g.label]}`);
    }
  }

  for (const p of draft.phases) {
    const cards = cardText(data, `phase-${p.n}`);
    const n = cardTagCount(outside, `phase-${p.n}`);
    if (n === 0) gaps.push(`Phase ${p.n} (${p.name}) has no card`);
    else if (n > 1) gaps.push(`Phase ${p.n} (${p.name}) has ${n} cards`);
    else if (cards.length && tasksIn(cards[0]) !== p.tasks.length) gaps.push(`Phase ${p.n}'s card does not say ${word(p.tasks.length, "task", "tasks")}`);
  }
  return gaps;
}

/** The early picture: not-reached sections are placeholders and hold no cards (Task 3.9). */
function sectionGaps(outside, data) {
  const gaps = [];
  for (const id of notReached(data)) {
    if (!outside.some((t) => t.kind === "placeholder" && t.src === `section:${id}`)) gaps.push(`The ${SECTION_NAMES[id]} section is marked not reached but has no placeholder`);
    const re = SECTION_SRC[id];
    const filled = re ? (data.cards || []).filter((c) => re.test(c.src)).length : 0;
    if (filled) gaps.push(`The ${SECTION_NAMES[id]} section is marked not reached but the data holds ${word(filled, "card", "cards")} for it`);
  }
  return gaps;
}

/** The revised picture against the spec files (Task 3.10). */
function revisedCounts(outside, data, model) {
  const gaps = [];
  const cards = data.cards || [];
  const marked = cards.filter((c) => c.state === "revised" || c.state === "added");
  const namesPhase = (c, n) => !!c.fold && [c.fold.title, ...c.fold.items].some((t) => new RegExp(`\\bphase[\\s-]?${n}\\b`, "i").test(String(t)));

  for (const p of model.phases) {
    for (const mk of p.marks) {
      const on = marked.some((c) => c.src === `phase-${p.n}` || (/^step-\d+$/.test(c.src) && namesPhase(c, p.n)));
      if (!on) gaps.push(`Task ${mk.task} (${mk.kind === "added" ? "added" : "revised"} in this revision) is on no Revised or Added card`);
    }
    const phaseCards = cardText(data, `phase-${p.n}`);
    if (!phaseCards.length || !cardTagCount(outside, `phase-${p.n}`)) {
      gaps.push(`Phase ${p.n} (${p.name}) has no card`);
      continue;
    }
    const c = phaseCards[0];
    if (p.reopened && !/re-?opened/i.test(String(c.badge || ""))) gaps.push(`Phase ${p.n} was re-opened in this revision but its card has no Re-opened badge`);
    const got = doneIn(c);
    if (!got) gaps.push(`Phase ${p.n}'s card does not say how many tasks are done ("N of M tasks done")`);
    else if (got.done !== p.done) gaps.push(`Phase ${p.n}'s card says ${got.done} done, the phase file has ${p.done}`);
    else if (got.total !== p.total) gaps.push(`Phase ${p.n}'s card says ${got.total} tasks, the phase file has ${p.total}`);
  }

  // Earlier revisions' marks get no badge.
  const current = new Set(model.phases.filter((p) => p.marks.length).map((p) => `phase-${p.n}`));
  // A proposed revision has no marks on disk to hold the drawer's badges to.
  for (const c of model.proposed ? [] : marked) {
    if (/^phase-\d+$/.test(c.src) && !current.has(c.src)) gaps.push(`Card ${c.src} is marked ${c.state}, but this revision changed nothing in that phase`);
  }
  // Proposed changes are dashed until the brief is applied.
  if (model.brief.state === "waiting" || model.brief.state === "applied") {
    const dashed = model.brief.state === "waiting";
    for (const c of marked) if (!!c.dashed !== dashed) gaps.push(`Card ${c.src} should be ${dashed ? "dashed while the plan change waits" : "solid now the plan change is applied"}`);
  }

  if (model.draft) {
    if (cards.some((c) => /^step-\d+$/.test(c.src))) gaps.push(...coverageGaps(outside, model.draft));
  } else if (!outside.some((t) => t.kind === "placeholder" && t.src === "section:requirements")) {
    gaps.push(`The "${NO_REQUIREMENTS}" placeholder is missing`);
  }
  return gaps;
}

/** Gaps between the page, its data and its sources, one plain sentence each. */
function counts(tags, data, model) {
  const m = model || { mode: "conversation" };
  const outside = tags.filter((t) => !t.free);
  const gaps = [...modeGaps(data, m.mode), ...sectionGaps(outside, data)];
  if (m.mode === "draft") gaps.push(...draftCounts(outside, data, m.draft));
  if (m.mode === "revised") gaps.push(...revisedCounts(outside, data, m));
  return gaps.map(cut);
}

/**
 * Whether the plan's sources hold `src`. Drawn from the conversation, any
 * well-shaped id; from a draft (or a spec's draft), the ids it holds, steps
 * always (they come from the conversation), and a revised spec's phases.
 */
function knows(src, model) {
  const m = model || { mode: "conversation" };
  if (!PLAN_SRC_RE.test(src)) return false;
  if (m.mode === "conversation" || /^step-\d+$/.test(src)) return true;
  const draft = m.draft;
  const n = Number((/\d+$/.exec(src) || [])[0]);
  if (/^phase-\d+$/.test(src)) return (m.mode === "revised" && m.phases.some((p) => p.n === n)) || !!(draft && draft.phases.some((p) => p.n === n));
  if (!draft) return false;
  if (/^N?FR-\d+$/.test(src)) return [...draft.frs, ...draft.nfrs].some((r) => r.id === src);
  if (/^risk-\d+$/.test(src)) return draft.risks.some((r) => r.n === n);
  if (/^sc-\d+$/.test(src)) return n >= 1 && n <= draft.criteria.length;
  if (/^oq-\d+$/.test(src)) return n >= 1 && n <= draft.openQuestions.length;
  return false;
}

const PLAN = {
  fields: FIELDS,
  knows,
  sourceName: "the plan",
  tabs: [
    { id: "overview", label: "Overview" },
    { id: "how", label: "How it works" },
    { id: "requirements", label: "Requirements and risks" },
    { id: "phases", label: "Phases" },
    GLOSSARY_TAB,
  ],
  ring,
  read,
  blocks,
  counts,
  fileName: (args = {}) => fileFor("plan", args.area),
};

export const PICTURES = { plan: PLAN };
