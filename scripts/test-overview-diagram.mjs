// Unit tests for overview-diagram.mjs (Visual overview data diagrams), loaded
// from the built skills/ tree: each shape draws one tag per node and arrow,
// every SVG is named by <title> and <desc>, labels are escaped, and a
// 30-node layout stays inside its viewBox.
// Run with: node scripts/node-test.mjs scripts/test-overview-diagram.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { SKILLS } from "./skill-script-helpers.mjs";

const SCRIPTS = path.join(SKILLS, "plan2code-1-plan", "scripts");
const { diagramBlock, wrapText } = await import(pathToFileURL(path.join(SCRIPTS, "overview-diagram.mjs")).href);
const { scanTags, checkPage } = await import(pathToFileURL(path.join(SCRIPTS, "overview-check.mjs")).href);

const node = (id, extra = {}) => ({ id, src: "FR-1", label: `Node ${id}`, ...extra });
const DIAGRAMS = {
  flow: { id: "f", shape: "flow", title: "Flow", nodes: [node("a", { detail: "The first part" }), node("b"), node("c")], arrows: [{ from: "a", to: "b", label: "calls" }, { from: "a", to: "c" }, { from: "b", to: "c" }] },
  layers: { id: "l", shape: "layers", title: "Layers", nodes: [node("a", { layer: "Top" }), node("b", { layer: "Middle" }), node("c", { layer: "Middle" }), node("d", { layer: "Top" })], arrows: [{ from: "a", to: "b" }, { from: "b", to: "c" }, { from: "d", to: "c" }] },
  timeline: { id: "t", shape: "timeline", title: "Timeline", nodes: [node("a", { detail: "First" }), node("b"), node("c")] },
};

const count = (html, kind) => scanTags(html).filter((t) => t.kind === kind);

/** Every x and y the drawing places (rects, circles, text, path points), checked against its viewBox. */
function outside(html) {
  const [, , , w, h] = /viewBox="(0) (0) ([\d.]+) ([\d.]+)"/.exec(html).map(Number);
  const bad = [];
  const inX = (x) => x >= 0 && x <= w;
  const inY = (y) => y >= 0 && y <= h;
  for (const m of html.matchAll(/<rect x="([\d.-]+)" y="([\d.-]+)" width="([\d.]+)" height="([\d.]+)"/g)) {
    const [x, y, rw, rh] = m.slice(1).map(Number);
    if (!inX(x) || !inX(x + rw) || !inY(y) || !inY(y + rh)) bad.push(m[0]);
  }
  for (const m of html.matchAll(/<circle class="ov-dg-dot" cx="([\d.-]+)" cy="([\d.-]+)" r="([\d.]+)"/g)) {
    const [x, y, r] = m.slice(1).map(Number);
    if (!inX(x - r) || !inX(x + r) || !inY(y - r) || !inY(y + r)) bad.push(m[0]);
  }
  for (const m of html.matchAll(/<text class="[^"]*" x="([\d.-]+)" y="([\d.-]+)"/g)) {
    if (!inX(+m[1]) || !inY(+m[2])) bad.push(m[0]);
  }
  for (const m of html.matchAll(/ d="([^"]+)"/g)) {
    const nums = m[1].match(/-?[\d.]+/g).map(Number);
    if (m[1].startsWith("M0,0")) continue; // the arrowhead's own path
    for (let i = 0; i < nums.length; i += 2) if (!inX(nums[i]) || !inY(nums[i + 1])) bad.push(m[0]);
  }
  return bad;
}

test("each shape draws one node tag per node and one arrow tag per arrow, with the diagram's sources", () => {
  for (const [shape, d] of Object.entries(DIAGRAMS)) {
    const html = diagramBlock(d);
    assert.match(html, new RegExp(`^<figure class="ov-diagram ov-diagram-${shape}" data-ov="diagram" data-ov-src="diagram:${d.id}">`), shape);
    assert.deepEqual(count(html, "node").map((t) => t.src), d.nodes.map((n) => `${d.id}:${n.id}`), shape);
    assert.deepEqual(count(html, "arrow").map((t) => t.src), (d.arrows || []).map((a) => `${d.id}:${a.from}>${a.to}`), shape);
  }
});

test("every diagram's SVG has a <title> and a <desc>, and its caption is the title", () => {
  for (const d of Object.values(DIAGRAMS)) {
    const html = diagramBlock(d);
    assert.ok(html.includes(`<figcaption>${d.title}</figcaption>`), d.shape);
    assert.match(html, new RegExp(`<svg [^>]*role="img"><title>${d.title}</title><desc>[^<]+</desc>`), d.shape);
  }
  assert.match(diagramBlock(DIAGRAMS.layers), /<desc>Node a leads to Node b\. Node b leads to Node c\. Node d leads to Node c\.<\/desc>/);
  assert.match(diagramBlock(DIAGRAMS.timeline), /<desc>In order: Node a, then Node b, then Node c\.<\/desc>/);
  assert.match(diagramBlock({ ...DIAGRAMS.flow, desc: "Own words." }), /<desc>Own words\.<\/desc>/);
});

