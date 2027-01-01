// Web console tests, the canvas board store: board-store.mjs keeps boards, the
// lock, the record of the agent's changes and pictures on disk, safe with two
// writers, whether the boards are private or kept with the repository. No
// browser; one case asks a console server for its boards.
// Run with: node --test scripts/test-board-store.mjs

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const STORE = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), "src", "web-console", "board-store.mjs");
const MINUTE = 60000;
const AGED = 31 * 24 * 60 * MINUTE; // past the time an unnamed picture is kept, in either folder

// A picture file from long ago, and a sweep that saw it 31 days ago: if nothing
// named it then and nothing does now, the next sweep takes it.
function sweptLongAgo(project, id, file) {
  const old = new Date(Date.now() - 2 * AGED);
  fs.utimesSync(file, old, old);
  assert.deepEqual(store.sweepPictures(project, id, Date.now() - AGED), []);
}
// The same for pictures added just now: seen by one sweep, then by one 31 days on.
function sweepLater(project, id) {
  store.sweepPictures(project, id, Date.now() + 11 * MINUTE);
  return store.sweepPictures(project, id, Date.now() + 11 * MINUTE + AGED);
}

// The store reads PLAN2CODE_BOARDS_DIR once, at load, so it is set before the import.
let root;
let store;
let projectKey;
let projects = 0;
before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-board-store-"));
  process.env.PLAN2CODE_BOARDS_DIR = root;
  store = await import(pathToFileURL(STORE).href);
  ({ projectKey } = await import("../src/web-console/files.mjs"));
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

// Where the boards of the test that is running live: this machine's folder, or the project's own.
let kept = false;
const keptDir = (project) => path.join(project, ".plan2code", "boards");
const dirOf = (project) => (kept ? keptDir(project) : store.boardsDir(project));

// The same case twice, on a private board and on one kept with the repository.
function both(name, fn) {
  test(name, fn);
  test(`${name} (kept)`, async () => {
    kept = true;
    try {
      await fn();
    } finally {
      kept = false;
    }
  });
}

// A project folder of its own for each test. For private boards it is never
// made: none ever goes into it.
function newProject() {
  const name = `project-${++projects}`;
  if (!kept) return path.join(os.tmpdir(), "p2c-board-projects", name);
  const project = path.join(root, "projects", name);
  fs.mkdirSync(keptDir(project), { recursive: true });
  return project;
}

// A new board's id, moved into the project by hand when the test is about kept ones.
function make(project, title) {
  const { board, file } = store.createBoard(project, { title });
  if (kept) fs.renameSync(file, path.join(dirOf(project), path.basename(file)));
  assert.equal(store.readBoard(project, board.meta.id).kept, kept);
  return board.meta.id;
}
const files = (project) => fs.readdirSync(dirOf(project)).filter((n) => n.endsWith(".canvas")).sort();
const local = (project, name) => path.join(store.localDir(project), name);
const refused = (reason) => (err) => err instanceof store.BoardRefusal && err.reason === reason;
const add = (text, more = {}) => ({ op: "add", kind: "text", text, as: text, ...more });
const textOf = (project, id) => fs.readFileSync(store.readBoard(project, id).file, "utf8");
const cardsOn = (project, id) => store.readBoard(project, id).board.nodes.map((n) => n.text ?? n.label ?? n.file);

function save(project, id, by, ops, say) {
  return store.saveOps(project, id, { fingerprint: store.readBoard(project, id).fingerprint, ops, by, say });
}

function boardWith(title, ...texts) {
  const project = newProject();
  const id = make(project, title);
  const { names } = texts.length ? save(project, id, "page", texts.map((t) => add(t))) : { names: {} };
  return { project, id, names };
}

// A process id that was real a moment ago and is not running now.
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

function plantLock(project, id, { by = "agent", pid = process.pid, ago = 0, seenAgo = ago } = {}) {
  const at = (ms) => new Date(Date.now() - ms).toISOString();
  fs.mkdirSync(store.localDir(project), { recursive: true });
  fs.writeFileSync(local(project, `${id}.lock.json`), JSON.stringify({ by, pid, token: "someone else", since: at(ago), seen: at(seenAgo) }));
}

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);

test("a project's boards sit under its project key, the same for a path in another case where case is ignored", () => {
  const project = newProject();
  assert.equal(store.boardsRoot(), root);
  assert.equal(store.boardsDir(project), path.join(root, projectKey(project)));
  assert.equal(store.localDir(project), path.join(root, projectKey(project), ".local"));
  const other = store.boardsDir(path.join(path.dirname(project), path.basename(project).toUpperCase()));
  const folds = process.platform === "win32" || process.platform === "darwin";
  assert.equal(other === store.boardsDir(project), folds);
});

