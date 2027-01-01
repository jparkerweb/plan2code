// Plan2Code Web Console - a canvas board read, changed and written exactly one way: the file shape, the operations, free room, regions and what changed.
//
// The server, the page and the agent's script all load this one file, so it
// imports nothing, touches no file and no page, and only defines things.
// A board here is { meta, nodes, edges, extra, readOnly, refused }: the parts of
// one JSON Canvas 1.0 file. Whatever another tool wrote in it is kept.

export const FORMAT_VERSION = 1;
export const KINDS = ["text", "link", "image", "doc", "page", "board", "region"];
export const LAYOUTS = ["row", "column", "grid"];
/** The starters a board can remember as the one that built it. */
export const STARTER_IDS = Object.freeze(["key-docs", "feature-glance", "project-map"]);
export const DEFAULT_SIZE = {
  text: { width: 320, height: 200 },
  note: { width: 200, height: 200 },
  link: { width: 320, height: 80 },
  image: { width: 320, height: 240 },
  doc: { width: 420, height: 480 },
  page: { width: 640, height: 480 },
  board: { width: 320, height: 80 },
  region: { width: 480, height: 320 },
};

const GRID = 20; // found positions land on this grid
const GAP = 24; // kept free around a card when room is found
const PAD = 24; // inside a region's edges
const PAD_TOP = 40; // inside a region's top edge, where its label sits
const LAYOUT_GAP = 16; // between the members a layout lines up
const FREE_WIDTH = 1600; // the narrowest area searched for free room
const MIN_SIDE = 40;
export const TITLE_MAX = 80;
const NAME_MAX = 60; // a file name's stem, and a title made from an item
const ID = /^[0-9a-f]{16}$/;

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
// The + 0 turns -0 into 0, which is how it comes back from the file.
const int = (n) => Math.round(n) + 0;
const isRegion = (node) => node.type === "group";

// ---- the file ----

const META_KEYS = ["version", "id", "title", "feature", "starter"];
const PLACE_KEYS = ["x", "y", "width", "height"];
const TYPE_KEYS = {
  text: ["text"],
  file: ["file", "subpath"],
  link: ["url"],
  group: ["label", "background", "backgroundStyle"],
};
const EDGE_KEYS = ["id", "fromNode", "fromSide", "fromEnd", "toNode", "toSide", "toEnd", "color", "label"];

const nodeKeys = (node) => [
  "id", "type", ...PLACE_KEYS, "color",
  ...(hasOwn(TYPE_KEYS, node.type) ? TYPE_KEYS[node.type] : []),
  "p2cLook", "p2cLayout", "p2cBoard",
];

// Why a path in a board file is refused, or null. Paths run from the project's
// top folder (or the board's own folder) with forward slashes, and never leave it.
export function pathProblem(p) {
  if (typeof p !== "string" || !p.trim()) return "the path is empty";
  if (p.includes("\\")) return "the path has a backslash";
  if (/^(?:\/|~|[A-Za-z]:)/.test(p)) return "the path is absolute";
  if (p.split("/").includes("..")) return "the path climbs out with ..";
  return null;
}

// The endings each kind of file card takes.
const ENDINGS = {
  image: ["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "svg"],
  doc: ["md", "markdown"],
  page: ["html", "htm"],
};

/**
 * What a `file` node's path is, by where it lies and how it ends: "image" for
 * one of this board's pasted pictures or a picture ending, "doc", "page", else
 * "other". `boardId` may be left out for a project path.
 */
export function fileKind(path, boardId) {
  const p = String(path ?? "");
  if (boardId && p.startsWith(`${boardId}.pictures/`)) return "image";
  const ending = /\.([^./]+)$/.exec(p)?.[1].toLowerCase();
  return Object.keys(ENDINGS).find((kind) => ENDINGS[kind].includes(ending)) ?? "other";
}

const refusedIn = (nodes) => nodes.filter((n) => n.type === "file" && pathProblem(n.file)).map((n) => n.id);

// A board file's text, in any formatting, as { board, problems }. `board` is
// null when it cannot be read as a board. Never throws.
export function parseBoard(text) {
  const bad = (problem) => ({ board: null, problems: [problem] });
  if (typeof text !== "string") return bad("the board is not text");
  let raw;
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return bad("the file is not JSON");
  }
  if (!isObject(raw)) return bad("the file is not a board");
  if (!Array.isArray(raw.nodes)) return bad("the file has no list of nodes");
  if (raw.edges !== undefined && !Array.isArray(raw.edges)) return bad("edges is not a list");
  if (raw.plan2code !== undefined && !isObject(raw.plan2code)) return bad("plan2code is not an object");
  const { nodes, edges = [], plan2code: meta = {} } = raw;
  for (const [name, items] of [["nodes", nodes], ["edges", edges]]) {
    const at = items.findIndex((item) => !isObject(item));
    if (at >= 0) return bad(`${name}[${at}] is not an object`);
  }
  if (meta.version === undefined) meta.version = FORMAT_VERSION;
  // What is left is every other top-level key, still in the order read.
  delete raw.nodes;
  delete raw.edges;
  delete raw.plan2code;
  // A version that is not a number is one this console does not know either.
  const readOnly = !(Number(meta.version) <= FORMAT_VERSION);
  return { board: { meta, nodes, edges, extra: raw, readOnly, refused: refusedIn(nodes) }, problems: [] };
}

