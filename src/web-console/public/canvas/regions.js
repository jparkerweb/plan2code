// Plan2Code Web Console - the regions of a canvas board: how one is drawn, which one an item lands in, and its layouts.
//
// Belonging is by an item's middle and is never stored: the shared core says
// who is in a region, moves them with it and lines them up, here as on the
// server. canvas/cards.js keeps a region's element, behind the arrows and cards.
//
// Only defines, and what works things out touches no page object, so it is tested without a browser.

import { LAYOUTS, gridOrder, membersOf } from "./board-core.js";
import { boxOf } from "./layer.js";
import { el } from "../render.js";

/** The layouts a region's bar offers. */
export const LAYOUT_NAMES = [["free", "Free"], ["row", "Row"], ["column", "Column"], ["grid", "Grid"]];

/** What a region's element holds: the rim that takes hold of it, and its label. A press inside goes through to the board. */
export function regionBody({ node }) {
  const body = document.createDocumentFragment();
  const name = String(node.label ?? "");
  body.append(el("div", "cv-region-rim"), el("div", `cv-region-label${name ? "" : " is-unnamed"}`, name || "Region"));
  return body;
}

/** The region that item `id` would belong to if dropped `by` from its place, or null. `moving` are the items in hand. */
export function landingRegion(board, id, by, moving) {
  const node = board.nodes.find((n) => n.id === id);
  if (!node || node.type === "group") return null;
  const regions = board.nodes.filter((n) => n.type === "group" && !moving.includes(n.id));
  const { x, y, width, height } = boxOf(node);
  const there = { nodes: [...regions, { id, x: x + by.x, y: y + by.y, width, height }] };
  return regions.find((r) => membersOf(there, r.id).includes(id))?.id ?? null;
}

const middleX = (n) => n.x + n.width / 2;
const middleY = (n) => n.y + n.height / 2;

/**
 * What puts item `id`, dropped `by` from its place, in the slot nearest its
 * middle, when it stays in its own region and that has a layout; else null. An
 * empty list leaves it in the slot it has. The core lines cards up by where
 * they are, and one dropped right on another says nothing about which goes
 * first, or, when it is a tall one, about its row. So the layout is let go of
 * for a moment, the cards are put a pixel apart in the order wanted, and it is
 * set again: one change, all of it or nothing. They are put around the middle of
 * one of them, where another region over this one takes none of them; with no
 * such place it is null too.
 */
export function slotOps(board, id, by) {
  const home = board.nodes.find((n) => n.type === "group" && LAYOUTS.includes(n.p2cLayout) && membersOf(board, n.id).includes(id));
  if (!home || landingRegion(board, id, by, []) !== home.id) return null;
  const inside = membersOf(board, home.id);
  const members = board.nodes.filter((n) => inside.includes(n.id));
  const column = home.p2cLayout === "column";
  const order = home.p2cLayout === "grid" ? gridOrder(members) : members.sort((a, b) => (column ? middleY(a) - middleY(b) || a.x - b.x : middleX(a) - middleX(b) || a.y - b.y));
  const card = order.find((n) => n.id === id);
  const far = (n) => Math.hypot(middleX(n) - middleX(card) - by.x, middleY(n) - middleY(card) - by.y);
  const slot = order.reduce((best, n) => (far(n) < far(best) ? n : best), card);
  if (slot === card) return [];
  const to = order.indexOf(slot);
  const wanted = order.filter((n) => n !== card);
  wanted.splice(to, 0, card);
  const around = (at) =>
    wanted.map((n, i) => ({
      op: "move",
      id: n.id,
      x: Math.round(middleX(at) + (column ? 0 : i) - n.width / 2),
      y: Math.round(middleY(at) + (column ? i : 0) - n.height / 2),
    }));
  const stay = (moves) => {
    const to = new Map(moves.map(({ id, x, y }) => [id, { x, y }]));
    return membersOf({ nodes: board.nodes.map((n) => ({ ...n, ...to.get(n.id) })) }, home.id).length === inside.length;
  };
  const moves = order.map(around).find(stay);
  return moves ? [{ op: "edit", id: home.id, layout: "free" }, ...moves, { op: "edit", id: home.id, layout: home.p2cLayout }] : null;
}
