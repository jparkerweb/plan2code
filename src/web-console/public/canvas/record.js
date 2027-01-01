// Plan2Code Web Console - the words and the rules for the agent's lock on a canvas board and for the sets of changes it left there.
//
// Pure: a lock or a set as `GET board` answers it in, plain values out. No page
// objects and no requests, so the rules run under `node --test`. What takes a
// board's lock, and what a set holds, is board-store.mjs's.

/** Why nothing changed, by the server's reason. */
export const REFUSED = {
  stale: "The board was just changed somewhere else, so nothing was saved. Try again.",
  locked: "The agent is changing this board right now, so nothing was saved. Try again in a moment.",
  newer: "This board was made by a newer Plan2Code, so it cannot be changed here.",
  missing: "That board is gone.",
  offline: "The console is not answering, so nothing was saved.",
  tooSoon: "The agent only just started. Try again in a moment.",
  kept: "It is already kept with the project.",
  notKept: "It is already on this machine only.",
  outside: "The project's boards folder leads outside the project, so nothing was written.",
};
// The same for an Undo or a Put it back.
const NOT_TURNED = { stale: "The board changed in the meantime. Try again.", missing: "The console no longer remembers that set." };
export const SINCE = "The cards involved have changed since.";
export const whyNot = ({ refused, problems, error }) => REFUSED[refused] ?? problems?.[0]?.message ?? (error ? `${error.charAt(0).toUpperCase()}${error.slice(1)}${/[.!?]$/.test(error) ? "" : "."}` : "The board could not be saved.");
export const whyNotTurned = (came) => NOT_TURNED[came.refused] ?? whyNot(came);

const TAKE_BACK_AFTER_MS = 20000; // as board-store.mjs: the server refuses it sooner

/** What the strip shows for a lock: null, or { strip, takeBack }. The page's own lock lasts milliseconds and shows none. */
export function lockView(lock, now = Date.now()) {
  if (lock?.by !== "agent") return null;
  return { strip: true, takeBack: now - Date.parse(lock.since) >= TAKE_BACK_AFTER_MS };
}

/** The sets newer than `seenAt`, when the person last looked at the board, newest first. */
export function unseenSets(sets, seenAt) {
  const seen = Date.parse(seenAt ?? "") || 0;
  return sets.filter((set) => Date.parse(set.at) > seen).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

/** The sets whose changes are over: one the agent is saving right now reads as unfinished until it is done. */
export function landedSets(sets, lock) {
  if (lock?.by !== "agent") return sets;
  return sets.filter((set) => set.state !== "unfinished" || Date.parse(set.at) < Date.parse(lock.since));
}

/** Whether a set that landed since `since` touched this item. */
export const touchedSince = (sets, since, id) => sets.some((set) => Date.parse(set.at) >= Date.parse(since) && set.cards.some((c) => c.id === id));

const sameDay = (a, b) => a.toDateString() === b.toDateString();

/** "2:10" for today, "Dec 20" for an older set, with the year when it is another one. */
export function timeLabel(at, now = Date.now()) {
  const then = new Date(at);
  const today = new Date(now);
  if (Number.isNaN(then.getTime())) return "";
  if (sameDay(then, today)) return `${then.getHours() % 12 || 12}:${String(then.getMinutes()).padStart(2, "0")}`;
  const year = then.getFullYear() === today.getFullYear() ? {} : { year: "numeric" };
  return then.toLocaleDateString("en-US", { month: "short", day: "numeric", ...year });
}

const lowerFirst = (text) => text.charAt(0).toLowerCase() + text.slice(1);

/** The sentence of a set's notice, from the summary the store counted. */
export function noticeText(set, now = Date.now()) {
  const did = lowerFirst(set.summary || "Changed the board");
  if (set.state === "undone") return `Undone: ${did}`;
  return `${set.state === "unfinished" ? "The agent stopped partway:" : "The agent"} ${did}, ${timeLabel(set.at, now)}`;
}

/** The counted line of a set in Ask, which names its board. */
export function askText(set) {
  const did = `${set.summary || "Changed the board"} on ${set.boardTitle}`;
  if (set.state === "undone") return `Undone: ${lowerFirst(did)}`;
  return set.state === "unfinished" ? `The agent stopped partway: ${lowerFirst(did)}` : did;
}

/** One line per card of a set, then what happened to the board itself. */
export function setLines({ cards, board }) {
  const lines = cards.map(({ change, title }) => `${change.charAt(0).toUpperCase()}${change.slice(1)}: ${title}`);
  if (board && "title" in board.after) lines.push(`Renamed the board: ${board.after.title}`);
  if (board && "feature" in board.after) lines.push(`Moved the board to: ${board.after.feature ?? "Project"}`);
  return lines;
}

/** What Show me cannot outline. `there` says whether an item is on the board. */
export function goneLines({ cards }, there) {
  const removed = cards.filter((c) => c.change === "removed" && !there(c.id)).map((c) => c.title);
  const lines = removed.length ? [`Removed: ${removed.join(", ")}`] : [];
  if (!cards.some((c) => there(c.id))) lines.push("Nothing from this set is still on the board.");
  return lines;
}

/** What an Undo left as it is, from the server's `kept`. The board's own name or feature is named by the board's id. */
export function keptLines(kept, boardId) {
  const cards = kept.filter((k) => k.id !== boardId);
  const names = cards.map((k) => k.title).join(", ");
  const lines = [];
  if (cards.length === 1) lines.push(`1 card kept because you changed it: ${names}`);
  if (cards.length > 1) lines.push(`${cards.length} cards kept because you changed them: ${names}`);
  if (cards.length < kept.length) lines.push("The board's name or feature was kept because you changed it.");
  return lines;
}
