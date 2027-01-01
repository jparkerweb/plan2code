// Plan2Code Web Console - the canvas's board list: which group a board shows in, which boards are recent, which get a tab, and the words for a title and a date.
//
// Pure: plain lists in, plain lists out. No page objects and no requests, so
// the rules run under `node --test`.

import { stateFor } from "../spec-states.js";
import { TITLE_MAX } from "./board-core.js";
import { whereMark } from "./keep.js";

const RECENT_SHOWN = 5;

const byName = (a, b) => a.localeCompare(b);
const newestFirst = (a, b) => Date.parse(b.changed) - Date.parse(a.changed);

/** The marks a listed board carries: where it lives, and whether git has a change of it to commit. */
export function boardMarks(board) {
  const where = whereMark(board);
  if (!where) return [];
  return [...where.split(", "), ...(board.uncommitted ? ["changes to commit"] : [])];
}

/** The boards the filter shows: "kept", "private", or all of them. */
export function filterBoards(boards, which) {
  if (which !== "kept" && which !== "private") return boards;
  return boards.filter((b) => Boolean(b.kept) === (which === "kept"));
}

/** Up to five boards in the order the person last opened them; ones that are gone are left out. */
export function recentBoards(boards, ui) {
  const byId = new Map(boards.filter((b) => b.id).map((b) => [b.id, b]));
  return (ui?.recent ?? []).flatMap((id) => byId.get(id) ?? []).slice(0, RECENT_SHOWN);
}

/**
 * The Boards panel's groups. `specs` is [{ name, state }], every spec folder
 * there is; a feature whose folder is missing still shows, under its name alone.
 * `finished` and `noFolder` name the features GET /boards says are put away or
 * gone: the first are groups of their own in `finished`, never the one being
 * worked on, and the second are marked.
 */
export function groupBoards(boards, { specs = [], currentSpec = "", ui = null, finished = [], noFolder = [] } = {}) {
  const stateOf = new Map(specs.map((s) => [s.name, s.state]));
  const sorted = [...boards].sort(newestFirst);
  const names = [...new Set(boards.map((b) => b.feature).filter(Boolean))];
  names.sort((a, b) => (b === currentSpec) - (a === currentSpec) || byName(a, b));
  const groupOf = (name) => ({ name, label: stateFor(stateOf.get(name))?.label ?? "", boards: sorted.filter((b) => b.feature === name), ...(noFolder.includes(name) && { noFolder: true }) });
  const away = new Set(finished.filter((name) => name !== currentSpec));
  return {
    recent: recentBoards(boards, ui),
    project: sorted.filter((b) => !b.feature),
    features: names.filter((name) => !away.has(name)).map(groupOf),
    finished: names.filter((name) => away.has(name)).map(groupOf),
  };
}

/** Where "Move all to" can take a group: Project, and every feature with a spec folder but its own. */
export function groupTargets(from, specs = []) {
  return [{ name: "Project", feature: "" }, ...specs.map((s) => s.name).filter((name) => name !== from).sort(byName).map((name) => ({ name, feature: name }))];
}

const STAYED = { locked: ["the agent is changing it", "the agent is changing them"], newer: ["a newer Plan2Code saved it", "a newer Plan2Code saved them"] };
const NOT_SAVED = ["it could not be saved", "they could not be saved"];

/** What a group move came to, from `POST board/move-group`, with what stayed named. */
export function movedWords({ moved = 0, left = [] }) {
  const count = (n) => `${n} ${n === 1 ? "board" : "boards"}`;
  const said = `Moved ${count(moved)}.`;
  if (!left.length) return said;
  const why = new Map();
  for (const { title, refused } of left) why.set(refused, [...(why.get(refused) ?? []), title]);
  const reasons = [...why].map(([refused, titles]) => `${(STAYED[refused] ?? NOT_SAVED)[titles.length > 1 ? 1 : 0]} (${titles.join(", ")})`);
  return `${said} ${left.length} stayed: ${reasons.join("; ")}.`;
}

/**
 * What a link card to board `to` shows, worked out from the list each time and
 * never stored: { title, feature, state, onlyHere }. `state` is "ok", "self",
 * "gone", "broken", or "unknown" while the list has not arrived, which shows
 * the stored title. `here` is the board the card is on, as { id, kept }.
 */
export function linkView(to, stored, { list = null, stale = false, here = {} } = {}) {
  const found = list?.boards.find((b) => b.id === to);
  const blank = { title: stored || "Board", feature: "", onlyHere: false };
  if (!found) {
    if (!list || stale) return { ...blank, state: "unknown" };
    return { ...blank, state: list.boards.some((b) => b.lostId === to) ? "broken" : "gone" };
  }
  const name = found.feature ?? "";
  const feature = name ? `${name}${list.finished?.includes(name) ? ", finished" : ""}` : "Project";
  return { title: found.title, feature, state: to === here.id ? "self" : "ok", onlyHere: Boolean(here.kept) && !found.kept };
}

/** The boards a link can be added to: Recent first, then by date, without the open one. Every word must be in the title. */
export function linkChoices(boards, ui, openId, words = "") {
  const plain = (text) => String(text).normalize("NFC").toLowerCase();
  const wanted = plain(words).split(/\s+/).filter(Boolean);
  const recent = recentBoards(boards, ui);
  const rest = boards.filter((b) => b.id && !recent.includes(b)).sort(newestFirst);
  return [...recent, ...rest].filter((b) => b.id !== openId && wanted.every((w) => plain(b.title).includes(w)));
}

/** Every feature a board can move to: each one with a spec folder or with boards. */
export function featureNames(boards, specs = []) {
  return [...new Set([...specs.map((s) => s.name), ...boards.map((b) => b.feature).filter(Boolean)])].sort(byName);
}

/** The feature a new board lands under: the spec this session works on, or "" for Project. */
export function defaultFeature(session) {
  return /^specs\/([^/]+)\/?$/.exec(session?.specDir ?? "")?.[1] ?? "";
}

/**
 * Which open boards get a tab when only `max` fit: the active one always, then
 * the ones opened last. `open` has the last opened at its end, and both lists
 * keep its order, so a tab never moves.
 */
export function tabsToShow(open, active, max) {
  const room = Math.max(1, max);
  const kept = new Set(open.includes(active) ? [active] : []);
  for (let i = open.length - 1; i >= 0 && kept.size < room; i--) kept.add(open[i]);
  return { shown: open.filter((id) => kept.has(id)), more: open.filter((id) => !kept.has(id)) };
}

/** What is wrong with a typed board title, or "". */
export function titleProblem(title) {
  if (!title.trim()) return "Give the board a title.";
  return [...title.trim()].length > TITLE_MAX ? `Use ${TITLE_MAX} characters or fewer.` : "";
}

const dayOf = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/** "edited today", "edited yesterday", "edited Dec 20", with the year when it is another one. */
export function editedWords(iso, now = Date.now()) {
  const at = new Date(iso);
  if (!iso || Number.isNaN(at.getTime())) return "";
  const today = new Date(now);
  // Rounded, since a day is an hour longer or shorter when the clocks change.
  const days = Math.round((dayOf(today) - dayOf(at)) / 86_400_000);
  if (days <= 0) return "edited today";
  if (days === 1) return "edited yesterday";
  const year = at.getFullYear() === today.getFullYear() ? {} : { year: "numeric" };
  return `edited ${at.toLocaleDateString("en-US", { month: "short", day: "numeric", ...year })}`;
}
