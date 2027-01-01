// Plan2Code Web Console - the canvas board routes: list, read and change this project's boards, their pictures and the agent's record.
//
// boardRoutes() hands routes.mjs its entries, built from that file's own
// helpers, so neither file imports the other in a circle. All the file work is
// board-store.mjs's and board-moves.mjs's. Nothing about a board is kept in this process: another
// server or the agent's script may change one between two requests, so every
// answer is read from disk.
//
// A board is named by an id checked here. The three file routes that take a
// project path only read, and reach a file through project-files.mjs's check.
// The ones about a running page take a board and a card, and no path: what runs
// is page-frame.mjs's.
//
// Node built-ins only.

import fs from "node:fs";
import path from "node:path";

import {
  BoardProblems,
  BoardRefusal,
  PICTURE_MAX_BYTES,
  addPicture,
  createBoard,
  fitsBack,
  listBoards,
  lockState,
  picturePath,
  putBack,
  readBoard,
  readSets,
  readUi,
  saveOps,
  saveUi,
  takeBack,
  undoSet,
} from "./board-store.mjs";
import { MoveProblem, holdPictures, keepBoard, keepFacts, releaseClosed, removeBoard, saveCopy, settleMoves, unkeepBoard } from "./board-moves.mjs";
import { boardGitFacts, fileFacts, findFiles, locateFile, readStart, stampOf } from "./project-files.mjs";
import { openFile } from "./open-link.mjs";
import { blockedOf, canRunPages, pageAddress, startPage, stopBoard, stopPage } from "./page-frame.mjs";
import { fileKind, parseBoard, titleOf } from "./public/canvas/board-core.js";
import { completedNames, specStates } from "./scan.mjs";

const ID_RE = /^[a-f0-9]{16}$/;
const FINGERPRINT_RE = /^[a-f0-9]{64}$/;
const OPS_MAX = 500;
const SETS_LISTED = 20;
const MATCHES_MAX = 50;
const DOC_MAX = 512 * 1024;
const IMAGE_MAX = 10 * 1024 * 1024;
const IMAGE_TYPES = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  svg: "image/svg+xml",
};
// A picture is shown, never run: an SVG opened by itself gets no script.
const IMAGE_HEADERS = { "content-security-policy": "sandbox; default-src 'none'", "x-content-type-options": "nosniff", "cache-control": "no-cache" };

const boardRoot = (ctx) => ctx.worktree() || ctx.project;
const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isId = (v) => typeof v === "string" && ID_RE.test(v);
const plain = (text) => String(text).normalize("NFC").toLowerCase();

// Answered as a 400 by boardFail().
const bad = (message) => new BoardProblems([{ message }]);

function idIn(value, what = "board") {
  if (!isId(value)) throw bad(`that is not a ${what} id`);
  return value;
}

function fingerprintIn(value) {
  if (typeof value !== "string" || !FINGERPRINT_RE.test(value)) throw bad("the fingerprint of the board the change was made from is missing");
  return value;
}

/* ------------------------------------------------------------ answers */

// One board as the page draws it. `canPutBack` is only ever true of an undone set.
function boardAnswer(found) {
  const { board, title, fingerprint, file, kept, lock, sets, refused } = found;
  const { meta, nodes, edges, readOnly } = board;
  return {
    board: { id: meta.id, title, feature: meta.feature ?? null, starter: meta.starter ?? null, readOnly, nodes, edges, refused },
    fingerprint,
    file,
    kept,
    lock,
    sets: sets.map((set) => ({ ...set, canPutBack: fitsBack(board, set) })),
  };
}

// A listed board as its file is now, or null when it is gone or half-written.
function boardIn(entry) {
  try {
    return parseBoard(fs.readFileSync(entry.file, "utf8")).board;
  } catch {
    return null;
  }
}