// One item as compact JSON: the keys in `first`, in that order, then the rest as
// read. Only a node's own place is rounded: on an arrow those names are unknown keys.
function writeItem(item, first) {
  const keys = [...first.filter((k) => hasOwn(item, k)), ...Object.keys(item).filter((k) => !first.includes(k))];
  const parts = [];
  for (const k of keys) {
    const v = first.includes(k) && PLACE_KEYS.includes(k) && Number.isFinite(item[k]) ? int(item[k]) : item[k];
    if (v !== undefined) parts.push(`${JSON.stringify(k)}:${JSON.stringify(v)}`);
  }
  return `{${parts.join(",")}}`;
}

// The file text in the fixed shape: one item per line, so a moved card is a one-line diff.
export function writeBoard(board) {
  const list = (items, keysOf) => items.map((item) => writeItem(item, keysOf(item))).join(",\n") + (items.length ? "\n" : "");
  const extra = board.extra || {};
  return [
    "{\n",
    `"plan2code":${writeItem(board.meta, META_KEYS)},\n`,
    `"nodes":[\n${list(board.nodes, nodeKeys)}],\n`,
    `"edges":[\n${list(board.edges, () => EDGE_KEYS)}]`,
    ...Object.keys(extra).filter((k) => extra[k] !== undefined).map((k) => `,\n${JSON.stringify(k)}:${JSON.stringify(extra[k])}`),
    "\n}\n",
  ].join("");
}

// ---- the file name ----

const RESERVED = /^(?:con|nul|prn|aux|com[1-9]|lpt[1-9])$/; // names Windows keeps for devices

const trimHyphens = (s) => s.replace(/^-+|-+$/g, "");

// A title as the first part of a file name. Letters of any alphabet stay.
export function fileStem(title) {
  const words = trimHyphens(String(title ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, "-"));
  const stem = trimHyphens([...words].slice(0, NAME_MAX).join("")) || "board";
  return RESERVED.test(stem) ? `${stem}-board` : stem;
}

// The file name for a title, with a number added while the name is in `taken`.
export function fileNameFor(title, taken = []) {
  const same = (name) => name.normalize("NFC").toLowerCase();
  const used = new Set([...taken].map(same));
  const stem = fileStem(title);
  let name = `${stem}.canvas`;
  for (let n = 2; used.has(same(name)); n++) name = `${stem}-${n}.canvas`;
  return name;
}

// ---- boxes ----

// Another tool's item may come without a place or a size: it is kept, and
// takes no part in finding room or in belonging to a region.
const hasBox = (node) => PLACE_KEYS.every((k) => Number.isFinite(node[k]));
const right = (node) => node.x + node.width;
const bottom = (node) => node.y + node.height;
const middleX = (node) => node.x + node.width / 2;
const middleY = (node) => node.y + node.height / 2;
const middleIn = (region, node) =>
  middleX(node) >= region.x && middleX(node) <= right(region) && middleY(node) >= region.y && middleY(node) <= bottom(region);
const snapUp = (n) => Math.ceil(n / GRID) * GRID + 0;
const nodeById = (board, id) => board.nodes.find((n) => n.id === id);
const regionById = (board, id) => {
  const node = nodeById(board, id);
  return node && isRegion(node) && hasBox(node) ? node : null;
};

// ---- free room ----