test("create, list, read and delete a board, with nothing written into the project", () => {
  const project = newProject();
  assert.deepEqual(store.listBoards(project), []);
  assert.equal(fs.existsSync(store.boardsDir(project)), false, "listing makes nothing");
  const made = store.createBoard(project, { title: "File Format options", feature: "canvas" });
  const id = made.board.meta.id;
  assert.match(id, /^[a-f0-9]{16}$/);
  assert.deepEqual(files(project), ["file-format-options.canvas"]);
  assert.equal(made.fingerprint, store.fingerprint(fs.readFileSync(made.file)));
  assert.match(made.fingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual([made.lock, made.sets, made.refused], [null, [], []]);

  save(project, id, "page", [add("One"), add("Two"), { op: "connect", from: "One", to: "Two" }, { op: "add", kind: "region", label: "Group" }]);
  const [entry] = store.listBoards(project);
  assert.ok(Date.now() - Date.parse(entry.changed) < MINUTE);
  delete entry.changed;
  assert.deepEqual(entry, { id, title: "File Format options", feature: "canvas", file: made.file, kept: false, counts: { cards: 2, arrows: 1, regions: 1 }, locked: null, lockedSince: null, readOnly: false });

  const { file } = store.addPicture(project, id, JPEG);
  save(project, id, "agent", [add("Three")]);
  store.deleteBoard(project, id);
  assert.equal(store.readBoard(project, id), null);
  assert.equal(fs.existsSync(path.join(store.boardsDir(project), path.dirname(file))), false, "the pictures go too");
  assert.deepEqual(fs.readdirSync(store.localDir(project)), [], "and the record and the lock");
  assert.throws(() => store.deleteBoard(project, id), refused("missing"));
  assert.equal(fs.existsSync(project), false);
});

test("a bad title or feature makes no board, and a bad id reaches no file", () => {
  const project = newProject();
  for (const bad of [{}, { title: "  " }, { title: "x".repeat(81) }, { title: "Fine", feature: "../up" }]) {
    assert.throws(() => store.createBoard(project, bad), (err) => err instanceof store.BoardProblems && err.problems.length === 1);
  }
  assert.deepEqual(store.listBoards(project), []);
  for (const id of ["../../escape", "", undefined, "ABCDEF0123456789"]) {
    assert.equal(store.readBoard(project, id), null);
    assert.equal(store.lockState(project, id), null);
    assert.deepEqual(store.readSets(project, id), []);
    assert.throws(() => store.saveOps(project, id, { ops: [], by: "page" }), refused("missing"));
    assert.throws(() => store.takeBack(project, id), refused("missing"));
  }
});

both("a new title renames the file, with a number on a clash; the id, the record and the pictures stay", () => {
  const { project, id } = boardWith("Ideas");
  make(project, "Plans");
  const { file } = store.addPicture(project, id, JPEG);
  save(project, id, "agent", [add("One"), { op: "add", kind: "image", file }]);
  save(project, id, "page", [{ op: "board", title: "Plans!" }]);
  assert.deepEqual(files(project), ["plans-2.canvas", "plans.canvas"]);
  const now = store.readBoard(project, id);
  assert.equal(path.basename(now.file), "plans-2.canvas");
  assert.equal(now.board.meta.title, "Plans!");
  assert.equal(now.sets.length, 1);
  assert.ok(store.picturePath(project, id, path.basename(file)));
  save(project, id, "page", [{ op: "board", title: "Plans?" }]);
  assert.deepEqual(files(project), ["plans-2.canvas", "plans.canvas"], "it keeps its own number");
  if (!kept) assert.equal(path.basename(store.createBoard(project, { title: "plans" }).file), "plans-3.canvas");
});

both("a save against an older copy is refused and changes nothing", () => {
  const { project, id } = boardWith("Stale");
  const { fingerprint: old } = store.readBoard(project, id);
  const saved = store.saveOps(project, id, { fingerprint: old, ops: [add("One")], by: "page" });
  assert.equal(saved.fingerprint, store.readBoard(project, id).fingerprint);
  const text = textOf(project, id);
  for (const by of ["page", "agent"]) {
    assert.throws(() => store.saveOps(project, id, { fingerprint: old, ops: [add("Two")], by }), refused("stale"));
  }
  const { board } = store.readBoard(project, id);
  assert.throws(() => store.saveBoard(project, board, { fingerprint: old }), refused("stale"));
  assert.equal(textOf(project, id), text);
  assert.deepEqual(store.readSets(project, id), []);
  assert.deepEqual(fs.readdirSync(dirOf(project)).filter((n) => n.endsWith(".tmp")), []);
});

both("operations with a problem write nothing and record nothing", () => {
  const { project, id } = boardWith("Problems", "One");
  const text = textOf(project, id);
  assert.throws(
    () => save(project, id, "agent", [add("Two"), { op: "move", id: "nothing", x: 0, y: 0 }]),
    (err) => err instanceof store.BoardProblems && err.problems[0].at === 1
  );
  assert.equal(textOf(project, id), text);
  assert.deepEqual(store.readSets(project, id), []);
  assert.equal(store.lockState(project, id), null, "the lock is let go");
});

both("a board of a newer version is listed and read, never changed", () => {
  const { project, id } = boardWith("Newer", "One");
  const { file } = store.readBoard(project, id);
  fs.writeFileSync(file, textOf(project, id).replace('"version":1', '"version":2'));
  const text = textOf(project, id);
  assert.equal(store.listBoards(project)[0].readOnly, true);
  assert.throws(() => save(project, id, "page", [add("Two")]), refused("newer"));
  assert.equal(textOf(project, id), text);
});

both("while one holds a board a second writer is refused, and another board is free", () => {
  const { project, id } = boardWith("Held");
  const other = make(project, "Free");
  store.withBoardLock(project, id, "agent", ({ mine }) => {
    assert.equal(mine(), true);
    assert.throws(() => save(project, id, "page", [add("One")]), refused("locked"));
    assert.throws(() => store.deleteBoard(project, id), refused("locked"));
    const listed = store.listBoards(project).find((b) => b.id === id);
    assert.deepEqual([listed.locked, listed.lockedSince], ["agent", store.readBoard(project, id).lock.since]);
    const lock = store.readBoard(project, id).lock;
    assert.deepEqual([lock.by, lock.stale, lock.takeBack], ["agent", false, false]);
    save(project, other, "page", [add("One")]);
  });
  assert.equal(store.lockState(project, id), null);
  save(project, id, "page", [add("One")]);
  assert.throws(() => store.withBoardLock(project, id, "agent", () => { throw new Error("stopped"); }), /stopped/);
  assert.equal(store.lockState(project, id), null, "an error lets go too");
  assert.throws(() => store.withBoardLock(project, id, "someone", () => {}), /held by/);
});

both("work that returns a promise holds the board until it settles, and touch shows a sign of life", async () => {
  const { project, id } = boardWith("Slow");
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  const held = store.withBoardLock(project, id, "agent", async ({ touch }) => {
    const { since, seen } = store.lockState(project, id);
    await new Promise((r) => setTimeout(r, 20));
    touch();
    const now = store.lockState(project, id);
    assert.equal(now.since, since);
    assert.ok(now.seen > seen);
    return promise;
  });
  assert.throws(() => save(project, id, "page", [add("One")]), refused("locked"));
  resolve("done");
  assert.equal(await held, "done");
  assert.equal(store.lockState(project, id), null);
});

both("a lock whose process is gone, or silent for 3 minutes, is let go by the next writer", () => {
  for (const [name, lock] of [["Gone", { pid: deadPid() }], ["Silent", { ago: 3 * MINUTE }]]) {
    const { project, id } = boardWith(name, "One");
    // The set the holder recorded and never finished.
    const { board } = store.readBoard(project, id);
    const after = structuredClone(board);
    after.nodes[0].color = "2";
    const set = store.recordSet(project, id, { say: "Colored one", by: "agent", before: board, after });
    plantLock(project, id, lock);
    assert.equal(store.lockState(project, id).stale, true);
    assert.equal(store.readBoard(project, id).lock, null, "a stale lock holds nobody off, so none is shown");
    assert.equal(store.listBoards(project)[0].locked, null);
    save(project, id, "page", [add("Two")]);
    assert.deepEqual(cardsOn(project, id), ["One", "Two"]);
    assert.equal(store.lockState(project, id), null);
    assert.deepEqual(store.readSets(project, id).map((s) => [s.id, s.state]), [[set, "unfinished"]]);
  }
  const { project, id } = boardWith("Alive");
  plantLock(project, id, { ago: 3 * MINUTE, seenAgo: MINUTE });
  assert.deepEqual([store.lockState(project, id).stale, store.lockState(project, id).takeBack], [false, true]);
  assert.throws(() => save(project, id, "page", [add("One")]), refused("locked"));
});

both("a lock file with no holder in it counts as held until it is old", () => {
  const { project, id } = boardWith("Empty lock");
  const file = local(project, `${id}.lock.json`);
  fs.writeFileSync(file, "");
  assert.throws(() => save(project, id, "page", [add("One")]), refused("locked"));
  const old = new Date(Date.now() - 3 * MINUTE);
  fs.utimesSync(file, old, old);
  save(project, id, "page", [add("One")]);
  assert.deepEqual(cardsOn(project, id), ["One"]);
});

both("once a board is taken back, the old holder's write is refused and the new holder's lock stays", () => {
  const { project, id } = boardWith("Taken", "One");
  const text = textOf(project, id);
  store.withBoardLock(project, id, "agent", ({ mine, touch }) => {
    const { board, fingerprint } = store.readBoard(project, id);
    assert.equal(store.takeBack(project, id), null);
    assert.equal(mine(), false);
    touch();
    assert.equal(store.lockState(project, id), null, "a late sign of life takes nothing back");
    board.nodes[0].text = "Late";
    assert.throws(() => store.saveBoard(project, board, { fingerprint, mine }), refused("locked"));
    assert.equal(textOf(project, id), text);
    plantLock(project, id, { by: "page" });
  });
  assert.equal(store.lockState(project, id)?.by, "page");
});

both("several processes changing one board at once lose nothing", async () => {
  const { project, id } = boardWith("Crowd");
  const script = `
    const store = await import(${JSON.stringify(pathToFileURL(STORE).href)});
    const [project, id, who] = process.argv.slice(1);
    for (let n = 0; n < 8; ) {
      try {
        const { fingerprint } = store.readBoard(project, id);
        store.saveOps(project, id, { fingerprint, ops: [{ op: "add", kind: "text", text: who + n }], by: "agent", say: who + n });
        n++;
      } catch (err) {
        if (!["stale", "locked"].includes(err.reason)) throw err;
        await new Promise((r) => setTimeout(r, Math.random() * 20));
      }
    }`;
  const runs = ["a", "b", "c"].map(
    (who) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", script, project, id, who], { stdio: ["ignore", "ignore", "pipe"] });
        let err = "";
        child.stderr.on("data", (d) => (err += d));
        child.on("close", (code) => resolve({ code, err }));
      })
  );
  for (const { code, err } of await Promise.all(runs)) assert.equal(code, 0, err);
  const expected = ["a", "b", "c"].flatMap((who) => Array.from({ length: 8 }, (_, n) => who + n));
  assert.deepEqual(cardsOn(project, id).sort(), expected);
  const sets = store.readSets(project, id);
  assert.equal(sets.length, store.SETS_KEPT);
  assert.ok(sets.every((s) => s.state === "done"));
  assert.equal(store.lockState(project, id), null);
});