// The newest sets across all boards, each card without its before and after.
function latestSets(root, boards) {
  const all = boards.flatMap((b) => readSets(root, b.id).map((set) => ({ b, set })));
  // Stable, and each board's own sets come newest first.
  all.sort((x, y) => Date.parse(y.set.at) - Date.parse(x.set.at));
  const read = new Map();
  const boardOf = (entry) => {
    if (!read.has(entry.id)) read.set(entry.id, boardIn(entry));
    return read.get(entry.id);
  };
  return all.slice(0, SETS_LISTED).map(({ b, set }) => {
    const board = set.state === "undone" ? boardOf(b) : null;
    return {
      board: b.id,
      boardTitle: b.title,
      id: set.id,
      at: set.at,
      say: set.say,
      summary: set.summary,
      state: set.state,
      cards: set.cards.map(({ id, title, change }) => ({ id, title, change })),
      canPutBack: Boolean(board) && fitsBack(board, set),
    };
  });
}

// The text cards of a listed board that hold every word.
function cardsWith(entry, words) {
  const cards = (boardIn(entry)?.nodes ?? []).filter((n) => n.type === "text" && holds(n.text, words));
  return cards.map((n) => ({ board: entry.id, card: n.id, title: titleOf(n) }));
}

const holds = (text, words) => typeof text === "string" && words.every((w) => plain(text).includes(w));

// The boards there are, the kept ones with what git says of them: `onlyHere`
// when git takes no file from the folder, `uncommitted` when it has a change to commit.
function listed(root) {
  settleMoves(root);
  const boards = listBoards(root);
  if (!boards.some((b) => b.kept)) return boards;
  const { noGit, ignored, changed, tracked } = boardGitFacts(root);
  return boards.map((b) => {
    if (!b.kept) return b;
    const name = path.basename(b.file);
    // A file git already follows goes along whatever is ignored.
    return { ...b, onlyHere: noGit || (ignored && !tracked.has(name)), uncommitted: changed.has(name) || changed.has(`${b.id}.pictures`) };
  });
}

// Which features boards name have been finished or have no folder at all. Only
// read: a board's `feature` stays as it is when its feature ends.
function featureFacts(root, boards) {
  const specs = specStates(root);
  const running = new Set(specs.map((s) => s.name));
  const completed = new Set(completedNames(root));
  const away = [...new Set(boards.map((b) => b.feature).filter((f) => f && !running.has(f)))];
  return { specs, finished: away.filter((f) => completed.has(f)), noFolder: away.filter((f) => !completed.has(f)) };
}

// Every board of one feature into another, or into Project, one change each.
// One that could not be changed stays, and is named with the reason.
function moveGroup(root, from, to) {
  settleMoves(root);
  let moved = 0;
  const left = [];
  for (const entry of listBoards(root).filter((b) => b.id && b.feature === from)) {
    const { id, title } = entry;
    try {
      const found = readBoard(root, id);
      if (!found) continue; // gone since the list was read
      saveOps(root, id, { fingerprint: found.fingerprint, ops: [{ op: "board", feature: to }], by: "page" });
      if (found.kept) holdPictures(root, id);
      moved++;
    } catch (e) {
      // A name the board's rules refuse is the request's fault, and refuses it whole.
      if (e instanceof BoardProblems && e.problems[0]?.message !== "newer") throw e;
      left.push({ id, title, refused: e instanceof BoardProblems ? "newer" : e instanceof BoardRefusal ? e.reason : "write" });
    }
  }
  return { moved, left };
}

function boardList(root, q) {
  const boards = listed(root);
  const known = boards.filter((b) => b.id);
  const ui = readUi(root, known.map((b) => b.id));
  const sets = latestSets(root, known);
  const words = plain(q ?? "").split(/\s+/).filter(Boolean);
  if (!words.length) return { project: root, boards, ui, sets, ...featureFacts(root, boards) };
  const matches = [];
  const found = boards.filter((b) => {
    const cards = b.id ? cardsWith(b, words) : [];
    matches.push(...cards);
    return cards.length > 0 || holds(b.title, words);
  });
  return { project: root, boards: found, ui, sets, matches: matches.slice(0, MATCHES_MAX) };
}

/* ------------------------------------------------- the project's files */

