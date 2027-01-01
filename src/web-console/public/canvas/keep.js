// Plan2Code Web Console - keeping a canvas board with the repository: the words said before each step, where a board lives, and the requests that move or save one.
//
// The first half is pure, so it runs under `node --test`. The second half asks
// the server, which does all the moving (board-moves.mjs), and hands the board
// it answers to canvas/store.js.
//
// Only defines: no page objects and no requests at load.

import { postJson } from "../net.js";
import { settled } from "./ops.js";
import { cachedBoard, fingerprintOf, getJson, markStale, outcome, putBoard } from "./store.js";

/** The size of a board's pictures: "820 KB", "1.4 MB". */
export function weight(bytes) {
  if (bytes < 1000 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** What Keep will do, from `GET board/keep`: one line each, a warning first. */
export function keepWords({ pictures = 0, bytes = 0, ignored = false, noGit = false } = {}) {
  const lines = [];
  if (noGit) lines.push("This project is not a git repository, so the board will not reach anyone else.");
  else if (ignored) lines.push("Git does not take files from this folder here, so the board will not reach anyone else.");
  lines.push("This moves the board into .plan2code/boards/ in this project, for you to commit.");
  if (pictures > 0) lines.push(`${pictures === 1 ? "1 picture goes" : `${pictures} pictures go`} along (${weight(bytes)}).`);
  return lines;
}

/** What Stop keeping will do. */
export const unkeepWords = () => ["This moves the board back to this machine only. Others still have it until you commit and push the removal."];

/** What Delete asks. `everCommitted` is left out when the server could not say. */
export function deleteWords({ kept = false, everCommitted } = {}) {
  if (!kept) return ["Delete this board and its pictures? This cannot be undone."];
  const ask = "Delete this board and its pictures from the project?";
  if (everCommitted === true) return [ask, "Others still have it until you commit and push the removal."];
  if (everCommitted === false) return [ask, "Git never had this board, so nothing can bring it back."];
  return [ask];
}

/** "", "kept" or "kept, only on this machine", for a listed board. */
export function whereMark(board) {
  if (!board?.kept) return "";
  return board.onlyHere ? "kept, only on this machine" : "kept";
}

/* ------------------------------------------------------------- requests */

/** What Keep or Delete would mean for a board, as { ok, ... }. */
export const keepFacts = async (id) => outcome(await getJson(`board/keep?id=${id}`));

// A move is made from the board as it is saved, so changes on their way land first.
async function move(path, id) {
  await settled(id);
  let at = cachedBoard(id);
  if (!at) {
    at = await fingerprintOf(id);
    if (!at.ok) return at;
  }
  const done = outcome(await postJson(path, { id, fingerprint: at.fingerprint }));
  if (done.ok) putBoard(done);
  markStale();
  return done;
}

/** Moves a board into the project's boards folder. */
export const keepBoard = (id) => move("board/keep", id);

/** Moves a kept board back to this machine only. */
export const unkeepBoard = (id) => move("board/unkeep", id);

/** Saves what the page still shows of a board whose file is gone as a new private board: { ok, board, picturesMissing }. */
export async function saveCopy(id) {
  const { title, feature, starter, nodes, edges } = cachedBoard(id).board;
  const done = outcome(await postJson("board/save-copy", { id, board: { title, feature, starter, nodes, edges } }));
  if (done.ok) putBoard(done, { open: true });
  markStale();
  return done;
}
