// overview-xray.mjs: X-ray's two pictures. The Explain picture is a module
// map for one answer (FR-16): a box per file, callers and callees outside a
// dashed area frame, the traced use as numbered steps, traps as callouts and
// the why's commits as tags on their boxes. The rough-spots picture (FR-17)
// shows the files that change together, each ranked spot outlined and
// numbered, then one card per spot. Both are checked against the answer the
// drawer showed (FR-19): the saved XRAY-<area>-<date>.md, or the unsaved
// xray-<area>.answer.md kept beside the picture on this machine (FR-22).

import fs from "node:fs";
import path from "node:path";
import { EXIT, fail } from "./common.mjs";
import { esc, cardHtml, flowBlock, bannerBlock, GLOSSARY_TAB } from "./overview-page.mjs";
import { layoutFlow } from "./overview-layout.mjs";
import { fileFor } from "./overview-place.mjs";
import { sourceRules } from "./overview-check.mjs";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const squash = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const cut = (g) => (g.length > 200 ? `${g.slice(0, 197)}...` : g);
const word = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const rem = (px) => `${+(px / 16).toFixed(4)}rem`;
const SPOT_SRC_RE = /^spot-(\d+)$/;
const FILE_SRC_RE = /^file:/;
const NO_ANSWER = "The X-ray answer could not be read";

/* ---------------------------------------------------------------- readers */

const FENCE_RE = /^\s*(```|~~~)/;

/** The lines of a markdown text with fenced code blocks blanked out. */
function prose(text) {
  let fence = false;
  return String(text || "")
    .replace(/^﻿/, "")
    .split(/\r?\n/)
    .map((l) => {
      if (FENCE_RE.test(l)) {
        fence = !fence;
        return "";
      }
      return fence ? "" : l;
    });
}

/** The body lines under each `## ` heading: [{ title, lines }], in order. A `# ` heading ends a section. */
export function sectionsOf(text) {
  const out = [];
  let cur = null;
  for (const l of prose(text)) {
    const h2 = /^##\s+(.*?)\s*#*\s*$/.exec(l);
    if (h2) {
      cur = { title: h2[1].trim(), lines: [] };
      out.push(cur);
      continue;
    }
    if (/^#\s/.test(l)) {
      cur = null;
      continue;
    }
    if (cur) cur.lines.push(l);
  }
  return out;
}

/** The first section whose heading matches `re`, as lines ([] when there is none). */
export function sectionLines(sections, re) {
  const s = sections.find((x) => re.test(x.title));
  return s ? s.lines : [];
}

const ITEM_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*\S)\s*$/;

/**
 * The top-level list items of a section: [{ numbered, text, sub: [line] }].
 * Lines indented under an item (nested items, continuation lines) are its
 * `sub`; a line back at the left margin that is no item ends it.
 */
export function listItems(lines) {
  const marks = lines.map((l) => ITEM_RE.exec(l));
  const indents = marks.filter(Boolean).map((m) => m[1].length);
  if (!indents.length) return [];
  const top = Math.min(...indents);
  const items = [];
  let cur = null;
  lines.forEach((l, i) => {
    const m = marks[i];
    if (m && m[1].length === top) {
      cur = { numbered: /\d/.test(m[2]), text: squash(m[3]), sub: [] };
      items.push(cur);
      return;
    }
    if (!l.trim()) return;
    if (cur && (/^\s/.test(l) || m)) cur.sub.push(squash(l.replace(ITEM_RE, "$3")));
    else cur = null;
  });
  return items;
}

/** The non-empty paragraphs of a section, each squashed to one line. */
function paragraphs(lines) {
  const out = [];
  let cur = [];
  for (const l of [...lines, ""]) {
    if (l.trim()) cur.push(l);
    else if (cur.length) {
      out.push(squash(cur.join(" ")));
      cur = [];
    }
  }
  return out;
}

const HASH_RE = /`([0-9a-fA-F]{7,12})`/g;
const commitsIn = (text) => [...String(text || "").matchAll(HASH_RE)].map((m) => m[1].toLowerCase());

