// overview-data.mjs: checks a Visual overview data file before anything is
// drawn. checkData() returns every problem as { path, message }, so the
// drawer can fix them all in one pass (exit 4 lists them).

import { STATES, sanitizeSvg } from "./overview-page.mjs";
import { findLoop } from "./overview-layout.mjs";
import { PICTURES as MAP } from "./overview-map.mjs";
import { PICTURES as PLAN } from "./overview-plan.mjs";
import { PICTURES as XRAY } from "./overview-xray.mjs";
import { PICTURES as DIAGNOSE } from "./overview-diagnose.mjs";

export const PICTURES = Object.freeze({ ...MAP, ...PLAN, ...XRAY, ...DIAGNOSE });
export const PICTURE_NAMES = Object.freeze(Object.keys(PICTURES));

export const ID_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
export const SRC_RE = /^(q:\d{2}|FR-\d+|NFR-\d+|risk-\d+|sc-\d+|oq-\d+|phase-\d+|step-\d+|guess-\d+|spot-\d+|file:[^\s"<>]{1,200}|[a-z]+:[a-z0-9-]{1,40})$/;
const TAG_KIND_RE = /^[a-z][a-z-]{0,30}$/;
const MAX_TEXT = 2000;
const BANNER_KINDS = ["summary", "destination", "change", "report", "not-proven"];
const LINK_KINDS = ["unblocks", "calls", "changes-with", "fails-to", "blocked-by"];
const SECTION_STATES = ["filled", "not-reached"];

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
    if (path === "freehand.svg") return;
    if (v.length > MAX_TEXT) add(path, `must be at most ${MAX_TEXT} characters`);
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u0009\u000b-\u001f\u007f]/.test(v)) add(path, "must be plain text (no control characters other than a newline)");
  } else if (Array.isArray(v)) v.forEach((x, i) => plainText(x, `${path}[${i}]`, add));
  else if (isObj(v)) for (const [k, x] of Object.entries(v)) plainText(x, path ? `${path}.${k}` : k, add);
}

const ENVELOPE = ["picture", "title", "note", "banner", "progress", "gauges", "cards", "links", "warnings", "rail", "sections", "freehand"];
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

  c.object(data.freehand, "freehand", (f) => {
    c.only(f, "freehand", ["svg", "title", "desc", "tags"]);
    if (f.svg === undefined) c.add("freehand.svg", "is required");
    else if (typeof f.svg !== "string") c.add("freehand.svg", "must be text");
    else for (const p of sanitizeSvg(f.svg).problems) c.add("freehand.svg", p);
    c.str(f.title, "freehand.title", { min: 1, max: 200, required: true });
    c.str(f.desc, "freehand.desc", { min: 1, required: true });
    if (f.tags === undefined) c.add("freehand.tags", "is required");
    c.list(f.tags, "freehand.tags", (t, path) => {
      if (!isObj(t)) return c.add(path, "must be an object");
      c.only(t, path, ["kind", "src"]);
      c.match(t.kind, `${path}.kind`, TAG_KIND_RE, "a tag kind (lowercase letters and hyphens)", { required: true });
      c.match(t.src, `${path}.src`, SRC_RE, "a source id", { required: true });
    });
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
