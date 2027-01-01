// Plan2Code Web Console - where the Canvas screen and Ask meet: the board a message is typed beside, the way to another board's tab, the ready-made asks, and the Notebook's way onto a board.
//
// One screen never imports another, so each hands its functions over here and
// the other calls them. Only defines.

let context = () => null;
let open = () => {};

/** `fn()` gives the board on show as { id, title, path, selected: [{ id, title }], selectedCount }, or null. */
export function setBoardContext(fn) {
  context = fn;
}
export const boardContext = () => context();

/** `fn(id)` shows a board in its tab, opening one when it has none. */
export function setBoardOpener(fn) {
  open = fn;
}
export const showBoardTab = (id) => open(id);

let asks = () => [];
let openAsk = () => {};
let fill = () => {};

/** `fn()` gives the ready-made asks about the board on show. */
export function setBoardAsks(fn) {
  asks = fn;
}
export const boardAsks = () => asks();

/** `fn()` opens the canvas with Ask unfolded beside it. */
export function setCanvasAskOpener(fn) {
  openAsk = fn;
}
export const openCanvasAsk = () => openAsk();

let takes = () => false;

/** `fn()` says whether the Ask box can be typed in now. */
export function setAskTakes(fn) {
  takes = fn;
}
export const askTakes = () => takes();

/** `fn(text)` puts words in the Ask box, after any already there, and sends nothing. */
export function setAskFiller(fn) {
  fill = fn;
}
export const fillAsk = (text) => fill(text);

let openBoard = () => {};

/** `fn(id)` opens the canvas on that board. */
export function setCanvasBoardOpener(fn) {
  openBoard = fn;
}
export const openCanvasBoard = (id) => openBoard(id);