// The extensions a bare file name (no folder) is known by, so code quoted in
// backticks (`JSON.parse`, `rows.length`) is not taken for a file. `env` is
// left out so `process.env` stays code; `.env` files match ENV_FILE_RE.
const ENV_FILE_RE = /^\.env(?:\.[\w-]+)*$/;
const FILE_EXT_RE = /\.(?:m?[jt]sx?|c[jt]s|jsonc?|mdx?|css|s[ac]ss|less|html?|ya?ml|toml|ini|cfg|conf|lock|txt|csv|tsv|xml|svg|png|jpe?g|gif|ico|py|rb|go|rs|java|kts?|swift|cs|c|h|hpp|cc|cpp|php|lua|dart|exs?|erl|scala|sh|bash|zsh|ps1|psm1|bat|cmd|sql|vue|svelte|astro|gradle)$/i;

/**
 * A backticked span as a file path, or null: no spaces, no URL, no route or
 * package name (a leading `/` or `@`), no placeholder (`<`, `>`, `"`), and
 * a `/`, a known file extension or a `.env` name. A trailing `:line` (or `#L12`) and
 * a leading `./` are dropped.
 */
export function asPath(span) {
  let s = String(span || "").trim();
  if (!s || /[\s<>"]/.test(s) || s.includes("://") || /^[/@]/.test(s)) return null;
  s = s.replace(/#L\d+(?:-L?\d+)?$/, "").replace(/:\d+(?:[-:]\d+)*$/, "").replace(/^\.\//, "");
  if (!s) return null;
  return s.includes("/") || FILE_EXT_RE.test(s) || ENV_FILE_RE.test(s) ? s : null;
}

/** Every backticked path in a text, in first-seen order, duplicates dropped. */
export function pathsIn(text) {
  const seen = new Set();
  const out = [];
  const lines = Array.isArray(text) ? text : prose(text);
  for (const l of lines) {
    for (const m of String(l).matchAll(/`([^`\n]+)`/g)) {
      const p = asPath(m[1]);
      if (p && !seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
  }
  return out;
}

/**
 * The traced steps of How it works: its top-level numbered items; else the
 * numbered lines at the shallowest indent any appear (a flow numbered under a
 * "The flow:" bullet); else, with nothing numbered, its top-level bullets.
 */
function stepsOf(lines) {
  const top = listItems(lines);
  if (top.some((i) => i.numbered)) return top.filter((i) => i.numbered).map((i) => i.text);
  const numbered = lines.map((l) => /^(\s*)\d+[.)]\s+(.*\S)\s*$/.exec(l)).filter(Boolean);
  if (numbered.length) {
    const indent = Math.min(...numbered.map((m) => m[1].length));
    return numbered.filter((m) => m[1].length === indent).map((m) => squash(m[2]));
  }
  return top.map((i) => i.text);
}

/**
 * An X-ray Explain answer (Step 2a's format) as the picture's model (Task 4.1).
 * `howItWorks` is one step per numbered line (bulleted lines when the section
 * has none, stepsOf), `why` one entry per item (or paragraph) with its short
 * commit hashes, `files` every backticked path in the answer.
 */
export function readAnswer(text) {
  const lines = prose(text);
  const sections = sectionsOf(text);
  const src = lines.map((l) => /^\s*(?:\*\*)?Sources:?(?:\*\*)?:?\s*(.*\S)?\s*$/i.exec(l)).find(Boolean);


  const whyLines = sectionLines(sections, /why it is/i);
  const whyItems = listItems(whyLines);
  const why = (whyItems.length ? whyItems.map((i) => squash([i.text, ...i.sub].join(" "))) : paragraphs(whyLines)).map((t) => ({ text: t, commits: [...new Set(commitsIn(t))] }));

  const trapLines = sectionLines(sections, /worth knowing/i);
  const traps = listItems(trapLines);

  return {
    sources: src ? squash(src[1]) : "",
    paragraph: squash(sectionLines(sections, /in one paragraph/i).join(" ")),
    howItWorks: stepsOf(sectionLines(sections, /how it works/i)),
    why,
    worthKnowing: traps.length ? traps.map((i) => i.text) : paragraphs(trapLines),
    files: pathsIn(lines),
  };
}

/**
 * The ranked list of Step 2b: [{ rank, name, files, why, today }], worst
 * first. A spot is a numbered line followed by its `Files:` line; the
 * `[kind]` tag after its name is dropped, and rank is its place in the list.
 */
export function readSpots(text) {
  const spots = [];
  let cur = null;
  for (const l of prose(text)) {
    const head = /^\s{0,3}\d+[.)]\s+(.*\S)\s*$/.exec(l);
    if (head) {
      const name = squash(head[1].replace(/\s*\[[^\]]*\]\s*$/, "").replace(/\*\*/g, ""));
      cur = { name, files: null, why: "", today: "" };
      spots.push(cur);
      continue;
    }
    if (!cur) continue;
    const field = /^\s*(?:[-*]\s+)?(?:\*\*)?(Files|Why it hurts|Today)(?:\*\*)?:(?:\*\*)?\s*(.*?)\s*$/i.exec(l);
    if (!field) continue;
    const key = field[1].toLowerCase();
    if (key === "files") {
      cur.files = field[2]
        .split(/,|\s+and\s+/)
        .map((f) => f.replace(/`/g, "").trim())
        .filter(Boolean)
        // A note after the name ("c.ts (12 commits)") is not part of the path.
        .map((f) => {
          const words = f.split(/\s+/);
          return words.map(asPath).find(Boolean) || words[0];
        });
    } else if (key === "today") cur.today = squash(field[2]);
    else cur.why = squash(field[2]);
  }
  return spots.filter((s) => s.files).map((s, i) => ({ rank: i + 1, name: s.name, files: s.files, why: s.why, today: s.today }));
}

