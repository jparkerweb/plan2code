#!/usr/bin/env node
// board.mjs: the agent's only way to read and change a canvas board.
//
// A board is the person's. It is changed only when asked, one batch at a time:
// `read` gives the board and its fingerprint, `apply` hands over the whole list
// of changes with that fingerprint, and the batch lands whole or not at all.
//
// The web console's own board store (board-store.mjs, over the pure
// board-core.js) does the work, so a board comes out the same whoever wrote it,
// with or without a console open. An unattended run (the Implementation Loop,
// the Review Loop, XSI) sets PLAN2CODE_UNATTENDED=1 on its agent, and nothing is changed there.

import fs from "node:fs";
import path from "node:path";
import { EXIT, fail, out, parseArgs, run, isDir, consoleModule } from "./common.mjs";

const USAGE = `
board.mjs: read and change the canvas boards of a project. JSON on stdout.
Run it anywhere in the project, or name the project with --project <dir>. It
never stages or commits anything.
A board is private (on this machine) or kept with the project under
.plan2code/boards/, which kept: true says. Both are read and changed the same way.

  node board.mjs list [--feature <name>]
      Every board: id, title, feature (null is Project), file, kept, counts,
      changed, locked (who is changing it, or null), lockedSince, readOnly.
      --feature "" lists the Project boards. A file that cannot be opened has broken: true and no id.

  node board.mjs find --name <words> | --feature <name>
      The boards whose title holds every word (case does not matter), or that
      belong to a feature. An empty list when nothing matches.

  node board.mjs read --board <id>
      One board: board (id, title, feature, starter, file, kept), read (its fingerprint, which
      apply needs), locked, readOnly, items (id, kind, title, x, y, width,
      height, color, look, layout, text, url, file, missing, region) and arrows
      (id, from, to, label). A key that does not apply is left out. kind is
      text, link, image, doc, page, board, region or other (kept, but not drawn
      yet). missing: true marks a card whose project file is not there. A board
      link has board (the linked board's id), and gone: true when no board has it.

  node board.mjs new --title <title> [--feature <name>] [--dry-run]
      Make an empty board, always a private one. Prints board and read.

  node board.mjs apply --file <path> [--dry-run]
      Apply one batch from a JSON file (- reads stdin), whole or not at all:
      { "board": "<id>", "read": "<fingerprint>", "say": "<one sentence for the
      person, at most 200 characters>", "ops": [ ... 1 to 500 operations ] }
      "addOnly": true refuses a batch that would move, remove or change anything
      already on the board; a region may grow.
      The operations are in references/board.md. Prints board, read (the new
      fingerprint), set (null when nothing changed), summary and names (the
      ids behind the batch's "as" names).

--dry-run writes nothing; the ids it prints are made up.
In an unattended run (PLAN2CODE_UNATTENDED=1) new and apply are refused.

Exit: 0 ok · 2 bad arguments · 3 board not found · 4 the batch has problems · 5 refused
`;

const SAY_MAX = 200;
const OPS_MAX = 500;
const UNATTENDED_LINE = "1 board change was not made: boards are not changed in unattended runs";

const REFUSED = {
  stale: ["The board changed since it was read.", "Run read again and rebuild the batch."],
  locked: ["Someone else is changing the board.", "Another change is being applied. Wait a few seconds and try again."],
  newer: ["The board is read-only here.", "This board was saved by a newer Plan2Code and cannot be changed from here."],
  outside: ["The board's files in the project are not safe to write.", "Something under .plan2code/boards/ is a link or leads out of the project. Leave it as it is and tell the person."],
};

const unattended = () => process.env.PLAN2CODE_UNATTENDED === "1";

const notFound = (id) => fail(EXIT.NOT_FOUND, "board-not-found", `No board has the id ${id}.`, "Run `board.mjs list` to see this project's boards.");

const problemsFound = (problems) =>
  fail(EXIT.INVALID, "batch-problems", problems.map((p) => p.message).join("; "), "Nothing was changed. Fix what problems names (at is the operation's place in ops, from 0) and run it again.", { problems });

/** Runs one change, with the store's refusals turned into exit codes. */
function change(store, id, fn) {
  try {
    return fn();
  } catch (err) {
    if (err instanceof store.BoardProblems) problemsFound(err.problems);
    if (!(err instanceof store.BoardRefusal)) throw err;
    if (err.reason === "missing") notFound(id);
    if (!REFUSED[err.reason]) throw err;
    const [message, next] = REFUSED[err.reason];
    fail(EXIT.REFUSED, "refused", message, next, { reason: err.reason });
  }
}