// The first x at or after `x` where a card of `size` clears every blocker in
// the row at `y`, and the same down a column. One pass in order is enough: a
// blocker already passed stays passed.
function slideRight(blockers, size, x, y) {
  const row = blockers.filter((b) => y < bottom(b) + GAP && y + size.height + GAP > b.y).sort((a, b) => a.x - b.x);
  for (const b of row) if (x < right(b) + GAP && x + size.width + GAP > b.x) x = snapUp(right(b) + GAP);
  return x;
}
function slideDown(blockers, size, x, y) {
  const column = blockers.filter((b) => x < right(b) + GAP && x + size.width + GAP > b.x).sort((a, b) => a.y - b.y);
  for (const b of column) if (y < bottom(b) + GAP && y + size.height + GAP > b.y) y = snapUp(bottom(b) + GAP);
  return y;
}

// The first free spot scanning left to right, then top to bottom. Going down,
// room can only open just under a blocker, so only those rows are tried.
function scan(blockers, size, left, top, maxRight, maxBottom) {
  const rows = new Set([top, ...blockers.map((b) => snapUp(bottom(b) + GAP)).filter((y) => y > top)]);
  for (const y of [...rows].sort((a, b) => a - b)) {
    if (y + size.height > maxBottom) break;
    const x = slideRight(blockers, size, left, y);
    if (x + size.width <= maxRight) return { x, y };
  }
  return null;
}

// Whether region `r` is in the way of a region placed by `target`. A bigger one
// the target's middle is in, as belonging goes, is not; and placing inside the
// target, only the regions already there are.
function blocksRegion(r, target, inside) {
  const around = middleIn(r, target) && r.width * r.height >= target.width * target.height;
  return !around && (!inside || middleIn(target, r));
}

// Where a new item of `size` goes, as { x, y }, or null when `place` names
// nothing on the board. It overlaps no card, and the same input always gives
// the same spot. Anywhere free keeps out of regions too, since a card that lands
// in one would belong to it, and a region (`size` is then the node itself) never
// lands on another one. "beside" keeps the other item's exact top and "below" its
// exact left, on the grid or not, so the two line up.
export function findRoom(board, size, place) {
  const placed = board.nodes.filter(hasBox);
  const at = place || {};
  const target = nodeById(board, at.in ?? at.beside ?? at.below);
  const blockers = placed.filter((n) => !isRegion(n) || (isRegion(size) && target && blocksRegion(n, target, at.in !== undefined)));
  if (at.x !== undefined || at.y !== undefined) {
    return Number.isFinite(at.x) && Number.isFinite(at.y) ? { x: int(at.x), y: int(at.y) } : null;
  }
  if (at.in !== undefined) {
    const region = regionById(board, at.in);
    if (!region) return null;
    const x = snapUp(region.x + PAD);
    const y = snapUp(region.y + PAD_TOP);
    const inside = scan(blockers, size, x, y, right(region) - PAD, bottom(region) - PAD);
    if (inside) return inside;
    const lowest = membersIn(board, region).reduce((low, n) => Math.max(low, snapUp(bottom(n) + GAP)), y);
    return { x, y: slideDown(blockers, size, x, lowest) };
  }
  if (at.beside !== undefined || at.below !== undefined) {
    const anchor = nodeById(board, at.beside ?? at.below);
    if (!anchor || !hasBox(anchor)) return null;
    if (at.beside !== undefined) {
      const x = snapUp(right(anchor) + GAP);
      return { x, y: slideDown(blockers, size, x, int(anchor.y)) };
    }
    const y = snapUp(bottom(anchor) + GAP);
    return { x: slideRight(blockers, size, int(anchor.x), y), y };
  }
  if (!placed.length) return { x: 0, y: 0 };
  const edge = (pick, of) => placed.reduce((m, n) => pick(m, of(n)), of(placed[0]));
  const minX = edge(Math.min, (n) => n.x);
  const left = snapUp(minX);
  const maxRight = Math.max(edge(Math.max, right), minX + FREE_WIDTH, left + size.width);
  return scan(placed, size, left, snapUp(edge(Math.min, (n) => n.y)), maxRight, Infinity);
}

// ---- regions ----

// The region a card belongs to: the smallest one its middle is inside, and of
// two the same size the one in front. Belonging is never stored.
function regionOf(regions, node) {
  let best = null;
  for (const r of regions) {
    if (middleIn(r, node) && (!best || r.width * r.height <= best.width * best.height)) best = r;
  }
  return best;
}

function membersIn(board, region) {
  const regions = board.nodes.filter((n) => isRegion(n) && hasBox(n));
  return board.nodes.filter((n) => !isRegion(n) && hasBox(n) && regionOf(regions, n) === region);
}

// The ids of the cards that belong to a region.
export function membersOf(board, regionId) {
  const region = regionById(board, regionId);
  return region ? membersIn(board, region).map((n) => n.id) : [];
}