both("the agent's changes are recorded as one counted set, the page's are not", () => {
  const { project, id, names } = boardWith("Record", "One", "Two");
  assert.deepEqual(store.readSets(project, id), []);
  const r = save(project, id, "agent", [add("Three"), { op: "edit", id: names.One, text: "First" }, { op: "delete", id: names.Two }], "Sorted the cards");
  const [set, ...rest] = store.readSets(project, id);
  assert.deepEqual(rest, []);
  assert.equal(set.id, r.set);
  assert.deepEqual([set.say, set.by, set.state, set.summary], ["Sorted the cards", "agent", "done", "Added 1 card, removed 1, reworded 1"]);
  assert.deepEqual(set.cards.map((c) => [c.title, c.change]).sort(), [["First", "reworded"], ["Three", "added"], ["Two", "removed"]]);
  assert.ok(Date.now() - Date.parse(set.at) < MINUTE);
  assert.equal(save(project, id, "page", [add("Four")]).set, null);
  const same = save(project, id, "agent", [{ op: "edit", id: names.One, text: "First" }]);
  assert.equal(same.set, null, "nothing changed, so there is nothing to show or undo");
  assert.equal(same.fingerprint, store.readBoard(project, id).fingerprint);
  assert.equal(store.readSets(project, id).length, 1);
});

both("a set whose save fails is not listed", () => {
  const { project, id } = boardWith("Unsaved", "One");
  const { file } = store.readBoard(project, id);
  // The board changes under the agent after it was read: the check right before the rename sees it.
  const rename = fs.renameSync;
  const text = textOf(project, id);
  fs.renameSync = (from, to) => {
    rename(from, to);
    if (String(to).endsWith(".sets.json")) fs.writeFileSync(file, text.replace("One", "By hand"));
  };
  try {
    assert.throws(() => save(project, id, "agent", [add("Two")]), refused("stale"));
  } finally {
    fs.renameSync = rename;
  }
  assert.deepEqual(cardsOn(project, id), ["By hand"]);
  assert.deepEqual(store.readSets(project, id), []);
});

both("Undo takes back the set and Put it back restores it, items in their old order", () => {
  const { project, id, names } = boardWith("Undo", "One", "Two", "Three");
  save(project, id, "page", [{ op: "connect", from: names.One, to: names.Two, label: "leads to" }]);
  const was = textOf(project, id);
  const { set } = save(project, id, "agent", [
    { op: "delete", id: names.Two },
    { op: "move", id: names.One, x: 3000, y: 0 },
    { op: "add", kind: "region", as: "Group", label: "Group" },
    add("Four", { place: { in: "Group" } }),
    { op: "connect", from: "Four", to: names.Three },
  ]);
  const changed = textOf(project, id);
  assert.equal(store.canPutBack(project, id, set), false, "nothing to put back yet");
  assert.throws(() => store.putBack(project, id, set), refused("stale"));

  const undone = store.undoSet(project, id, set, { fingerprint: store.readBoard(project, id).fingerprint });
  assert.deepEqual(undone, { fingerprint: store.fingerprint(was), kept: [] });
  assert.equal(textOf(project, id), was);
  assert.equal(store.readSets(project, id)[0].state, "undone");
  assert.throws(() => store.undoSet(project, id, set), refused("stale"));

  assert.equal(store.canPutBack(project, id, set), true);
  assert.throws(() => store.putBack(project, id, set, { fingerprint: "0" }), refused("stale"));
  store.putBack(project, id, set, { fingerprint: undone.fingerprint });
  assert.equal(textOf(project, id), changed);
  assert.equal(store.readSets(project, id)[0].state, "done");
  assert.throws(() => store.undoSet(project, id, "0123456789abcdef"), refused("missing"));
});

both("Undo keeps and names a card changed since; Put it back is refused once a card changed again", () => {
  const { project, id } = boardWith("Kept", "Mine");
  const { set, names } = save(project, id, "agent", [add("One"), add("Two")]);
  save(project, id, "page", [{ op: "edit", id: names.One, text: "One, better" }]);
  assert.deepEqual(store.undoSet(project, id, set).kept, [{ id: names.One, title: "One, better" }]);
  assert.deepEqual(cardsOn(project, id), ["Mine", "One, better"]);
  assert.equal(store.canPutBack(project, id, set), false);
  assert.throws(() => store.putBack(project, id, set), refused("stale"));

  const mine = store.readBoard(project, id).board.nodes[0].id;
  const second = save(project, id, "agent", [{ op: "edit", id: mine, color: "3" }]).set;
  store.undoSet(project, id, second);
  assert.equal(store.canPutBack(project, id, second), true);
  save(project, id, "page", [{ op: "edit", id: mine, color: "5" }]);
  assert.equal(store.canPutBack(project, id, second), false);
  assert.throws(() => store.putBack(project, id, second), refused("stale"));
});

both("Undo never leaves an arrow with a missing end, and never takes the person's arrow", () => {
  const { project, id, names } = boardWith("Arrows", "One", "Two");
  const first = save(project, id, "agent", [add("Three")]);
  save(project, id, "page", [{ op: "connect", from: names.One, to: first.names.Three }]);
  assert.deepEqual(store.undoSet(project, id, first.set).kept, [{ id: first.names.Three, title: "Three" }], "a card the person's arrow joins stays");
  assert.equal(store.readBoard(project, id).board.edges.length, 1);

  const arrow = save(project, id, "page", [{ op: "connect", from: names.One, to: names.Two, as: "arrow" }]).names.arrow;
  const { set } = save(project, id, "agent", [{ op: "delete", id: arrow }]);
  save(project, id, "page", [{ op: "delete", id: names.Two }]);
  assert.deepEqual(store.undoSet(project, id, set).kept, [{ id: arrow, title: "Arrow" }], "an arrow whose card is gone is not put back");
  assert.equal(store.readBoard(project, id).board.edges.length, 1);
});

both("a card the person already removed is not named as kept", () => {
  const { project, id } = boardWith("Removed", "Mine");
  const { set, names } = save(project, id, "agent", [add("One"), add("Two")]);
  save(project, id, "page", [{ op: "delete", id: names.One }]);
  assert.deepEqual(store.undoSet(project, id, set).kept, []);
  assert.deepEqual(cardsOn(project, id), ["Mine"]);
});

both("an unfinished set can be undone", () => {
  const { project, id } = boardWith("Partway", "Mine");
  const { set } = save(project, id, "agent", [add("One")]);
  store.markUnfinished(project, id, set);
  assert.equal(store.readSets(project, id)[0].state, "unfinished");
  assert.deepEqual(store.undoSet(project, id, set).kept, []);
  assert.deepEqual(cardsOn(project, id), ["Mine"]);
});

