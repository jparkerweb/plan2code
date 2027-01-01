// Plan2Code Web Console - where a canvas board's arrows run: from the edge of one item to the edge of another, with a head and a place for the label.
//
// Plain math on { x, y, width, height } boxes, tested without a browser.
// canvas/arrows.js is what turns these numbers into lines on the page.

const BACK = 4; // between an arrow's end and the edge it points at

const middle = (r) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });

// The sides another tool may have tied an arrow to. No prototype: a file can hold any word there.
const SIDES = {
  __proto__: null,
  top: (r) => ({ x: r.x + r.width / 2, y: r.y }),
  right: (r) => ({ x: r.x + r.width, y: r.y + r.height / 2 }),
  bottom: (r) => ({ x: r.x + r.width / 2, y: r.y + r.height }),
  left: (r) => ({ x: r.x, y: r.y + r.height / 2 }),
};

/** Where the line from the middle of `rect` toward the point `toward` leaves the rectangle. */
export function edgePoint(rect, toward) {
  const from = middle(rect);
  const dx = toward.x - from.x;
  const dy = toward.y - from.y;
  const by = Math.min(dx ? rect.width / 2 / Math.abs(dx) : Infinity, dy ? rect.height / 2 / Math.abs(dy) : Infinity);
  return by === Infinity ? from : { x: from.x + dx * by, y: from.y + dy * by };
}

/** The line from one rectangle's edge to the other's, or null when there is no room for one between them. */
export function arrowLine(from, to, { fromSide, toSide } = {}) {
  const start = SIDES[fromSide]?.(from);
  const end = SIDES[toSide]?.(to);
  const a = start ?? middle(from);
  const b = end ?? middle(to);
  const far = Math.hypot(b.x - a.x, b.y - a.y);
  if (!far) return null;
  const ux = (b.x - a.x) / far;
  const uy = (b.y - a.y) / far;
  const p = start ?? edgePoint(from, b);
  const q = end ?? edgePoint(to, a);
  // Measured along the way it runs: negative where the rectangles overlap.
  if ((q.x - p.x) * ux + (q.y - p.y) * uy <= BACK * 2) return null;
  return { x1: p.x + ux * BACK, y1: p.y + uy * BACK, x2: q.x - ux * BACK, y2: q.y - uy * BACK };
}

/** The head at the line's far end: its tip, then the two corners behind it. */
export function arrowHead({ x1, y1, x2, y2 }, size) {
  const long = Math.hypot(x2 - x1, y2 - y1) || 1;
  const ux = (x2 - x1) / long;
  const uy = (y2 - y1) / long;
  const back = { x: x2 - ux * size, y: y2 - uy * size };
  const half = size / 2;
  return [
    { x: x2, y: y2 },
    { x: back.x - uy * half, y: back.y + ux * half },
    { x: back.x + uy * half, y: back.y - ux * half },
  ];
}

/** The middle of the line. */
export const labelPoint = ({ x1, y1, x2, y2 }) => ({ x: (x1 + x2) / 2, y: (y1 + y2) / 2 });

/** The box a drawing of the line needs, with `pad` around it for the head and the line's own width. */
export const lineBox = ({ x1, y1, x2, y2 }, pad) => ({
  x: Math.min(x1, x2) - pad,
  y: Math.min(y1, y2) - pad,
  width: Math.abs(x2 - x1) + pad * 2,
  height: Math.abs(y2 - y1) + pad * 2,
});