/* ------------------------------------------------------------------- read */

function samePath(a, b) {
  try {
    const ra = fs.realpathSync.native(a);
    const rb = fs.realpathSync.native(b);
    return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
  } catch {
    return false;
  }
}

/**
 * The answer's text, or null when there is none to read. One --source at
 * most. A picture kept on this machine (no spec folder) must be drawn from
 * the answer file beside it, xray-<area>.answer.md, so `move --area` carries
 * both (Task 4.9); anything else is exit 3 naming that path.
 */
function answerText(sources, ctx = {}) {
  if (sources.length > 1) fail(EXIT.USAGE, "too-many-sources", "An X-ray picture is drawn from one --source, the answer it shows.", "Pass only --source <the answer file>.");
  if (!ctx.specDir && ctx.dir && ctx.file) {
    const expected = path.join(ctx.dir, ctx.file.replace(/\.html$/, ".answer.md"));
    if (!(sources.length === 1 && samePath(sources[0], expected))) {
      fail(EXIT.NOT_FOUND, "not-found", `An X-ray picture kept on this machine needs its answer beside it: ${expected}`, `Write the answer exactly as shown to ${expected}, then pass that file as --source.`);
    }
  }
  if (!sources.length) return null;
  try {
    return fs.readFileSync(sources[0], "utf8");
  } catch {
    return null;
  }
}

/* ----------------------------------------------------------------- fields */

const notAllowed = (value, p, add) => add(p, "is not part of an X-ray picture");
const summaryBanner = (b, p, add) => {
  if (isObj(b) && b.kind !== "summary") add(`${p}.kind`, "must be summary in an X-ray picture");
};
const NOT_ALLOWED = { gauges: notAllowed, progress: notAllowed, rail: notAllowed, sections: notAllowed };
const EXPLAIN_SRC_RE = /^(file:|step-\d+$)/;

