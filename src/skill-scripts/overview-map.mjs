// overview-map.mjs: the Pathfinder map picture. Read from the map's own
// parsers (map-read.mjs, shared with pathfinder.mjs), so the check counts
// exactly what Pathfinder reads: one card per question, one arrow per
// Blocked by: entry, the out of scope rail, and the four confidence gauges
// against the 18 the Clearing Gate needs.

import fs from "node:fs";
import path from "node:path";
import { EXIT, fail } from "./common.mjs";
import { esc, flowBlock, GLOSSARY_TAB } from "./overview-page.mjs";
import { layoutFlow, CARD_W } from "./overview-layout.mjs";
import { fileFor } from "./overview-place.mjs";
import { sourceRules } from "./overview-check.mjs";
import { isInside } from "./ui-prototype-drafts.mjs";
import { DIMENSIONS, parseMap, loadQuestions } from "./map-read.mjs";

// The Clearing Gate: each dimension needs 18 of 25 (pathfinder/map.md).
const GAUGE_OF = 25;
const GAUGE_BAR = 18;
const CARD_STATES = ["decided", "open", "blocked", "in-progress"];
const LANES = ["decided", "open", "waited-on"];
const LANE_TITLES = { decided: "Decided", open: "Still open", "waited-on": "Waited on" };
const NEXT_TIER = "Waits on another decision";
const WHO = ["You", "Research"];
const MAP_SRC_RE = /^q:\d{2}$/;

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const squash = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
// The out of scope bullets as Pathfinder's brief reads them (brief-data in
// pathfinder.mjs): "[Name](./questions/01-x.md): why" -> "Name: why", a link
// text may hold one level of brackets ("Retention [legal] hold"), and a
// placeholder ("None yet.", no separator after it) is not an item.
const unlink = (s) => String(s).replace(/\[((?:[^[\]]|\[[^\]]*\])+)\]\([^)]*\)/g, "$1");
const isPlaceholder = (s) => /^(none|nothing)\b[^\u2014:]*\.?$/i.test(String(s).trim());

/* ------------------------------------------------------------- fields */

const notAllowed = (value, p, add) => add(p, "is not part of a map picture");

const FIELDS = {
  required: ["banner", "gauges", "rail"],
  allowed: {
    banner: (b, p, add) => {
      if (isObj(b) && b.kind !== "destination") add(`${p}.kind`, "must be destination for a map picture");
    },
    gauges: (list, p, add) => {
      if (!Array.isArray(list)) return;
      if (list.length !== DIMENSIONS.length) add(p, `must hold exactly ${DIMENSIONS.length} gauges, one per confidence dimension`);
      const words = DIMENSIONS.map((d) => d.word);
      const seen = new Set();
      list.forEach((g, i) => {
        if (!isObj(g)) return;
        if (typeof g.label === "string") {
          if (!words.includes(g.label)) add(`${p}[${i}].label`, `must be one of ${words.join(", ")}`);
          else if (seen.has(g.label)) add(`${p}[${i}].label`, `duplicates the ${g.label} gauge`);
          seen.add(g.label);
        }
        if (g.of !== GAUGE_OF) add(`${p}[${i}].of`, `must be ${GAUGE_OF}`);
        if (g.bar !== GAUGE_BAR) add(`${p}[${i}].bar`, `must be ${GAUGE_BAR}, the Clearing Gate's bar`);
      });
    },
    cards: (list, p, add, data) => {
      if (!Array.isArray(list)) return;
      const links = Array.isArray(data && data.links) ? data.links : [];
      const blocked = new Set(links.filter(isObj).map((l) => l.to));
      list.forEach((card, i) => {
        if (!isObj(card)) return;
        const at = `${p}[${i}]`;
        if (typeof card.src === "string" && !MAP_SRC_RE.test(card.src)) add(`${at}.src`, "must be a question id such as q:08");
        if (typeof card.state === "string" && !CARD_STATES.includes(card.state)) add(`${at}.state`, `must be one of ${CARD_STATES.join(", ")} on a map`);
        const hasBlocker = blocked.has(card.id);
        if (card.lane !== undefined && !LANES.includes(card.lane)) add(`${at}.lane`, `must be one of ${LANES.join(", ")}`);
        else if (card.lane !== undefined && hasBlocker) add(`${at}.lane`, "is only for a card that waits on nothing (this one has an arrow into it)");
        else if (card.lane === undefined && !hasBlocker) add(`${at}.lane`, `is required for a card that waits on nothing (one of ${LANES.join(", ")})`);
        if (card.who !== undefined) {
          if (!WHO.includes(card.who)) add(`${at}.who`, `must be ${WHO.join(" or ")}`);
          else if (card.state !== "decided") add(`${at}.who`, "is only for a decided question");
        }
        if (isObj(card.fold) && card.fold.title !== "Rejected") add(`${at}.fold.title`, "must be Rejected (the options turned down)");
      });
    },
    links: (list, p, add) => {
      if (!Array.isArray(list)) return;
      list.forEach((l, i) => {
        if (isObj(l) && l.kind !== undefined && l.kind !== "unblocks") add(`${p}[${i}].kind`, "must be unblocks on a map");
      });
    },
    progress: notAllowed,
    sections: notAllowed,
    ...sourceRules((src) => MAP_SRC_RE.test(src), "must be a question id such as q:08"),
  },
};

