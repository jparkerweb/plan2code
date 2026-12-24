// overview-build.mjs: the build picture. A spec mid-build or built: what is
// done so far, what is left and how it fits together, drawn from the spec's
// own files. The progress ring and every phase's done of total come from the
// phase files (readSpec() in overview-plan.mjs), never from the drawer's data.

import fs from "node:fs";
import path from "node:path";
import { EXIT, fail } from "./common.mjs";
import { esc, cardHtml, GLOSSARY_TAB } from "./overview-page.mjs";
import { fileFor } from "./overview-place.mjs";
import { sourceRules } from "./overview-check.mjs";
import { readSpec } from "./overview-plan.mjs";

const BUILD_SRC_RE = /^(phase-\d+|N?FR-\d+|risk-\d+|sc-\d+)$/;
const PHASE_SRC_RE = /^phase-(\d+)$/;
const WORDS = "must be phase-N, FR-N, NFR-N, risk-N or sc-N in a build picture";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const cut = (g) => (g.length > 200 ? `${g.slice(0, 197)}...` : g);
const word = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const tagAttr = (kind, src) => ` data-ov="${esc(kind)}" data-ov-src="${esc(src)}"`;
const finished = (p) => p.total > 0 && p.done === p.total;

/* ------------------------------------------------------------- fields */

const notAllowed = (value, p, add) => add(p, "is not part of a build picture");

const FIELDS = {
  required: [],
  allowed: {
    banner: (b, p, add) => {
      if (isObj(b) && b.kind !== undefined && b.kind !== "summary" && b.kind !== "report") add(`${p}.kind`, "must be summary or report for a build picture");
    },
    cards: (list, p, add) => {
      if (!Array.isArray(list)) return;
      list.forEach((card, i) => {
        if (isObj(card) && typeof card.src === "string" && !PHASE_SRC_RE.test(card.src)) add(`${p}[${i}].src`, "must be phase-N in a build picture (one card per phase)");
      });
    },
    gauges: notAllowed,
    progress: notAllowed,
    rail: notAllowed,
    sections: notAllowed,
    links: notAllowed,
    ...sourceRules((src) => BUILD_SRC_RE.test(src), WORDS),
  },
};

/* --------------------------------------------------------------- read */

/**
 * The spec as the build picture's model: readSpec() plus the summed task
 * totals. The one --source must be this spec's own overview.md.
 */
function read(sources, root, ctx = {}) {
  const want = ctx.specDir ? path.join(ctx.specDir, "overview.md") : "specs/<name>/overview.md";
  const usage = () =>
    fail(EXIT.USAGE, "bad-source", `A build picture is drawn from one --source, the spec's own overview.md (${want}).`, "Pass --source specs/<name>/overview.md for the same --spec.");
  if (sources.length !== 1) usage();
  let real = null;
  let realWant = null;
  try {
    real = fs.realpathSync.native(sources[0]);
    realWant = fs.realpathSync.native(want);
  } catch {}
  if (!real || !realWant || real.toLowerCase() !== realWant.toLowerCase()) usage();
  const model = readSpec(path.dirname(real));
  const totals = model.phases.reduce((t, p) => ({ done: t.done + p.done, total: t.total + p.total }), { done: 0, total: 0 });
  return { ...model, totals };
}

/* ------------------------------------------------------------- blocks */

const gridOf = (items) => `<div class="ov-grid">${items.join("")}</div>`;
const heading = (text) => `<h2>${esc(text)}</h2>`;
const flag = (text) => `<div class="ov-warning" style="margin-top:0.375rem"><span class="ov-icon" aria-hidden="true">⚠</span><p>${esc(text)}</p></div>`;

/** One row per phase: its name, done of total and a bar, all from the phase files. */
function phaseBarsHtml(model) {
  const rows = model.phases.map((p) => {
    const label = `Phase ${p.n}: ${p.name}`;
    const text = `${p.done} of ${p.total}`;
    const pct = p.total > 0 ? Math.min(1, p.done / p.total) * 200 : 0;
    const cls = finished(p) ? "ov-fill-ok" : "ov-fill-on";
    return `<div class="ov-phbar"${tagAttr("phase-bar", `phase-${p.n}`)}><div class="ov-gauge-top"><b>${esc(label)}</b><span>${esc(text)}</span></div><svg viewBox="0 0 200 12" preserveAspectRatio="none" role="img"><title>${esc(`${label}: ${text} tasks done`)}</title><rect class="ov-track" x="0.5" y="0.5" width="199" height="11" rx="5.5"/><rect class="${cls}" x="0.5" y="0.5" width="${Math.max(0, pct - 1).toFixed(1)}" height="11" rx="5.5"/></svg></div>`;
  });
  return rows.length ? `${heading("Phases")}<div class="ov-panel" style="display:grid;gap:0.75rem">${rows.join("")}</div>` : "";
}