// What the board's file cards show. Its own pasted pictures are not project
// files; on a kept board the ones git ignores are named apart, as the cards name them.
function boardFiles(root, id) {
  const found = readBoard(root, id);
  if (!found) throw new BoardRefusal("missing");
  const paths = found.board.nodes.filter((n) => n.type === "file" && typeof n.file === "string").map((n) => n.file);
  const own = `${id}.pictures/`;
  const files = fileFacts(root, [...new Set(paths.filter((p) => !p.startsWith(own)))]);
  if (!found.kept) return { files };
  const beside = `.plan2code/boards/`;
  const pictures = fileFacts(root, [...new Set(paths.filter((p) => p.startsWith(own)))].map((p) => beside + p));
  return { files, ignoredPictures: pictures.filter((f) => f.ignored).map((f) => f.path.slice(beside.length)) };
}

// A project file a route was asked for, as locateFile() found it, or the refusal.
function fileAt(root, file) {
  const found = locateFile(root, file);
  if (found.refused) throw new BoardRefusal(found.refused);
  return found;
}

// A doc's text, the first 512 KB, cut at a line end.
function docText(root, file) {
  if (fileKind(file) !== "doc") throw bad("that is not a doc");
  const found = fileAt(root, file);
  const cut = found.stat.size > DOC_MAX;
  let buf = readStart(found.file, Math.min(found.stat.size, DOC_MAX));
  if (cut) {
    const end = buf.lastIndexOf(10);
    if (end >= 0) buf = buf.subarray(0, end + 1);
  }
  return { text: buf.toString("utf8"), cut, stamp: stampOf(found.stat) };
}

/* ------------------------------------------------------ an HTML page's card */

function cardIn(value) {
  if (typeof value !== "string" || !value) throw bad("that is not a card id");
  return value;
}

// The page a card of this board holds, as { path, file, stamp }, or the refusal.
function pageOn(root, id, card) {
  const node = readBoard(root, id)?.board.nodes.find((n) => n.id === card);
  if (!node) throw new BoardRefusal("missing");
  if (node.type !== "file" || fileKind(node.file, id) !== "page") throw bad("that card is not an HTML page");
  const { file, stat } = fileAt(root, node.file);
  return { path: node.file, file, stamp: stampOf(stat) };
}

/* ---------------------------------------- a question asked beside a board */

const TITLE_MAX = 80;
const PATH_MAX = 400;
const SELECTED_MAX = 20;
const COUNT_MAX = 100000;

// On one line: the agent reads these inside a line of its reply.
const cut = (text, max) => [...text.replace(/\s+/g, " ").trim()].slice(0, max).join("");
// A card another tool made keeps the id that tool gave it.
const isItem = (v) => isObject(v) && typeof v.id === "string" && v.id.trim() !== "" && typeof v.title === "string";

/** The board a Quick question was typed beside, cut to size, or null when it is not one. */
export function cleanBoardContext(value) {
  if (!isObject(value)) return null;
  const { id, title, path, selected, selectedCount } = value;
  if (!isId(id) || typeof title !== "string" || typeof path !== "string") return null;
  if (!Array.isArray(selected) || selected.length > SELECTED_MAX || !selected.every(isItem)) return null;
  if (!Number.isInteger(selectedCount) || selectedCount < 0 || selectedCount > COUNT_MAX) return null;
  return {
    id,
    title: cut(title, TITLE_MAX),
    path: cut(path, PATH_MAX),
    selected: selected.map((s) => ({ id: cut(s.id, TITLE_MAX), title: cut(s.title, TITLE_MAX) })),
    selectedCount,
  };
}

/* ---------------------------------------------------- the page's memory */

const isIdList = (v) => Array.isArray(v) && v.every(isId);
const isIdMap = (v, ok) => isObject(v) && Object.entries(v).every(([id, value]) => isId(id) && ok(value));
const isView = (v) => isObject(v) && [v.x, v.y, v.z].every(Number.isFinite) && v.z > 0;

const UI_KEYS = {
  last: (v) => v === null || isId(v),
  open: isIdList,
  recent: isIdList,
  seen: (v) => isIdMap(v, (at) => typeof at === "string" && Number.isFinite(Date.parse(at))),
  views: (v) => isIdMap(v, isView),
  askOpen: (v) => typeof v === "boolean",
};