const EXPLAIN_FIELDS = {
  required: ["banner"],
  // Card fields this picture adds to the envelope's.
  cardFields: ["outside"],
  allowed: {
    ...sourceRules((src) => EXPLAIN_SRC_RE.test(src), "must be file:<path> or step-N in an X-ray Explain picture"),
    banner: summaryBanner,
    cards: (list, p, add) => {
      if (!Array.isArray(list)) return;
      list.forEach((card, i) => {
        if (!isObj(card)) return;
        const at = `${p}[${i}]`;
        if (typeof card.src === "string" && !FILE_SRC_RE.test(card.src)) add(`${at}.src`, "must be file:<path> in an X-ray Explain picture (one box per file or module)");
        if (typeof card.state === "string" && card.state !== "info") add(`${at}.state`, "must be info in an X-ray Explain picture");
        if (card.outside !== undefined && typeof card.outside !== "boolean") add(`${at}.outside`, "must be true or false");
      });
    },
    links: (list, p, add) => {
      if (!Array.isArray(list)) return;
      list.forEach((l, i) => {
        if (isObj(l) && l.kind !== "calls") add(`${p}[${i}].kind`, "must be calls in an X-ray Explain picture");
      });
    },
    warnings: (list, p, add) => {
      if (!Array.isArray(list)) return;
      list.forEach((w, i) => {
        if (isObj(w) && w.on === undefined) add(`${p}[${i}].on`, "is required: put each trap on the box it is about");
      });
    },
    ...NOT_ALLOWED,
  },
};

const SPOTS_FIELDS = {
  required: [],
  allowed: {
    ...sourceRules((src) => FILE_SRC_RE.test(src) || SPOT_SRC_RE.test(src), "must be file:<path> or spot-N in a rough-spots picture"),
    banner: summaryBanner,
    cards: (list, p, add) => {
      if (!Array.isArray(list)) return;
      list.forEach((card, i) => {
        if (!isObj(card) || typeof card.src !== "string") return;
        const at = `${p}[${i}]`;
        if (!FILE_SRC_RE.test(card.src) && !SPOT_SRC_RE.test(card.src)) return add(`${at}.src`, "must be file:<path> (a file) or spot-N (a ranked spot) in a rough-spots picture");
        if (FILE_SRC_RE.test(card.src) && typeof card.state === "string") {
          if (card.state !== "info" && card.state !== "warn") add(`${at}.state`, "must be info, or warn for an untested hot file");
          else if (card.state === "warn" && ![card.title, card.gist, card.badge].some((t) => typeof t === "string" && /\bno tests\b/i.test(t))) add(`${at}.gist`, 'must say "No tests" on an untested hot file (state warn)');
        }
      });
    },
    links: (list, p, add, data) => {
      if (!Array.isArray(list)) return;
      const srcOf = new Map((Array.isArray(data && data.cards) ? data.cards : []).filter(isObj).map((c) => [c.id, c.src]));
      list.forEach((l, i) => {
        if (!isObj(l)) return;
        const at = `${p}[${i}]`;
        if (l.kind !== "changes-with") add(`${at}.kind`, "must be changes-with in a rough-spots picture");
        for (const end of ["from", "to"]) {
          const src = srcOf.get(l[end]);
          if (typeof src === "string" && !FILE_SRC_RE.test(src)) add(`${at}.${end}`, "must name a file card (src file:<path>)");
        }
      });
    },
    ...NOT_ALLOWED,
  },
};

/* ----------------------------------------------------------------- blocks */

/** Longest path into each card along the given links (no loops: checkData refuses them). */
export function depthsOf(cards, links) {
  const incoming = new Map(cards.map((c) => [c.id, []]));
  for (const l of links) if (incoming.has(l.from) && incoming.has(l.to)) incoming.get(l.to).push(l.from);
  const memo = new Map();
  const walking = new Set();
  const depth = (id) => {
    if (memo.has(id)) return memo.get(id);
    if (walking.has(id)) return 0;
    walking.add(id);
    let d = 0;
    for (const from of incoming.get(id)) d = Math.max(d, depth(from) + 1);
    walking.delete(id);
    memo.set(id, d);
    return d;
  };
  return new Map(cards.map((c) => [c.id, depth(c.id)]));
}

