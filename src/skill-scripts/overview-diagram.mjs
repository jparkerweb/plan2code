// overview-diagram.mjs: lays out a Visual overview's data diagrams as inline
// SVG. diagramBlock() draws one diagram of the data's `diagrams` list in its
// shape: `flow` (columns by arrow depth, placed by layoutFlow()), `layers`
// (horizontal bands, top to bottom) or `timeline` (nodes in data order along a
// line). Every node carries data-ov="node" and every arrow data-ov="arrow",
// with <diagram id>:<node id> and <diagram id>:<from>><to> as their sources,
// so the check counts them against the data. Same input, same output.

import { esc } from "./overview-page.mjs";
import { layoutFlow } from "./overview-layout.mjs";

const NODE_W = 184;
const PAD = 16;
const LINE = 15;
const LABEL_CHARS = 24;
const DETAIL_CHARS = 28;
// Flow: the gap between columns leaves room for an arrow's label.
const FLOW_GAP_X = 72;
const FLOW_GAP_Y = 28;
// Layers: the band label column on the left, and the gaps between bands and nodes.
const BAND_LABEL_W = 132;
const BAND_GAP = 40;
const LAYER_GAP_X = 24;
// Timeline: one step per node, eight to a row.
const STEP_W = 156;
const PER_ROW = 8;
const TIME_LABEL_CHARS = 20;
const TIME_DETAIL_CHARS = 22;
const DOT_R = 7;

const round1 = (n) => Math.round(n * 10) / 10;
const rem = (px) => `${+(px / 16).toFixed(4)}rem`;
const attr = (name, value) => ` ${name}="${esc(value)}"`;
const tag = (kind, src) => `${attr("data-ov", kind)}${attr("data-ov-src", src)}`;

/** Break text into lines of at most `per` characters, on spaces where it can. */
export function wrapText(text, per) {
  const lines = [];
  let line = "";
  for (const word of String(text ?? "").split(/\s+/).filter(Boolean)) {
    let w = word;
    while (w.length > per) {
      if (line) lines.push(line), (line = "");
      lines.push(w.slice(0, per));
      w = w.slice(per);
    }
    if (!w) continue;
    if (!line) line = w;
    else if (line.length + 1 + w.length <= per) line += ` ${w}`;
    else lines.push(line), (line = w);
  }
  if (line) lines.push(line);
  return lines;
}

/** One <text> of lines, centered on x, its first baseline at y. */
function textLines(cls, x, y, lines) {
  if (!lines.length) return "";
  const spans = lines.map((l, i) => `<tspan x="${round1(x)}"${i ? ` dy="${LINE}"` : ""}>${esc(l)}</tspan>`).join("");
  return `<text class="${cls}" x="${round1(x)}" y="${round1(y)}" text-anchor="middle">${spans}</text>`;
}

/** The label and detail lines of every node, and the height that fits the tallest. */
function nodeText(nodes, labelChars = LABEL_CHARS, detailChars = DETAIL_CHARS) {
  const text = new Map(nodes.map((n) => [n.id, { label: wrapText(n.label, labelChars), detail: n.detail ? wrapText(n.detail, detailChars) : [] }]));
  const lines = Math.max(1, ...[...text.values()].map((t) => t.label.length + t.detail.length));
  return { text, height: PAD + lines * LINE + PAD / 2 };
}

/** A node as a rounded box with its label and, always shown, its detail. */
function nodeBox(diagramId, node, box, t) {
  const cx = box.x + NODE_W / 2;
  const top = box.y + PAD + 4;
  const label = textLines("ov-dg-label", cx, top, t.label);
  const detail = textLines("ov-dg-detail", cx, top + t.label.length * LINE, t.detail);
  return `<g class="ov-dg-node"${tag("node", `${diagramId}:${node.id}`)}><title>${esc(node.detail ? `${node.label}: ${node.detail}` : node.label)}</title><rect x="${round1(box.x)}" y="${round1(box.y)}" width="${NODE_W}" height="${round1(box.h)}" rx="8"/>${label}${detail}</g>`;
}

