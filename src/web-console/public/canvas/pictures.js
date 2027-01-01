// Plan2Code Web Console - pictures on a canvas board: pasted, dropped or picked, shrunk to JPEG, saved beside the board, and drawn as cards.
//
// The server keeps a picture's file in the board's own folder and names it; the
// card holds that name. A file nothing names any more is removed by the store.
//
// Only defines: wirePictures() is what adds the listeners.

import { select } from "./selection.js";
import { roomAt, send, tellLine } from "./ops.js";
import { cachedBoard, outcome } from "./store.js";
import { el } from "../render.js";
import { openPicview, reencode } from "../uploads.js";

const WIDEST = 480; // a new picture card
const MIN_SIDE = 40; // the core's smallest card
const GAP = 24; // between pictures added together

const NOT_ADDED = "That picture could not be added.";
const TAKEN = "That picture was not added: the agent is changing this board. Add it again when it is done.";
const REFUSED = {
  tooBig: "That picture is still over 4 MB after shrinking.",
  full: "This board already holds 200 pictures.",
};

let input = null; // the file picker
let shown = () => null; // the id of the board on screen, when it can be changed
let center = () => ({ x: 0, y: 0 }); // the middle of the view

/* --------------------------------------------------------------- drawing */

/** Whether a node is one of this board's own pasted pictures. */
export const isPicture = (node, boardId) => node.type === "file" && typeof node.file === "string" && node.file.startsWith(`${boardId}.pictures/`);

// Relative to the page, as every address of the console is.
function addressOf({ file }, boardId) {
  const name = file.slice(`${boardId}.pictures/`.length);
  return `board/pictures/${boardId}/${encodeURIComponent(name)}`;
}

export function pictureBody({ node }, boardId) {
  const body = el("div", "cv-card-body cv-picture");
  const pic = el("img");
  pic.loading = "lazy";
  pic.draggable = false;
  pic.alt = "Picture";
  pic.addEventListener("error", () => pic.replaceWith(el("span", "cv-other-line", "This picture is missing.")));
  pic.src = addressOf(node, boardId);
  body.append(pic);
  return body;
}

/** Shows a picture full screen; `restore` gets the keyboard back after. Nothing for one that is missing. */
export function openPicture({ el: card, node }, boardId, restore) {
  if (card.querySelector("img")) openPicview([{ url: addressOf(node, boardId), alt: "Picture" }], 0, restore);
}

/* ---------------------------------------------------------------- adding */

// The picture's own proportions, at most WIDEST wide.
function sizeOf({ width, height }) {
  const w = Math.min(WIDEST, width);
  return { width: Math.max(MIN_SIDE, Math.round(w)), height: Math.max(MIN_SIDE, Math.round((height * w) / width)) };
}

// Shrinks and saves one picture: { file, size }, or { line } that says why not.
async function upload(boardId, picture) {
  try {
    const { blob, width, height } = await reencode(picture);
    const res = await fetch(`board/picture?id=${boardId}`, { method: "POST", headers: { "content-type": "image/jpeg" }, body: blob });
    const came = outcome({ status: res.status, body: await res.json() });
    if (came.ok) return { file: came.file, size: sizeOf({ width, height }) };
    return { line: REFUSED[came.refused] ?? NOT_ADDED };
  } catch (err) {
    return { line: REFUSED[err.code] ?? NOT_ADDED };
  }
}

/** Adds the pictures among `files` to a board, side by side, from the point `at` or in free room near the middle of the view. */
export async function addPictures(boardId, files, at) {
  const pictures = files.filter((f) => f.type.startsWith("image/"));
  let line = pictures.length < files.length ? "Only pictures can be dropped on a board for now." : "";
  const added = [];
  for (const picture of pictures) {
    const came = await upload(boardId, picture);
    if (came.line) line = came.line;
    else added.push(came);
    if (came.line === REFUSED.full) break;
  }
  if (line) tellLine(line);
  if (!added.length) return;
  const board = cachedBoard(boardId)?.board;
  if (!board) return tellLine(NOT_ADDED); // its tab was closed meanwhile
  if (cachedBoard(boardId).lock?.by === "agent") return tellLine(TAKEN);
  const whole = { width: added.reduce((sum, { size }) => sum + size.width + GAP, -GAP), height: Math.max(...added.map(({ size }) => size.height)) };
  const from = at ?? roomAt(board, whole, center());
  let x = Math.round(from.x);
  const ops = added.map(({ file, size }) => {
    const op = { op: "add", kind: "image", file, ...size, place: { x, y: Math.round(from.y) } };
    x += size.width + GAP;
    return op;
  });
  const done = send(boardId, ops);
  if (!done.ok) return;
  if (shown() === boardId) select(done.ids);
  if ((await done.saved).refused === "locked") tellLine(TAKEN);
}

/** Opens the file picker. */
export const pickPictures = () => input.click();

const holdsFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes("Files");

/**
 * The three ways in: a paste, a drop on the board and the file picker.
 * `active()` is the id of the board on screen, `editable()` whether it can be
 * changed, `why()` the line that says why it cannot, `typing(path)` whether an
 * event's path is in something typed in.
 */
export function wirePictures({ dialog, viewport, layer, active, editable, why, typing }) {
  shown = () => (editable() ? active() : null);
  center = () => {
    const { x, y, width, height } = layer.seen();
    return { x: x + width / 2, y: y + height / 2 };
  };
  const add = (files, at) => {
    if (shown()) addPictures(shown(), [...files], at);
    else if (active()) tellLine(why() || NOT_ADDED);
  };

  input = el("input");
  input.type = "file";
  input.accept = "image/*";
  input.multiple = true;
  input.hidden = true;
  input.addEventListener("change", () => {
    const files = [...input.files];
    input.value = ""; // so the same file can be picked again
    add(files);
  });
  dialog.append(input);

  // On the document: after a click on nothing in particular, no element of the dialog has the keyboard.
  document.addEventListener("paste", (e) => {
    const path = e.composedPath();
    if (!dialog.open || e.defaultPrevented || typing(path) || path.some((n) => n.localName === "dialog" && n !== dialog)) return;
    // Cells of a spreadsheet come with a picture of themselves too, and are text. A
    // copied picture file may bring its name as plain text, and is a picture.
    if (["text/plain", "text/html"].every((type) => e.clipboardData?.types.includes(type))) return;
    const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith("image/"));
    if (!files.length) return;
    e.preventDefault();
    add(files);
  });

  // Anywhere on the dialog, or the browser would leave the page to open the
  // file; ahead of a card's editor, which would take a text file as words.
  const over = (e) => e.composedPath().includes(viewport);
  const overAsk = (e) => e.composedPath().some((n) => n.matches?.(".ask-composer")); // it takes files itself
  dialog.addEventListener(
    "dragover",
    (e) => {
      if (!holdsFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = over(e) || overAsk(e) ? "copy" : "none";
    },
    true
  );
  dialog.addEventListener(
    "drop",
    (e) => {
      if (!holdsFiles(e)) return;
      e.preventDefault();
      if (!over(e)) return;
      e.stopPropagation();
      add(e.dataTransfer.files, layer.toBoard(e.clientX, e.clientY));
    },
    true
  );
}