function uiPatch(body) {
  for (const [key, value] of Object.entries(body)) {
    if (!Object.hasOwn(UI_KEYS, key)) throw bad(`the page remembers nothing called "${key}"`);
    if (!UI_KEYS[key](value)) throw bad(`"${key}" does not fit what the page remembers`);
  }
  return body;
}

/* ------------------------------------------------------------- routes */

// Matched on the raw request line too, as /notepad/images/ is: URL parsing
// folds `..` away, and nothing that needed folding is a board's picture.
const PICTURE_ROUTE = /^\/board\/pictures\/([a-f0-9]{16})\/([a-f0-9]{16}\.jpg)$/;

export function boardRoutes({ json, send, readBody, readJpeg }) {
  function boardFail(res, e) {
    if (e instanceof BoardRefusal) return json(res, e.reason === "missing" ? 404 : 409, { ok: false, refused: e.reason });
    if (e instanceof BoardProblems) return json(res, 400, { ok: false, problems: e.problems });
    if (e instanceof MoveProblem) return json(res, 500, { ok: false, error: e.message });
    return json(res, 500, { ok: false, error: "the board could not be read or saved" });
  }

  function answer(res, work) {
    let done;
    try {
      done = work();
    } catch (e) {
      return boardFail(res, e);
    }
    return json(res, 200, { ok: true, ...done });
  }

  // A route that reads a small JSON body and hands it to `act(root, body)`.
  const change = (act) => (req, res, ctx) =>
    readBody(req, res, (err, body) => {
      if (err) return json(res, err.tooBig ? 413 : 400, { ok: false, problems: [{ message: err.tooBig ? "the request is too large" : "the request is not JSON" }] });
      return answer(res, () => {
        if (!isObject(body)) throw bad("the request is not an object");
        return act(boardRoot(ctx), body, req);
      });
    });

  const list = (req, res, ctx, url) => answer(res, () => boardList(boardRoot(ctx), url.searchParams.get("q")));

  // `have` and `lock` are what the page already shows: the same still means a
  // short answer, for the check it runs every few seconds.
  const read = (req, res, ctx, url) =>
    answer(res, () => {
      const root = boardRoot(ctx);
      const id = idIn(url.searchParams.get("id"));
      settleMoves(root);
      const found = readBoard(root, id);
      if (!found) throw new BoardRefusal("missing");
      const same = url.searchParams.get("have") === found.fingerprint && (url.searchParams.get("lock") ?? "") === (found.lock?.since ?? "");
      // On the short answer too: a move changes no fingerprint, and this is what
      // says the board was seen, which the age of its safety copy counts from.
      if (found.kept) holdPictures(root, id);
      return same ? { same: true } : boardAnswer(found);
    });

  const make = change((root, { title, feature }) => boardAnswer(createBoard(root, { title, feature })));

  const drop = change((root, { id }) => {
    removeBoard(root, idIn(id));
  });

  // What the page says before Keep, and before Delete on a kept board.
  const facts = (req, res, ctx, url) => answer(res, () => keepFacts(boardRoot(ctx), idIn(url.searchParams.get("id"))));

  const moveTo = (move) =>
    change((root, body) => {
      const found = move(root, idIn(body.id), { fingerprint: fingerprintIn(body.fingerprint) });
      if (found.kept) holdPictures(root, body.id);
      return boardAnswer(found);
    });

  // What an open tab still shows of a kept board whose file is gone.
  const copy = change((root, body) => {
    if (!isObject(body.board)) throw bad("the board to save is missing");
    const made = saveCopy(root, idIn(body.id), body.board);
    return { ...boardAnswer(made), picturesMissing: made.picturesMissing };
  });

  const ops = change((root, body) => {
    const id = idIn(body.id);
    const fingerprint = fingerprintIn(body.fingerprint);
    if (Array.isArray(body.ops) && body.ops.length > OPS_MAX) throw bad(`a request holds at most ${OPS_MAX} operations`);
    // Only the agent's batch says which starter built a board.
    if (Array.isArray(body.ops) && body.ops.some((op) => op?.op === "board" && op.starter !== undefined)) throw bad("the page cannot set a board's starter");
    const saved = saveOps(root, id, { fingerprint, ops: body.ops, by: "page" });
    return { fingerprint: saved.fingerprint, names: saved.names };
  });

  // Words typed in a card, from a page that is going away or has the board
  // closed. It may not know the newest fingerprint, so it says what the card
  // held: any other text is somebody else's, and is not written over.
  const typed = change((root, body) => {
    const id = idIn(body.id);
    const { card, field, text, known } = body;
    if (typeof card !== "string" || !["text", "url", "label"].includes(field) || typeof text !== "string" || !Array.isArray(known)) throw bad("what was typed, where, and what was there are needed");
    settleMoves(root);
    const found = readBoard(root, id);
    if (!found) throw new BoardRefusal("missing");
    const item = [...found.board.nodes, ...found.board.edges].find((n) => n.id === card);
    if (!item) throw new BoardRefusal("changed");
    const now = String(item[field] ?? "");
    if (now.replace(/\r\n?/g, "\n") === text) return { fingerprint: found.fingerprint };
    if (!known.includes(now)) throw new BoardRefusal("changed");
    const saved = saveOps(root, id, { fingerprint: found.fingerprint, ops: [{ op: "edit", id: card, [field]: text }], by: "page" });
    return { fingerprint: saved.fingerprint };
  });

  // What the store would refuse is told from the headers where it can be, so
  // the page gets the same word for it and not readJpeg()'s own answer.
  function picture(req, res, ctx, url) {
    const refuse = (e) => {
      req.resume();
      return boardFail(res, e);
    };
    const id = url.searchParams.get("id");
    if (!isId(id)) return refuse(bad("that is not a board id"));
    if (!String(req.headers["content-type"] || "").startsWith("image/jpeg")) return refuse(new BoardRefusal("notJpeg"));
    if (Number(req.headers["content-length"]) > PICTURE_MAX_BYTES) return refuse(new BoardRefusal("tooBig"));
    return readJpeg(req, res, (buf) =>
      answer(res, () => {
        const root = boardRoot(ctx);
        const added = addPicture(root, id, buf);
        holdPictures(root, id); // of a kept board only
        return added;
      })
    );
  }

  function pictureGet(req, res, ctx, url) {
    const m = PICTURE_ROUTE.exec(req.url);
    const file = m && m[0] === url.pathname ? picturePath(boardRoot(ctx), m[1], m[2]) : null;
    let buf = null;
    try {
      if (file) buf = fs.readFileSync(file);
    } catch {} // swept since
    if (!buf) return json(res, 404, { ok: false, refused: "missing" });
    // A picture's name is made for its bytes and never used again.
    return send(res, 200, buf, "image/jpeg", { "cache-control": "private, max-age=31536000, immutable" });
  }

  const files = (req, res, ctx, url) =>
    answer(res, () => ({ ...boardFiles(boardRoot(ctx), idIn(url.searchParams.get("id"))), canRun: canRunPages(req.headers["user-agent"]) }));
  const findFile = (req, res, ctx, url) => answer(res, () => ({ files: findFiles(boardRoot(ctx), url.searchParams.get("q") ?? "") }));
  const doc = (req, res, ctx, url) => answer(res, () => docText(boardRoot(ctx), url.searchParams.get("path") ?? ""));

  function image(req, res, ctx, url) {
    let type;
    let buf;
    try {
      const file = url.searchParams.get("path") ?? "";
      type = IMAGE_TYPES[/\.([^./]+)$/.exec(file)?.[1].toLowerCase()];
      if (!type) throw bad("that is not a picture");
      const found = fileAt(boardRoot(ctx), file);
      if (found.stat.size > IMAGE_MAX) throw new BoardRefusal("tooBig");
      buf = fs.readFileSync(found.file);
    } catch (e) {
      return boardFail(res, e);
    }
    return send(res, 200, buf, type, IMAGE_HEADERS);
  }

  // An absolute address, so on macOS it never carries the console's own prefix.
  const run = change((root, body, req) => {
    const id = idIn(body.id);
    const card = cardIn(body.card);
    if (!canRunPages(req.headers["user-agent"])) throw new BoardRefusal("engine");
    const { path: file, stamp } = pageOn(root, id, card);
    return { src: pageAddress(req.headers.host, startPage(root, id, card, file), file), stamp };
  });

  const stop = change((root, { id, card }) => {
    if (card === undefined) stopBoard(idIn(id));
    else stopPage(idIn(id), cardIn(card));
  });

  const blocked = (req, res, ctx, url) => answer(res, () => ({ blocked: blockedOf(idIn(url.searchParams.get("id")), cardIn(url.searchParams.get("card"))) }));

  const regroup = change((root, { from, to }) => {
    if (typeof from !== "string" || !from.trim() || typeof to !== "string") throw bad("the move needs from, a feature, and to, a feature or Project");
    return moveGroup(root, from, to.trim());
  });

  // Nothing opened (no browser here) is a 200 with the reason and the full path, as for a saved prototype.
  const openPage = (req, res, ctx) =>
    readBody(req, res, async (err, body) => {
      try {
        if (err || !isObject(body)) throw bad("the request is not an object");
        const { file } = pageOn(boardRoot(ctx), idIn(body.id), cardIn(body.card));
        const opened = await openFile(file);
        return json(res, 200, opened.ok ? { ok: true } : { ok: false, reason: opened.reason, path: file });
      } catch (e) {
        return boardFail(res, e);
      }
    });

  // Undo and Put it back: one set, against the copy the page shows.
  const turnSet = (act) => change((root, body) => act(root, idIn(body.id), idIn(body.set, "set"), { fingerprint: fingerprintIn(body.fingerprint) }));

  const letGo = change((root, body) => {
    const id = idIn(body.id);
    const lock = lockState(root, id);
    // Against a mistake in the page: the button is not there before this.
    if (lock && !lock.takeBack && !lock.stale) throw new BoardRefusal("tooSoon");
    takeBack(root, id);
    return { lock: null };
  });

  // A closed tab leaves its board out of the list the page sends, and so does
  // another window that never had it open: releaseClosed() goes by age as well.
  // One whose file is gone is still in the list, and not in saveUi()'s answer.
  const ui = change((root, body) => {
    const saved = saveUi(root, uiPatch(body));
    if (body.open) releaseClosed(root, body.open);
    return { ui: saved };
  });

  return [
    { path: "/boards", method: "GET", run: list },
    { path: "/board", method: "GET", run: read },
    { path: "/board/new", method: "POST", origin: true, run: make },
    { path: "/board/delete", method: "POST", origin: true, run: drop },
    { path: "/board/move-group", method: "POST", origin: true, run: regroup },
    { path: "/board/keep", method: "GET", run: facts },
    { path: "/board/keep", method: "POST", origin: true, run: moveTo(keepBoard) },
    { path: "/board/unkeep", method: "POST", origin: true, run: moveTo(unkeepBoard) },
    { path: "/board/save-copy", method: "POST", origin: true, run: copy },
    { path: "/board/ops", method: "POST", origin: true, run: ops },
    { path: "/board/typed", method: "POST", origin: true, run: typed },
    { path: "/board/picture", method: "POST", origin: true, run: picture },
    { match: (p, req) => p.startsWith("/board/pictures/") || req.url.startsWith("/board/pictures/"), method: "GET", run: pictureGet },
    { path: "/board/undo", method: "POST", origin: true, run: turnSet(undoSet) },
    { path: "/board/put-back", method: "POST", origin: true, run: turnSet(putBack) },
    { path: "/board/take-back", method: "POST", origin: true, run: letGo },
    { path: "/board/ui", method: "POST", origin: true, run: ui },
    { path: "/board/files", method: "GET", run: files },
    { path: "/board/find-file", method: "GET", run: findFile },
    { path: "/board/doc", method: "GET", run: doc },
    { path: "/board/image", method: "GET", run: image },
    { path: "/board/run", method: "POST", origin: true, run },
    { path: "/board/stop", method: "POST", origin: true, run: stop },
    { path: "/board/blocked", method: "GET", run: blocked },
    { path: "/board/open-page", method: "POST", origin: true, run: openPage },
  ];
}
