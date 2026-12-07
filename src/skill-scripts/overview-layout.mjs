// overview-layout.mjs: the Visual Overview flow layout. Cards go in columns
// by dependency depth (or their own `column`), keep data order inside a
// column, and arrows run as cubic SVG paths between card edges. Same input,
// same output: nothing here depends on randomness or object-key order.

export const CARD_W = 228;
export const CARD_H = 172;
export const COL_STEP = 248;
export const ROW_STEP = 192;
export const LANE_GUTTER = 72;
export const TOP = 72;
export const BOTTOM = 24;

// The link kinds that push a card one column to the right of its source.
const DEPTH_KINDS = new Set(["unblocks", "calls", "fails-to"]);

const kindOf = (link) => link.kind || "unblocks";
const round1 = (n) => Math.round(n * 10) / 10;
const num = (n) => String(round1(n));

/** The ordered list of [from, to] pairs that decide depth, for known cards only. */
function depthEdges(cards, links) {
  const ids = new Set(cards.map((c) => c.id));
  return (links || []).filter((l) => DEPTH_KINDS.has(kindOf(l)) && ids.has(l.from) && ids.has(l.to)).map((l) => [l.from, l.to]);
}

/**
 * The first loop through the depth links, as the card ids in walk order, or
 * null when there is none. A link from a card to itself is a loop of one.
 */
export function findLoop(cards, links) {
  const edges = depthEdges(cards || [], links || []);
  const next = new Map();
  for (const c of cards || []) next.set(c.id, []);
  for (const [from, to] of edges) next.get(from).push(to);
  const state = new Map(); // 1 visiting, 2 done
  const stack = [];
  let found = null;
  const visit = (id) => {
    if (found) return;
    state.set(id, 1);
    stack.push(id);
    for (const to of next.get(id) || []) {
      if (found) return;
      if (state.get(to) === 1) {
        found = stack.slice(stack.indexOf(to));
        return;
      }
      if (!state.get(to)) visit(to);
    }
    stack.pop();
    state.set(id, 2);
  };
  for (const c of cards || []) if (!state.get(c.id) && !found) visit(c.id);
  return found;
}

/** Longest path from a card with no incoming depth link. Loops are never followed. */
function depths(cards, links) {
  const incoming = new Map(cards.map((c) => [c.id, []]));
  for (const [from, to] of depthEdges(cards, links)) incoming.get(to).push(from);
  const memo = new Map();
  const walking = new Set();
  const depth = (id) => {
    if (memo.has(id)) return memo.get(id);
    if (walking.has(id)) return 0;
    walking.add(id);
    let d = 0;
    for (const from of incoming.get(id)) d = Math.max(d, depth(from) + 1);
    walking.delete(id);
    memo.set(id, d);
    return d;
  };
  return new Map(cards.map((c) => [c.id, depth(c.id)]));
}

/**
 * Place every card and draw every arrow.
 * Returns { width, height, boxes: { [id]: { x, y, w, h, column } }, arrows: [{ from, to, d, kind, dashed, mid }] }.
 * `column` in a box is the slot index from the left (lane sub-columns count).
 */
export function layoutFlow({ cards = [], links = [], lanes } = {}) {
  const depth = depths(cards, links);
  const colOf = (c) => (Number.isInteger(c.column) && c.column >= 0 ? c.column : depth.get(c.id));

  // Distinct columns, compressed to consecutive slots in ascending order.
  const columns = [...new Set(cards.map(colOf))].sort((a, b) => a - b);

  // Slots: column 0 split by lane (in the lanes' order, empty lanes skipped,
  // cards in no named lane after them), then every other column.
  const slots = []; // [{ key, lane: bool }]
  const slotOf = new Map(); // card id -> slot index
  const useLanes = Array.isArray(lanes) && lanes.length > 0;
  for (const col of columns) {
    const inCol = cards.filter((c) => colOf(c) === col);
    if (useLanes && col === 0) {
      const groups = [...lanes.map((name) => inCol.filter((c) => c.lane === name)), inCol.filter((c) => !lanes.includes(c.lane))];
      for (const group of groups) {
        if (!group.length) continue;
        const index = slots.push({ lane: true }) - 1;
        for (const c of group) slotOf.set(c.id, index);
      }
    } else {
      const index = slots.push({ lane: false }) - 1;
      for (const c of inCol) slotOf.set(c.id, index);
    }
  }

  // x per slot: 248 apart, plus the gutter before the first non-lane slot after lanes.
  const xs = [];
  let x = 0;
  slots.forEach((slot, i) => {
    if (i > 0) x += COL_STEP + (!slot.lane && slots[i - 1].lane ? LANE_GUTTER : 0);
    xs.push(x);
  });

  const boxes = {};
  const rowsIn = new Map();
  for (const c of cards) {
    const slot = slotOf.get(c.id);
    const row = rowsIn.get(slot) || 0;
    rowsIn.set(slot, row + 1);
    boxes[c.id] = { x: round1(xs[slot]), y: round1(TOP + row * ROW_STEP), w: CARD_W, h: CARD_H, column: slot };
  }
  const maxRows = Math.max(0, ...rowsIn.values());
  const width = slots.length ? round1(xs[xs.length - 1] + CARD_W) : 0;
  const height = maxRows ? round1(TOP + (maxRows - 1) * ROW_STEP + CARD_H + BOTTOM) : 0;

  const arrows = [];
  for (const l of links) {
    const a = boxes[l.from];
    const b = boxes[l.to];
    if (!a || !b) continue;
    let x1, y1, x2, y2, d;
    if (a.column === b.column) {
      // Inside one column: bottom middle to top middle (or top to bottom when the target sits above).
      x1 = a.x + CARD_W / 2;
      x2 = b.x + CARD_W / 2;
      const down = b.y >= a.y;
      y1 = down ? a.y + CARD_H : a.y;
      y2 = down ? b.y : b.y + CARD_H;
      const bend = down ? 40 : -40;
      d = `M ${num(x1)} ${num(y1)} C ${num(x1)} ${num(y1 + bend)}, ${num(x2)} ${num(y2 - bend)}, ${num(x2)} ${num(y2)}`;
    } else if (b.x > a.x) {
      x1 = a.x + CARD_W;
      y1 = a.y + CARD_H / 2;
      x2 = b.x;
      y2 = b.y + CARD_H / 2;
      d = `M ${num(x1)} ${num(y1)} C ${num(x1 + 60)} ${num(y1)}, ${num(x2 - 60)} ${num(y2)}, ${num(x2)} ${num(y2)}`;
    } else {
      // A link back to the left: left edge to the target's right edge.
      x1 = a.x;
      y1 = a.y + CARD_H / 2;
      x2 = b.x + CARD_W;
      y2 = b.y + CARD_H / 2;
      d = `M ${num(x1)} ${num(y1)} C ${num(x1 - 60)} ${num(y1)}, ${num(x2 + 60)} ${num(y2)}, ${num(x2)} ${num(y2)}`;
    }
    arrows.push({ from: l.from, to: l.to, d, kind: kindOf(l), dashed: l.dashed === true, mid: { x: round1((x1 + x2) / 2), y: round1((y1 + y2) / 2) } });
  }
  return { width, height, boxes, arrows };
}