/** A flow block drawn as a picture's own block: no nested ov-block, its own heading and SVG title. */
const ownFlow = (html, heading, svgTitle) =>
  html.replace('<section class="ov-block ov-flowbox">', '<section class="ov-flowbox">').replace("<h2>How it connects</h2>", `<h2>${esc(heading)}</h2>`).replace("<title>How the cards connect</title>", `<title>${esc(svgTitle)}</title>`);

/**
 * The module map: callers at the left edge, the area's files by call depth
 * inside a dashed frame, callees at the right edge; numbered steps ride on
 * their arrows.
 */
function explainFlow(data) {
  const cards = data.cards || [];
  if (!cards.length) return "";
  const links = data.links || [];
  const inside = cards.filter((c) => !c.outside);
  const insideIds = new Set(inside.map((c) => c.id));
  const depth = depthsOf(inside, links.filter((l) => insideIds.has(l.from) && insideIds.has(l.to)));
  const innerMax = inside.length ? Math.max(...inside.map((c) => depth.get(c.id))) : 0;
  const column = (c) => {
    if (!c.outside) return 1 + depth.get(c.id);
    // A caller calls into the area and is called by none of it; anything else stands right.
    const callsIn = links.some((l) => l.from === c.id && insideIds.has(l.to));
    const calledFrom = links.some((l) => l.to === c.id && insideIds.has(l.from));
    return callsIn && !calledFrom ? 0 : innerMax + 2;
  };
  const placed = cards.map((c) => ({ ...c, column: column(c) }));
  const warned = new Set((data.warnings || []).filter((w) => w.on).map((w) => w.on));
  const html = flowBlock(placed, links, undefined, warned);
  if (!html) return "";

  let frame = "";
  if (inside.length && inside.length < cards.length) {
    const lay = layoutFlow({ cards: placed, links });
    const boxes = inside.map((c) => lay.boxes[c.id]);
    const x0 = Math.min(...boxes.map((b) => b.x)) - 10;
    const y0 = Math.min(...boxes.map((b) => b.y)) - 34;
    const x1 = Math.max(...boxes.map((b) => b.x + b.w)) + 10;
    const y1 = Math.max(...boxes.map((b) => b.y + b.h)) + 10;
    frame = `<div class="ov-area" aria-hidden="true" style="position:absolute;left:${rem(x0)};top:${rem(y0)};width:${rem(x1 - x0)};height:${rem(y1 - y0)};border:2px dashed var(--rule-2);border-radius:14px;pointer-events:none"><span style="position:absolute;top:0.375rem;left:0.75rem;font-size:0.6875rem;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:var(--ink-3)">Inside the area</span></div>`;
  }
  return ownFlow(html, "Module map", "How the files call each other").replace(/(<div class="ov-canvas"[^>]*>)/, `$1${frame}`);
}

/** FR-16's page order: the In one paragraph banner, the map, the traps. */
function explainBlocks(data) {
  const flow = explainFlow(data);
  return [
    { tab: "answer", block: "banner" },
    flow ? { tab: "how", block: { kind: "flow", html: flow } } : null,
    { tab: "answer", block: "warnings" },
  ].filter(Boolean);
}

/** The files that change together, each spot's files in its own column, outlined and numbered. */
function spotsFlow(data) {
  const files = (data.cards || []).filter((c) => FILE_SRC_RE.test(c.src));
  if (!files.length) return "";
  const ids = new Set(files.map((c) => c.id));
  const links = (data.links || []).filter((l) => ids.has(l.from) && ids.has(l.to));
  const ranks = files.map((c) => c.rank).filter(Number.isInteger);
  const last = ranks.length ? Math.max(...ranks) : 0;
  const placed = files.map((c) => ({ ...c, column: Number.isInteger(c.column) ? c.column : Number.isInteger(c.rank) ? c.rank - 1 : last }));
  const warned = new Set((data.warnings || []).filter((w) => w.on).map((w) => w.on));
  const html = flowBlock(placed, links, undefined, warned);
  return html ? ownFlow(html, "Files that change together", "Which files change together") : "";
}

