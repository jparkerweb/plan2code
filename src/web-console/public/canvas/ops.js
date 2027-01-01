// Plan2Code Web Console - the one path every change to a canvas board takes: shown at once through the shared core, then saved by the server.
//
// The server runs the same operations through the same core, and it wins: a
// change it refuses is taken back off the screen and the board is read again.
// One request per board is on its way at a time, each made from the
// fingerprint the last one answered.
//
// Only defines, and touches no page object, so its rules are tested without a browser.

import { postJson } from "../net.js";
import { marked } from "../vendor/marked.esm.js";
import { applyOps, findRoom, gridOrder, membersOf } from "./board-core.js";
import { boxOf } from "./layer.js";
import { overlaps } from "./selection.js";
import { cachedBoard, fingerprintOf, freeBoard, holdBoard, markStale, outcome, showBoard } from "./store.js";

const OPS_MAX = 500; // in one request, as board-routes.mjs allows
const GRID = 20; // the core puts found positions on it

const REFUSED = {
  stale: "That change was not saved: the board changed in the meantime.",
  locked: "", // the lock's own strip says it
  newer: "This board was saved by a newer Plan2Code. Update to edit it.",
};
export const NEWER = REFUSED.newer;
export const WAIT = "Wait for the agent to finish.";
const RETRIED = ["stale", "locked"]; // a card's editor sends its words again after these
const MISSED = "That change was not saved: the agent was changing the board.";
const NOT_SAVED = "That change could not be saved.";

let hear = () => {};

/** `fn(line)` is handed each line to show over the board. */
export function onLine(fn) {
  hear = fn;
}
export const tellLine = (line) => line && hear(line);

const sentence = (text) => `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? "" : "."}`;

/* ------------------------------------------------------------- pure parts */