// A region only ever grows to hold what is in it.
function growAround(region, maxRight, maxBottom) {
  region.width = Math.max(region.width, int(maxRight + PAD - region.x));
  region.height = Math.max(region.height, int(maxBottom + PAD - region.y));
}

// Members as the rows of a grid, read as a person would: a card is in the row
// above it while its top is over the middle of a card there.
export function gridOrder(members) {
  const rows = [];
  for (const n of [...members].sort((a, b) => a.y - b.y)) {
    const row = rows.at(-1);
    if (row && n.y < Math.max(...row.map(middleY))) row.push(n);
    else rows.push([n]);
  }
  return rows.flatMap((row) => row.sort((a, b) => middleX(a) - middleX(b)));
}

// Lines a region's members up when it has a layout, and grows it to fit.
// Changes the board it is given, and says whether anything moved. `newId` names
// a card just put in the region: it counts as a member, and goes last, wherever it is.
export function layoutRegion(board, regionId, newId) {
  const region = regionById(board, regionId);
  if (!region || !LAYOUTS.includes(region.p2cLayout)) return false;
  // Where the new card happens to be says nothing, so it takes no part in the sort.
  const added = newId === undefined ? undefined : nodeById(board, newId);
  const sorted = membersIn(board, region).filter((n) => n !== added);
  const members = added ? [...sorted, added] : sorted;
  if (!members.length) return false;
  const before = JSON.stringify([region, members]);
  const layout = region.p2cLayout;
  let order;
  if (layout === "grid") order = gridOrder(sorted);
  else if (layout === "row") order = [...sorted].sort((a, b) => middleX(a) - middleX(b) || a.y - b.y);
  else order = [...sorted].sort((a, b) => middleY(a) - middleY(b) || a.x - b.x);
  if (added) order.push(added);

  const columns = layout === "row" ? order.length : layout === "column" ? 1 : Math.ceil(Math.sqrt(order.length));
  const widths = Array(columns).fill(0);
  order.forEach((n, i) => (widths[i % columns] = Math.max(widths[i % columns], n.width)));
  let y = region.y + PAD_TOP;
  for (let i = 0; i < order.length; i += columns) {
    const row = order.slice(i, i + columns);
    let x = region.x + PAD;
    row.forEach((n, column) => {
      n.x = int(x);
      n.y = int(y);
      x += widths[column] + LAYOUT_GAP;
    });
    y += Math.max(...row.map((n) => n.height)) + LAYOUT_GAP;
  }
  growAround(region, Math.max(...order.map(right)), Math.max(...order.map(bottom)));
  return JSON.stringify([region, members]) !== before;
}

// Each region with a layout, with its members and where they sit in it. A
// region that moves with its members reads the same.
function layoutStates(board) {
  const states = new Map();
  for (const r of board.nodes.filter((n) => isRegion(n) && hasBox(n) && LAYOUTS.includes(n.p2cLayout))) {
    const members = membersIn(board, r).map((n) => [n.id, n.x - r.x, n.y - r.y, n.width, n.height]);
    states.set(r.id, JSON.stringify([r.p2cLayout, r.width, r.height, members]));
  }
  return states;
}

// Lines up again every region an operation touched. A region that grows can
// take in a card beside it, so each is lined up until nothing moves; the
// limits only stop two overlapping regions from passing a card back and forth.
const SETTLE_PASSES = 5;
function settleLayouts(board, before) {
  let was = before;
  for (let pass = 0; pass < SETTLE_PASSES; pass++) {
    const now = layoutStates(board);
    const changed = [...now.keys()].filter((id) => now.get(id) !== was.get(id));
    if (!changed.length) return;
    for (const id of changed) for (let i = 0; i <= board.nodes.length && layoutRegion(board, id); i++);
    const after = layoutStates(board);
    for (const id of changed) now.set(id, after.get(id));
    was = now;
  }
}

// ---- operations ----

// A problem in one operation, told apart from a fault in this file.
class OpProblem extends Error {}
const fail = (message) => {
  throw new OpProblem(message);
};

/** The id of the board a link card points at, or null: a `text` node with any other value is a plain text card. */
export const linkedBoard = (node) => (node.type === "text" && typeof node.p2cBoard === "string" && ID.test(node.p2cBoard) ? node.p2cBoard : null);

const NODE_KIND = { text: "text", link: "link", group: "region" };
const NODE_TYPE = { text: "text", link: "link", image: "file", doc: "file", page: "file", board: "text", region: "group" };
const KIND_FIELDS = {
  text: ["text", "look", "color"],
  link: ["url", "color"],
  image: ["file", "color"],
  doc: ["file", "color"],
  page: ["file", "color"],
  board: ["board", "text", "color"],
  region: ["label", "layout", "color"],
};

