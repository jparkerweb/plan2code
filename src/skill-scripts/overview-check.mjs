// overview-check.mjs: counts a written Visual Overview page against its data.
// scanTags() is a narrow scan for data-ov and data-ov-src on each tag (no
// HTML parser); checkPage() turns what is missing or extra into plain gaps.

// Read from the page but never counted against the data.
export const UNCOUNTED = new Set(["banner", "gap-banner", "stamp", "progress", "placeholder", "freehand"]);
const MAX_GAP = 200;
const FREEHAND_END = "<!--/ov-freehand-->";

const UNESCAPE = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };
const unescape = (v) => v.replace(/&(amp|lt|gt|quot|#39);/g, (m) => UNESCAPE[m]);

/**
 * Every tagged element in page order: [{ kind, src, free }]. `free` is true
 * for an element inside the freehand slot.
 */
export function scanTags(html) {
  const text = String(html || "");
  const tags = [];
  const tagRe = /<[a-zA-Z][-a-zA-Z0-9_:.]*\s[^>]*?\bdata-ov="([^"]*)"[^>]*>/g;
  let freeFrom = -1;
  let freeTo = -1;
  let m;
  while ((m = tagRe.exec(text))) {
    const kind = unescape(m[1]);
    const src = /\bdata-ov-src="([^"]*)"/.exec(m[0]);
    if (kind === "freehand" && freeFrom === -1) {
      freeFrom = m.index;
      const end = text.indexOf(FREEHAND_END, m.index);
      freeTo = end === -1 ? text.length : end;
    }
    const free = freeFrom !== -1 && kind !== "freehand" && m.index > freeFrom && m.index < freeTo;
    tags.push({ kind, src: src ? unescape(src[1]) : "", free });
  }
  return tags;
}

const cut = (s) => (s.length > MAX_GAP ? `${s.slice(0, MAX_GAP - 3)}...` : s);

/**
 * The gaps between the page's tags and the data: a data card, link, warning,
 * rail item or gauge with no tag; a tag of those kinds with no data entry;
 * and a freehand tag the drawer listed but did not draw. Plain sentences.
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

  const known = new Set(["card", "link", "warning", "rail", "gauge"]);
  const seen = new Set();
  for (const t of outside) {
    if (!known.has(t.kind)) continue;
    const key = `${t.kind}\u0000${t.src}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!expected.some((e) => e.kind === t.kind && e.src === t.src)) gaps.push(cut(`The page shows a ${t.kind} ${t.src || "with no source"} that is not in the data`));
  }

  for (const t of (data.freehand && data.freehand.tags) || []) {
    if (!has(inside, t.kind, t.src)) gaps.push(cut(`The freehand drawing lists ${t.kind} ${t.src} but does not draw it`));
  }
  return gaps;
}