/** A new item's id: 16 lowercase hex characters. */
export function newId() {
  return [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The operations with an id on every one that makes an item, so the page and the server name it the same. */
export const withIds = (ops, make = newId) => ops.map((op) => ((op.op === "add" || op.op === "connect") && op.id === undefined ? { ...op, id: make() } : op));

// Whether each task box of a Markdown text is ticked, in the order drawn.
function taskBoxes(text) {
  const boxes = [];
  marked.walkTokens(marked.lexer(text), (t) => t.type === "list_item" && t.task && boxes.push(Boolean(t.checked)));
  return boxes;
}

/**
 * The text with its `index`th task box flipped, or the text as it was when it
 * has no such box. What only looks like one, in a code block, is not counted:
 * the parser that draws the card says which mark is that box.
 */
export function toggleTick(text, index) {
  const was = taskBoxes(text);
  if (!(index in was)) return text;
  const want = was.map((on, i) => (i === index ? !on : on)).join();
  // No lookbehind: WebKit before Safari 16.4 cannot parse one, and then no page script starts.
  for (const m of text.matchAll(/(?:^|[ \t>])(?:[-*+]|\d{1,9}[.)])[ \t]+\[([ xX])\]/gm)) {
    const at = m.index + m[0].length - 3;
    const next = `${text.slice(0, at)}[${m[1] === " " ? "x" : " "}]${text.slice(at + 3)}`;
    if (taskBoxes(next).join() === want) return next;
  }
  return text;
}

/**
 * One move per item that was dragged by `dx`, `dy`, in an order that drops
 * nothing in a region on the way: a region with a layout lines up and grows
 * around any card whose middle is in it, even for one move. So what another item
 * would land on goes before that item. Loose cards otherwise go in reading order,
 * so a region they are dropped in lines them up as they were. The cards in a
 * dragged region go along with it, and their own moves come last, to say where
 * they end up; of several regions, every card in them gets one.
 */
export function moveOps(board, ids, dx, dy) {
  const picked = board.nodes.filter((n) => ids.includes(n.id));
  const regions = picked.filter((n) => n.type === "group");
  const inside = new Set(regions.flatMap((r) => membersOf(board, r.id)));
  // A region's box, or a card's middle, which is what says where it belongs.
  const spots = new Map(picked.map((n) => {
    const { x, y, width, height } = boxOf(n);
    return [n, n.type === "group" ? { x, y, width, height } : { x: x + width / 2, y: y + height / 2, width: 0, height: 0 }];
  }));
  const ahead = (n) => {
    const { x, y, width, height } = spots.get(n);
    return (x + width / 2) * dx + (y + height / 2) * dy;
  };
  // With a pixel to spare, for the rounding and for a middle on a region's edge.
  const landsOn = (n, other) => {
    const [a, b] = [spots.get(n), spots.get(other)];
    return overlaps({ ...a, x: a.x + dx, y: a.y + dy }, { x: b.x - 1, y: b.y - 1, width: b.width + 2, height: b.height + 2 });
  };
  const loose = picked.filter((n) => n.type !== "group" && !inside.has(n.id));
  const left = [...[...regions].sort((a, b) => ahead(b) - ahead(a)), ...gridOrder(loose)];
  const order = [];
  while (regions.length && left.length) {
    const free = left.findIndex((n) => !left.some((m) => m !== n && (n.type === "group" || m.type === "group") && landsOn(n, m)));
    order.push(...left.splice(Math.max(free, 0), 1)); // regions that overlap may each be in the other's way
  }
  const cards = board.nodes.filter((n) => inside.has(n.id) && (regions.length > 1 || ids.includes(n.id)));
  return [...order, ...left, ...cards].map((n) => {
    const { x, y } = boxOf(n);
    return { op: "move", id: n.id, x: Math.round(x + dx), y: Math.round(y + dy) };
  });
}

/** What moves when `ids` do: a region brings the cards in it. */
export const movingWith = (board, ids) => [...new Set(ids.flatMap((id) => [id, ...membersOf(board, id)]))];

/**
 * Free room for a card of `size` near `center`: the nearer of the first free
 * spot to the right of it and the first one below it.
 */
export function roomAt(board, size, center) {
  const snap = (n) => Math.ceil(n / GRID) * GRID;
  const x = snap(center.x - size.width / 2);
  const y = snap(center.y - size.height / 2);
  // A point the core can place by; two steps before it, the core's own gap lands on it.
  const from = (place, at) => findRoom({ ...board, nodes: [...board.nodes, { id: "here", type: "text", width: 0, height: 0, ...at }] }, size, { [place]: "here" });
  const spots = [from("below", { x, y: y - GRID * 2 }), from("beside", { x: x - GRID * 2, y })];
  const far = (s) => Math.hypot(s.x - x, s.y - y);
  return far(spots[1]) < far(spots[0]) ? spots[1] : spots[0];
}

/* ---------------------------------------------------------------- saving */

// board id -> { jobs, fingerprint, base }: the changes on their way, the
// fingerprint the next one is made from, and the board as last saved.
const queues = new Map();

const agentHas = (id) => cachedBoard(id)?.lock?.by === "agent";

const waiters = new Map(); // board id -> what waits for its queue to empty

/** Resolves once no change to the board is on its way, and the page's copy is right again. */
export function settled(id) {
  if (!queues.has(id)) return Promise.resolve();
  return new Promise((resolve) => waiters.set(id, [...(waiters.get(id) ?? []), resolve]));
}

function queue(id, job) {
  const saved = new Promise((resolve) => (job.done = resolve));
  const running = queues.get(id);
  if (running) running.jobs.push(job);
  else {
    const { board, fingerprint } = cachedBoard(id);
    const q = { jobs: [job], fingerprint, base: board };
    queues.set(id, q);
    holdBoard(id);
    run(id, q);
  }
  return saved;
}

// The jobs that go in the next request: a change of the board itself goes
// alone, so what is wrong with a title never takes a card's change with it.
function nextBatch(jobs) {
  const batch = [jobs.shift()];
  let count = batch[0].ops.length;
  while (batch[0].after && jobs[0]?.after && count + jobs[0].ops.length <= OPS_MAX) {
    count += jobs[0].ops.length;
    batch.push(jobs.shift());
  }
  return batch;
}

async function run(id, q) {
  const ended = []; // [job, what it came to], told once the page's copy is right again
  let again = false; // the page's copy lacks something only the server has
  let missed = false; // a change came while the agent had the board
  while (q.jobs.length) {
    const batch = nextBatch(q.jobs);
    const came = outcome(await postJson(batch[0].path ?? "board/ops", { id, fingerprint: q.fingerprint, ...(batch[0].body ?? { ops: batch.flatMap((j) => j.ops) }) }));
    ended.push(...batch.map((j) => [j, came]));
    if (came.ok) {
      q.fingerprint = came.fingerprint;
      if (batch[0].after) q.base = batch.at(-1).after;
      // Whether an undone set can still go back is the server's to say.
      if (!batch[0].after || cachedBoard(id)?.sets?.some((s) => s.state === "undone")) again = true;
    } else if (batch[0].after || came.refused) {
      const lost = [...batch, ...q.jobs.splice(0)];
      ended.push(...lost.slice(batch.length).map((j) => [j, came]));
      again = true;
      // With no file there is nothing to read again, so the page's copy keeps what the person did.
      // The save can find that out before the page has marked the board lost.
      if (came.refused !== "missing" && !cachedBoard(id)?.lost) showBoard(id, q.base);
      if (lost.some((j) => j.after && !(j.retried && RETRIED.includes(came.refused)))) {
        tellLine(REFUSED[came.refused] ?? NOT_SAVED);
        missed ||= came.refused === "locked";
      }
    }
  }
  queues.delete(id);
  await freeBoard(id, q.fingerprint, again);
  if (missed && !agentHas(id)) tellLine(MISSED); // the lock is over already, so no strip says it
  for (const [job, came] of ended) job.done(came);
  if (queues.has(id)) return; // changed again meanwhile
  (waiters.get(id) ?? []).forEach((resolve) => resolve());
  waiters.delete(id);
}

/**
 * Changes an open board: on the screen now, on disk in its turn. Answers
 * { ok: true, ids, saved } with the operations' ids and a promise of how the
 * save went, or { ok: false, problems } with nothing changed. The first problem
 * is shown over the board, unless `quiet`: then the caller says it. `retried`
 * says the caller sends it again, or shows what was lost, when the board turns
 * out to have changed or to be locked: no line then says it was not saved.
 */
export function send(id, ops, { quiet = false, retried = false } = {}) {
  const have = cachedBoard(id);
  if (!have || !ops.length || agentHas(id)) return { ok: false, problems: [] };
  const list = withIds(ops);
  const jobs = []; // as many requests as the server's limit asks for
  let board = have.board;
  for (let from = 0; from < list.length; from += OPS_MAX) {
    const part = list.slice(from, from + OPS_MAX);
    const done = applyOps(board, part, { newId });
    if (!done.ok) {
      const { message } = done.problems[0];
      if (!quiet) tellLine(REFUSED[message] ?? sentence(message));
      return done;
    }
    board = done.board;
    jobs.push({ ops: part, after: board, retried });
  }
  const saves = jobs.map((job) => queue(id, job));
  showBoard(id, board);
  return { ok: true, ids: list.map((op) => op.id), saved: Promise.all(saves).then((all) => all.find((came) => !came.ok) ?? all.at(-1)) };
}

const turning = new Map(); // set id -> the Undo or Put it back of it that is on its way

/**
 * Undoes one of the agent's sets, or puts it back: the notice on the board and
 * the line in Ask both call this, and a second press joins the first. On an
 * open board it waits for the changes on their way, and the board is read again
 * before this answers. Answers `kept`, the cards left as they are.
 */
export function turnSet(id, set, { back = false } = {}) {
  if (!turning.has(set)) turning.set(set, turn(id, set, back ? "board/put-back" : "board/undo").finally(() => turning.delete(set)));
  return turning.get(set);
}

async function turn(id, set, path) {
  let done;
  if (cachedBoard(id)) done = await queue(id, { ops: [], path, body: { set } });
  else {
    done = await fingerprintOf(id);
    if (done.ok) done = outcome(await postJson(path, { id, fingerprint: done.fingerprint, set }));
  }
  markStale();
  return done;
}

/**
 * Changes a board's title or feature, open or not. Not shown before it is
 * saved: the caller waits, and says what went wrong. The list is read again
 * either way.
 */
export async function changeBoard(id, ops) {
  let done;
  if (cachedBoard(id)) done = await queue(id, { ops });
  else {
    done = await fingerprintOf(id);
    if (done.ok) done = outcome(await postJson("board/ops", { id, fingerprint: done.fingerprint, ops }));
  }
  markStale();
  return done;
}