// The kind a node on the board is edited as, or null for one this file does not draw.
function kindOfNode(node, boardId) {
  if (node.type === "file") {
    const kind = fileKind(node.file, boardId);
    return kind === "other" ? null : kind;
  }
  if (linkedBoard(node)) return "board";
  return hasOwn(NODE_KIND, node.type) ? NODE_KIND[node.type] : null;
}

function onlyFields(op, allowed, what) {
  const other = Object.keys(op).find((k) => k !== "op" && op[k] !== undefined && !allowed.includes(k));
  if (other) fail(`"${other}" does not apply to ${what}`);
}

const string = (v, name) => (typeof v === "string" ? v : fail(`${name} must be text`));

function put(item, key, value) {
  if (value === "") delete item[key];
  else item[key] = value;
}

// Sets the fields an add or an edit gives, with one set of checks for both.
function setFields(item, op) {
  if (op.text !== undefined) item.text = string(op.text, "text");
  if (op.label !== undefined) put(item, "label", string(op.label, "label"));
  if (op.look !== undefined) {
    if (op.look !== "note" && op.look !== "card") fail('look must be "note" or "card"');
    put(item, "p2cLook", op.look === "note" ? "note" : "");
  }
  if (op.layout !== undefined) {
    if (op.layout !== "free" && !LAYOUTS.includes(op.layout)) fail(`layout must be "free", "${LAYOUTS.join('", "')}"`);
    put(item, "p2cLayout", op.layout === "free" ? "" : op.layout);
  }
  if (op.color !== undefined) {
    if (typeof op.color !== "string" || !/^(?:[1-6]|#[0-9a-f]{6})?$/i.test(op.color)) fail('color must be "1" to "6" or "#rrggbb"');
    put(item, "color", op.color);
  }
  if (op.url !== undefined) {
    if (!/^https?:\/\/./i.test(string(op.url, "url"))) fail("url must start with http:// or https://");
    item.url = op.url;
  }
  if (op.file !== undefined) {
    const problem = pathProblem(op.file);
    if (problem) fail(problem);
    item.file = op.file;
  }
}

function side(v, name) {
  if (!Number.isFinite(v) || int(v) < MIN_SIDE || !Number.isSafeInteger(int(v))) fail(`${name} must be a number, at least ${MIN_SIDE}`);
  return int(v);
}

function position(v, name) {
  if (!Number.isFinite(v) || !Number.isSafeInteger(int(v))) fail(`${name} must be a number`);
  return int(v);
}

// One run of a list: the board being changed, the names given so far, the id
// source, and the card this operation put in a region with a layout (`placed`).
class Run {
  constructor(board, newId) {
    this.board = board;
    this.newId = newId;
    this.names = new Map();
    this.placed = undefined;
  }

  inUse(id) {
    return this.board.nodes.some((n) => n.id === id) || this.board.edges.some((e) => e.id === id);
  }

  idFor(op) {
    if (op.id !== undefined) {
      if (typeof op.id !== "string" || !ID.test(op.id)) fail("id must be 16 lowercase hex characters");
      if (this.inUse(op.id)) fail(`the id "${op.id}" is already in use`);
      return op.id;
    }
    for (let tries = 0; tries < 100; tries++) {
      const id = this.newId();
      if (!this.inUse(id)) return id;
    }
    return fail("no unused id could be made");
  }

  // Names an item. A name never looks like an id, so a reference means one thing.
  name(op, id) {
    if (op.as === undefined) return;
    if (typeof op.as !== "string" || !op.as.trim()) fail("as must be a name");
    if (this.names.has(op.as)) fail(`the name "${op.as}" is already used in this list`);
    if (ID.test(op.as) || this.inUse(op.as)) fail(`the name "${op.as}" is an id`);
    this.names.set(op.as, id);
  }

  // The item an id or a name stands for, as { node } or { edge }.
  item(ref) {
    const id = this.names.has(ref) ? this.names.get(ref) : ref;
    if (typeof id === "string" && id) {
      const node = nodeById(this.board, id);
      if (node) return { node };
      const edge = this.board.edges.find((e) => e.id === id);
      if (edge) return { edge };
    }
    return fail(`there is no item "${ref}" (a name works only after the operation that gives it)`);
  }

  node(ref, what) {
    return this.item(ref).node || fail(`"${ref}" is an arrow: ${what}`);
  }

  // Puts `node` where `place` says. `moving` is what travels with it, which
  // takes up no room and cannot be what it is placed by.
  settle(node, place = { free: true }, moving = [node]) {
    if (!isObject(place)) fail("place must be an object");
    const form = Object.keys(place).filter((k) => place[k] !== undefined).sort().join();
    let at = place;
    let region = null;
    if (form === "x,y") at = { x: position(place.x, "x"), y: position(place.y, "y") };
    else if (form === "in" || form === "beside" || form === "below") {
      const target = this.node(place[form], "place goes by a card or a region");
      if (moving.includes(target)) fail(`"${place[form]}" is what is being placed, or moves with it`);
      if (form === "in" && !isRegion(target)) fail(`"${place[form]}" is not a region`);
      if (!hasBox(target)) fail(`"${place[form]}" has no position of its own`);
      if (form === "in") region = target;
      at = { [form]: target.id };
    } else if (form !== "free" || place.free !== true) fail("place must be one of { x, y }, { in }, { beside }, { below } or { free: true }");
    // A layout decides where its members sit, so no room is looked for: apply()
    // lines the card up as the region's last one.
    if (region && LAYOUTS.includes(region.p2cLayout) && !isRegion(node)) {
      this.placed = { region: region.id, node: node.id };
      return { x: int(region.x), y: int(region.y) };
    }
    const others = { ...this.board, nodes: this.board.nodes.filter((n) => !moving.includes(n)) };
    const spot = findRoom(others, node, at);
    if (region) growAround(region, spot.x + node.width, spot.y + node.height);
    return spot;
  }

  add(op) {
    if (!KINDS.includes(op.kind)) fail(`kind must be one of ${KINDS.join(", ")}`);
    onlyFields(op, ["kind", "id", "as", "place", "width", "height", ...KIND_FIELDS[op.kind]], `a new ${op.kind}`);
    const { nodes } = this.board;
    const size = DEFAULT_SIZE[op.look === "note" ? "note" : op.kind];
    const node = {
      id: this.idFor(op),
      type: NODE_TYPE[op.kind],
      x: 0,
      y: 0,
      width: side(op.width ?? size.width, "width"),
      height: side(op.height ?? size.height, "height"),
    };
    if (op.kind === "text") node.text = "";
    if (op.kind === "link" && op.url === undefined) fail("a link needs a url");
    if (op.kind === "board") {
      if (typeof op.board !== "string" || !ID.test(op.board)) fail("a board link needs board: the 16-character id of a board");
      node.text = "";
      node.p2cBoard = op.board;
    }
    if (NODE_TYPE[op.kind] === "file" && op.file === undefined) fail(`${op.kind === "image" ? "an" : "a"} ${op.kind} needs a file`);
    setFields(node, op);
    if (node.type === "file" && fileKind(node.file, this.board.meta.id) !== op.kind) {
      fail(`${op.kind === "image" ? "an" : "a"} ${op.kind} needs a file ending in ${ENDINGS[op.kind].map((e) => `.${e}`).join(", ")}`);
    }
    Object.assign(node, this.settle(node, op.place));
    this.name(op, node.id);
    // Regions sit behind cards, and the array runs from back to front.
    const firstCard = nodes.findIndex((n) => !isRegion(n));
    if (isRegion(node) && firstCard >= 0) nodes.splice(firstCard, 0, node);
    else nodes.push(node);
  }

  edit(op) {
    const { node, edge } = this.item(op.id);
    const kind = node ? kindOfNode(node, this.board.meta.id) : null;
    if (edge) onlyFields(op, ["id", "label", "color"], "an arrow");
    else if (!kind) onlyFields(op, ["id", "color"], "this kind of item");
    // What a file card or a board link points at never changes: delete it and add another.
    else onlyFields(op, ["id", ...KIND_FIELDS[kind].filter((f) => f !== "file" && f !== "board")], `an edit of a ${kind === "board" ? "board link" : kind}`);
    setFields(node || edge, op);
  }

  move(op) {
    onlyFields(op, ["id", "x", "y", "place"], "a move");
    const node = this.node(op.id, "it follows the items it joins");
    const byPlace = op.place !== undefined;
    if (byPlace === (op.x !== undefined || op.y !== undefined)) fail("a move needs either x and y, or a place");
    if (byPlace && !hasBox(node)) fail(`"${op.id}" has no position of its own`);
    const members = isRegion(node) && hasBox(node) ? membersIn(this.board, node) : [];
    const to = byPlace ? this.settle(node, op.place, [node, ...members]) : { x: position(op.x, "x"), y: position(op.y, "y") };
    const by = { x: to.x - node.x, y: to.y - node.y };
    for (const n of members) {
      n.x = int(n.x + by.x);
      n.y = int(n.y + by.y);
    }
    Object.assign(node, to);
  }

  resize(op) {
    onlyFields(op, ["id", "width", "height"], "a resize");
    const node = this.node(op.id, "it has no size");
    const size = { width: side(op.width, "width"), height: side(op.height, "height") };
    // A card made much bigger can put its middle outside its region: one with a
    // layout grows first, so the card stays in it.
    const home = isRegion(node) || !hasBox(node) ? null : regionOf(this.board.nodes.filter((n) => isRegion(n) && hasBox(n)), node);
    Object.assign(node, size);
    if (home && LAYOUTS.includes(home.p2cLayout)) growAround(home, right(node), bottom(node));
  }

  connect(op) {
    onlyFields(op, ["from", "to", "label", "id", "as"], "a connect");
    const from = this.node(op.from, "an arrow joins two items, never another arrow").id;
    const to = this.node(op.to, "an arrow joins two items, never another arrow").id;
    if (from === to) fail("an arrow joins two different items");
    if (this.board.edges.some((e) => e.fromNode === from && e.toNode === to)) fail(`an arrow already runs from "${op.from}" to "${op.to}"`);
    const edge = { id: this.idFor(op), fromNode: from, toNode: to, toEnd: "arrow" };
    setFields(edge, { label: op.label });
    this.name(op, edge.id);
    this.board.edges.push(edge);
  }

  delete(op) {
    onlyFields(op, ["id"], "a delete");
    const { node, edge } = this.item(op.id);
    if (node) this.board.nodes = this.board.nodes.filter((n) => n !== node);
    this.board.edges = this.board.edges.filter((e) => (node ? e.fromNode !== node.id && e.toNode !== node.id : e !== edge));
  }

  setBoard(op) {
    onlyFields(op, ["title", "feature", "starter"], "the board");
    if (op.title === undefined && op.feature === undefined && op.starter === undefined) fail("the board operation needs a title, a feature or a starter");
    const { meta } = this.board;
    if (op.title !== undefined) {
      const title = string(op.title, "title").trim();
      if (!title || [...title].length > TITLE_MAX) fail(`title must be 1 to ${TITLE_MAX} characters`);
      meta.title = title;
    }
    if (op.feature !== undefined) {
      const feature = string(op.feature, "feature").trim();
      if (feature === "." || /[/\\]|\.\./.test(feature)) fail("feature must be one folder name");
      put(meta, "feature", feature);
    }
    if (op.starter !== undefined) {
      if (op.starter !== "" && !STARTER_IDS.includes(op.starter)) fail(`starter must be "${STARTER_IDS.join('", "')}" or ""`);
      put(meta, "starter", op.starter);
    }
  }

  apply(op) {
    if (!isObject(op)) fail("the operation is not an object");
    const before = layoutStates(this.board);
    this.placed = undefined;
    switch (op.op) {
      case "add": this.add(op); break;
      case "edit":
        this.edit(op);
        // Setting a layout lines the region up even when it had that layout already.
        if (op.layout !== undefined) before.delete(this.item(op.id).node.id);
        break;
      case "move": this.move(op); break;
      case "resize": this.resize(op); break;
      case "connect": this.connect(op); break;
      case "delete": this.delete(op); break;
      case "board": this.setBoard(op); break;
      default: fail(`there is no operation "${op.op}"`);
    }
    if (this.placed) layoutRegion(this.board, this.placed.region, this.placed.node);
    settleLayouts(this.board, before);
  }
}

// Applies a list of operations to a copy of the board: all of them, or none
// and the first problem, with the operation's position from 0.
export function applyOps(board, ops, { newId } = {}) {
  const refuse = (at, message) => ({ ok: false, problems: [{ at, message }] });
  if (board.readOnly) return refuse(0, "newer");
  if (!Array.isArray(ops)) return refuse(0, "the operations are not a list");
  const copy = JSON.parse(JSON.stringify(board));
  copy.meta = copy.meta || {};
  const run = new Run(copy, newId);
  for (const [at, op] of ops.entries()) {
    try {
      run.apply(op);
    } catch (e) {
      if (e instanceof OpProblem) return refuse(at, e.message);
      throw e;
    }
  }
  copy.refused = refusedIn(copy.nodes);
  return { ok: true, board: copy, touched: differences(board, copy).map((d) => d.id), names: Object.fromEntries(run.names) };
}

// ---- what changed ----

// Every node and edge that is not the same on both boards, as { id, before, after },
// the ones still there first. Two items of another tool that share an id are
// told apart by their order.
function differences(before, after) {
  const index = (board) => {
    const items = new Map();
    const seen = new Map();
    for (const [list, item] of [...board.nodes.map((n) => ["node", n]), ...board.edges.map((e) => ["edge", e])]) {
      const key = `${list} ${item.id}`;
      seen.set(key, (seen.get(key) || 0) + 1);
      items.set(`${key} ${seen.get(key)}`, item);
    }
    return items;
  };
  const was = index(before);
  const now = index(after);
  const out = [];
  for (const [key, item] of now) {
    const old = was.get(key) || null;
    if (!old || changedKeys(old, item).length) out.push({ id: item.id, before: old, after: item });
  }
  for (const [key, item] of was) if (!now.has(key)) out.push({ id: item.id, before: item, after: null });
  return out;
}

// The keys whose values differ. A node's place is compared as the file writes it.
function changedKeys(a, b) {
  const text = (item, k) => JSON.stringify(!isArrow(item) && PLACE_KEYS.includes(k) && Number.isFinite(item[k]) ? int(item[k]) : item[k]);
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => text(a, k) !== text(b, k));
}

const CHANGES = [
  ["moved", ["x", "y"]],
  ["resized", ["width", "height"]],
  ["reworded", ["text", "label", "url"]],
  ["recolored", ["color"]],
];

function changeOf(before, after) {
  if (!before) return "added";
  if (!after) return "removed";
  const keys = changedKeys(before, after);
  const found = CHANGES.find(([, only]) => keys.every((k) => only.includes(k)));
  return found ? found[0] : "changed";
}

// A line of Markdown as plain words, or "" when it holds only marks.
function plainLine(line) {
  let s = line.slice(0, 500).trim();
  if (/^(?:`{3}|~{3})/.test(s) || /^(?:[-*_=]\s*){3,}$/.test(s)) return "";
  for (let was = null; was !== s; ) {
    was = s;
    s = s.replace(/^(?:#{1,6}(?:\s+|$)|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d{1,9}[.)]\s+)/, "");
  }
  s = s.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");
  // Twice, for bold inside italic. An underscore inside a word is not a mark.
  for (let i = 0; i < 2; i++) {
    s = s.replace(/(\*{1,3}|~~|`+)(\S(?:.*?\S)?)\1/g, "$2");
    s = s.replace(/(^|[^\p{L}\p{N}_])(_{1,3})(\S(?:.*?\S)?)\2(?![\p{L}\p{N}_])/gu, "$1$3");
  }
  return s.replace(/\s+/g, " ").trim();
}