/** An arrow path with its marker, tag and, at its midpoint, its label. */
function arrowPath(diagramId, arrow, d, mid, marker, byId) {
  const words = `${byId.get(arrow.from).label} leads to ${byId.get(arrow.to).label}${arrow.label ? ` (${arrow.label})` : ""}.`;
  const label = arrow.label ? `<text class="ov-dg-arrow-label" x="${round1(mid.x)}" y="${round1(mid.y - 6)}" text-anchor="middle">${esc(arrow.label)}</text>` : "";
  return `<path class="ov-link" d="${d}" marker-end="url(#${marker})"${tag("arrow", `${diagramId}:${arrow.from}>${arrow.to}`)}><title>${esc(words)}</title></path>${label}`;
}

/** The cubic path between two boxes, as layoutFlow() draws its arrows. */
function flowArrow(a, b, colA, colB) {
  let x1, y1, x2, y2, d;
  if (colA === colB) {
    const down = b.y >= a.y;
    x1 = a.x + NODE_W / 2;
    x2 = b.x + NODE_W / 2;
    y1 = down ? a.y + a.h : a.y;
    y2 = down ? b.y : b.y + b.h;
    const bend = down ? 20 : -20;
    d = `M ${round1(x1)} ${round1(y1)} C ${round1(x1)} ${round1(y1 + bend)}, ${round1(x2)} ${round1(y2 - bend)}, ${round1(x2)} ${round1(y2)}`;
  } else {
    const right = b.x > a.x;
    x1 = right ? a.x + NODE_W : a.x;
    x2 = right ? b.x : b.x + NODE_W;
    y1 = a.y + a.h / 2;
    y2 = b.y + b.h / 2;
    const pull = right ? 36 : -36;
    d = `M ${round1(x1)} ${round1(y1)} C ${round1(x1 + pull)} ${round1(y1)}, ${round1(x2 - pull)} ${round1(y2)}, ${round1(x2)} ${round1(y2)}`;
  }
  return { d, mid: { x: (x1 + x2) / 2, y: (y1 + y2) / 2 } };
}

/** Flow: columns by arrow depth from layoutFlow(), rows in data order, sized to the nodes. */
function flowShape(diagram, marker) {
  const nodes = diagram.nodes;
  const arrows = diagram.arrows || [];
  const lay = layoutFlow({ cards: nodes.map((n) => ({ id: n.id })), links: arrows.map((a) => ({ from: a.from, to: a.to, kind: "calls" })) });
  const { text, height } = nodeText(nodes);
  const rowOf = new Map();
  const seen = new Map();
  for (const n of nodes) {
    const col = lay.boxes[n.id].column;
    rowOf.set(n.id, seen.get(col) || 0);
    seen.set(col, (seen.get(col) || 0) + 1);
  }
  const boxes = new Map(
    nodes.map((n) => {
      const col = lay.boxes[n.id].column;
      return [n.id, { x: PAD + col * (NODE_W + FLOW_GAP_X), y: PAD + rowOf.get(n.id) * (height + FLOW_GAP_Y), h: height, col }];
    })
  );
  const cols = Math.max(1, ...[...boxes.values()].map((b) => b.col + 1));
  const rows = Math.max(1, ...seen.values());
  const width = PAD * 2 + cols * NODE_W + (cols - 1) * FLOW_GAP_X;
  const svgH = PAD * 2 + rows * height + (rows - 1) * FLOW_GAP_Y;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const paths = arrows
    .map((a) => {
      const from = boxes.get(a.from);
      const to = boxes.get(a.to);
      const { d, mid } = flowArrow(from, to, from.col, to.col);
      return arrowPath(diagram.id, a, d, mid, marker, byId);
    })
    .join("");
  const drawn = nodes.map((n) => nodeBox(diagram.id, n, boxes.get(n.id), text.get(n.id))).join("");
  return { width, height: svgH, body: `${paths}${drawn}` };
}