/* --------------------------------------------------------------- read */

/**
 * The map and its questions: { map, questions }, or { map: null } when the
 * map cannot be read (counts() turns that into a gap). The one --source must
 * be this spec's pathfinder/map.md; anything else is refused before a page is
 * written. `ctx.specDir` is the spec folder's real path.
 */
function read(sources, root, ctx = {}) {
  if (sources.length > 1) fail(EXIT.USAGE, "too-many-sources", "A map picture is drawn from one --source, the spec's pathfinder/map.md.", "Pass only --source specs/<name>/pathfinder/map.md.");
  if (!sources.length) return { map: null, questions: [] };
  const [src] = sources;
  const pf = ctx.specDir ? path.join(ctx.specDir, "pathfinder") : null;
  let real = null;
  try {
    real = fs.realpathSync.native(src);
  } catch {}
  let realPf = null;
  try {
    realPf = pf && fs.realpathSync.native(pf);
  } catch {}
  if (!real || !realPf || !isInside(realPf, real) || real.toLowerCase() === realPf.toLowerCase()) {
    fail(EXIT.REFUSED, "refused", "The map must come from this spec's pathfinder folder", "Pass --source specs/<name>/pathfinder/map.md for the same --spec.");
  }
  if (path.relative(realPf, real).split(path.sep).join("/").toLowerCase() !== "map.md") {
    fail(EXIT.REFUSED, "refused", "The map source must be this spec's pathfinder/map.md", "Pass --source specs/<name>/pathfinder/map.md for the same --spec.");
  }
  let text = null;
  try {
    text = fs.readFileSync(real, "utf8");
  } catch {}
  if (text === null) return { map: null, questions: [] };
  let map = null;
  let questions = [];
  try {
    map = parseMap(text);
    questions = loadQuestions({ qDir: path.join(path.dirname(real), "questions") });
  } catch {
    return { map: null, questions: [] };
  }
  return { map, questions };
}

/* ------------------------------------------------------------- blocks */

const word = (n, one, many = one) => `${n} ${n === 1 ? one : many}`;

function countsHtml(data) {
  const cards = data.cards || [];
  const n = (...states) => cards.filter((c) => states.includes(c.state)).length;
  const line = [`${n("decided")} decided`, `${n("open", "in-progress")} still open`, `${n("blocked")} blocked`, `${(data.rail || []).length} out of scope`].join(" · ");
  return `<p class="ov-panel" style="margin:0;font-weight:600">${esc(line)}</p>`;
}

const titleStyle = (left, width) =>
  `position:absolute;top:0.5rem;left:${+(left / 16).toFixed(4)}rem;width:${+(width / 16).toFixed(4)}rem;padding-bottom:0.25rem;border-bottom:2px solid var(--rule-2);font-size:0.71875rem;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:var(--ink-3)`;

