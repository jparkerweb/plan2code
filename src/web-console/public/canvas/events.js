// Plan2Code Web Console - the `board` event: what the page does when the server says a board or its lock changed on disk.
//
// screens/core.js owns the one event stream and hands each event here. Only
// defines.

import { cachedBoard, dropBoard, loadBoard, markStale } from "./store.js";

const sameLock = (a, b) => (a?.since ?? null) === (b?.since ?? null) && (a?.by ?? null) === (b?.by ?? null);

/** `{ id, fingerprint, lock, gone }`, as board-watch.mjs tells it. */
export function onBoardEvent({ id, fingerprint, lock, gone }) {
  const have = cachedBoard(id);
  if (gone) dropBoard(id);
  // The page's own save is told too, and is already on hand.
  else if (have && (have.lost || have.fingerprint !== fingerprint || !sameLock(have.lock, lock))) loadBoard(id);
  markStale();
}
