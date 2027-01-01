// Plan2Code Web Console - the arrows of a canvas board: one small drawing per arrow, its label, and the arrow being made.
//
// The numbers come from canvas/arrow-geometry.js. An arrow is worked out again
// only when it or an item it joins changed or moved, also during a drag.
// canvas/cards.js says when, and treats an arrow as one more item: it can be
// selected, colored, labeled and deleted.
//
// Only defines: mountArrows() and drawArrows() are what touch the page.

import { arrowHead, arrowLine, labelPoint, lineBox } from "./arrow-geometry.js";
import { SVG_NS, el } from "../render.js";

const HEAD = 12;
const PAD = 12; // around a line, for its head and its width

let host = null;
let boxNow = () => null; // an item's id -> where it is drawn now, or null
let preview = null;

const arrows = new Map(); // "<id> <nth of that id>" -> { id, kind, node, el, svg, face, box, near, typing }

/** Called once: `on` holds the drawings, `boxOf(id)` tells where an item is drawn, also during a drag. */
export function mountArrows(on, boxOf) {
  host = on;
  boxNow = boxOf;
  preview = newDrawing("cv-arrow is-preview");
  preview.style.display = "none";
  host.append(preview);
}

/** An arrow as canvas/cards.js knows its items: `node` is the edge, `el` the label, `box` null while it is not drawn. */
export const arrowOf = (id) => arrows.get(`${id} 1`) ?? null;
export const arrowItems = () => arrows.values();

function part(name, className) {
  const node = document.createElementNS(SVG_NS, name);
  node.setAttribute("class", className);
  return node;
}

function newDrawing(className) {
  const svg = part("svg", className);
  svg.setAttribute("aria-hidden", "true");
  svg.append(part("line", "cv-arrow-hit"), part("line", "cv-arrow-line"), part("polygon", "cv-arrow-head"), part("polygon", "cv-arrow-head"));
  return svg;
}

// Puts `line` in a drawing, with a head at either end. Returns the box it takes.
function trace(svg, line, { start = false, end = true } = {}) {
  const box = lineBox(line, PAD);
  const [hit, seen, ...heads] = svg.children;
  const flat = (points) => points.map((p) => `${p.x - box.x},${p.y - box.y}`).join(" ");
  const ends = { ...line };
  // The line stops inside its head, so its square end never shows at the tip.
  const put = (head, shown, way, x, y) => {
    head.style.display = shown ? "" : "none";
    if (!shown) return;
    const [tip, a, b] = arrowHead(way, HEAD);
    head.setAttribute("points", flat([tip, a, b]));
    ends[x] = (a.x + b.x) / 2;
    ends[y] = (a.y + b.y) / 2;
  };
  put(heads[0], end, line, "x2", "y2");
  put(heads[1], start, { x1: line.x2, y1: line.y2, x2: line.x1, y2: line.y1 }, "x1", "y1");
  for (const [node, at] of [[hit, line], [seen, ends]]) {
    for (const k of ["x1", "x2"]) node.setAttribute(k, at[k] - box.x);
    for (const k of ["y1", "y2"]) node.setAttribute(k, at[k] - box.y);
  }
  svg.style.transform = `translate(${box.x}px, ${box.y}px)`;
  svg.style.width = `${box.width}px`;
  svg.style.height = `${box.height}px`;
  return box;
}

function show(item) {
  const on = Boolean(item.box) && item.near;
  item.svg.style.display = on ? "" : "none";
  item.el.style.display = on && (item.node.label || item.typing) ? "" : "none";
}

// Works an arrow out from where its two items are. One whose item is gone, or
// that has no room between them, is not drawn.
function route(item) {
  const { node } = item;
  const from = boxNow(node.fromNode);
  const to = boxNow(node.toNode);
  const line = from && to ? arrowLine(from, to, node) : null;
  item.box = line && trace(item.svg, line, { start: node.fromEnd === "arrow", end: node.toEnd !== "none" });
  if (line) {
    const { x, y } = labelPoint(line);
    item.el.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%)`;
  }
  show(item);
}

/** Its classes, from its color, whether it is selected or outlined by Show me, and whether its label is being typed. */
export function dressArrow(item, { selected, outlined, typing }) {
  const color = typeof item.node.color === "string" ? item.node.color : "";
  const own = /^#[0-9a-f]{6}$/i.test(color);
  const more = [/^[1-6]$/.test(color) && `is-c${color}`, own && "is-own", selected && "is-selected", outlined && "is-outlined"].filter(Boolean);
  item.svg.setAttribute("class", ["cv-arrow", ...more].join(" "));
  item.el.className = ["cv-arrow-label", ...more, typing && "is-editing"].filter(Boolean).join(" ");
  for (const node of [item.svg, item.el]) node.style.setProperty("--cv-tint", own ? color : "");
  item.typing = typing;
  show(item);
}

export function fillArrow(item) {
  item.el.replaceChildren(String(item.node.label ?? ""));
}

/** Draws `edges`, each kept and updated in place. `dress(item)` and `fill(item)` run for a new or a changed one. */
export function drawArrows(edges, { dress, fill }) {
  const counts = new Map();
  const there = new Map();
  for (const edge of edges) {
    counts.set(edge.id, (counts.get(edge.id) ?? 0) + 1);
    there.set(`${edge.id} ${counts.get(edge.id)}`, edge);
  }
  for (const [key, item] of arrows) {
    if (there.has(key)) continue;
    item.svg.remove();
    item.el.remove();
    arrows.delete(key);
  }
  for (const [key, node] of there) {
    let item = arrows.get(key);
    if (!item) {
      item = { id: node.id, kind: "arrow", node, el: el("div", "cv-arrow-label"), svg: newDrawing("cv-arrow"), face: "", box: null, near: true, typing: false };
      item.svg.dataset.id = item.el.dataset.id = node.id;
      arrows.set(key, item);
      host.append(item.svg, item.el);
    }
    const face = JSON.stringify(node);
    item.node = node;
    if (item.face === face) continue;
    item.face = face;
    dress(item);
    fill(item);
    route(item);
  }
}

/** Works out again the arrows joined to items that moved, changed size, came or went. */
export function followArrows(ids) {
  if (!ids.size) return;
  for (const item of arrows.values()) if (ids.has(item.node.fromNode) || ids.has(item.node.toNode)) route(item);
}

/** Leaves undrawn the arrows that are nowhere near the view. `isNear(box)` says which are. */
export function sweepArrows(isNear) {
  for (const item of arrows.values()) {
    const near = item.typing || !item.box || isNear(item.box);
    if (near === item.near) continue;
    item.near = near;
    show(item);
  }
}

/** The arrow being drawn, from an item to another one or to a point; nothing for null. */
export function previewArrow(id, to) {
  const from = id && boxNow(id);
  const line = from && to ? arrowLine(from, typeof to === "string" ? boxNow(to) : { ...to, width: 0, height: 0 }) : null;
  preview.style.display = line ? "" : "none";
  if (line) trace(preview, line);
}