const about = ({ board, title, file, kept }) => ({ id: board.meta.id, title, feature: board.meta.feature ?? null, starter: board.meta.starter ?? null, file, kept });

/* ------------------------------------------------------------- reading */

const KIND = { text: "text", link: "link", group: "region" };
const ofFeature = (name) => (board) => (board.feature || "") === name.trim();
const plain = (text) => String(text).normalize("NFC").toLowerCase();

// The boards there are. An unattended run gives a hand-made board no id either.
const boardsOf = (store, project) => store.listBoards(project, { readOnly: unattended() });

function cmdList({ store, project, args }) {
  const boards = boardsOf(store, project);
  out({ ok: true, boards: args.feature === undefined ? boards : boards.filter(ofFeature(args.feature)) });
}

function cmdFind({ store, project, args }) {
  const words = plain(args.name ?? "").split(/\s+/).filter(Boolean);
  if (!words.length && args.feature === undefined) fail(EXIT.USAGE, "missing-name", "find needs --name <words> or --feature <name>.", 'Example: board.mjs find --name "file format"');
  const boards = boardsOf(store, project).filter((b) => words.every((w) => plain(b.title).includes(w)));
  out({ ok: true, boards: args.feature === undefined ? boards : boards.filter(ofFeature(args.feature)) });
}

async function cmdRead({ store, project, args }) {
  const { fileKind, linkedBoard } = await consoleModule("public/canvas/board-core.js");
  const { fileFacts } = await consoleModule("project-files.mjs");
  if (!args.board) fail(EXIT.USAGE, "missing-board", "read needs --board <id>.", "Run `board.mjs list` to see the ids.");
  const { membersOf, titleOf } = await consoleModule("public/canvas/board-core.js");
  const found = store.readBoard(project, args.board);
  if (!found) notFound(args.board);
  const { board } = found;
  const regionOf = new Map();
  for (const node of board.nodes) if (node.type === "group") for (const id of membersOf(board, node.id)) regionOf.set(id, node.id);
  const kindOf = (node) => {
    if (node.type === "file") return fileKind(node.file, board.meta.id);
    return linkedBoard(node) ? "board" : (KIND[node.type] ?? "other");
  };
  // Listed only when the board links somewhere. A broken board is there, so not gone.
  const ids = board.nodes.some((n) => linkedBoard(n)) ? new Set(boardsOf(store, project).flatMap((b) => b.id ?? b.lostId ?? [])) : null;
  // A project file, as against a picture pasted on this board, may be gone.
  const own = `${board.meta.id}.pictures/`;
  const inProject = (node) => node.type === "file" && typeof node.file === "string" && !node.file.startsWith(own) && kindOf(node) !== "other";
  const gone = new Set(fileFacts(project, board.nodes.filter(inProject).map((n) => n.file)).filter((f) => f.missing).map((f) => f.path));
  const items = board.nodes.map((node) => {
    const kind = kindOf(node);
    const { id, x, y, width, height, color, text, url, file } = node;
    const look = kind === "text" ? (node.p2cLook ?? "card") : undefined;
    const layout = kind === "region" ? (node.p2cLayout ?? "free") : undefined;
    const missing = inProject(node) && gone.has(file) ? true : undefined;
    const linked = linkedBoard(node) ?? undefined;
    const linkGone = linked && !ids.has(linked) ? true : undefined;
    return { id, kind, title: titleOf(node), x, y, width, height, color, look, layout, text, url, file, board: linked, missing, gone: linkGone, region: regionOf.get(id) };
  });
  const arrows = board.edges.map((edge) => ({ id: edge.id, from: edge.fromNode, to: edge.toNode, label: edge.label }));
  out({ ok: true, board: about(found), read: found.fingerprint, locked: found.lock?.by ?? null, readOnly: board.readOnly, items, arrows });
}

/* ------------------------------------------------------------ changing */

function cmdNew({ store, project, args }) {
  if (args.title === undefined) fail(EXIT.USAGE, "missing-title", "new needs --title <title>.", 'Example: board.mjs new --title "File format options"');
  const dryRun = !!args["dry-run"];
  const made = change(store, null, () => store.createBoard(project, { title: args.title, feature: args.feature, dryRun }));
  out({ ok: true, ...(dryRun ? { dryRun } : {}), board: about(made), read: made.fingerprint });
}

