// Plan2Code Web Console - a note sent to a board: one text card named after it and an image card per picture, once, in one change.
//
// The words and the picture bytes are handed in by the route that may read them
// (routes.mjs). This module knows nothing of where they came from, and never
// imports that store. The change is the person's own, so it is not among the
// agent's sets. A send that cannot finish leaves the board as it was: the
// pictures it added are removed, and a board it made is deleted again.
//
// Node built-ins only.

import { holdPictures, settleMoves } from "./board-moves.mjs";
import {
  BoardRefusal,
  PICTURE_MAX_BYTES,
  addPicture,
  createBoard,
  deleteBoard,
  lockState,
  pictureRoom,
  readBoard,
  removePictures,
  saveOps,
} from "./board-store.mjs";
import { DEFAULT_SIZE, findRoom } from "./public/canvas/board-core.js";
import { noteWords } from "./public/notepad.js";

const GAP = 24; // between the cards of one send
const PER_ROW = 3;
const WIDEST = 480;
const NARROWEST = 40; // the core's smallest side

// The frame headers of every JPEG coding, which carry the size. C4, C8 and CC are tables.
const isFrame = (marker) => marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);

/** A JPEG's { width, height } from its header, or null when it cannot be read. */
export function jpegSize(buf) {
  if (!Buffer.isBuffer(buf) || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  for (let at = 2; at + 4 <= buf.length; ) {
    if (buf[at] !== 0xff) return null;
    const marker = buf[at + 1];
    if (marker === 0xff) at += 1; // padding before a marker
    else if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) at += 2; // no length
    else if (isFrame(marker)) {
      if (at + 9 > buf.length) return null;
      const height = buf.readUInt16BE(at + 5);
      const width = buf.readUInt16BE(at + 7);
      return width && height ? { width, height } : null;
    } else if (marker === 0xd9 || marker === 0xda) return null;
    else at += 2 + buf.readUInt16BE(at + 2);
  }
  return null;
}

// A picture's card: its own proportions, at most WIDEST across.
function cardSize(buf) {
  const size = jpegSize(buf);
  if (!size) return DEFAULT_SIZE.image;
  const width = Math.max(NARROWEST, Math.min(WIDEST, size.width));
  return { width, height: Math.max(NARROWEST, Math.round((width * size.height) / size.width)) };
}

// Where each card sits from the text card's corner, and how big the whole is.
function layout(sizes) {
  const text = DEFAULT_SIZE.text;
  const spots = [];
  let y = 0;
  let width = text.width;
  for (let i = 0; i < sizes.length; i += PER_ROW) {
    let x = text.width + GAP;
    let tallest = 0;
    for (const size of sizes.slice(i, i + PER_ROW)) {
      spots.push({ x, y, ...size });
      width = Math.max(width, x + size.width);
      x += size.width + GAP;
      tallest = Math.max(tallest, size.height);
    }
    y += tallest + GAP;
  }
  return { spots, width, height: Math.max(text.height, y - GAP) };
}

// The one batch that puts the note on this board.
function batch(board, name, text, pictures, files) {
  const { spots, width, height } = layout(pictures.map(cardSize));
  const at = findRoom(board, { width, height }, { free: true });
  const words = noteWords(name, text);
  return [
    { op: "add", kind: "text", text: `## ${name}\n\n${words}`.trimEnd(), place: at },
    ...spots.map((s, i) => ({ op: "add", kind: "image", file: files[i], width: s.width, height: s.height, place: { x: at.x + s.x, y: at.y + s.y } })),
  ];
}

// The board as it may be changed now, or the refusal, before anything is written.
function openBoard(project, id, pictures) {
  const found = readBoard(project, id);
  if (!found) throw new BoardRefusal("missing");
  if (found.board.readOnly) throw new BoardRefusal("newer");
  if (found.lock) throw new BoardRefusal("locked");
  if (pictures > pictureRoom(project, id)) throw new BoardRefusal("full");
  return found;
}

/**
 * Puts a note on a board. `target` is { board: <id> } or { title, feature } for
 * a new one, and `pictures` a list of JPEG buffers. Returns { board, title },
 * or throws a BoardRefusal or BoardProblems with nothing changed.
 */
export function sendNote(project, target, { name, text = "", pictures = [] }) {
  if (pictures.some((p) => p.length > PICTURE_MAX_BYTES)) throw new BoardRefusal("tooBig");
  settleMoves(project);
  const made = target.board === undefined;
  // Too many for an empty board too, and then no board is made.
  if (made && pictures.length > pictureRoom(project)) throw new BoardRefusal("full");
  const id = made ? createBoard(project, { title: target.title, feature: target.feature || undefined }).board.meta.id : target.board;
  const files = [];
  let found;
  try {
    found = openBoard(project, id, pictures.length);
    for (const picture of pictures) files.push(addPicture(project, id, picture).file);
    for (let attempt = 1; ; attempt++) {
      try {
        saveOps(project, id, { fingerprint: found.fingerprint, ops: batch(found.board, name, text, pictures, files), by: "page" });
        break;
      } catch (err) {
        if (!(err instanceof BoardRefusal) || err.reason !== "stale" || attempt > 1) throw err;
        found = openBoard(project, id, 0); // changed in between: once more, on what is there now
      }
    }
  } catch (err) {
    // The refusal is what matters, so a clean-up that fails never replaces it.
    try {
      if (made) deleteBoard(project, id);
      else removePictures(project, id, files);
    } catch {}
    throw err;
  }
  // Nothing here reads the board again: a read that fails now would report a
  // note that landed as one that did not.
  if (found.kept) holdPictures(project, id);
  return { board: id, title: found.title };
}
