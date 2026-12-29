// overview-check.mjs: counts a written Visual overview page against its data.
// scanTags() is a narrow scan for data-ov and data-ov-src on each tag (no
// HTML parser); checkPage() turns what is missing or extra into plain gaps.

import { freehandList } from "./overview-page.mjs";

// Read from the page but never counted against the data.
export const UNCOUNTED = new Set(["banner", "gap-banner", "stamp", "progress", "placeholder", "freehand", "ring", "diagram", "phase-bar"]);
const MAX_GAP = 200;
const FREEHAND_END = "<!--/ov-freehand-->";

const UNESCAPE = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };
const unescape = (v) => v.replace(/&(amp|lt|gt|quot|#39);/g, (m) => UNESCAPE[m]);

/**
 * Every tagged element in page order: [{ kind, src, free }]. `free` is the
 * number of the freehand slot the element sits in (from its freehand:<n>
 * tag, or its place among the slots when the tag names none), or false. A
 * slot runs from its freehand tag to the next end marker.
 */
export function scanTags(html) {
  const text = String(html || "");
  const tags = [];
  const tagRe = /<[a-zA-Z][-a-zA-Z0-9_:.]*\s[^>]*?\bdata-ov="([^"]*)"[^>]*>/g;
  let freeFrom = -1;
  let freeTo = -1;
  let slot = 0;
  let slots = 0;
  let m;
  while ((m = tagRe.exec(text))) {
    const kind = unescape(m[1]);
    const src = /\bdata-ov-src="([^"]*)"/.exec(m[0]);
    const srcText = src ? unescape(src[1]) : "";
    if (kind === "freehand" && m.index >= freeTo) {
      slots++;
      const n = /^freehand:(\d+)$/.exec(srcText);
      slot = n ? Number(n[1]) : slots;
      freeFrom = m.index;
      const end = text.indexOf(FREEHAND_END, m.index);
      freeTo = end === -1 ? text.length : end;
    }
    // By position only: a freehand-kind tag a drawing holds sits in its slot like any other.
    const inside = freeFrom !== -1 && m.index > freeFrom && m.index < freeTo;
    tags.push({ kind, src: srcText, free: inside ? slot : false });
  }
  return tags;
}

const cut = (s) => (s.length > MAX_GAP ? `${s.slice(0, MAX_GAP - 3)}...` : s);
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * The data rules a picture gives `diagrams`, `explain` and `glossary` in its
 * FIELDS.allowed: every `src` in them must pass `test(src)`, else a problem
 * (exit 4) says `wording`, the picture's own words for the kinds it takes.
 */
export function sourceRules(test, wording) {
  const bad = (src) => typeof src === "string" && !test(src);
  const each = (list, fn) => {
    if (Array.isArray(list)) list.forEach((x, i) => isObj(x) && fn(x, i));
  };
  return {
    diagrams: (list, p, add) => each(list, (d, i) => each(d.nodes, (n, j) => bad(n.src) && add(`${p}[${i}].nodes[${j}].src`, wording))),
    explain: (list, p, add) => each(list, (e, i) => bad(e.src) && add(`${p}[${i}].src`, wording)),
    glossary: (list, p, add) => each(list, (g, i) => bad(g.src) && add(`${p}[${i}].src`, wording)),
  };
}

/**
 * The gaps for a diagram node, explanation or glossary term that cites a
 * source the picture's files do not have: one per source, in the picture's own
 * words (entry.sourceName, such as "the plan"). A picture with no knows()
 * skips the walk.
 */
export function unknownSources(data, entry, model) {
  if (!entry || typeof entry.knows !== "function") return [];
  const who = entry.sourceName || "its sources";
  const gaps = [];
  const check = (src, what) => {
    if (typeof src === "string" && !entry.knows(src, model)) gaps.push(cut(`${what} cites ${src}, which ${who} does not have`));
  };
  for (const d of data.diagrams || []) for (const n of d.nodes || []) check(n.src, `Diagram ${d.id} node ${n.id}`);
  (data.explain || []).forEach((e, i) => check(e.src, `Explanation ${i + 1}`));
  (data.glossary || []).forEach((g) => check(g.src, `The glossary term ${g.term}`));
  return gaps;
}