const cardsHtml = (cards, title) => (cards.length ? `${heading(title)}${gridOf(cards.map((c) => cardHtml(c)))}` : "");

/** The overview, the finished phases, the phases with work left, then the shared diagrams and explanations. */
function blocks(data, model) {
  const cards = (data.cards || []).filter((c) => PHASE_SRC_RE.test(c.src));
  const out = [];
  const put = (tab, block) => out.push({ tab, block });
  const own = (tab, kind, html) => html && put(tab, { kind, html });
  if (data.banner) put("overview", "banner");
  if (data.warnings && data.warnings.length) put("overview", "warnings");
  own("overview", "phase-bars", phaseBarsHtml(model));
  own("done", "done", cardsHtml(cards.filter((c) => c.state === "done"), "Done so far"));
  const brief = model.brief.state === "waiting" ? flag(`A plan change is waiting: ${model.brief.text}`) : "";
  own("left", "left", `${brief}${cardsHtml(cards.filter((c) => c.state !== "done"), "Still to do")}`);
  return out;
}

/** Tasks done of all the tasks in the phase files. */
function ring(data, model) {
  const t = model && model.totals;
  return t && t.total > 0 ? { done: t.done, of: t.total, label: "Tasks done" } : null;
}

/* ------------------------------------------------------------- counts */

/** Gaps between the page, its data and the phase files, one plain sentence each. */
function counts(tags, data, model) {
  const gaps = [];
  const outside = tags.filter((t) => !t.free);
  const byN = new Map(model.phases.map((p) => [`phase-${p.n}`, p]));
  const bars = new Map();
  for (const t of outside.filter((t) => t.kind === "phase-bar")) bars.set(t.src, (bars.get(t.src) || 0) + 1);
  for (const p of model.phases) {
    const n = bars.get(`phase-${p.n}`) || 0;
    if (n === 0) gaps.push(`Phase ${p.n} (${p.name}) has no progress bar`);
    else if (n > 1) gaps.push(`Phase ${p.n} (${p.name}) has ${n} progress bars`);
  }
  for (const src of bars.keys()) if (!byN.has(src)) gaps.push(`The progress bar ${src} matches no phase of the spec`);

  for (const c of data.cards || []) {
    const p = byN.get(c.src);
    if (!p) {
      gaps.push(`Card ${c.src} names a phase the spec does not have`);
      continue;
    }
    const left = p.total - p.done;
    if (c.state === "done" && !finished(p)) gaps.push(`Phase ${p.n} is shown as done but has ${left} of ${p.total} tasks left`);
    else if (c.state !== "done" && finished(p)) gaps.push(`Phase ${p.n} is shown as still to do but all ${word(p.total, "task", "tasks")} are done`);
  }
  return gaps.map(cut);
}

/** A source the spec holds: its phases, and the requirements, risks and criteria of its draft. */
function knows(src, model) {
  if (!BUILD_SRC_RE.test(src)) return false;
  const n = Number((/\d+$/.exec(src) || [])[0]);
  if (/^phase-\d+$/.test(src)) return model.phases.some((p) => p.n === n);
  const draft = model.draft;
  if (!draft) return false;
  if (/^N?FR-\d+$/.test(src)) return [...draft.frs, ...draft.nfrs].some((r) => r.id === src);
  if (/^risk-\d+$/.test(src)) return draft.risks.some((r) => r.n === n);
  return n >= 1 && n <= draft.criteria.length;
}

const BUILD = {
  fields: FIELDS,
  knows,
  sourceName: "the spec",
  tabs: [
    { id: "overview", label: "Overview" },
    { id: "done", label: "Done so far" },
    { id: "left", label: "Still to do" },
    { id: "how", label: "How it works" },
    GLOSSARY_TAB,
  ],
  ring,
  read,
  blocks,
  counts,
  fileName: (args = {}) => fileFor("build", args.area),
};

export const PICTURES = { build: BUILD };
