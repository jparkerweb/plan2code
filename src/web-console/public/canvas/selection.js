// Plan2Code Web Console - which items of a canvas board are selected. Each open board keeps its own set.
//
// Only defines, and touches no page object: canvas/cards.js draws what is selected.

import { arrowLine, lineBox } from "./arrow-geometry.js";
import { boxOf } from "./layer.js";

const sets = new Map(); // board id -> Set of item ids
const fns = new Set();
let board = null; // the board on screen

const now = () => sets.get(board) ?? new Set();

function change(ids) {
  const was = now();
  if (ids.size === was.size && [...ids].every((id) => was.has(id))) return;
  sets.set(board, ids);
  fns.forEach((fn) => fn());
}

/** Turns to another board's selection. */
export function selectOn(id) {
  board = id;
}

export const selected = () => [...now()];
export const isSelected = (id) => now().has(id);

export function select(ids, { add = false } = {}) {
  change(new Set(add ? [...now(), ...ids] : ids));
}

/** Shift and click: in when it was out, out when it was in. */
export function toggle(id) {
  const ids = new Set(now());
  if (!ids.delete(id)) ids.add(id);
  change(ids);
}

export const clear = () => change(new Set());

/** Lets go of items that are no longer on the board, whoever deleted them. */
export function keepOnly(ids) {
  const there = new Set(ids);
  change(new Set(selected().filter((id) => there.has(id))));
}

/** A closed tab's selection goes with it. */
export const forgetSelection = (id) => sets.delete(id);

export function onChange(fn) {
  fns.add(fn);
  return () => fns.delete(fn);
}

export const overlaps = (a, b) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

// Whether `inner` lies wholly inside `box`, with `by` to spare on every side.
const holds = (box, inner, by = 0) =>
  inner.x >= box.x + by && inner.y >= box.y + by && inner.x + inner.width <= box.x + box.width - by && inner.y + inner.height <= box.y + box.height - by;

/**
 * Every item whose box overlaps `rect`, both in board coordinates. A region is
 * not one while `rect` is drawn wholly inside it, and an arrow is one only when
 * its whole line is in `rect`: a long one crosses much that is not meant.
 */
export function boxSelect(rect, { nodes, edges = [] }) {
  const boxes = new Map(nodes.map((n) => [n.id, boxOf(n)]));
  const items = nodes.filter((n) => overlaps(boxOf(n), rect) && !(n.type === "group" && holds(boxOf(n), rect)));
  const arrows = edges.filter((e) => {
    const [from, to] = [boxes.get(e.fromNode), boxes.get(e.toNode)];
    const line = from && to && arrowLine(from, to, e);
    return line && holds(rect, lineBox(line, 0));
  });
  return [...items, ...arrows].map((n) => n.id);
}

const RIM = 8; // to either side of a region's edge, as .cv-region-rim
const LABEL = 32; // the strip along its top where its label is

/** The item at a point of the board, the front one first, or null. A region is there by its rim or its label, not its inside. */
export function itemAt(point, { nodes }) {
  const spot = { ...point, width: 0, height: 0 };
  const card = nodes.findLast((n) => n.type !== "group" && holds(boxOf(n), spot));
  const onRim = (box) => holds(box, spot, -RIM) && (!holds(box, spot, RIM) || point.y < box.y + LABEL);
  return (card ?? nodes.findLast((n) => n.type === "group" && onRim(boxOf(n))))?.id ?? null;
}
