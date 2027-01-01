// Plan2Code Web Console - the page's copy of the canvas boards: the board list, the open boards, and every request that reads or changes one.
//
// Nothing here is the truth: a board lives on disk, and the agent's script,
// another window or a hand edit may change it at any time. A screen subscribes
// and draws what it is handed; canvas/events.js says when a copy is out of date.
//
// Only defines: no page objects and no requests at load.

import { postJson } from "../net.js";

let list = null; // GET /boards as last answered: { project, boards, ui, sets, specs }
let changes = 0; // counts what made the list out of date
let listedAt = -1; // `changes` when the list on hand was asked for
let listRead = null; // the newest read of the whole list
let listing = 0; // reads of the whole list under way
let uiSaves = Promise.resolve(); // saves of what the page remembers, one after another

const boards = new Map(); // id -> { board, fingerprint, file, kept, lock, sets }, with `lost` while a kept board's file is gone
const reads = new Map(); // id -> the newest read's number, so a late answer never replaces a newer one
const checking = new Set(); // ids with a check under way
const held = new Map(); // id -> whether a read was put off, while canvas/ops.js has changes of it on their way
const due = new Set(); // ids whose copy lacks something only the server has, until a read brings it
const listFns = new Set();
const boardFns = new Map(); // id -> Set of functions

const tellList = () => [...listFns].forEach((fn) => fn());
const tellBoard = (id) => [...(boardFns.get(id) ?? [])].forEach((fn) => fn(boards.get(id) ?? null));

/** Runs `fn()` when the list was read again or went out of date. Returns a function that stops it. */
export function onBoards(fn) {
  listFns.add(fn);
  return () => listFns.delete(fn);
}

/** Runs `fn(entry)` when the page's copy of a board changes; null once the board is gone. */
export function onBoard(id, fn) {
  if (!boardFns.has(id)) boardFns.set(id, new Set());
  const fns = boardFns.get(id);
  fns.add(fn);
  return () => {
    fns.delete(fn);
    if (!fns.size) boardFns.delete(id);
  };
}

export const boardList = () => list;
export const listIsStale = () => listedAt !== changes;
export const cachedBoard = (id) => boards.get(id) ?? null;

export function markStale() {
  changes++;
  tellList();
}

/** The status and parsed answer of a GET, or status 0 when the server could not be reached. */
export async function getJson(url) {
  try {
    const res = await fetch(url);
    return { status: res.status, body: await res.json() };
  } catch {
    return { status: 0, body: {} };
  }
}

/**
 * Reads the board list, or only the boards that match `q` (with `matches`, the
 * cards that hold the words), which leaves the list on hand alone. Null when
 * the server did not answer.
 */
export function loadBoards(q = "") {
  if (q) return getJson(`boards?q=${encodeURIComponent(q)}`).then(({ status, body }) => (status === 200 ? body : null));
  listing++;
  const read = (async () => {
    await uiSaves; // the list carries what the page remembers
    const at = changes;
    const { status, body } = await getJson("boards");
    listing--;
    if (listRead !== read) return listRead;
    if (status !== 200) return null;
    list = body;
    // A board kept or moved back elsewhere has the same content, so no read says so.
    for (const b of body.boards) if (boards.has(b.id)) boards.get(b.id).kept = b.kept;
    listedAt = at;
    tellList();
    return list;
  })();
  listRead = read;
  return read;
}

/** Reads the list when it is out of date, or waits for the read under way: for Ask, which shows the agent's sets with the canvas closed too. */
export async function freshenList() {
  if (listing) await listRead;
  else if (listIsStale()) await loadBoards();
}

const nextRead = (id) => {
  reads.set(id, (reads.get(id) ?? 0) + 1);
  return reads.get(id);
};

// `lost` comes only from the page's own copy (showBoard), never from the server, so a read clears it.
function keep(id, { board, fingerprint, file, kept, lock, sets, lost }) {
  boards.set(id, { board, fingerprint, file, kept, lock, sets, ...(lost && { lost }) });
  tellBoard(id);
}

/**
 * Takes the board a request answered with. With `open`, also when the page had
 * no copy yet, for a board about to get a tab.
 */
export function putBoard(made, { open = false } = {}) {
  const id = made.board.id;
  if (!open && !boards.has(id)) return;
  // Changes shown and not yet saved are newer than this answer: it is read again once they are in.
  if (held.has(id)) return void held.set(id, true);
  nextRead(id); // a read on its way was made before this
  keep(id, made);
}

/**
 * Lets go of a board that is gone, and says so. A kept board with a tab open may
 * be gone from the project only for now (a branch switch), so its copy is held,
 * marked `lost` with when, until the file is back or the tab closes. `deleted`
 * says the person asked for it to go.
 */