both("21 sets leave 20, the oldest gone, and an unreadable record reads as empty", () => {
  const { project, id } = boardWith("Many");
  const sets = Array.from({ length: 21 }, (_, n) => save(project, id, "agent", [add(`Card ${n}`)]).set);
  assert.deepEqual(store.readSets(project, id).map((s) => s.id), sets.slice(1).reverse());
  const file = local(project, `${id}.sets.json`);
  fs.writeFileSync(file, "not JSON");
  assert.deepEqual(store.readSets(project, id), []);
  assert.equal(fs.readFileSync(file, "utf8"), "not JSON", "reading leaves it alone");
});

both("the lock, the record and the fingerprint are never in the board file", () => {
  const { project, id } = boardWith("Plain", "One");
  const { set } = save(project, id, "agent", [add("Two")], "Added one");
  store.undoSet(project, id, set);
  store.putBack(project, id, set);
  save(project, id, "page", [{ op: "board", title: "Plainer" }]);
  store.withBoardLock(project, id, "agent", () => {
    const text = textOf(project, id);
    const { fingerprint } = store.readBoard(project, id);
    for (const word of ["lock", "sets", "fingerprint", "token", "Added one", fingerprint, set]) assert.equal(text.includes(word), false, word);
  });
});

both("pictures: JPEG only, 4 MB at most, 200 to a board", () => {
  const { project, id } = boardWith("Pictures");
  assert.throws(() => store.addPicture(project, id, Buffer.from("\x89PNG\r\n\x1a\n", "latin1")), refused("notJpeg"));
  assert.throws(() => store.addPicture(project, id, Buffer.alloc(0)), refused("notJpeg"));
  assert.throws(() => store.addPicture(project, id, Buffer.concat([JPEG, Buffer.alloc(store.PICTURE_MAX_BYTES)])), refused("tooBig"));
  assert.throws(() => store.addPicture(project, "0123456789abcdef", JPEG), refused("missing"));
  const { file } = store.addPicture(project, id, JPEG);
  assert.match(file, new RegExp(`^${id}\\.pictures/[a-f0-9]{16}\\.jpg$`));
  const name = path.basename(file);
  assert.deepEqual(fs.readFileSync(store.picturePath(project, id, name)), JPEG);
  for (const bad of ["../ideas.canvas", "0123456789abcdef.jpg", `${name}/..`, undefined]) assert.equal(store.picturePath(project, id, bad), null);
  assert.equal(store.picturePath(project, "..", name), null);

  const dir = path.dirname(store.picturePath(project, id, name));
  for (let n = 1; n < store.PICTURES_MAX; n++) fs.writeFileSync(path.join(dir, `${n.toString(16).padStart(16, "0")}.jpg`), JPEG);
  assert.throws(() => store.addPicture(project, id, JPEG), refused("full"));
});

both("a sweep keeps a picture the board or a remembered set names, and one just added", () => {
  const { project, id } = boardWith("Sweep");
  const [shown, undone, loose] = [1, 2, 3].map(() => store.addPicture(project, id, JPEG).file);
  save(project, id, "page", [{ op: "add", kind: "image", file: shown }]);
  const { set } = save(project, id, "agent", [{ op: "add", kind: "image", file: undone }]);
  store.undoSet(project, id, set);
  const there = (file) => store.picturePath(project, id, path.basename(file)) !== null;
  assert.deepEqual(store.sweepPictures(project, id), []);
  assert.deepEqual(store.sweepPictures(project, id, Date.now() + 9 * MINUTE), []);
  if (kept) {
    // Git may bring back a kept board that names it, so there it stays for 30 days more.
    assert.deepEqual(store.sweepPictures(project, id, Date.now() + 11 * MINUTE), []);
    assert.deepEqual(store.sweepPictures(project, id, Date.now() + 29 * 24 * 60 * MINUTE), []);
    assert.deepEqual(store.sweepPictures(project, id, Date.now() + AGED), [path.basename(loose)]);
  } else assert.deepEqual(store.sweepPictures(project, id, Date.now() + 11 * MINUTE), [path.basename(loose)]);
  assert.deepEqual([shown, undone, loose].map(there), [true, true, false]);
  store.putBack(project, id, set);

  // A save sweeps by itself.
  const late = store.addPicture(project, id, JPEG).file;
  const at = store.picturePath(project, id, path.basename(late));
  const old = new Date(Date.now() - 11 * MINUTE);
  if (kept) sweptLongAgo(project, id, at);
  else fs.utimesSync(at, old, old);
  save(project, id, "page", [add("One")]);
  assert.equal(there(late), false);
});

both("pictures that only wait to be swept take no room on a board", () => {
  const { project, id } = boardWith("Room");
  const dir = path.dirname(store.picturePath(project, id, path.basename(store.addPicture(project, id, JPEG).file)));
  const old = new Date(Date.now() - 24 * 60 * MINUTE);
  for (let n = 1; n < store.PICTURES_MAX; n++) {
    const at = path.join(dir, `${n.toString(16).padStart(16, "0")}.jpg`);
    fs.writeFileSync(at, JPEG);
    fs.utimesSync(at, old, old);
  }
  assert.throws(() => store.addPicture(project, id, JPEG), refused("full"));
  save(project, id, "page", [add("One")]);
  assert.ok(store.addPicture(project, id, JPEG).file);
});

test("a board made by hand gets an id and a title when listed, and keeps its unknown keys", () => {
  const project = newProject();
  fs.mkdirSync(store.boardsDir(project), { recursive: true });
  const file = path.join(store.boardsDir(project), "My Notes.canvas");
  fs.writeFileSync(file, '{"nodes":[{"id":"abc","type":"text","x":0,"y":0,"width":250,"height":60,"text":"Hi","theirs":[1]}],"edges":[],"metadata":{"by":"hand"}}');
  const [entry] = store.listBoards(project);
  assert.match(entry.id, /^[a-f0-9]{16}$/);
  assert.equal(entry.title, "My Notes");
  assert.equal(entry.file, file);
  const { board } = store.readBoard(project, entry.id);
  assert.equal(board.meta.title, "My Notes");
  assert.deepEqual(board.nodes[0].theirs, [1]);
  assert.deepEqual(board.extra, { metadata: { by: "hand" } });
  assert.equal(store.listBoards(project)[0].id, entry.id, "the id stays");
});

test("a file that is no board, or a copy with another board's id, is listed as broken and left alone", () => {
  const { project, id } = boardWith("Good");
  const put = (name, text) => fs.writeFileSync(path.join(store.boardsDir(project), name), text);
  put("bad.canvas", "{ not a board");
  put("good - Copy.canvas", textOf(project, id));
  const newer = '{"plan2code":{"version":2,"id":"Another Shape"},"nodes":[],"edges":[]}';
  put("newer.canvas", newer);
  const broken = store.listBoards(project).filter((b) => b.broken);
  assert.deepEqual(broken.map((b) => [b.title, b.id]).sort(), [["bad.canvas", null], ["good - Copy.canvas", null], ["newer.canvas", null]]);
  assert.equal(fs.readFileSync(path.join(store.boardsDir(project), "bad.canvas"), "utf8"), "{ not a board");
  assert.equal(fs.readFileSync(path.join(store.boardsDir(project), "newer.canvas"), "utf8"), newer);
  assert.equal(path.basename(store.readBoard(project, id).file), "good.canvas");
});

// Runs `fn` with every rename onto a file ending in `end` handed to `hook` first.
function onRename(end, hook, fn) {
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (String(to).endsWith(end)) hook();
    rename(from, to);
  };
  try {
    return fn();
  } finally {
    fs.renameSync = rename;
  }
}
const broken = () => {
  throw new Error("the disk is full");
};