/** Layers: one band per layer, top to bottom in first-seen order, nodes spaced evenly in each. */
function layersShape(diagram, marker) {
  const nodes = diagram.nodes;
  const arrows = diagram.arrows || [];
  const order = [];
  const inLayer = new Map();
  for (const n of nodes) {
    if (!inLayer.has(n.layer)) inLayer.set(n.layer, []), order.push(n.layer);
    inLayer.get(n.layer).push(n);
  }
  const { text, height } = nodeText(nodes);
  const most = Math.max(...order.map((l) => inLayer.get(l).length));
  const inner = most * NODE_W + (most + 1) * LAYER_GAP_X;
  const width = BAND_LABEL_W + inner;
  const bandH = height + PAD * 2;
  const boxes = new Map();
  const bands = order
    .map((layer, i) => {
      const y = i * (bandH + BAND_GAP);
      const members = inLayer.get(layer);
      const slot = inner / members.length;
      members.forEach((n, j) => boxes.set(n.id, { x: BAND_LABEL_W + j * slot + (slot - NODE_W) / 2, y: y + PAD, h: height, band: i }));
      const label = textLines("ov-dg-band-label", BAND_LABEL_W / 2, y + bandH / 2 - ((wrapText(layer, 16).length - 1) * LINE) / 2 + 4, wrapText(layer, 16));
      return `<g class="ov-dg-band"><rect x="0" y="${round1(y)}" width="${round1(width)}" height="${round1(bandH)}" rx="10"/>${label}</g>`;
    })
    .join("");
  const svgH = order.length * bandH + (order.length - 1) * BAND_GAP;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const paths = arrows
    .map((a) => {
      const s = boxes.get(a.from);
      const t = boxes.get(a.to);
      const sx = s.x + NODE_W / 2;
      const tx = t.x + NODE_W / 2;
      let d, mid;
      const between = s.band === t.band && [...boxes.values()].some((b) => b.band === s.band && b.x > Math.min(s.x, t.x) && b.x < Math.max(s.x, t.x));
      if (between) {
        // Inside one band, past other nodes: a curve over the row, top middle to top middle, kept in the band's top padding.
        const lift = PAD;
        d = `M ${round1(sx)} ${round1(s.y)} C ${round1(sx)} ${round1(s.y - lift)}, ${round1(tx)} ${round1(t.y - lift)}, ${round1(tx)} ${round1(t.y)}`;
        mid = { x: (sx + tx) / 2, y: s.y - (lift * 3) / 4 + 12 };
      } else if (s.band === t.band) {
        // Inside one band, next to each other: side to side.
        const right = t.x > s.x;
        const x1 = right ? s.x + NODE_W : s.x;
        const x2 = right ? t.x : t.x + NODE_W;
        const y = s.y + s.h / 2;
        d = `M ${round1(x1)} ${round1(y)} L ${round1(x2)} ${round1(y)}`;
        mid = { x: (x1 + x2) / 2, y };
      } else {
        // Between bands: straight down (or up), with one level turn in the gap when the two do not line up.
        const down = t.band > s.band;
        const y1 = down ? s.y + s.h : s.y;
        const y2 = down ? t.y : t.y + t.h;
        const turn = down ? t.y - PAD - BAND_GAP / 2 : t.y + t.h + PAD + BAND_GAP / 2;
        d = Math.abs(sx - tx) < 0.5 ? `M ${round1(sx)} ${round1(y1)} L ${round1(tx)} ${round1(y2)}` : `M ${round1(sx)} ${round1(y1)} L ${round1(sx)} ${round1(turn)} L ${round1(tx)} ${round1(turn)} L ${round1(tx)} ${round1(y2)}`;
        mid = { x: (sx + tx) / 2, y: Math.abs(sx - tx) < 0.5 ? (y1 + y2) / 2 : turn };
      }
      return arrowPath(diagram.id, a, d, mid, marker, byId);
    })
    .join("");
  const drawn = nodes.map((n) => nodeBox(diagram.id, n, boxes.get(n.id), text.get(n.id))).join("");
  return { width, height: svgH, body: `${bands}${paths}${drawn}` };
}