function readBatch(file) {
  if (!file) fail(EXIT.USAGE, "missing-file", "apply needs --file <path>, or --file - for stdin.", "Write the batch to a JSON file outside the project.");
  let text;
  try {
    text = fs.readFileSync(file === "-" ? 0 : path.resolve(file), "utf8");
  } catch (err) {
    fail(EXIT.USAGE, "unreadable-file", `The batch could not be read from ${file === "-" ? "stdin" : file} (${err.code || err.message}).`, "Check the path.");
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (err) {
    fail(EXIT.USAGE, "not-json", `The batch is not JSON: ${err.message}`, "Fix the JSON and run it again.");
  }
}

function batchProblems(batch) {
  if (batch === null || typeof batch !== "object" || Array.isArray(batch)) return [{ message: "the batch must be an object with board, read, say and ops" }];
  const problems = [];
  const add = (message) => problems.push({ message });
  const { board, read, say, ops, addOnly } = batch;
  if (typeof board !== "string" || !board) add("board is missing: the board's id");
  if (typeof read !== "string" || !read) add("read is missing: the fingerprint the read command printed");
  if (typeof say !== "string" || !say.trim()) add("say is missing: one sentence for the person");
  else if ([...say].length > SAY_MAX) add(`say is over ${SAY_MAX} characters`);
  if (addOnly !== undefined && typeof addOnly !== "boolean") add("addOnly must be true or false");
  if (!Array.isArray(ops)) add("ops is missing: the list of operations");
  else if (!ops.length) add("ops is empty");
  else if (ops.length > OPS_MAX) add(`ops has ${ops.length} operations, over the ${OPS_MAX} one batch may hold`);
  return problems;
}

// A link must name a board there is, and shows its title when the batch gives no text.
function withLinks(store, project, ops) {
  if (!ops.some((op) => op?.op === "add" && op.kind === "board")) return ops;
  const titles = new Map(boardsOf(store, project).flatMap((b) => (b.id ? [[b.id, b.title]] : [])));
  const problems = [];
  const filled = ops.map((op, at) => {
    if (op?.op !== "add" || op.kind !== "board" || typeof op.board !== "string") return op; // the core names the rest
    if (!titles.has(op.board)) problems.push({ at, message: `there is no board with the id "${op.board}"` });
    return op.text === undefined ? { ...op, text: titles.get(op.board) } : op;
  });
  if (problems.length) problemsFound(problems);
  return filled;
}

function cmdApply({ store, project, args }) {
  const batch = readBatch(args.file);
  const problems = batchProblems(batch);
  if (problems.length) problemsFound(problems);
  const { board: id, read: fingerprint, say, addOnly } = batch;
  const ops = withLinks(store, project, batch.ops);
  if (args["dry-run"]) {
    const { summary, names } = change(store, id, () => store.previewOps(project, id, { fingerprint, ops, addOnly }));
    out({ ok: true, dryRun: true, summary, names });
    return;
  }
  const saved = change(store, id, () => store.saveOps(project, id, { fingerprint, ops, by: "agent", say, addOnly }));
  // Read back for the title and the file, which the batch may have changed.
  const now = store.readBoard(project, id);
  const summary = now?.sets.find((s) => s.id === saved.set)?.summary ?? "";
  out({ ok: true, board: now ? about(now) : { id }, read: saved.fingerprint, set: saved.set, summary, names: saved.names });
}

/* ---------------------------------------------------------------- main */

const COMMANDS = { list: cmdList, find: cmdFind, read: cmdRead, new: cmdNew, apply: cmdApply };
const CHANGES = ["new", "apply"];

run(USAGE, async (argv) => {
  const args = parseArgs(argv, { booleans: ["dry-run"], values: ["board", "name", "feature", "title", "file", "project"] });
  const [name, ...rest] = args._;
  if (!Object.hasOwn(COMMANDS, name ?? "") || rest.length) {
    fail(EXIT.USAGE, "bad-command", rest.length ? `Unexpected argument ${rest[0]}.` : `Unknown command ${name ?? "(none)"}.`, "The commands are list, find, read, new and apply; run with --help for each.");
  }
  if (CHANGES.includes(name) && unattended()) {
    fail(EXIT.REFUSED, "refused", "Boards are not changed in an unattended run.", "Leave the board as it is and put line in the run's report.", { reason: "unattended", line: UNATTENDED_LINE });
  }
  const start = path.resolve(args.project || ".");
  if (!isDir(start)) fail(EXIT.USAGE, "no-project", `There is no folder at ${start}.`, "Pass the project's root folder to --project.");
  // The checkout's top level, the folder the console keeps boards by, so a run
  // started in a subfolder sees the boards the person sees.
  const project = (await consoleModule("learning.mjs")).worktreeOf(start);
  const store = await consoleModule("board-store.mjs");
  // A board whose move between the two folders was cut short is whole again
  // before anything is read. An unattended run finishes none.
  if (!unattended()) (await consoleModule("board-moves.mjs")).settleMoves(project);
  await COMMANDS[name]({ store, project, args });
});