both("a new title leaves the file name alone while a copy made by hand has the same id", () => {
  const { project, id } = boardWith("Good", "One");
  fs.copyFileSync(store.readBoard(project, id).file, path.join(dirOf(project), "good - Copy.canvas"));
  const r = save(project, id, "page", [add("Two"), { op: "board", title: "A much longer title for it" }]);
  const now = store.readBoard(project, id);
  assert.equal(now.fingerprint, r.fingerprint);
  assert.deepEqual([path.basename(now.file), now.board.meta.title], ["good.canvas", "A much longer title for it"]);
  assert.deepEqual(cardsOn(project, id), ["One", "Two"]);
});

test("a new board never lands on a file that is not listed, such as one ending in .CANVAS", () => {
  const { project, id } = boardWith("Other");
  const file = path.join(store.boardsDir(project), "Plans.CANVAS");
  fs.writeFileSync(file, "by hand");
  assert.equal(path.basename(store.createBoard(project, { title: "Plans" }).file), "plans-2.canvas");
  save(project, id, "page", [{ op: "board", title: "Plans" }]);
  assert.equal(path.basename(store.readBoard(project, id).file), "plans-3.canvas");
  assert.equal(fs.readFileSync(file, "utf8"), "by hand");
});

both("a set that changes the title or feature says so, and Undo and Put it back turn them too", () => {
  const { project, id } = boardWith("Old name");
  const renamed = save(project, id, "agent", [{ op: "board", title: "New name" }]).set;
  assert.equal(store.readSets(project, id)[0].summary, "Renamed the board");
  const meta = () => {
    const { board, file } = store.readBoard(project, id);
    return [board.meta.title, board.meta.feature, path.basename(file)];
  };
  assert.deepEqual(store.undoSet(project, id, renamed).kept, []);
  assert.deepEqual(meta(), ["Old name", undefined, "old-name.canvas"]);
  store.putBack(project, id, renamed);
  assert.deepEqual(meta(), ["New name", undefined, "new-name.canvas"]);

  const mixed = save(project, id, "agent", [add("One"), { op: "board", title: "Third name", feature: "canvas" }]).set;
  assert.equal(store.readSets(project, id)[0].summary, "Added 1 card, renamed the board, changed the board's feature");
  save(project, id, "page", [{ op: "board", title: "Mine" }]);
  assert.deepEqual(store.undoSet(project, id, mixed).kept, [{ id, title: "Mine" }], "a title the person changed since stays");
  assert.deepEqual(meta(), ["Mine", undefined, "mine.canvas"]);
  assert.deepEqual(cardsOn(project, id), []);
  assert.equal(store.canPutBack(project, id, mixed), false);
  save(project, id, "agent", [add("Two")]);
  assert.equal("board" in store.readSets(project, id)[0], false, "a set of cards alone says nothing of the board");
});

both("a starter batch is one set, and one Undo empties the board and forgets the starter", () => {
  const { project, id } = boardWith("Map");
  const meta = () => store.readBoard(project, id).board.meta;
  const { set } = save(project, id, "agent", [
    { op: "board", starter: "project-map" },
    { op: "add", kind: "region", label: "Parts", layout: "row", as: "parts" },
    add("Server", { place: { in: "parts" } }),
    add("Page", { place: { in: "parts" } }),
    { op: "connect", from: "Page", to: "Server" },
  ]);
  assert.equal(meta().starter, "project-map");
  assert.equal(store.readSets(project, id)[0].summary, "Added 4 cards");
  assert.deepEqual(store.undoSet(project, id, set).kept, []);
  const { board } = store.readBoard(project, id);
  assert.deepEqual([board.nodes, board.edges, "starter" in board.meta], [[], [], false]);
  store.putBack(project, id, set);
  assert.equal(meta().starter, "project-map");
  assert.equal(cardsOn(project, id).length, 3, "the region and its two cards");

  const alone = save(project, id, "agent", [{ op: "board", starter: "key-docs" }]).set;
  assert.equal(store.readSets(project, id)[0].summary, "Changed the board's starter");
  assert.deepEqual(store.undoSet(project, id, alone).kept, []);
  assert.equal(meta().starter, "project-map");
});

