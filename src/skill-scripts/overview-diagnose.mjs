// overview-diagnose.mjs: the Diagnose picture (FR-18). A banner with expected
// vs actual and the reproduction command, the code path from the entry point
// the reproduction hits to the line where right turns into wrong (one box per
// file and function, the faulty step outlined with its evidence), and a sized
// fix card at that step. An unproven cause draws every ranked guess dashed on
// the step it suspects, under a "not proven" banner. Checked against the
// DIAGNOSIS-<date>.md the picture is drawn from (FR-19).

import fs from "node:fs";
import { EXIT, fail } from "./common.mjs";
import { esc, cardHtml, flowBlock, GLOSSARY_TAB } from "./overview-page.mjs";
import { fileFor } from "./overview-place.mjs";
import { sourceRules } from "./overview-check.mjs";
import { sectionsOf, sectionLines, listItems, asPath, pathsIn, depthsOf } from "./overview-xray.mjs";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const squash = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const cut = (g) => (g.length > 200 ? `${g.slice(0, 197)}...` : g);
const STEP_RE = /^step-\d+$/;
const GUESS_RE = /^guess-(\d+)$/;
const FIX_SRC = "fix:1";
const DIAG_SRC_RE = /^(step-\d+|guess-\d+|fix:1)$/;
const SIZES = ["Small", "Big"];

/* ----------------------------------------------------------------- reader */