/** FR-17's page order: the banner, the files beside the warnings, then one card per spot. */
function spotsBlocks(data) {
  const banner = bannerBlock({ kind: "summary", text: "Rough spots, worst first", detail: data.banner ? data.banner.text : undefined }).replace('class="ov-block ov-banner', 'class="ov-banner');
  const out = [{ tab: "overview", block: { kind: "banner", html: banner } }];
  const flow = spotsFlow(data);
  const row = [flow ? { kind: "flow", html: flow } : null, data.warnings && data.warnings.length ? "warnings" : null].filter(Boolean);
  if (row.length) out.push({ tab: "overview", block: { row } });
  const warned = new Set((data.warnings || []).filter((w) => w.on).map((w) => w.on));
  const spots = (data.cards || []).filter((c) => SPOT_SRC_RE.test(c.src));
  if (spots.length) out.push({ tab: "spots", block: { kind: "spots", html: `<h2>The spots, worst first</h2><div class="ov-grid">${spots.map((c) => cardHtml(c, { warned: warned.has(c.id) })).join("")}</div>` } });
  return out;
}

/* ----------------------------------------------------------------- counts */

const tagCount = (outside, kind, src) => outside.filter((t) => t.kind === kind && t.src === src).length;
const namesHash = (badge, hash) => new RegExp(`(^|[^0-9a-f])${hash}([^0-9a-f]|$)`, "i").test(String(badge || ""));
const spotWord = (badge, n) => new RegExp(`\\bSpot\\s+${n}\\b`, "i").test(String(badge || ""));

/** The Explain picture against its answer (Task 4.3). */
function explainCounts(tags, data, model) {
  if (!model) return [NO_ANSWER];
  const gaps = [];
  const outside = tags.filter((t) => !t.free);

  // Boxes: one per file the answer cites, none for anything else.
  const boxes = new Map();
  for (const t of outside.filter((t) => t.kind === "card")) boxes.set(t.src, (boxes.get(t.src) || 0) + 1);
  for (const f of model.files) {
    const n = boxes.get(`file:${f}`) || 0;
    if (n === 0) gaps.push(`${f}, cited in the answer, has no box`);
    else if (n > 1) gaps.push(`${f} has ${n} boxes`);
  }
  const cited = new Set(model.files.map((f) => `file:${f}`));
  for (const src of boxes.keys()) if (FILE_SRC_RE.test(src) && !cited.has(src)) gaps.push(`The box ${src.slice(5)} is a file the answer does not cite`);

  // Steps: the traced use numbered 1 to N, N the steps under How it works.
  const drawn = new Set(outside.filter((t) => t.kind === "link").map((t) => t.src));
  const steps = (data.links || [])
    .filter((l) => Number.isInteger(l.step) && drawn.has(`${l.from}>${l.to}`))
    .map((l) => l.step)
    .sort((a, b) => a - b);
  const n = model.howItWorks.length;
  if (steps.length !== n || steps.some((s, i) => s !== i + 1)) {
    const got = steps.length ? `numbered ${steps.join(", ")}` : "not numbered";
    gaps.push(`The traced steps are ${got}; How it works has ${word(n, "step", "steps")}${n ? ` (1 to ${n})` : ""}`);
  }

  // Traps: one callout per Worth knowing line.
  const traps = outside.filter((t) => t.kind === "warning").length;
  if (traps !== model.worthKnowing.length) gaps.push(`The page has ${word(traps, "trap callout", "trap callouts")}, Worth knowing has ${word(model.worthKnowing.length, "line", "lines")}`);

  // Commits: every hash under Why it is this way is a tag on some box.
  const onPage = (data.cards || []).filter((c) => boxes.has(c.src));
  const hashes = [...new Set(model.why.flatMap((w) => w.commits))];
  for (const h of hashes) if (!onPage.some((c) => namesHash(c.badge, h))) gaps.push(`Commit ${h}, named under Why it is this way, is a tag on no box`);
  return gaps.map(cut);
}