both("an add-only list adds and grows regions, and refuses any other change to what is there", () => {
  const { project, id } = boardWith("Tidy");
  const { names } = save(project, id, "page", [
    { op: "add", kind: "region", label: "Row", layout: "row", width: 400, height: 300, as: "row" },
    add("One", { place: { in: "row" } }),
    add("Two", { place: { x: 2000, y: 0 } }),
    { op: "connect", from: "One", to: "Two", as: "arrow" },
  ]);
  const was = textOf(project, id);
  const addOnly = (ops, fn = store.saveOps) => fn(project, id, { fingerprint: store.readBoard(project, id).fingerprint, ops, by: "agent", say: "More", addOnly: true });
  const named = (ops, pattern) => {
    for (const fn of [store.saveOps, store.previewOps]) {
      assert.throws(
        () => addOnly(ops, fn),
        (err) => err instanceof store.BoardProblems && err.problems.some((p) => pattern.test(p.message))
      );
    }
    assert.equal(textOf(project, id), was, JSON.stringify(ops));
  };
  named([{ op: "move", id: names.Two, x: 2100, y: 0 }], /"Two" .*moved/);
  named([{ op: "delete", id: names.Two }], /"Two" .*removed/);
  named([{ op: "delete", id: names.arrow }], /"Arrow" .*removed/);
  named([{ op: "edit", id: names.Two, text: "Mine now" }], /"Two" .*reworded/);
  named([{ op: "edit", id: names.row, label: "Other" }], /"Row" .*reworded/);
  named([{ op: "resize", id: names.Two, width: 600, height: 400 }], /"Two" .*resized/);
  named([{ op: "resize", id: names.row, width: 380, height: 900 }], /"Row" .*resized/);
  named([{ op: "edit", id: names.Two, color: "2" }], /"Two" .*recolored/);
  named([{ op: "edit", id: names.Two, look: "note" }], /"Two" .*changed/);
  named([add("Three"), { op: "edit", id: names.row, layout: "column" }], /"Row" .*changed/);
  named([add("Three"), { op: "board", title: "Renamed" }], /board's title/);
  named([add("Three"), { op: "board", feature: "elsewhere" }], /board's feature/);
  assert.equal(store.readSets(project, id).length, 0);

  // The new card goes into the region, which grows to hold it.
  const width = () => store.readBoard(project, id).board.nodes.find((n) => n.id === names.row).width;
  const narrow = width();
  assert.match(addOnly([add("Three", { place: { in: names.row } })], store.previewOps).summary, /^Added 1 card, resized 1 region$/);
  addOnly([add("Three", { place: { in: names.row } })]);
  assert.ok(width() > narrow);
  assert.deepEqual(cardsOn(project, id), ["Row", "One", "Two", "Three"]);
});

both("Put it back that stops partway leaves a set Undo takes back, and one that fails stays undone", () => {
  const { project, id } = boardWith("Halfway", "Mine");
  const { set } = save(project, id, "agent", [add("One")]);
  store.undoSet(project, id, set);
  assert.throws(() => onRename("halfway.canvas", broken, () => store.putBack(project, id, set)), /disk is full/);
  assert.deepEqual([store.readSets(project, id)[0].state, store.canPutBack(project, id, set)], ["undone", true]);

  // The board is saved, and the last mark never lands.
  let marks = 0;
  onRename(".sets.json", () => ++marks > 1 && broken(), () => store.putBack(project, id, set));
  assert.deepEqual([store.readSets(project, id)[0].state, cardsOn(project, id)], ["unfinished", ["Mine", "One"]]);
  store.undoSet(project, id, set);
  assert.deepEqual(cardsOn(project, id), ["Mine"]);
});

both("a save that landed answers as saved even when its set cannot be marked done", () => {
  const { project, id } = boardWith("Landed");
  let marks = 0;
  const r = onRename(".sets.json", () => ++marks > 1 && broken(), () => save(project, id, "agent", [add("One")]));
  assert.equal(r.fingerprint, store.readBoard(project, id).fingerprint);
  assert.deepEqual(store.readSets(project, id).map((s) => [s.id, s.state]), [[r.set, "unfinished"]]);
});

both("clearing a stale lock never removes one another writer just took", () => {
  const { project, id } = boardWith("Race");
  plantLock(project, id, { ago: 3 * MINUTE });
  // Between the first look at the stale lock and the second, someone else clears it and takes the board.
  const open = fs.openSync;
  fs.openSync = (file, ...rest) => {
    if (String(file).endsWith(".break.lock")) plantLock(project, id, { by: "page" });
    return open(file, ...rest);
  };
  try {
    assert.throws(() => save(project, id, "agent", [add("One")]), refused("locked"));
  } finally {
    fs.openSync = open;
  }
  assert.equal(store.lockState(project, id).by, "page");
});

both("a stale lock that is already cleared is not removed again", () => {
  const { project, id } = boardWith("Cleared");
  const lock = local(project, `${id}.lock.json`);
  plantLock(project, id, { ago: 3 * MINUTE });
  const { openSync: open, rmSync: rm } = fs;
  let blind = 0;
  fs.openSync = (file, ...rest) => {
    if (String(file).endsWith(".break.lock")) rm(lock, { force: true });
    return open(file, ...rest);
  };
  fs.rmSync = (file, ...rest) => {
    if (file === lock && !fs.existsSync(lock)) blind++; // here it could hit a lock just taken
    return rm(file, ...rest);
  };
  try {
    save(project, id, "page", [add("One")]);
  } finally {
    Object.assign(fs, { openSync: open, rmSync: rm });
  }
  assert.equal(blind, 0);
  assert.deepEqual(cardsOn(project, id), ["One"]);
});

both("a lock that cannot be deleted fails no save, and the next writer clears it", () => {
  const { project, id } = boardWith("Stuck");
  const lock = local(project, `${id}.lock.json`);
  const rm = fs.rmSync;
  fs.rmSync = (file, ...rest) => (file === lock ? broken() : rm(file, ...rest));
  try {
    save(project, id, "page", [add("One")]);
  } finally {
    fs.rmSync = rm;
  }
  assert.equal(store.lockState(project, id).stale, true);
  save(project, id, "page", [add("Two")]);
  assert.deepEqual(cardsOn(project, id), ["One", "Two"]);
});

both("a late Put it back never marks a set another window has put back since", () => {
  const { project, id } = boardWith("Late", "Mine");
  const { set } = save(project, id, "agent", [add("One")]);
  store.undoSet(project, id, set);
  let first = true;
  const late = () =>
    onRename(
      "late.canvas",
      () => {
        if (!first) return;
        first = false;
        store.takeBack(project, id);
        store.undoSet(project, id, set);
        store.putBack(project, id, set);
        throw new store.BoardRefusal("locked");
      },
      () => store.putBack(project, id, set)
    );
  assert.throws(late, refused("locked"));
  assert.equal(store.readSets(project, id)[0].state, "done");
  store.undoSet(project, id, set);
  assert.deepEqual(cardsOn(project, id), ["Mine"]);
});

both("a hand-made board with no title or an odd feature keeps both through a set and its Undo", () => {
  const { project, id } = boardWith("Notes");
  const { file } = store.readBoard(project, id);
  fs.writeFileSync(file, `{"plan2code":{"version":1,"id":"${id}","feature":{"a":1}},"nodes":[],"edges":[]}`);
  const { set } = save(project, id, "agent", [add("One")]);
  assert.equal(store.readSets(project, id)[0].summary, "Added 1 card");
  assert.deepEqual(store.undoSet(project, id, set).kept, []);
  assert.equal(store.canPutBack(project, id, set), true);
  const renamed = save(project, id, "agent", [{ op: "board", title: "Better" }]).set;
  store.undoSet(project, id, renamed);
  const now = store.readBoard(project, id);
  assert.deepEqual([now.board.meta.title, path.basename(now.file), now.board.meta.feature], ["notes", "notes.canvas", { a: 1 }]);
});

// The next `times` reads of a file ending in `end` fail with `code`, as an antivirus holding it does on Windows.
function onRead(end, code, times, fn) {
  const readFile = fs.readFileSync;
  fs.readFileSync = (file, ...rest) => {
    if (String(file).endsWith(end) && times-- > 0) throw Object.assign(new Error(code), { code });
    return readFile(file, ...rest);
  };
  try {
    return fn();
  } finally {
    fs.readFileSync = readFile;
  }
}

both("a record that is busy for a moment is read again, and one that stays busy refuses the change and is kept", () => {
  const { project, id } = boardWith("Busy");
  const first = save(project, id, "agent", [add("One")]).set;
  const second = onRead(".sets.json", "EBUSY", 2, () => save(project, id, "agent", [add("Two")])).set;
  assert.deepEqual(store.readSets(project, id).map((s) => s.id), [second, first]);

  assert.throws(() => onRead(".sets.json", "EBUSY", Infinity, () => save(project, id, "agent", [add("Three")])), { code: "EBUSY" });
  assert.deepEqual(cardsOn(project, id), ["One", "Two"], "nothing reached the board");
  assert.deepEqual(store.readSets(project, id).map((s) => s.id), [second, first]);
  assert.equal(store.lockState(project, id), null);
});

both("a damaged record is set aside, and the pictures it names stay", () => {
  const { project, id } = boardWith("Damaged");
  const { file } = store.addPicture(project, id, JPEG);
  const { set } = save(project, id, "agent", [{ op: "add", kind: "image", file }]);
  store.undoSet(project, id, set);
  const record = local(project, `${id}.sets.json`);
  const text = fs.readFileSync(record, "utf8").slice(0, -2);
  fs.writeFileSync(record, text);
  const next = save(project, id, "agent", [add("One")]).set;
  assert.deepEqual(store.readSets(project, id).map((s) => s.id), [next]);
  assert.equal(fs.readFileSync(`${record}.broken`, "utf8"), text);
  assert.deepEqual(sweepLater(project, id), []);
});

both("deleting a board leaves its pictures to a copy made by hand, and deleting the copy takes them", () => {
  const { project, id } = boardWith("Good");
  const { file } = store.addPicture(project, id, JPEG);
  save(project, id, "page", [{ op: "add", kind: "image", file }]);
  fs.copyFileSync(store.readBoard(project, id).file, path.join(dirOf(project), "good - Copy.canvas"));
  save(project, id, "page", [{ op: "delete", id: store.readBoard(project, id).board.nodes[0].id }]);
  assert.deepEqual(sweepLater(project, id), [], "the copy still shows it");
  store.deleteBoard(project, id);
  assert.deepEqual(files(project), ["good - Copy.canvas"]);
  assert.deepEqual(cardsOn(project, id), [file]);
  assert.ok(store.picturePath(project, id, path.basename(file)));
  store.deleteBoard(project, id);
  assert.deepEqual(files(project), []);
  assert.equal(store.picturePath(project, id, path.basename(file)), null);
});

/* -------------------------------------------- boards kept with the project */

// A project with these files among its kept boards.
function keptProject(texts) {
  const project = path.join(root, "projects", `project-${++projects}`);
  fs.mkdirSync(keptDir(project), { recursive: true });
  for (const [name, text] of Object.entries(texts)) fs.writeFileSync(path.join(keptDir(project), name), text);
  return project;
}
const byHand = (text = "Hi") => `{ "edges": [],\r\n  "nodes": [ {"text":"${text}", "id":"abc","type":"text","x":0.5,"y":0,"width":250,"height":60} ] }\r\n\r\n`;
const listed = (project) => store.listBoards(project).map(({ title, id, kept: isKept, broken }) => ({ title, id, kept: isKept, ...(broken && { broken }) }));

test("looking at a kept board made by hand never changes a byte of it", async () => {
  const project = keptProject({ "My Notes.canvas": byHand() });
  const file = path.join(keptDir(project), "My Notes.canvas");
  const old = new Date(Date.now() - 60 * MINUTE);
  fs.utimesSync(file, old, old);
  const { mtimeMs } = fs.statSync(file);
  const unchanged = (what) => {
    assert.equal(fs.readFileSync(file, "utf8"), byHand(), what);
    assert.equal(fs.statSync(file).mtimeMs, mtimeMs, what);
    assert.deepEqual(fs.readdirSync(project, { recursive: true }).sort(), [".plan2code", path.join(".plan2code", "boards"), path.join(".plan2code", "boards", "My Notes.canvas")], what);
  };

  const [entry] = store.listBoards(project);
  assert.match(entry.id, /^[a-f0-9]{16}$/);
  assert.deepEqual([entry.title, entry.kept, entry.broken, entry.file, entry.counts.cards], ["My Notes", true, undefined, file, 1]);
  assert.equal(store.listBoards(project)[0].id, entry.id, "the same id at every look");
  assert.equal(store.listBoards(project, { readOnly: true })[0].id, entry.id, "a read-only listing too");
  unchanged("listing");
  const read = store.readBoard(project, entry.id);
  assert.deepEqual([read.kept, read.title, read.board.meta.id], [true, "My Notes", entry.id]);
  unchanged("reading");
  store.previewOps(project, entry.id, { ops: [add("One")] });
  assert.equal(store.saveOps(project, entry.id, { fingerprint: read.fingerprint, ops: [], by: "page" }).fingerprint, read.fingerprint);
  unchanged("a change that changes nothing");

  const { watchBoards } = await import("../src/web-console/board-watch.mjs");
  const stop = watchBoards(project, () => {});
  await new Promise((r) => setTimeout(r, 50));
  stop();
  unchanged("watching");

  // The helpers read PLAN2CODE_BOARDS_DIR as set above, so the server has the same private folder.
  const { BASE, consoleSession, payload, stopSession } = await import("./web-console-test-helpers.mjs");
  const s = consoleSession(["--file", payload("kept.json", BASE)], { cwd: project });
  try {
    const answer = await s.get("/boards");
    assert.deepEqual(answer.boards.map((b) => [b.id, b.kept]), [[entry.id, true]]);
    const one = await s.get(`/board?id=${entry.id}`);
    assert.deepEqual([one.board.id, one.board.title, one.fingerprint], [entry.id, "My Notes", read.fingerprint]);
    unchanged("the server's answers");
  } finally {
    stopSession(s.sid, { cwd: project });
  }
});

test("the first change to a kept board made by hand stores the id it was listed under", () => {
  const project = keptProject({ "My Notes.canvas": byHand() });
  const [{ id }] = store.listBoards(project);
  const { file } = store.addPicture(project, id, JPEG);
  store.withBoardLock(project, id, "agent", () => assert.equal(store.listBoards(project)[0].locked, "agent"));
  const { set } = save(project, id, "agent", [add("One"), { op: "add", kind: "image", file }]);
  const onDisk = JSON.parse(fs.readFileSync(path.join(keptDir(project), "My Notes.canvas"), "utf8")).plan2code;
  assert.deepEqual([onDisk.id, onDisk.title], [id, "My Notes"]);
  assert.deepEqual(store.readSets(project, id).map((x) => x.id), [set], "the record carries on");
  assert.ok(store.picturePath(project, id, path.basename(file)), "and so do the pictures");
  save(project, id, "page", [{ op: "board", title: "Better" }]);
  assert.deepEqual(listed(project), [{ title: "Better", id, kept: true }], "the id outlives the file name");
  assert.equal(path.basename(store.readBoard(project, id).file), "better.canvas");
});

test("a kept file that cannot be read as a board is listed as broken and left alone", () => {
  const conflict = `<<<<<<< HEAD\n${byHand("Mine")}=======\n${byHand("Theirs")}>>>>>>> main\n`;
  const project = keptProject({ "ideas.canvas": conflict });
  const [entry] = store.listBoards(project);
  assert.deepEqual([entry.title, entry.id, entry.broken, entry.kept], ["ideas.canvas", null, true, true]);
  assert.equal(fs.readFileSync(path.join(keptDir(project), "ideas.canvas"), "utf8"), conflict);
});

test("two kept files with one id: the second is broken, and a stored id comes before a worked-out one", () => {
  const project = keptProject({ "notes.canvas": byHand("First") });
  const [{ id }] = store.listBoards(project);
  save(project, id, "page", [{ op: "board", title: "A longer title" }]);
  assert.deepEqual(fs.readdirSync(keptDir(project)), ["a-longer-title.canvas"]);
  // Someone makes a new file under the name the first board got its id from.
  fs.writeFileSync(path.join(keptDir(project), "notes.canvas"), byHand("Second"));
  assert.deepEqual(listed(project), [{ title: "notes.canvas", id: null, kept: true, broken: true }, { title: "A longer title", id, kept: true }]);
  assert.equal(path.basename(store.readBoard(project, id).file), "a-longer-title.canvas");

  fs.copyFileSync(store.readBoard(project, id).file, path.join(keptDir(project), "a-longer-title - Copy.canvas"));
  assert.deepEqual(listed(project).filter((b) => b.broken).map((b) => b.title), ["notes.canvas", "a-longer-title - Copy.canvas"]);
});

test("a board in both folders is listed once, as the repository's, and only that one changes", () => {
  const project = newProject();
  const { board, file } = store.createBoard(project, { title: "Twice" });
  const { id } = board.meta;
  const other = store.createBoard(project, { title: "Private" }).board.meta.id;
  fs.mkdirSync(keptDir(project), { recursive: true });
  try {
    fs.copyFileSync(file, path.join(keptDir(project), "twice.canvas"));
    const was = fs.readFileSync(file, "utf8");
    assert.deepEqual(listed(project), [{ title: "Twice", id, kept: true }, { title: "Private", id: other, kept: false }]);
    save(project, id, "page", [add("One")]);
    assert.equal(store.readBoard(project, id).kept, true);
    assert.equal(fs.readFileSync(file, "utf8"), was, "the private one is left as it is");
    assert.equal(store.createBoard(project, { title: "Another" }).kept, false, "a new board is always private");
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test("a file that only took a board's old name is no copy of it: the board is still renamed, and deleted whole", () => {
  const project = keptProject({ "notes.canvas": byHand("First") });
  const [{ id }] = store.listBoards(project);
  const { file } = store.addPicture(project, id, JPEG);
  save(project, id, "agent", [{ op: "add", kind: "image", file }, { op: "board", title: "A longer title" }]);
  fs.writeFileSync(path.join(keptDir(project), "notes.canvas"), byHand("Second"));
  save(project, id, "page", [{ op: "board", title: "The third title" }]);
  assert.deepEqual(fs.readdirSync(keptDir(project)).filter((n) => n.endsWith(".canvas")).sort(), ["notes.canvas", "the-third-title.canvas"]);
  store.deleteBoard(project, id);
  assert.deepEqual(fs.readdirSync(keptDir(project)), ["notes.canvas"], "its pictures went with it");
  assert.deepEqual(store.readSets(project, id), [], "and so did its record");
  assert.equal(fs.readFileSync(path.join(keptDir(project), "notes.canvas"), "utf8"), byHand("Second"));
});

both("deleting a board takes its pictures and record, past a board that only links to it", () => {
  const project = newProject();
  const id = make(project, "Linked to");
  const other = make(project, "Links");
  const { file } = store.addPicture(project, id, JPEG);
  save(project, id, "agent", [{ op: "add", kind: "image", file }]);
  save(project, other, "page", [{ op: "add", kind: "board", board: id, text: "Linked to" }]);
  assert.ok(textOf(project, other).includes(id));
  store.deleteBoard(project, id);
  assert.equal(fs.existsSync(path.join(dirOf(project), `${id}.pictures`)), false);
  assert.deepEqual(store.readSets(project, id), []);
  assert.ok(store.readBoard(project, other));
});

both("deleting a board keeps the pictures of a file that cannot be read, or shows them under an id of its own", () => {
  for (const unreadable of [true, false]) {
    const project = newProject();
    const id = make(project, "Shown twice");
    const { file } = store.addPicture(project, id, JPEG);
    save(project, id, "page", [{ op: "add", kind: "image", file }]);
    const copy = textOf(project, id);
    const other = unreadable ? `<<<<<<< HEAD\n${copy}` : copy.replace(`"id":"${id}"`, '"id":"00000000000000aa"');
    assert.notEqual(other, copy);
    fs.writeFileSync(path.join(dirOf(project), "another.canvas"), other);
    store.deleteBoard(project, id);
    assert.ok(fs.existsSync(path.join(dirOf(project), file)), String(unreadable));
  }
});

test("while a kept board cannot be read, a save on the private one with its id leaves the kept pictures alone", () => {
  const project = keptProject({});
  const { board, file } = store.createBoard(project, { title: "Twice" });
  const { id } = board.meta;
  fs.writeFileSync(path.join(keptDir(project), "twice.canvas"), `<<<<<<< HEAD\n${fs.readFileSync(file, "utf8")}`);
  const old = new Date(Date.now() - AGED);
  const picture = (dir) => {
    const at = path.join(dir, `${id}.pictures`, "fedcba9876543210.jpg");
    fs.mkdirSync(path.dirname(at));
    fs.writeFileSync(at, JPEG);
    fs.utimesSync(at, old, old);
    return at;
  };
  const theirs = picture(keptDir(project));
  const mine = picture(store.boardsDir(project));
  sweptLongAgo(project, id, theirs);
  save(project, id, "page", [add("One")]);
  assert.deepEqual([fs.existsSync(theirs), fs.existsSync(mine)], [true, false]);
});

test("a save on an older version of a kept board leaves the pictures the newer one shows", () => {
  const project = keptProject({ "ideas.canvas": byHand() });
  const [{ id }] = store.listBoards(project);
  save(project, id, "page", [{ op: "board", title: "Ideas" }]);
  const older = textOf(project, id);
  const { file } = store.addPicture(project, id, JPEG);
  save(project, id, "page", [{ op: "add", kind: "image", file }]);
  const newer = textOf(project, id);
  const picture = store.picturePath(project, id, path.basename(file));
  sweptLongAgo(project, id, picture);
  // What a stash or another branch does: the board goes back, the untracked picture stays.
  const at = store.readBoard(project, id).file;
  fs.writeFileSync(at, older);
  save(project, id, "page", [add("One")]);
  fs.writeFileSync(at, newer);
  assert.ok(cardsOn(project, id).includes(file));
  assert.ok(fs.existsSync(picture));
  // Named again at a save, so the 30 days start over the next time it is not.
  const loose = () => Object.keys(JSON.parse(fs.readFileSync(local(project, `${id}.loose.json`), "utf8")));
  assert.deepEqual(loose(), [path.basename(file)]);
  save(project, id, "page", [add("Two")]);
  assert.deepEqual(loose(), []);
});

// A kept board that shows a picture and now holds conflict marks, in a file
// with this name, beside a readable copy that does not show it.
function conflictedBesideCopy(name) {
  const project = keptProject({ "ideas.canvas": byHand() });
  const [{ id }] = store.listBoards(project);
  save(project, id, "page", [{ op: "board", title: "Ideas" }]);
  const without = textOf(project, id);
  const { file } = store.addPicture(project, id, JPEG);
  save(project, id, "agent", [{ op: "add", kind: "image", file }]);
  const picture = store.picturePath(project, id, path.basename(file));
  const marked = `<<<<<<< HEAD\n${textOf(project, id)}`;
  fs.rmSync(store.readBoard(project, id).file);
  fs.writeFileSync(path.join(keptDir(project), name), marked);
  fs.writeFileSync(path.join(keptDir(project), "copy.canvas"), without);
  // The record names the picture too, so it is out of the way for the sweep.
  const sets = local(project, `${id}.sets.json`);
  return { project, id, picture, sets };
}

for (const name of ["ideas.canvas", ".ideas.canvas"]) {
  test(`a kept board that cannot be read keeps its pictures and record while a copy with its id is saved and deleted (${name})`, () => {
    const { project, id, picture, sets } = conflictedBesideCopy(name);
    const record = fs.readFileSync(sets, "utf8");
    fs.rmSync(sets);
    sweptLongAgo(project, id, picture);
    save(project, id, "page", [add("One")]);
    assert.ok(fs.existsSync(picture), "after a save");
    fs.writeFileSync(sets, record);
    store.deleteBoard(project, id);
    assert.deepEqual(fs.readdirSync(keptDir(project)).sort(), [`${id}.pictures`, name].sort());
    assert.ok(fs.existsSync(picture), "after the copy is deleted");
    assert.equal(fs.readFileSync(sets, "utf8"), record);
  });
}

test("deleting a kept board leaves the record of a private one with its id, past an unrelated file with that id from its name", () => {
  const project = keptProject({ "notes.canvas": byHand("First") });
  const [{ id }] = store.listBoards(project);
  save(project, id, "agent", [add("One"), { op: "board", title: "A longer title" }]);
  fs.mkdirSync(store.boardsDir(project), { recursive: true });
  fs.copyFileSync(store.readBoard(project, id).file, path.join(store.boardsDir(project), "twin.canvas"));
  fs.writeFileSync(path.join(keptDir(project), "notes.canvas"), byHand("Second"));
  store.deleteBoard(project, id);
  assert.deepEqual(files(project), ["twin.canvas"]);
  assert.equal(store.readSets(project, id).length, 1);
});

test("deleting a kept board leaves the pictures a private one with its id shows, unless it has its own", () => {
  for (const own of [false, true]) {
    const project = keptProject({ "notes.canvas": byHand() });
    const [{ id }] = store.listBoards(project);
    const { file } = store.addPicture(project, id, JPEG);
    save(project, id, "page", [{ op: "add", kind: "image", file }]);
    const there = path.join(keptDir(project), file);
    fs.mkdirSync(path.join(store.boardsDir(project), path.dirname(file)), { recursive: true });
    fs.copyFileSync(store.readBoard(project, id).file, path.join(store.boardsDir(project), "twin.canvas"));
    if (own) fs.copyFileSync(there, path.join(store.boardsDir(project), file));
    store.deleteBoard(project, id);
    assert.ok(cardsOn(project, id).includes(file));
    assert.ok(store.picturePath(project, id, path.basename(file)));
    assert.equal(fs.existsSync(there), !own);
  }
});

test("a kept file whose name no change could be written under is listed as broken", () => {
  const names = [".draft.canvas", "v1..canvas", "notes .canvas"];
  const project = keptProject(Object.fromEntries(names.map((name) => [name, byHand()])));
  assert.deepEqual(listed(project).sort((a, b) => (a.title < b.title ? -1 : 1)), [...names].sort().map((title) => ({ title, id: null, kept: true, broken: true })));
});