/**
 * The flow with the first tier split into the Decided, Still open and Waited
 * on sub-columns, a title above each, and "Waits on another decision" above
 * the later tiers. Drawn as the map's own block so the titles sit inside the
 * canvas, above the cards.
 */
function mapFlow(data) {
  const cards = data.cards || [];
  const links = data.links || [];
  const warned = new Set((data.warnings || []).filter((w) => w.on).map((w) => w.on));
  const html = flowBlock(cards, links, LANES, warned);
  if (!html) return "";
  const lay = layoutFlow({ cards, links, lanes: LANES });
  const blocked = new Set(links.map((l) => l.to));
  const titles = [];
  const laneX = new Map();
  let firstTier = null;
  for (const c of cards) {
    const b = lay.boxes[c.id];
    if (!blocked.has(c.id) && LANES.includes(c.lane)) {
      if (!laneX.has(c.lane)) laneX.set(c.lane, b.x);
    } else if (blocked.has(c.id)) {
      firstTier = firstTier === null ? b.x : Math.min(firstTier, b.x);
    }
  }
  for (const lane of LANES) if (laneX.has(lane)) titles.push(`<div style="${titleStyle(laneX.get(lane), CARD_W)}">${esc(LANE_TITLES[lane])}</div>`);
  if (firstTier !== null) titles.push(`<div style="${titleStyle(firstTier, Math.max(CARD_W, lay.width - firstTier))}">${esc(NEXT_TIER)}</div>`);
  return html.replace('<section class="ov-block ov-flowbox">', '<section class="ov-flowbox">').replace(/(<div class="ov-canvas"[^>]*>)/, `$1${titles.join("")}`);
}

/** The page order of FR-12: destination, counts, gauges beside warnings, the flow beside the rail. */
function blocks(data) {
  const out = [
    { tab: "overview", block: "banner" },
    { tab: "overview", block: { kind: "counts", html: countsHtml(data) } },
    { tab: "overview", block: { row: ["gauges", "warnings"] } },
  ];
  const flow = mapFlow(data);
  out.push({ tab: "decided", block: { row: [flow ? { kind: "flow", html: flow } : null, "rail"].filter(Boolean) } });
  return out;
}

/** Decisions made of all the questions on the map. */
function ring(data) {
  const cards = data.cards || [];
  return cards.length ? { done: cards.filter((c) => c.state === "decided").length, of: cards.length, label: "Decisions made" } : null;
}

/* ------------------------------------------------------------- counts */

/** The state a question's card must show: resolved, claimed, blocked or open. */
function stateFor(q, byNN) {
  if (q.state === "resolved") return "decided";
  if (q.state === "claimed") return "in-progress";
  const waiting = q.blockedBy.some((b) => !byNN.get(b) || byNN.get(b).state !== "resolved");
  return waiting ? "blocked" : "open";
}