/** Timeline: nodes in data order along a line, a dot each, label above and detail below; eight to a row. */
function timelineShape(diagram) {
  const nodes = diagram.nodes;
  const text = new Map(nodes.map((n) => [n.id, { label: wrapText(n.label, TIME_LABEL_CHARS), detail: n.detail ? wrapText(n.detail, TIME_DETAIL_CHARS) : [] }]));
  const above = Math.max(1, ...[...text.values()].map((t) => t.label.length)) * LINE;
  const below = Math.max(0, ...[...text.values()].map((t) => t.detail.length)) * LINE;
  const rowH = PAD + above + DOT_R * 2 + 8 + below + PAD;
  const rows = Math.ceil(nodes.length / PER_ROW);
  const perRow = Math.min(PER_ROW, nodes.length);
  const width = PAD * 2 + perRow * STEP_W;
  const lines = [];
  const drawn = nodes
    .map((n, i) => {
      const row = Math.floor(i / PER_ROW);
      const col = i % PER_ROW;
      const cx = PAD + col * STEP_W + STEP_W / 2;
      const lineY = row * rowH + PAD + above + DOT_R;
      const t = text.get(n.id);
      const label = textLines("ov-dg-label", cx, lineY - DOT_R - 6 - (t.label.length - 1) * LINE, t.label);
      const detail = textLines("ov-dg-detail", cx, lineY + DOT_R + 16, t.detail);
      return `<g class="ov-dg-node"${tag("node", `${diagram.id}:${n.id}`)}><title>${esc(n.detail ? `${n.label}: ${n.detail}` : n.label)}</title><circle class="ov-dg-dot" cx="${round1(cx)}" cy="${round1(lineY)}" r="${DOT_R}"/>${label}${detail}</g>`;
    })
    .join("");
  for (let r = 0; r < rows; r++) {
    const count = Math.min(PER_ROW, nodes.length - r * PER_ROW);
    const y = r * rowH + PAD + above + DOT_R;
    lines.push(`<line class="ov-dg-line" x1="${PAD + STEP_W / 2}" y1="${round1(y)}" x2="${round1(PAD + (count - 1) * STEP_W + STEP_W / 2)}" y2="${round1(y)}"/>`);
  }
  return { width, height: rows * rowH, body: `${lines.join("")}${drawn}` };
}

const SHAPES = { flow: flowShape, layers: layersShape, timeline: timelineShape };

/** The diagram's accessible description: its own desc, or one sentence per arrow (a timeline reads in order). */
function describe(diagram) {
  if (diagram.desc) return diagram.desc;
  const byId = new Map(diagram.nodes.map((n) => [n.id, n]));
  if (diagram.shape === "timeline") return `In order: ${diagram.nodes.map((n) => n.label).join(", then ")}.`;
  const arrows = diagram.arrows || [];
  if (!arrows.length) return "No arrows between the parts.";
  return arrows.map((a) => `${byId.get(a.from).label} leads to ${byId.get(a.to).label}${a.label ? ` (${a.label})` : ""}.`).join(" ");
}

/**
 * One data diagram as a figure: its title as the caption and an SVG named by
 * <title> and <desc>. `diagram` is a checked entry of the data's `diagrams`;
 * `opts.markerPrefix` names the arrowhead marker (default "ov-dg"), so two
 * diagrams on one page never share one.
 */
export function diagramBlock(diagram, opts = {}) {
  const shape = SHAPES[diagram.shape];
  if (!shape) throw new Error(`Unknown diagram shape "${diagram.shape}".`);
  const marker = `${opts.markerPrefix || "ov-dg"}-${diagram.id}`;
  const { width, height, body } = shape(diagram, marker);
  const defs = diagram.shape === "timeline" ? "" : `<defs><marker id="${esc(marker)}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path class="ov-arrowhead" d="M0,0 L10,5 L0,10 z"/></marker></defs>`;
  const w = round1(width);
  const h = round1(height);
  return `<figure class="ov-diagram ov-diagram-${esc(diagram.shape)}"${tag("diagram", `diagram:${diagram.id}`)}><figcaption>${esc(diagram.title)}</figcaption><div class="ov-scroll"><svg viewBox="0 0 ${w} ${h}" style="width:${rem(w)};height:${rem(h)}" role="img"><title>${esc(diagram.title)}</title><desc>${esc(describe(diagram))}</desc>${defs}${body}</svg></div></figure>`;
}