/** The rough-spots picture against its ranked list (Task 4.5). */
function spotsCounts(tags, data, model) {
  if (!model) return [NO_ANSWER];
  const gaps = [];
  const outside = tags.filter((t) => !t.free);
  const { spots } = model;
  if (!spots.length) gaps.push("The answer has no ranked list of spots to check against");

  for (const s of spots) {
    const src = `spot-${s.rank}`;
    const n = tagCount(outside, "card", src);
    if (n === 0) gaps.push(`Spot ${s.rank} (${s.name}) has no card`);
    else if (n > 1) gaps.push(`Spot ${s.rank} (${s.name}) has ${n} cards`);
    else {
      const card = (data.cards || []).find((c) => c.src === src);
      if (card && squash(card.title) !== s.name) gaps.push(`Spot ${s.rank}'s card is titled "${card.title}", the list names it "${s.name}"`);
    }
  }
  const ranked = new Set(spots.map((s) => `spot-${s.rank}`));
  const extra = new Set(outside.filter((t) => t.kind === "card" && SPOT_SRC_RE.test(t.src) && !ranked.has(t.src)).map((t) => t.src));
  for (const src of extra) gaps.push(`The card ${src} matches no ranked spot`);

  for (const s of spots) {
    for (const f of s.files) {
      const boxes = (data.cards || []).filter((c) => c.src === `file:${f}` && tagCount(outside, "card", c.src) > 0);
      if (!boxes.length) gaps.push(`${f}, in spot ${s.rank}, has no box`);
      else if (!boxes.some((c) => spotWord(c.badge, s.rank))) gaps.push(`The box for ${f} does not carry spot ${s.rank}'s badge ("Spot ${s.rank}")`);
    }
  }
  return gaps.map(cut);
}

/* --------------------------------------------------------------- pictures */

const pathKey = (p) => String(p || "").replace(/\\/g, "/").replace(/^\.\//, "");

/** A file the answer names, or one of the steps its How it works lists; no answer, nothing to check against. */
function explainKnows(src, model) {
  if (!model) return true;
  if (FILE_SRC_RE.test(src)) return model.files.some((f) => pathKey(f) === pathKey(src.slice(5)));
  const m = /^step-(\d+)$/.exec(src);
  return !!m && Number(m[1]) >= 1 && Number(m[1]) <= model.howItWorks.length;
}

/** A ranked spot, or a file named in one of the spots. */
function spotsKnows(src, model) {
  if (!model) return true;
  if (FILE_SRC_RE.test(src)) return model.spots.some((s) => s.files.some((f) => pathKey(f) === pathKey(src.slice(5))));
  const m = SPOT_SRC_RE.exec(src);
  return !!m && model.spots.some((s) => s.rank === Number(m[1]));
}

const XRAY_EXPLAIN = {
  fields: EXPLAIN_FIELDS,
  knows: explainKnows,
  sourceName: "the answer",
  tabs: [
    { id: "answer", label: "Answer" },
    { id: "how", label: "How it works" },
    { id: "files", label: "Files" },
    GLOSSARY_TAB,
  ],
  read: (sources, root, ctx) => {
    const text = answerText(sources, ctx);
    return text === null ? null : readAnswer(text);
  },
  blocks: (data) => explainBlocks(data),
  counts: explainCounts,
  fileName: (args = {}) => fileFor("xray-explain", args.area),
};

const XRAY_SPOTS = {
  fields: SPOTS_FIELDS,
  knows: spotsKnows,
  sourceName: "the rough-spots list",
  tabs: [
    { id: "overview", label: "Overview" },
    { id: "spots", label: "Rough spots" },
    GLOSSARY_TAB,
  ],
  read: (sources, root, ctx) => {
    const text = answerText(sources, ctx);
    return text === null ? null : { spots: readSpots(text) };
  },
  blocks: (data) => spotsBlocks(data),
  counts: spotsCounts,
  fileName: (args = {}) => fileFor("xray-spots", args.area),
};

export const PICTURES = { "xray-explain": XRAY_EXPLAIN, "xray-spots": XRAY_SPOTS };