/** True when `term` stands as a whole word (any case) somewhere in `texts`. */
function usesTerm(texts, term) {
  const t = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(^|[^\\p{L}\\p{N}])${t}($|[^\\p{L}\\p{N}])`, "iu");
  return texts.some((s) => re.test(s));
}

/**
 * The gaps between the page's tags and the data: a data card, link, warning,
 * rail item, gauge, diagram node or arrow, explain paragraph or glossary term
 * with no tag; a tag of those kinds with no data entry; a freehand tag the
 * drawer listed but did not draw in its own slot, or drew there but did not
 * list; and a glossary term the
 * rest of the page never uses. Plain sentences.
 */
export function checkPage(tags, data) {
  const gaps = [];
  const outside = tags.filter((t) => !t.free && !UNCOUNTED.has(t.kind));
  const inside = tags.filter((t) => t.free);
  const has = (list, kind, src) => list.some((t) => t.kind === kind && t.src === src);

  const expected = [];
  (data.cards || []).forEach((c) => expected.push({ kind: "card", src: c.src, what: `Card ${c.src}` }));
  (data.links || []).forEach((l) => expected.push({ kind: "link", src: `${l.from}>${l.to}`, what: `The link from ${l.from} to ${l.to}` }));
  (data.warnings || []).forEach((w, i) => expected.push({ kind: "warning", src: `warning:${i + 1}`, what: `Warning ${i + 1}` }));
  (data.rail || []).forEach((r, i) => expected.push({ kind: "rail", src: `rail:${i + 1}`, what: `Out of scope item ${i + 1}` }));
  (data.gauges || []).forEach((g, i) => expected.push({ kind: "gauge", src: `gauge:${i + 1}`, what: `Gauge ${i + 1} (${g.label})` }));
  for (const d of data.diagrams || []) {
    (d.nodes || []).forEach((n) => expected.push({ kind: "node", src: `${d.id}:${n.id}`, what: `Node ${n.id} of diagram ${d.id}` }));
    (d.arrows || []).forEach((a) => expected.push({ kind: "arrow", src: `${d.id}:${a.from}>${a.to}`, what: `The arrow from ${a.from} to ${a.to} in diagram ${d.id}` }));
  }
  (data.explain || []).forEach((e, i) => expected.push({ kind: "para", src: `explain:${i + 1}`, what: `Explanation ${i + 1}` }));
  (data.glossary || []).forEach((g, i) => expected.push({ kind: "term", src: `term:${i + 1}`, what: `The glossary term ${g.term}` }));

  // A multiset: two data entries with the same kind and src need two tags, so
  // one drawn card never stands in for a second card citing the same source.
  const left = new Map();
  for (const t of outside) {
    const key = `${t.kind}\u0000${t.src}`;
    left.set(key, (left.get(key) || 0) + 1);
  }
  for (const e of expected) {
    const key = `${e.kind}\u0000${e.src}`;
    const n = left.get(key) || 0;
    if (n > 0) left.set(key, n - 1);
    else gaps.push(cut(`${e.what} is in the data but not on the page`));
  }

  const known = new Set(["card", "link", "warning", "rail", "gauge", "node", "arrow", "para", "term"]);
  const seen = new Set();
  for (const t of outside) {
    if (!known.has(t.kind)) continue;
    const key = `${t.kind}\u0000${t.src}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!expected.some((e) => e.kind === t.kind && e.src === t.src)) gaps.push(cut(`The page shows a ${t.kind} ${t.src || "with no source"} that is not in the data`));
  }

  const drawings = freehandList(data);
  drawings.forEach((f, i) => {
    const own = inside.filter((t) => t.free === i + 1);
    const name = drawings.length === 1 ? "The freehand drawing" : `Freehand drawing ${i + 1}`;
    for (const t of f.tags || []) if (!has(own, t.kind, t.src)) gaps.push(cut(`${name} lists ${t.kind} ${t.src} but does not draw it`));
    const unlisted = new Set();
    for (const t of own) if (!has(f.tags || [], t.kind, t.src)) unlisted.add(`${t.kind} ${t.src || "with no source"}`);
    for (const u of unlisted) gaps.push(cut(`${name} draws ${u} but does not list it`));
  });

  // A glossary term earns its place only when the page uses it elsewhere.
  const texts = [];
  for (const c of data.cards || []) texts.push(c.title || "", c.gist || "");
  for (const d of data.diagrams || []) for (const n of d.nodes || []) texts.push(n.label || "", n.detail || "");
  for (const e of data.explain || []) texts.push(e.text || "");
  if (data.banner) texts.push(data.banner.text || "", data.banner.detail || "");
  for (const g of data.glossary || []) {
    if (typeof g.term === "string" && g.term && !usesTerm(texts, g.term)) gaps.push(cut(`The glossary term ${g.term} appears nowhere else on the page`));
  }
  return gaps;
}