export function dropBoard(id, { deleted = false } = {}) {
  const have = boards.get(id);
  if (have?.lost && !deleted) return;
  if (have?.kept && !deleted && boardFns.has(id)) {
    nextRead(id);
    boards.set(id, { ...have, lost: new Date().toISOString() });
    return tellBoard(id);
  }
  nextRead(id); // an answer on its way must not bring it back
  boards.delete(id);
  tellBoard(id);
}

/** Lets go of the copy of a board whose tab was closed. */
export function forgetBoard(id) {
  nextRead(id);
  boards.delete(id);
  due.delete(id);
  if (held.has(id)) held.set(id, false);
}

/* While canvas/ops.js saves changes the page already shows, what is on disk is
   behind the page's copy, so no read may replace it until the last one is in. */

/** Shows a board as the person just changed it, before it is saved. */
export function showBoard(id, board) {
  nextRead(id); // a read on its way was made before the change
  if (boards.has(id)) keep(id, { ...boards.get(id), board });
}

export function holdBoard(id) {
  if (!held.has(id)) held.set(id, due.has(id)); // a change made during that read put it off
}

/** The changes are saved, as `fingerprint`. A read asked for meanwhile, or by `again`, is made now. */
export async function freeBoard(id, fingerprint, again = false) {
  const put = held.get(id);
  held.delete(id);
  if (boards.has(id)) boards.get(id).fingerprint = fingerprint;
  if (!put && !(again && boards.has(id))) return;
  due.add(id);
  await loadBoard(id);
}

// "No such board" is also the answer for one whose file is half-written by a
// hand edit. The list shows that file with no id, so nothing is let go of then.
async function missing(id) {
  if (boards.get(id)?.lost) return;
  const now = await loadBoards();
  if (now && !now.boards.some((b) => b.id === id || b.id === null)) dropBoard(id);
}

async function take(id, url) {
  if (held.has(id)) return void held.set(id, true);
  const turn = nextRead(id);
  const { status, body } = await getJson(url);
  if (reads.get(id) !== turn) return;
  if (status === 404 && body.refused === "missing") return missing(id);
  if (status === 200) due.delete(id);
  if (status === 200 && body.board) keep(id, body);
  return status === 200 && !body.same;
}

/** Reads one board and hands it to its subscribers. */
export async function loadBoard(id) {
  await take(id, `board?id=${id}`);
}

/** Asks whether a board is still as the page has it, and takes the new one when it is not. */
export async function checkBoard(id) {
  const have = boards.get(id);
  if (!have || have.lost || due.has(id)) return loadBoard(id);
  if (checking.has(id)) return;
  checking.add(id);
  try {
    const changed = await take(id, `board?id=${id}&have=${have.fingerprint}&lock=${encodeURIComponent(have.lock?.since ?? "")}`);
    if (changed) markStale();
  } finally {
    checking.delete(id);
  }
}

/**
 * What a change came to: { ok: true, ...the answer }, or { ok: false } with
 * `refused` (a reason, "offline" when nothing answered) or `problems`.
 */
export function outcome({ status, body }) {
  if (status === 200 && body.ok) return body;
  return { ok: false, refused: body.refused ?? (status ? null : "offline"), problems: body.problems ?? [], error: body.error };
}

/** The fingerprint of a board that is not open, as { ok, fingerprint }, or why it cannot be had. */
export async function fingerprintOf(id) {
  return outcome(await getJson(`board?id=${id}`));
}

/** Makes a blank board: { ok: true, id }, or why not. */
export async function newBoard({ title, feature }) {
  const made = outcome(await postJson("board/new", { title, feature }));
  if (!made.ok) return made;
  keep(made.board.id, made);
  markStale();
  return { ok: true, id: made.board.id };
}

/** Deletes a board and its pictures. */
export async function deleteBoard(id) {
  const done = outcome(await postJson("board/delete", { id }));
  if (done.ok || done.refused === "missing") dropBoard(id, { deleted: true });
  markStale();
  return done;
}

/** Moves every board of feature `from` to `to` ("" is Project): { ok, moved, left }. */
export async function moveGroup(from, to) {
  const done = outcome(await postJson("board/move-group", { from, to }));
  markStale();
  return done;
}

/** Lets go of a lock the agent left on a board, and reads the board again. */
export async function takeBoardBack(id) {
  const done = outcome(await postJson("board/take-back", { id }));
  await loadBoard(id);
  markStale();
  return done;
}

/** Saves what the page remembers, such as its open tabs. In order, so the last one asked for is the one kept. */
export function saveUi(patch) {
  uiSaves = uiSaves.then(() => postJson("board/ui", patch));
  return uiSaves;
}