/** Gaps between the page, its data and the map, one plain sentence each. */
function counts(tags, data, model) {
  if (!model || !model.map) return ["The map could not be read"];
  const gaps = [];
  const { map, questions } = model;
  const byNN = new Map(questions.map((q) => [q.nn, q]));
  const inFlow = questions.filter((q) => q.state !== "out-of-scope");
  const flowNN = new Set(inFlow.map((q) => q.nn));
  const outside = tags.filter((t) => !t.free);

  // Cards: one per question in the flow, none for anything else.
  const cardTags = new Map();
  for (const t of outside.filter((t) => t.kind === "card")) cardTags.set(t.src, (cardTags.get(t.src) || 0) + 1);
  for (const q of inFlow) {
    const n = cardTags.get(`q:${q.nn}`) || 0;
    if (n === 0) gaps.push(`Question ${q.nn} (${q.name}) has no card`);
    else if (n > 1) gaps.push(`Question ${q.nn} (${q.name}) has ${n} cards`);
  }
  for (const [src, n] of cardTags) {
    const nn = src.replace(/^q:/, "");
    if (flowNN.has(nn)) continue;
    if (byNN.has(nn)) gaps.push(`Question ${nn} is out of scope but has ${n === 1 ? "a card" : `${n} cards`}`);
    else gaps.push(`The card ${src} matches no question file`);
  }

  // Arrows: one per Blocked by: entry between two questions in the flow, and no others.
  const srcOf = new Map((data.cards || []).map((c) => [c.id, c.src]));
  const linkTags = new Map();
  for (const t of outside.filter((t) => t.kind === "link")) {
    const [a, b] = t.src.split(">");
    const key = `${srcOf.get(a) || a}>${srcOf.get(b) || b}`;
    linkTags.set(key, (linkTags.get(key) || 0) + 1);
  }
  const expected = new Set();
  for (const q of inFlow) {
    for (const b of q.blockedBy) {
      if (!flowNN.has(b)) continue;
      const key = `q:${b}>q:${q.nn}`;
      expected.add(key);
      const n = linkTags.get(key) || 0;
      const what = `${byNN.get(b).name} to ${q.name}`;
      if (n === 0) gaps.push(`The arrow from ${what} is missing`);
      else if (n > 1) gaps.push(`The arrow from ${what} is drawn ${n} times`);
    }
  }
  for (const key of linkTags.keys()) if (!expected.has(key)) gaps.push(`The arrow ${key} matches no Blocked by: line`);

  // The out of scope rail: one item per bullet, each its bullet's words.
  const railTags = outside.filter((t) => t.kind === "rail").length;
  const bullets = map.outOfScope.map((b) => squash(unlink(b))).filter((b) => !isPlaceholder(b));
  if (railTags !== bullets.length) gaps.push(`The out of scope rail has ${word(railTags, "item", "items")}, the map has ${word(bullets.length, "bullet", "bullets")}`);
  (data.rail || []).forEach((r, i) => {
    if (i < bullets.length && squash(r) !== bullets[i]) gaps.push(`Out of scope item ${i + 1} does not match the map's bullet ("${bullets[i]}")`);
  });

  // Gauges: four, each the map's own score.
  const gaugeTags = outside.filter((t) => t.kind === "gauge").length;
  if (gaugeTags !== DIMENSIONS.length) gaps.push(`The page has ${word(gaugeTags, "gauge", "gauges")}, not ${DIMENSIONS.length}`);
  for (const d of DIMENSIONS) {
    const score = map.scores ? map.scores[d.word] : null;
    const g = (data.gauges || []).find((x) => x.label === d.word);
    if (score === null || score === undefined) gaps.push(`No score for ${d.word} on the map`);
    else if (g && g.score !== score) gaps.push(`The ${d.word} gauge shows ${g.score}, the map says ${score}`);
  }

  // Each card against its question: state, name and gist, word for word.
  for (const c of data.cards || []) {
    const q = byNN.get(String(c.src).replace(/^q:/, ""));
    if (!q || q.state === "out-of-scope") continue;
    const want = stateFor(q, byNN);
    if (c.state !== want) gaps.push(`Card ${c.src} shows ${c.state}, the question is ${want}`);
    if (c.title !== q.name) gaps.push(`Card ${c.src} is titled "${c.title}", the question is "${q.name}"`);
    if (squash(c.gist) !== squash(q.gist)) gaps.push(q.gist ? `Card ${c.src}'s gist differs from the question's gist` : `Card ${c.src} has a gist the question does not have`);
  }
  return gaps.map((g) => (g.length > 200 ? `${g.slice(0, 197)}...` : g));
}

/** A `q:NN` that is one of the map's questions; a map that could not be read has nothing to check against. */
function knows(src, model) {
  if (!model || !model.map) return true;
  return model.questions.some((q) => `q:${q.nn}` === src);
}

const MAP = {
  fields: FIELDS,
  knows,
  sourceName: "the map",
  tabs: [
    { id: "overview", label: "Overview" },
    { id: "decided", label: "Decided" },
    { id: "open", label: "Still open" },
    GLOSSARY_TAB,
  ],
  ring,
  read,
  blocks,
  counts,
  fileName: (args = {}) => fileFor("map", args.area),
};

export const PICTURES = { map: MAP };