// An arrow may carry an unknown `type` of another tool; no node names two ends.
export const isArrow = (item) => item.fromNode !== undefined && item.toNode !== undefined;

// What an item is called in a list of changes.
export function titleOf(item) {
  if (isArrow(item)) return item.label || "Arrow";
  if (isRegion(item)) return item.label || "Region";
  if (item.type === "link") return item.url || "Link";
  if (item.type === "file") return String(item.file ?? "").split(/[/\\]/).pop() || "File";
  if (item.type === "text") {
    for (const line of String(item.text ?? "").split(/\r?\n/)) {
      const words = plainLine(line);
      if (words) return [...words].slice(0, NAME_MAX).join("").trim();
    }
    return item.p2cLook === "note" ? "Note" : "Card";
  }
  return "Item";
}

const SUMMARY_ORDER = ["added", "removed", "moved", "resized", "reworded", "recolored", "changed"];

// The counts as one sentence, or "" with no change. The noun is said once and
// again only where it changes, so "removed 1" never reads as the wrong thing.
function summaryOf(cards) {
  let said = null;
  const parts = [];
  for (const change of SUMMARY_ORDER) {
    const items = cards.filter((c) => c.change === change).map((c) => c.after || c.before);
    if (!items.length) continue;
    const noun = items.every(isArrow) ? "arrow" : items.every(isRegion) ? "region" : "card";
    parts.push(`${change} ${items.length}${noun === said ? "" : ` ${noun}${items.length === 1 ? "" : "s"}`}`);
    said = noun;
  }
  const sentence = parts.join(", ");
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

// What differs between two boards: one entry per node or edge, and the counts.
export function compare(before, after) {
  const cards = differences(before, after).map((d) => ({
    id: d.id,
    title: titleOf(d.after || d.before),
    change: changeOf(d.before, d.after),
    before: d.before,
    after: d.after,
  }));
  return { cards, summary: summaryOf(cards) };
}