test("the flow draws arrow labels and always shows a node's detail; every arrow points at its own marker", () => {
  const html = diagramBlock(DIAGRAMS.flow);
  assert.ok(html.includes(">calls</text>"));
  assert.ok(html.includes(">The first part</tspan>"));
  assert.ok(html.includes('<marker id="ov-dg-f"'));
  assert.equal(html.match(/marker-end="url\(#ov-dg-f\)"/g).length, 3);
  assert.equal(html.match(/class="ov-link"/g).length, 3);
  assert.ok(!diagramBlock(DIAGRAMS.timeline).includes("<marker"), "a timeline draws no arrows");
});

test("layers draw one labeled band per layer, top to bottom in first-seen order", () => {
  const html = diagramBlock(DIAGRAMS.layers);
  const bands = [...html.matchAll(/<g class="ov-dg-band"><rect x="0" y="([\d.]+)"[^>]*\/><text[^>]*>(?:<tspan[^>]*>([^<]*)<\/tspan>)+/g)].map((m) => [Number(m[1]), m[2]]);
  assert.deepEqual(bands.map((b) => b[1]), ["Top", "Middle"]);
  assert.ok(bands[0][0] < bands[1][0]);
});

test("labels and details are escaped: a <b> label renders as text", () => {
  for (const d of Object.values(DIAGRAMS)) {
    const evil = { ...d, title: "<b>T</b>", nodes: d.nodes.map((n, i) => (i ? n : { ...n, label: "<b>bold</b>", detail: '"quoted" & <i>' })) };
    const html = diagramBlock(evil);
    assert.ok(!html.includes("<b>"), d.shape);
    assert.ok(!html.includes("<i>"), d.shape);
    assert.ok(html.includes("&lt;b&gt;bold&lt;/b&gt;"), d.shape);
  }
});

test("30 nodes stay inside the viewBox in every shape, and a timeline wraps past 8 nodes", () => {
  const nodes = Array.from({ length: 30 }, (_, i) => node(`n${i + 1}`, { label: `A rather long node label number ${i + 1} that wraps`, detail: "A detail line long enough to wrap onto two or three lines inside the box." }));
  const chain = nodes.slice(1).map((n, i) => ({ from: nodes[i].id, to: n.id, label: "next" }));
  const fan = nodes.slice(1).map((n) => ({ from: "n1", to: n.id }));
  const cases = [
    { id: "chain", shape: "flow", title: "Chain", nodes, arrows: chain },
    { id: "fan", shape: "flow", title: "Fan", nodes, arrows: fan },
    { id: "bands", shape: "layers", title: "Bands", nodes: nodes.map((n, i) => ({ ...n, layer: `Layer ${i % 4}` })), arrows: fan },
    { id: "line", shape: "timeline", title: "Line", nodes },
  ];
  for (const d of cases) {
    const html = diagramBlock(d);
    assert.equal(count(html, "node").length, 30, d.id);
    assert.deepEqual(outside(html), [], d.id);
  }
  const line = diagramBlock(cases[3]);
  assert.equal(line.match(/<line class="ov-dg-line"/g).length, 4, "30 nodes at 8 a row make 4 rows");
});

test("wrapText breaks on spaces and splits a word longer than a line", () => {
  assert.deepEqual(wrapText("one two three", 7), ["one two", "three"]);
  assert.deepEqual(wrapText("abcdefghij", 4), ["abcd", "efgh", "ij"]);
  assert.deepEqual(wrapText("", 4), []);
});

test("an unknown shape throws", () => {
  assert.throws(() => diagramBlock({ id: "x", shape: "pie", title: "x", nodes: [node("a")] }), /Unknown diagram shape/);
});

test("a same-band arrow past other nodes curves over the row and stays inside the viewBox", () => {
  const d = { id: "row", shape: "layers", title: "Row", nodes: [node("a", { layer: "Only" }), node("b", { layer: "Only" }), node("c", { layer: "Only" })], arrows: [{ from: "a", to: "c", label: "skips" }, { from: "a", to: "b" }] };
  const html = diagramBlock(d);
  const paths = [...html.matchAll(/<path class="ov-link" d="([^"]+)"/g)].map((m) => m[1]);
  assert.match(paths[0], / C /, "a to c passes b, so it curves");
  assert.doesNotMatch(paths[1], / C /, "a to b are neighbors: a straight line");
  assert.deepEqual(outside(html), []);
});

test("a freehand-kind tag a drawing holds counts inside its own slot", () => {
  const html = '<figure data-ov="freehand" data-ov-src="freehand:1"><svg><g data-ov="freehand" data-ov-src="sketch-1"></g></svg></figure><!--/ov-freehand-->';
  const tags = scanTags(html);
  assert.deepEqual(tags.map((t) => t.free), [false, 1]);
  const data = { freehand: { svg: "<svg></svg>", title: "t", desc: "d", tags: [{ kind: "freehand", src: "sketch-1" }] } };
  assert.deepEqual(checkPage(tags, data), []);
});
