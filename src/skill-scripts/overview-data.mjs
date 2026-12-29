// overview-data.mjs: checks a Visual overview data file before anything is
// drawn. checkData() returns every problem as { path, message }, so the
// drawer can fix them all in one pass (exit 4 lists them).

import { STATES, sanitizeSvg, freehandList, GLOSSARY_TAB } from "./overview-page.mjs";
import { findLoop } from "./overview-layout.mjs";
import { PICTURES as MAP } from "./overview-map.mjs";
import { PICTURES as PLAN } from "./overview-plan.mjs";
import { PICTURES as XRAY } from "./overview-xray.mjs";
import { PICTURES as DIAGNOSE } from "./overview-diagnose.mjs";
import { PICTURES as BUILD } from "./overview-build.mjs";

export const PICTURES = Object.freeze({ ...MAP, ...PLAN, ...XRAY, ...DIAGNOSE, ...BUILD });
export const PICTURE_NAMES = Object.freeze(Object.keys(PICTURES));
// The page and the check read freehand through one helper; it lives in
// overview-page.mjs, which every picture module imports, so no import loop.
export { freehandList };

export const ID_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
export const SRC_RE = /^(q:\d{2}|FR-\d+|NFR-\d+|risk-\d+|sc-\d+|oq-\d+|phase-\d+|step-\d+|guess-\d+|spot-\d+|file:[^\s"<>]{1,200}|[a-z]+:[a-z0-9-]{1,40})$/;
const TAG_KIND_RE = /^[a-z][a-z-]{0,30}$/;
const MAX_TEXT = 2000;
const BANNER_KINDS = ["summary", "destination", "change", "report", "not-proven"];
const LINK_KINDS = ["unblocks", "calls", "changes-with", "fails-to", "blocked-by"];
const SECTION_STATES = ["filled", "not-reached"];
const DIAGRAM_SHAPES = ["flow", "layers", "timeline"];
const MAX_DIAGRAMS = 6;
const MAX_NODES = 30;
const MAX_EXPLAIN = 24;
const MAX_TERMS = 12;
const MAX_FREEHAND = 3;

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** A small checker that collects problems with their paths. */
function checker() {
  const problems = [];
  const add = (path, message) => problems.push({ path, message });
  const str = (v, path, { min = 0, max = MAX_TEXT, required = false } = {}) => {
    if (v === undefined) {
      if (required) add(path, "is required");
      return false;
    }
    if (typeof v !== "string") return add(path, "must be text"), false;
    if (v.length < min) return add(path, min === 1 ? "must not be empty" : `must be at least ${min} characters`), false;
    if (v.length > max) return add(path, `must be at most ${max} characters`), false;
    return true;
  };
  const int = (v, path, { min = -Infinity, max = Infinity, required = false } = {}) => {
    if (v === undefined) {
      if (required) add(path, "is required");
      return false;
    }
    if (!Number.isInteger(v) || v < min || v > max) return add(path, `must be a whole number${min > -Infinity ? ` from ${min}` : ""}${max < Infinity ? ` to ${max}` : ""}`), false;
    return true;
  };
  const numb = (v, path, { required = false } = {}) => {
    if (v === undefined) {
      if (required) add(path, "is required");
      return false;
    }
    if (typeof v !== "number" || !Number.isFinite(v)) return add(path, "must be a number"), false;
    return true;
  };
  const bool = (v, path) => {
    if (v !== undefined && typeof v !== "boolean") add(path, "must be true or false");
  };
  const oneOf = (v, path, list, { required = false } = {}) => {
    if (v === undefined) {
      if (required) add(path, "is required");
      return false;
    }
    if (!list.includes(v)) return add(path, `must be one of ${list.join(", ")}`), false;
    return true;
  };
  const match = (v, path, re, what, { required = false } = {}) => {
    if (!str(v, path, { required, min: 1 })) return false;
    if (!re.test(v)) return add(path, `is not ${what}`), false;
    return true;
  };
  const only = (obj, path, allowed) => {
    for (const k of Object.keys(obj)) if (!allowed.includes(k)) add(path ? `${path}.${k}` : k, "unknown field");
  };
  const list = (v, path, each) => {
    if (v === undefined) return;
    if (!Array.isArray(v)) return add(path, "must be a list");
    v.forEach((item, i) => each(item, `${path}[${i}]`, i));
  };
  const object = (v, path, each) => {
    if (v === undefined) return;
    if (!isObj(v)) return add(path, "must be an object");
    each(v);
  };
  return { problems, add, str, int, numb, bool, oneOf, match, only, list, object };
}

/** Every string anywhere in the data is plain text: no control characters but newline. */
function plainText(v, path, add) {
  if (typeof v === "string") {
    if (/^freehand(\[\d+\])?\.svg$/.test(path)) return;
    if (v.length > MAX_TEXT) add(path, `must be at most ${MAX_TEXT} characters`);
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u0009\u000b-\u001f\u007f]/.test(v)) add(path, "must be plain text (no control characters other than a newline)");
  } else if (Array.isArray(v)) v.forEach((x, i) => plainText(x, `${path}[${i}]`, add));
  else if (isObj(v)) for (const [k, x] of Object.entries(v)) plainText(x, path ? `${path}.${k}` : k, add);
}