const spans = (line) => [...String(line || "").matchAll(/`([^`\n]+)`/g)].map((m) => m[1].trim());
const CONFIRM_RE = /(?:^|[\s·;,.—-])(?:\*\*)?(?:what would confirm it|would confirm it|to confirm|confirm(?:ed)? by|confirms?)(?:\*\*)?\s*:(?:\*\*)?\s*(.*)$/i;

/** One ranked guess: its text, and what would confirm it (a `Confirm:` style label, on its line or under it). */
function guessOf(item, rank) {
  let text = item.text;
  let confirm = "";
  const own = CONFIRM_RE.exec(text);
  if (own) {
    confirm = squash(own[1]);
    text = text.slice(0, own.index);
  } else {
    for (const s of item.sub) {
      const m = CONFIRM_RE.exec(` ${s}`);
      if (m) {
        confirm = squash(m[1]);
        break;
      }
    }
  }
  return { rank, text: squash(text.replace(/[\s·;,—-]+$/, "")), confirm };
}

/**
 * A DIAGNOSIS-<date>.md (Diagnose's Step 5 template) as the picture's model
 * (Task 4.6). The cause's file is the last backticked path on the cause line
 * with a span after it (else the last path; a trailing `:line` dropped), its
 * function the span right after it; `proven` comes from its bold word;
 * `evidence` is the lines under it.
 */
export function readDiagnosis(text) {
  const sections = sectionsOf(text);
  const h1 = String(text || "")
    .replace(/^﻿/, "")
    .split(/\r?\n/)
    .map((l) => /^#\s+(.*?)\s*#*\s*$/.exec(l))
    .find(Boolean);
  const title = h1 ? squash(h1[1].replace(/^Diagnosis:\s*/i, "")) : "";

  const nonEmpty = (lines) => lines.filter((l) => l.trim());
  const repro = squash(nonEmpty(sectionLines(sections, /reproduc/i)).join(" "));
  const command = spans(repro)[0] || "";
  const shows = squash(
    (command ? repro.replace(`\`${command}\``, "") : repro)
      .replace(/^[\s,;:·.—-]+/, "")
      .replace(/^and\s+/i, "")
      .replace(/^(?:what it shows|it shows|shows)\s*:?\s*/i, "")
  );

  const causeLines = nonEmpty(sectionLines(sections, /cause/i));
  const line = causeLines.length ? squash(causeLines[0]) : "";
  // The template ends the line with `<file>` `<function>`, and the one-line
  // cause before them may quote code or another file: the file is the last
  // backticked path with a span after it (else the last path), the function
  // the span right after it.
  const onLine = spans(line);
  let at = -1;
  onLine.forEach((s, i) => {
    if (asPath(s) && i < onLine.length - 1) at = i;
  });
  if (at < 0) onLine.forEach((s, i) => (at = asPath(s) ? i : at));
  const [fileSpan, fnSpan] = at < 0 ? [] : onLine.slice(at, at + 2);
  const file = fileSpan ? asPath(fileSpan) || fileSpan : "";
  // The bold word, in any close form: **Proven**, **Proven:** or **Proven.**
  const proven = /\*\*\s*Unproven\b/i.test(line) ? false : /\*\*\s*Proven\b/i.test(line);
  const evidence = causeLines.slice(1).map((l) => squash(l.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")));

  const guesses = listItems(sectionLines(sections, /guess/i)).map((item, i) => guessOf(item, i + 1));

  const fixLines = nonEmpty(sectionLines(sections, /suggested fix|^fix\b/i)).filter((l) => !/^\s*Once fixed\b/i.test(l));
  const fixAll = squash(fixLines.join(" "));
  // **Size:** Small, **Size:** **Small**, **Size: Small**, **Size**: Small or
  // plain Size: Small. The colon is required, so "the page size small" in the
  // fix's own words is never taken for the label.
  const SIZE = String.raw`\*{0,2}\bSize\b\*{0,2}\s*:\s*\*{0,2}\s*\*{0,2}(Small|Big)\b\*{0,2}`;
  const size = new RegExp(SIZE, "i").exec(fixAll);
  const fixText = squash(fixAll.replace(new RegExp(String.raw`[\s·;,—-]*${SIZE}(?:\s*\([^)]*\))?`, "i"), ""));

  return {
    title,
    report: squash(nonEmpty(sectionLines(sections, /report/i)).join(" ")),
    reproduction: { command, shows },
    cause: { line, file, fn: fnSpan || "", proven, evidence },
    guesses,
    fix: { text: fixText, size: size ? size[1].charAt(0).toUpperCase() + size[1].slice(1).toLowerCase() : null },
  };
}

/* ------------------------------------------------------------------- read */

function read(sources) {
  if (sources.length > 1) fail(EXIT.USAGE, "too-many-sources", "A Diagnose picture is drawn from one --source, the diagnosis file.", "Pass only --source specs/<bug>/DIAGNOSIS-<YYYYMMDD>.md.");
  if (!sources.length) return null;
  let text = null;
  try {
    text = fs.readFileSync(sources[0], "utf8");
  } catch {}
  return text === null ? null : readDiagnosis(text);
}

/* ----------------------------------------------------------------- fields */

const notAllowed = (value, p, add) => add(p, "is not part of a Diagnose picture");

const FIELDS = {
  required: ["banner"],
  allowed: {
    banner: (b, p, add) => {
      if (isObj(b) && b.kind !== "report" && b.kind !== "not-proven") add(`${p}.kind`, "must be report, or not-proven when the cause is not proven");
    },
    cards: (list, p, add) => {
      if (!Array.isArray(list)) return;
      list.forEach((card, i) => {
        if (!isObj(card) || typeof card.src !== "string") return;
        const at = `${p}[${i}]`;
        if (!DIAG_SRC_RE.test(card.src)) return add(`${at}.src`, "must be step-N, guess-N or fix:1 in a Diagnose picture");
        const hasBadge = typeof card.badge === "string" && card.badge.trim();
        if (STEP_RE.test(card.src) && !hasBadge) add(`${at}.badge`, "is required on a step: name its file and function");
        const g = GUESS_RE.exec(card.src);
        if (card.src === FIX_SRC && card.state === "faulty") add(`${at}.state`, "faulty is only for a step");
        if (g) {
          if (card.state !== undefined && card.state !== "guess") add(`${at}.state`, "must be guess on a guess card");
          if (card.rank !== Number(g[1])) add(`${at}.rank`, `must be ${Number(g[1])}, the guess's rank`);
        }
        if (card.src === FIX_SRC && !SIZES.includes(card.badge)) add(`${at}.badge`, "must be Small or Big, the fix's size");
      });
    },
    links: (list, p, add, data) => {
      if (!Array.isArray(list)) return;
      const srcOf = new Map((Array.isArray(data && data.cards) ? data.cards : []).filter(isObj).map((c) => [c.id, c.src]));
      list.forEach((l, i) => {
        if (!isObj(l)) return;
        const at = `${p}[${i}]`;
        const a = srcOf.get(l.from);
        const b = srcOf.get(l.to);
        if (typeof a !== "string" || typeof b !== "string") return;
        const guessEnd = GUESS_RE.test(a) || GUESS_RE.test(b);
        const fixEnd = a === FIX_SRC || b === FIX_SRC;
        const stepEnd = STEP_RE.test(a) || STEP_RE.test(b);
        if (guessEnd || l.kind === "blocked-by") {
          if (!(guessEnd && stepEnd && l.kind === "blocked-by")) add(at, "a guess attaches to the step it suspects by a blocked-by link (one end a guess, the other a step)");
        } else if (fixEnd) {
          if (!stepEnd) add(at, "the fix card links to the faulty step");
        } else if (l.kind !== undefined && l.kind !== "calls") add(`${at}.kind`, "must be calls between two steps");
      });
    },
    ...sourceRules((src) => DIAG_SRC_RE.test(src), "must be step-N, guess-N or fix:1 in a Diagnose picture"),
    gauges: notAllowed,
    progress: notAllowed,
    rail: notAllowed,
    sections: notAllowed,
  },
};

/* ----------------------------------------------------------------- blocks */

/** The code path, left to right, each guess under the step it suspects. */
function pathFlow(data) {
  const cards = (data.cards || []).filter((c) => c.src !== FIX_SRC);
  const steps = cards.filter((c) => STEP_RE.test(c.src));
  const guesses = cards.filter((c) => GUESS_RE.test(c.src));
  if (!steps.length && !guesses.length) return "";
  const ids = new Set(cards.map((c) => c.id));
  const links = (data.links || []).filter((l) => ids.has(l.from) && ids.has(l.to));
  const depth = depthsOf(steps, links);
  const last = steps.length ? Math.max(...steps.map((c) => depth.get(c.id))) + 1 : 0;
  const suspect = (g) => {
    const l = links.find((x) => (x.from === g.id && depth.has(x.to)) || (x.to === g.id && depth.has(x.from)));
    return l ? depth.get(l.from === g.id ? l.to : l.from) : last;
  };
  // Steps first, so a column holds its step above its guesses.
  const placed = [...steps.map((c) => ({ ...c, column: depth.get(c.id) })), ...guesses.map((c) => ({ ...c, column: suspect(c) }))];
  const warned = new Set((data.warnings || []).filter((w) => w.on).map((w) => w.on));
  const html = flowBlock(placed, links, undefined, warned);
  if (!html) return "";
  return html
    .replace('<section class="ov-block ov-flowbox">', '<section class="ov-flowbox">')
    .replace("<h2>How it connects</h2>", "<h2>The code path</h2>")
    .replace("<title>How the cards connect</title>", "<title>The code path, from the entry point to the faulty step</title>");
}

/** The fix card, with the step it changes named above it (its link, tagged). */
function fixHtml(data) {
  const cards = data.cards || [];
  const fixes = cards.filter((c) => c.src === FIX_SRC);
  if (!fixes.length) return "";
  const byId = new Map(cards.map((c) => [c.id, c]));
  const warned = new Set((data.warnings || []).filter((w) => w.on).map((w) => w.on));
  const parts = fixes.map((f) => {
    const at = (data.links || [])
      .filter((l) => (l.from === f.id || l.to === f.id) && byId.has(l.from) && byId.has(l.to))
      .map((l) => {
        const step = byId.get(l.from === f.id ? l.to : l.from);
        const where = step.badge ? `${step.title} (${step.badge})` : step.title;
        return `<p class="ov-detail" style="margin:0 0 0.375rem;font-weight:600" data-ov="link" data-ov-src="${esc(`${l.from}>${l.to}`)}"><span aria-hidden="true">↑</span> ${esc(`Changes ${where}`)}</p>`;
      })
      .join("");
    return `<div style="max-width:30rem">${at}${cardHtml(f, { warned: warned.has(f.id) })}</div>`;
  });
  return `<h2>Suggested fix</h2><div style="display:grid;gap:0.75rem">${parts.join("")}</div>`;
}

/** FR-18's page order: the banner, the code path, then the fix card. */
function blocks(data) {
  const out = [];
  if (data.banner) out.push({ tab: "symptom", block: "banner" });
  const flow = pathFlow(data);
  if (flow) out.push({ tab: "cause", block: { kind: "flow", html: flow } });
  const fix = fixHtml(data);
  if (fix) out.push({ tab: "fix", block: { kind: "fix", html: fix } });
  if (data.warnings && data.warnings.length) out.push({ tab: "cause", block: "warnings" });
  return out;
}

/* ----------------------------------------------------------------- counts */

const tagCount = (outside, src) => outside.filter((t) => t.kind === "card" && t.src === src).length;
// A function as named on a badge: readRow(line) and readRow() both name readRow.
const bare = (fn) => String(fn || "").replace(/\(.*\)\s*$/, "").trim();
const names = (badge, what) => !!what && String(badge || "").includes(what);

/** The picture against its diagnosis (Task 4.8). */
function counts(tags, data, model) {
  if (!model) return ["The diagnosis could not be read"];
  const gaps = [];
  const outside = tags.filter((t) => !t.free);
  const drawn = (data.cards || []).filter((c) => tagCount(outside, c.src) > 0);
  const steps = drawn.filter((c) => STEP_RE.test(c.src));
  const { cause } = model;

  if (cause.proven) {
    if (!cause.file || !cause.fn) gaps.push("The cause line names no file and function to check the faulty step against");
    else if (!steps.some((s) => s.state === "faulty" && names(s.badge, cause.file) && names(s.badge, bare(cause.fn)))) {
      gaps.push(`No faulty step names the cause, ${cause.file} ${cause.fn}`);
    }
    for (const f of pathsIn(cause.evidence)) {
      if (!steps.some((s) => names(s.badge, f))) gaps.push(`${f}, named in the evidence, is on no step`);
    }
  } else {
    if (!outside.some((t) => t.kind === "banner" && t.src === "banner:not-proven")) gaps.push('The cause is not proven, but the page has no "not proven" banner');
    if (steps.some((s) => s.state === "faulty")) gaps.push("The cause is not proven, but a step is marked faulty");
    for (const g of model.guesses) {
      const src = `guess-${g.rank}`;
      const n = tagCount(outside, src);
      const card = drawn.find((c) => c.src === src);
      if (n === 0) gaps.push(`Guess ${g.rank} has no card`);
      else if (n > 1) gaps.push(`Guess ${g.rank} has ${n} cards`);
      else if (card && !(card.dashed || card.state === "guess")) gaps.push(`Guess ${g.rank}'s card is not dashed`);
    }
    const ranked = new Set(model.guesses.map((g) => `guess-${g.rank}`));
    const extra = new Set(outside.filter((t) => t.kind === "card" && GUESS_RE.test(t.src) && !ranked.has(t.src)).map((t) => t.src));
    for (const src of extra) gaps.push(`The card ${src} matches no ranked guess`);
  }

  const fixes = tagCount(outside, FIX_SRC);
  if (fixes === 0) gaps.push("The page has no fix card");
  else if (fixes > 1) gaps.push(`The page has ${fixes} fix cards, not one`);
  else if (!model.fix.size) gaps.push("The diagnosis does not size its fix (Small or Big)");
  else {
    const card = drawn.find((c) => c.src === FIX_SRC);
    if (card && card.badge !== model.fix.size) gaps.push(`The fix card says ${card.badge}, the diagnosis sizes the fix ${model.fix.size}`);
  }
  return gaps.map(cut);
}

/**
 * The code path is the drawer's trace (a diagnosis lists no numbered steps), so
 * any step-N stands; a guess-N must be a ranked guess, fix:1 needs a suggested fix.
 */
function knows(src, model) {
  if (!model) return true;
  const g = GUESS_RE.exec(src);
  if (g) return model.guesses.some((x) => x.rank === Number(g[1]));
  if (src === FIX_SRC) return !!model.fix.text;
  return STEP_RE.test(src);
}

const DIAGNOSE = {
  fields: FIELDS,
  knows,
  sourceName: "the diagnosis",
  tabs: [
    { id: "symptom", label: "Symptom" },
    { id: "cause", label: "Cause" },
    { id: "fix", label: "Fix" },
    GLOSSARY_TAB,
  ],
  read,
  blocks: (data) => blocks(data),
  counts,
  fileName: (args = {}) => fileFor("diagnose", args.area),
};

export const PICTURES = { diagnose: DIAGNOSE };
