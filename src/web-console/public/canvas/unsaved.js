// Plan2Code Web Console - words typed on a canvas board that are not on it yet: held until they can be, also past a closed canvas and a page that loads again.
//
// An entry is { boardId, mine: { id, kind, known, opened, saved, begun }, since, text,
// at, closed, mark }, in memory and, when it has words to lose, in localStorage
// under its mark. `known` is what the card said when it was opened and what was
// sent since, `begun` when that was. `closed` says the person was done typing, so the card stays shut
// when the words are put in. A card can have two: words refused after it closed,
// and what was typed in it once it was opened again. canvas/cards.js puts them
// on the board.
//
// Only defines, and touches no page object.

const KEY = "p2c-canvas-typed";

const held = new Map(); // mark -> entry, the oldest first

/** Whether an entry's words are more than what the card was opened with and last saved as. */
export const isNews = ({ mine, text }) => text !== null && (text !== mine.opened || text !== mine.saved);

function stored() {
  try {
    const all = JSON.parse(localStorage.getItem(KEY));
    return all && typeof all === "object" && !Array.isArray(all) ? all : {};
  } catch {
    return {};
  }
}

function store(change) {
  try {
    const all = stored();
    change(all);
    localStorage.setItem(KEY, JSON.stringify(all));
    return true;
  } catch {
    return false; // no room or no storage: the words are still held here
  }
}

/** Holds an entry. An older one of the same card goes only when it has no words to lose, or this one has some and they stand for both. */
export function hold(entry) {
  const { id, kind, known, opened, saved, begun } = entry.mine;
  for (const other of heldWords()) {
    if (other.boardId !== entry.boardId || other.mine.id !== id) continue;
    if (other.mine.begun > begun) {
      // The card was opened again with these words in it and typed on, before
      // they were refused: the later words hold them, and stand for both.
      if (isNews(other) && other.mine.known.includes(entry.text)) return;
      continue;
    }
    // A card opened again on the older words and not typed in holds nothing itself.
    if (!isNews(other) || (isNews(entry) && (other.text === entry.text || known.includes(other.text)))) letGo(other);
  }
  entry.mark = `${Date.now()} ${Math.random()}`;
  held.set(entry.mark, entry);
  entry.stored = isNews(entry) && store((all) => (all[entry.mark] = { ...entry, mine: { id, kind, known, opened, saved, begun } }));
}

export const heldWords = () => [...held.values()];

/** Whether the same card has words waiting that were typed later, which are the ones to put in. */
export const isOvertaken = ({ boardId, mine }) => heldWords().some((e) => e.boardId === boardId && e.mine.id === mine.id && e.mine.begun > mine.begun && isNews(e));

/** Whether an entry is still to be seen to. One that left the storage was, by another window of this page. */
export function isHeld(entry) {
  if (held.get(entry.mark) !== entry) return false;
  if (entry.stored && !stored()[entry.mark]) held.delete(entry.mark);
  return held.has(entry.mark);
}

/** Lets go of an entry. False when it was not held any more. */
export function letGo(entry) {
  if (!isHeld(entry)) return false;
  held.delete(entry.mark);
  if (entry.stored) store((all) => delete all[entry.mark]);
  return true;
}

/** A later edit of the card was saved: lets go of older words it was opened on or has sent itself, which it stands for. */
export function letGoOlder({ boardId, id, known, begun }) {
  for (const other of heldWords()) {
    if (other.boardId === boardId && other.mine.id === id && other.mine.begun < begun && known.includes(other.text)) letGo(other);
  }
}

/** Called once as the page loads: takes up what the last one was left with. */
export function loadHeld() {
  for (const [mark, entry] of Object.entries(stored())) {
    if (typeof entry?.text === "string" && Array.isArray(entry.mine?.known) && entry.mark === mark) held.set(mark, { ...entry, closed: true, stored: true });
  }
}