const ENVELOPE = ["picture", "title", "note", "banner", "progress", "gauges", "cards", "links", "warnings", "rail", "sections", "freehand", "diagrams", "explain", "glossary"];
const CARD_FIELDS = ["id", "src", "state", "title", "gist", "who", "badge", "dashed", "lane", "column", "outlined", "rank", "fold"];

/**
 * Check one data file against the envelope and the picture's own fields.
 * `picture` is the --picture flag. Returns [{ path, message }], empty when valid.
 */
export function checkData(data, picture) {
  const c = checker();
  if (!isObj(data)) {
    c.add("(data)", "must be a JSON object");
    return c.problems;
  }
  const entry = PICTURES[picture];
  const extra = (entry && entry.fields) || { required: [], allowed: {} };
  c.only(data, "", [...ENVELOPE, ...Object.keys(extra.allowed || {})]);

  if (c.oneOf(data.picture, "picture", PICTURE_NAMES, { required: true }) && data.picture !== picture) {
    c.add("picture", `must equal the --picture flag (${picture})`);
  }
  c.str(data.title, "title", { min: 1, max: 120, required: true });
  c.str(data.note, "note", { max: 400 });

  c.object(data.banner, "banner", (b) => {
    c.only(b, "banner", ["kind", "text", "detail"]);
    c.oneOf(b.kind, "banner.kind", BANNER_KINDS, { required: true });
    c.str(b.text, "banner.text", { min: 1, required: true });
    c.str(b.detail, "banner.detail");
  });

  c.object(data.progress, "progress", (p) => {
    c.only(p, "progress", ["phase", "of", "name"]);
    c.int(p.phase, "progress.phase", { min: 1, max: 9, required: true });
    c.int(p.of, "progress.of", { min: 1, max: 9, required: true });
    c.str(p.name, "progress.name", { min: 1, required: true });
  });

  c.list(data.gauges, "gauges", (g, path) => {
    if (!isObj(g)) return c.add(path, "must be an object");
    c.only(g, path, ["label", "score", "of", "bar"]);
    c.str(g.label, `${path}.label`, { min: 1, required: true });
    const ok = [c.numb(g.score, `${path}.score`, { required: true }), c.numb(g.of, `${path}.of`, { required: true }), c.numb(g.bar, `${path}.bar`, { required: true })];
    if (ok.every(Boolean)) {
      if (g.of <= 0) c.add(`${path}.of`, "must be more than 0");
      else if (g.score < 0 || g.score > g.of) c.add(`${path}.score`, "must be from 0 to of");
      if (g.of > 0 && (g.bar < 0 || g.bar > g.of)) c.add(`${path}.bar`, "must be from 0 to of");
    }
  });

  const ids = new Set();
  const cards = Array.isArray(data.cards) ? data.cards : [];
  c.list(data.cards, "cards", (card, path) => {
    if (!isObj(card)) return c.add(path, "must be an object");
    // A picture may add card fields of its own (fields.cardFields), checked by its cards rule.
    c.only(card, path, [...CARD_FIELDS, ...(extra.cardFields || [])]);
    if (c.match(card.id, `${path}.id`, ID_RE, "a card id (lowercase letters, digits and hyphens)", { required: true })) {
      if (ids.has(card.id)) c.add(`${path}.id`, `duplicates the card id "${card.id}"`);
      ids.add(card.id);
    }
    c.match(card.src, `${path}.src`, SRC_RE, "a source id (q:08, FR-3, risk-2, file:src/x.mjs ...)", { required: true });
    c.oneOf(card.state, `${path}.state`, Object.keys(STATES), { required: true });
    c.str(card.title, `${path}.title`, { min: 1, max: 200, required: true });
    for (const k of ["gist", "who", "badge", "lane"]) c.str(card[k], `${path}.${k}`);
    c.bool(card.dashed, `${path}.dashed`);
    c.bool(card.outlined, `${path}.outlined`);
    c.int(card.column, `${path}.column`, { min: 0, max: 40 });
    c.int(card.rank, `${path}.rank`, { min: 1, max: 99 });
    c.object(card.fold, `${path}.fold`, (f) => {
      c.only(f, `${path}.fold`, ["title", "items"]);
      c.str(f.title, `${path}.fold.title`, { min: 1, required: true });
      if (!Array.isArray(f.items)) c.add(`${path}.fold.items`, f.items === undefined ? "is required" : "must be a list");
      else f.items.forEach((it, i) => c.str(it, `${path}.fold.items[${i}]`, { min: 1, required: true }));
    });
  });

  const links = Array.isArray(data.links) ? data.links : [];
  c.list(data.links, "links", (l, path) => {
    if (!isObj(l)) return c.add(path, "must be an object");
    c.only(l, path, ["from", "to", "kind", "step", "label", "dashed"]);
    for (const end of ["from", "to"]) {
      if (c.str(l[end], `${path}.${end}`, { min: 1, required: true }) && !ids.has(l[end])) c.add(`${path}.${end}`, `names no card ("${l[end]}")`);
    }
    c.oneOf(l.kind, `${path}.kind`, LINK_KINDS);
    c.int(l.step, `${path}.step`, { min: 1, max: 99 });
    c.str(l.label, `${path}.label`);
    c.bool(l.dashed, `${path}.dashed`);
  });
  const loop = findLoop(
    cards.filter((x) => isObj(x) && typeof x.id === "string"),
    links.filter((l) => isObj(l) && ids.has(l.from) && ids.has(l.to))
  );
  if (loop) c.add("links", `the links form a loop through ${loop.join(", ")}`);

  c.list(data.warnings, "warnings", (w, path) => {
    if (!isObj(w)) return c.add(path, "must be an object");
    c.only(w, path, ["text", "on"]);
    c.str(w.text, `${path}.text`, { min: 1, required: true });
    if (c.str(w.on, `${path}.on`, { min: 1 }) && !ids.has(w.on)) c.add(`${path}.on`, `names no card ("${w.on}")`);
  });

  c.list(data.rail, "rail", (r, path) => c.str(r, path, { min: 1, required: true }));

  c.list(data.sections, "sections", (s, path) => {
    if (!isObj(s)) return c.add(path, "must be an object");
    c.only(s, path, ["id", "state", "fillsIn"]);
    c.match(s.id, `${path}.id`, ID_RE, "a section id (lowercase letters, digits and hyphens)", { required: true });
    c.oneOf(s.state, `${path}.state`, SECTION_STATES, { required: true });
    c.str(s.fillsIn, `${path}.fillsIn`, { min: 1 });
  });

  // The tabs a diagram, a paragraph or a freehand drawing may name: the
  // picture's own, except the glossary tab, which only the glossary fills.
  const tabIds = ((entry && entry.tabs) || []).map((t) => t.id).filter((id) => id !== GLOSSARY_TAB.id);
  const tabRule = (v, path, { required = false } = {}) => {
    if (!c.str(v, path, { min: 1, required })) return;
    if (tabIds.length && !tabIds.includes(v)) c.add(path, `must be one of ${tabIds.join(", ")} for a ${picture} picture`);
  };

  // One freehand object (the first form) or a list of 1 to 3.
  if (data.freehand !== undefined) {
    const many = Array.isArray(data.freehand);
    if (!many && !isObj(data.freehand)) c.add("freehand", "must be an object or a list of 1 to 3");
    else if (many && (data.freehand.length < 1 || data.freehand.length > MAX_FREEHAND)) c.add("freehand", `must hold 1 to ${MAX_FREEHAND} drawings`);
    else {
      (many ? data.freehand : [data.freehand]).forEach((f, i) => {
        const at = many ? `freehand[${i}]` : "freehand";
        if (!isObj(f)) return c.add(at, "must be an object");
        c.only(f, at, ["svg", "title", "desc", "tags", "tab"]);
        if (f.svg === undefined) c.add(`${at}.svg`, "is required");
        else if (typeof f.svg !== "string") c.add(`${at}.svg`, "must be text");
        else for (const p of sanitizeSvg(f.svg).problems) c.add(`${at}.svg`, p);
        c.str(f.title, `${at}.title`, { min: 1, max: 200, required: true });
        c.str(f.desc, `${at}.desc`, { min: 1, required: true });
        tabRule(f.tab, `${at}.tab`);
        if (f.tags === undefined) c.add(`${at}.tags`, "is required");
        c.list(f.tags, `${at}.tags`, (t, path) => {
          if (!isObj(t)) return c.add(path, "must be an object");
          c.only(t, path, ["kind", "src"]);
          c.match(t.kind, `${path}.kind`, TAG_KIND_RE, "a tag kind (lowercase letters and hyphens)", { required: true });
          c.match(t.src, `${path}.src`, SRC_RE, "a source id", { required: true });
        });
      });
    }
  }

  const diagramIds = new Set();
  if (Array.isArray(data.diagrams) && data.diagrams.length > MAX_DIAGRAMS) c.add("diagrams", `must hold at most ${MAX_DIAGRAMS} diagrams`);
  c.list(data.diagrams, "diagrams", (d, path) => {
    if (!isObj(d)) return c.add(path, "must be an object");
    c.only(d, path, ["id", "tab", "shape", "title", "desc", "nodes", "arrows"]);
    if (c.match(d.id, `${path}.id`, ID_RE, "a diagram id (lowercase letters, digits and hyphens)", { required: true })) {
      if (diagramIds.has(d.id)) c.add(`${path}.id`, `duplicates the diagram id "${d.id}"`);
      diagramIds.add(d.id);
    }
    tabRule(d.tab, `${path}.tab`, { required: true });
    const shaped = c.oneOf(d.shape, `${path}.shape`, DIAGRAM_SHAPES, { required: true });
    c.str(d.title, `${path}.title`, { min: 1, max: 120, required: true });
    c.str(d.desc, `${path}.desc`, { max: 400 });
    const nodeIds = new Set();
    if (d.nodes === undefined) c.add(`${path}.nodes`, "is required");
    else if (!Array.isArray(d.nodes)) c.add(`${path}.nodes`, "must be a list");
    else if (d.nodes.length < 1) c.add(`${path}.nodes`, "must hold at least 1 node");
    else if (d.nodes.length > MAX_NODES) c.add(`${path}.nodes`, `has ${d.nodes.length} nodes; split it into two diagrams, at most ${MAX_NODES} each`);
    c.list(d.nodes, `${path}.nodes`, (n, at) => {
      if (!isObj(n)) return c.add(at, "must be an object");
      c.only(n, at, ["id", "src", "label", "detail", "layer"]);
      if (c.match(n.id, `${at}.id`, ID_RE, "a node id (lowercase letters, digits and hyphens)", { required: true })) {
        if (nodeIds.has(n.id)) c.add(`${at}.id`, `duplicates the node id "${n.id}"`);
        nodeIds.add(n.id);
      }
      c.match(n.src, `${at}.src`, SRC_RE, "a source id (q:08, FR-3, risk-2, file:src/x.mjs ...)", { required: true });
      c.str(n.label, `${at}.label`, { min: 1, max: 80, required: true });
      c.str(n.detail, `${at}.detail`, { max: 200 });
      if (d.shape === "layers") c.str(n.layer, `${at}.layer`, { min: 1, max: 40, required: true });
      else if (shaped && n.layer !== undefined) c.add(`${at}.layer`, "is only for a layers diagram");
    });
    if (d.shape === "timeline" && d.arrows !== undefined) {
      c.add(`${path}.arrows`, "is not allowed on a timeline (its nodes read in order)");
      return;
    }
    c.list(d.arrows, `${path}.arrows`, (a, at) => {
      if (!isObj(a)) return c.add(at, "must be an object");
      c.only(a, at, ["from", "to", "label"]);
      for (const end of ["from", "to"]) {
        if (c.str(a[end], `${at}.${end}`, { min: 1, required: true }) && !nodeIds.has(a[end])) c.add(`${at}.${end}`, `names no node ("${a[end]}")`);
      }
      c.str(a.label, `${at}.label`, { max: 60 });
      if (d.shape === "layers" && typeof a.from === "string" && a.from === a.to) c.add(`${at}.to`, "names the same node as from (an arrow joins two nodes)");
    });
    if (d.shape === "flow" && Array.isArray(d.nodes) && Array.isArray(d.arrows)) {
      const loop = findLoop(
        d.nodes.filter((n) => isObj(n) && nodeIds.has(n.id)).map((n) => ({ id: n.id })),
        d.arrows.filter((a) => isObj(a) && nodeIds.has(a.from) && nodeIds.has(a.to)).map((a) => ({ from: a.from, to: a.to, kind: "calls" }))
      );
      if (loop) c.add(`${path}.arrows`, `the arrows form a loop through ${loop.join(", ")}`);
    }
  });

  if (Array.isArray(data.explain) && data.explain.length > MAX_EXPLAIN) c.add("explain", `must hold at most ${MAX_EXPLAIN} paragraphs`);
  c.list(data.explain, "explain", (e, path) => {
    if (!isObj(e)) return c.add(path, "must be an object");
    c.only(e, path, ["tab", "src", "text"]);
    tabRule(e.tab, `${path}.tab`, { required: true });
    c.match(e.src, `${path}.src`, SRC_RE, "a source id (q:08, FR-3, risk-2, file:src/x.mjs ...)", { required: true });
    c.str(e.text, `${path}.text`, { min: 1, max: 400, required: true });
  });

  const terms = new Set();
  if (Array.isArray(data.glossary) && data.glossary.length > MAX_TERMS) c.add("glossary", `must hold at most ${MAX_TERMS} terms`);
  c.list(data.glossary, "glossary", (g, path) => {
    if (!isObj(g)) return c.add(path, "must be an object");
    c.only(g, path, ["term", "means", "src"]);
    if (c.str(g.term, `${path}.term`, { min: 1, max: 40, required: true })) {
      const key = g.term.toLowerCase();
      if (terms.has(key)) c.add(`${path}.term`, `duplicates the term "${g.term}"`);
      terms.add(key);
    }
    c.str(g.means, `${path}.means`, { min: 1, max: 300, required: true });
    c.match(g.src, `${path}.src`, SRC_RE, "a source id (q:08, FR-3, risk-2, file:src/x.mjs ...)", { required: true });
  });

  // The picture's own fields: required ones present, each checked by its own
  // rule (given the whole data too, for a rule that reads another field).
  for (const name of extra.required || []) if (data[name] === undefined) c.add(name, "is required for this picture");
  for (const [name, rule] of Object.entries(extra.allowed || {})) {
    if (data[name] !== undefined && typeof rule === "function") rule(data[name], name, c.add, data);
  }

  plainText(data, "", c.add);
  // One line per fault: a rule and the plain-text sweep can both catch a long string.
  const seen = new Set();
  return c.problems.filter((p) => {
    const key = `${p.path}|${p.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
