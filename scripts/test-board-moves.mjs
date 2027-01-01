// Web console tests, moving a board between the two folders: board-moves.mjs
// keeps a board with the repository and moves it back, and never loses one on
// the way, wherever it is stopped. Every move here runs through the recorder of
// board-write-recorder.mjs, and none stages anything. No browser and no server.
// Run with: node --test scripts/test-board-moves.mjs

import test, { after, afterEach, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { recordWrites, strayWrites } from "./board-write-recorder.mjs";

const HOUR = 3600000;
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);
const EMPTY_CONFIG = path.join(os.tmpdir(), "p2c-empty-gitconfig");

// The places read PLAN2CODE_BOARDS_DIR once, at load, so it is set before the import.
let root;
let store;
let moves;
let facts;
let count = 0;
before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-board-moves-"));
  process.env.PLAN2CODE_BOARDS_DIR = path.join(root, "boards");
  delete process.env.PLAN2CODE_UNATTENDED; // this file may run inside a loop phase
  fs.writeFileSync(EMPTY_CONFIG, "");
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete process.env[name];
  Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: EMPTY_CONFIG });
  store = await import("../src/web-console/board-store.mjs");
  moves = await import("../src/web-console/board-moves.mjs");
  facts = await import("../src/web-console/project-files.mjs");
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

// Whatever a case did, it staged nothing.
const repos = [];
afterEach(() => {
  for (const project of repos.splice(0)) assert.equal(git(project, "diff", "--cached", "--name-only"), "", "nothing is staged");
});

const git = (project, ...args) => execFileSync("git", ["-C", project, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", stdio: "pipe" });
const keptDir = (project) => path.join(project, ".plan2code", "boards");
const dirOf = (project, kept) => (kept ? keptDir(project) : store.boardsDir(project));
const local = (project, name) => path.join(store.localDir(project), name);
const names = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n !== ".local").sort() : []);
const seen = (project, id) => ({ fingerprint: store.readBoard(project, id).fingerprint });
const move = (project, id, kept, more = {}) => (kept ? moves.keepBoard : moves.unkeepBoard)(project, id, { ...seen(project, id), ...more });
const picturesOf = (project, id) => store.readBoard(project, id).board.nodes.filter((n) => n.type === "file").map((n) => path.basename(n.file));

function newProject({ repo = true } = {}) {
  const project = path.join(root, `project-${++count}`);
  fs.mkdirSync(project);
  if (repo) {
    git(project, "init", "-q");
    repos.push(project);
  }
  return project;
}

// Each picture has bytes of its own, so a mix-up shows.
const jpeg = (n) => Buffer.concat([JPEG, Buffer.from(`picture ${n}`)]);

function boardWith(project, title, pictures = 0, kept = false) {
  const id = store.createBoard(project, { title }).board.meta.id;
  const ops = [{ op: "add", kind: "text", text: `Card of ${title}` }];
  for (let n = 0; n < pictures; n++) ops.push({ op: "add", kind: "image", file: store.addPicture(project, id, jpeg(n)).file });
  store.saveOps(project, id, { ...seen(project, id), ops, by: "page" });
  if (kept) move(project, id, true);
  return id;
}

// Runs `work` with every write in the project recorded: only kept boards and
// their pictures may be touched.
function watched(project, work) {
  const { paths, stop } = recordWrites(project);
  try {
    return work();
  } finally {
    stop();
    assert.deepEqual(strayWrites(paths), []);
  }
}

// One board, in this place, with every picture byte for byte, and nothing left of the move.
function whole(project, id, { kept, title, pictures }) {
  const boards = store.listBoards(project);
  assert.deepEqual(boards.map((b) => [b.id, b.title, b.kept, Boolean(b.broken)]), [[id, title, kept, false]]);
  assert.equal(picturesOf(project, id).length, pictures);
  picturesOf(project, id).forEach((name, n) => assert.deepEqual(fs.readFileSync(path.join(dirOf(project, kept), `${id}.pictures`, name)), jpeg(n)));
  assert.deepEqual(names(dirOf(project, kept)), [path.basename(boards[0].file), ...(pictures ? [`${id}.pictures`] : [])].sort());
  assert.deepEqual(names(dirOf(project, !kept)), []);
  assert.deepEqual(names(store.localDir(project)).filter((n) => /move|lock/.test(n)), []);
}

for (const pictures of [0, 3]) {
  test(`Keep and Stop keeping, with ${pictures} pictures: the same bytes, the same id, and the change record stays`, () => {
    const project = newProject({ repo: true });
    const id = boardWith(project, "Ideas", pictures);
    const { set } = store.saveOps(project, id, { ...seen(project, id), ops: [{ op: "add", kind: "text", text: "Agent's" }], by: "agent", say: "One" });
    const bytes = fs.readFileSync(store.readBoard(project, id).file);
    const kept = watched(project, () => move(project, id, true));
    assert.deepEqual([kept.kept, kept.file], [true, path.join(keptDir(project), "ideas.canvas")]);
    whole(project, id, { kept: true, title: "Ideas", pictures });
    assert.deepEqual(fs.readFileSync(kept.file), bytes);

    const back = watched(project, () => move(project, id, false));
    assert.equal(back.kept, false);
    whole(project, id, { kept: false, title: "Ideas", pictures });
    assert.deepEqual(fs.readFileSync(back.file), bytes);
    assert.deepEqual(back.sets.map((s) => s.id), [set]);
  });
}

test("a move is refused for an older copy, a held board, a board that is already there, and through a link", () => {
  const project = newProject();
  const id = boardWith(project, "Ideas", 1);
  const refused = (reason, fn) => assert.throws(fn, (err) => err instanceof store.BoardRefusal && err.reason === reason, reason);
  refused("stale", () => moves.keepBoard(project, id, { fingerprint: "0".repeat(64) }));
  refused("stale", () => moves.keepBoard(project, id));
  refused("notKept", () => move(project, id, false));
  refused("missing", () => moves.keepBoard(project, "0123456789abcdef", {}));
  store.withBoardLock(project, id, "agent", () => refused("locked", () => move(project, id, true)));
  fs.mkdirSync(path.join(root, `elsewhere-${count}`));
  fs.symlinkSync(path.join(root, `elsewhere-${count}`), path.join(project, ".plan2code"), "junction");
  refused("outside", () => move(project, id, true));
  assert.deepEqual(names(path.join(root, `elsewhere-${count}`)), []);
  fs.rmSync(path.join(project, ".plan2code"));
  whole(project, id, { kept: false, title: "Ideas", pictures: 1 });
  move(project, id, true);
  refused("kept", () => move(project, id, true));
});

test("a board takes a free name in the other folder, and what was there stays", () => {
  const project = newProject();
  boardWith(project, "Ideas", 0, true);
  const id = boardWith(project, "Ideas", 1);
  assert.equal(path.basename(move(project, id, true).file), "ideas-2.canvas");
  assert.deepEqual(names(keptDir(project)), [`${id}.pictures`, "ideas-2.canvas", "ideas.canvas"].sort());
});

test("a kept board made by hand moves back under the id and the title it was shown by", () => {
  const project = newProject();
  fs.mkdirSync(keptDir(project), { recursive: true });
  fs.writeFileSync(path.join(keptDir(project), "My Notes.canvas"), '{ "nodes": [], "edges": [], "theirs": 1 }');
  const [{ id }] = store.listBoards(project);
  watched(project, () => move(project, id, false));
  whole(project, id, { kept: false, title: "My Notes", pictures: 0 });
  assert.equal(store.readBoard(project, id).board.extra.theirs, 1);
});

/* ------------------------------------------------------ stopped or failed */

const STEPS = ["note", "picture", "picture", "picture", "board", "check", "original", "pictures", "end"];

for (const toKept of [true, false]) {
  const what = toKept ? "Keep" : "Stop keeping";

  test(`${what} stopped after any step: the next look finds one board, with every picture`, () => {
    for (let at = 0; at < STEPS.length; at++) {
      const project = newProject();
      const id = boardWith(project, "Ideas", 3, !toKept);
      const steps = [];
      const after = (step) => {
        steps.push(step.split(" ")[0]);
        if (steps.length > at) throw new Error("stopped here");
      };
      watched(project, () => {
        assert.throws(() => move(project, id, toKept, { after }), /stopped here/);
        assert.deepEqual(steps, STEPS.slice(0, at + 1));
        // Until then the board is there, and the repository's file is the board.
        assert.equal(store.readBoard(project, id).title, "Ideas");
        moves.settleMoves(project);
      });
      const copied = at >= STEPS.indexOf("board");
      whole(project, id, { kept: copied ? toKept : !toKept, title: "Ideas", pictures: 3 });
    }
  });

  test(`${what} that cannot write says why, and the board stays where and as it was`, () => {
    // Which call fails, on which path, at each step up to the original's removal.
    const cases = [
      ["note", "openSync", (p) => p.includes(".move.json")],
      ["picture", "openSync", (p, flags) => p.includes(".pictures") && flags === "wx"],
      ["third picture", "openSync", (p, flags) => p.includes(".pictures") && flags === "wx", 3],
      ["board", "renameSync", (p) => p.endsWith(".tmp") && p.includes(".canvas.")],
      ["check", "readFileSync", (p, _enc, original) => p.endsWith(".canvas") && path.dirname(p) !== original],
      ["original", "rmSync", (p, _options, original) => p.endsWith(".canvas") && path.dirname(p) === original],
    ];
    for (const [step, name, matches, nth = 1] of cases) {
      const project = newProject();
      const id = boardWith(project, "Ideas", 3, !toKept);
      const { fingerprint, file } = store.readBoard(project, id);
      const real = fs[name];
      let hits = 0;
      watched(project, () => {
        const recorded = fs[name];
        fs[name] = function (p, ...more) {
          if (typeof p === "string" && matches(p, more[0], path.dirname(file)) && ++hits === nth) throw Object.assign(new Error("no"), { code: "ENOSPC" });
          return recorded.call(this, p, ...more);
        };
        try {
          assert.throws(() => (toKept ? moves.keepBoard : moves.unkeepBoard)(project, id, { fingerprint }), (err) => err instanceof moves.MoveProblem && err.message === "There is no room left on the disk.", step);
        } finally {
          fs[name] = recorded;
        }
      });
      assert.equal(fs[name], real);
      assert.ok(hits >= nth, `${step} was reached`);
      assert.deepEqual([store.readBoard(project, id).fingerprint, store.readBoard(project, id).file], [fingerprint, file], step);
      whole(project, id, { kept: !toKept, title: "Ideas", pictures: 3 });
    }
  });
}

test("a copy that does not match, or an original changed meanwhile, ends the move with nothing lost", () => {
  for (const [step, spoil, expected] of [
    ["board", (project) => fs.appendFileSync(path.join(keptDir(project), "ideas.canvas"), " "), (err) => err.message === "The copy did not match the board."],
    ["check", (project) => fs.appendFileSync(path.join(store.boardsDir(project), "ideas.canvas"), " "), (err) => err.reason === "stale"],
  ]) {
    const project = newProject();
    const id = boardWith(project, "Ideas", 3);
    assert.throws(() => move(project, id, true, { after: (now) => now === step && spoil(project) }), expected);
    whole(project, id, { kept: false, title: "Ideas", pictures: 3 });
  }
});

test("a failed move never removes a pictures folder, or a picture, that was in the other folder before", () => {
  const project = newProject();
  const id = boardWith(project, "Ideas", 3);
  const [first] = picturesOf(project, id);
  const there = path.join(keptDir(project), `${id}.pictures`);
  fs.mkdirSync(there, { recursive: true });
  const stop = (now) => now === "board" && fs.appendFileSync(path.join(keptDir(project), "ideas.canvas"), " ");
  assert.throws(() => move(project, id, true, { after: stop }));
  assert.deepEqual(names(there), []);
  assert.ok(fs.existsSync(there));
  fs.copyFileSync(path.join(store.boardsDir(project), `${id}.pictures`, first), path.join(there, first));
  assert.throws(() => move(project, id, true, { after: stop }));
  assert.deepEqual(names(there), [first]);
});

test("a move whose board was taken from it leaves the copy to whoever holds the board now", () => {
  const project = newProject();
  const id = boardWith(project, "Ideas", 2);
  const after = (step) => step === "check" && store.takeBack(project, id);
  assert.throws(() => move(project, id, true, { after }), (err) => err.reason === "locked");
  assert.ok(fs.existsSync(path.join(keptDir(project), "ideas.canvas")));
  moves.settleMoves(project);
  whole(project, id, { kept: true, title: "Ideas", pictures: 2 });
});

test("a copy that goes away while the move is being finished leaves the original", () => {
  const project = newProject();
  const id = stoppedKeep(project, "Ideas", 2);
  const { readFileSync } = fs;
  let gone = false;
  fs.readFileSync = function (p, ...more) {
    if (!gone && String(p).endsWith(".jpg")) {
      gone = true;
      fs.rmSync(path.join(keptDir(project), "ideas.canvas"));
    }
    return readFileSync.call(this, p, ...more);
  };
  try {
    moves.settleMoves(project);
  } finally {
    fs.readFileSync = readFileSync;
  }
  assert.ok(gone);
  assert.deepEqual(store.listBoards(project).map((b) => [b.id, b.kept]), [[id, false]]);
  for (const name of picturesOf(project, id)) assert.ok(store.picturePath(project, id, name));
});

test("Stop keeping is refused, with the reason, while the project holds a copy of the board made by hand", () => {
  const project = newProject();
  const id = boardWith(project, "Ideas", 1, true);
  const copy = path.join(keptDir(project), "ideas - Copy.canvas");
  fs.copyFileSync(path.join(keptDir(project), "ideas.canvas"), copy);
  assert.throws(() => move(project, id, false), (err) => err instanceof moves.MoveProblem && /is a copy of this board/.test(err.message));
  assert.deepEqual(names(store.boardsDir(project)), []);
  fs.rmSync(copy);
  move(project, id, false);
  whole(project, id, { kept: false, title: "Ideas", pictures: 1 });
});

test("a copy that goes away after it was checked leaves the original, for Keep and for Stop keeping", () => {
  for (const toKept of [true, false]) {
    const project = newProject();
    const id = boardWith(project, "Ideas", 2, !toKept);
    const after = (step) => step === "check" && fs.rmSync(path.join(dirOf(project, toKept), "ideas.canvas"));
    assert.throws(() => move(project, id, toKept, { after }), (err) => err.message === "The copy did not match the board.");
    whole(project, id, { kept: !toKept, title: "Ideas", pictures: 2 });
  }
});

test("a move that lost its lock before the copy was written writes none", () => {
  // Taken between two steps, and while the copy is being written.
  for (const during of [false, true]) {
    const project = newProject();
    const id = boardWith(project, "Ideas", 1);
    const { fsyncSync } = fs;
    const after = (step) => {
      if (!step.startsWith("picture ")) return;
      if (!during) return void store.takeBack(project, id);
      fs.fsyncSync = function (fd) {
        fs.fsyncSync = fsyncSync;
        store.takeBack(project, id);
        return fsyncSync.call(this, fd);
      };
    };
    try {
      assert.throws(() => move(project, id, true, { after }), (err) => err.reason === "locked");
    } finally {
      fs.fsyncSync = fsyncSync;
    }
    assert.deepEqual(names(keptDir(project)), [`${id}.pictures`], "no board, and no half-written text");
    moves.settleMoves(project);
    whole(project, id, { kept: false, title: "Ideas", pictures: 1 });
  }
});

test("a move is refused, with the reason, while the other folder has a file that is or may be this board", () => {
  const project = newProject();
  const id = boardWith(project, "Ideas", 0, true);
  const own = path.join(store.boardsDir(project), "ideas.canvas");
  const kept = path.join(keptDir(project), "ideas.canvas");
  const text = fs.readFileSync(kept, "utf8");
  fs.writeFileSync(own, text);
  addCard(own, "Mine");
  assert.throws(() => move(project, id, false), (err) => err instanceof moves.MoveProblem && /still being set apart/.test(err.message));
  assert.deepEqual([names(keptDir(project)), names(store.boardsDir(project))], [["ideas.canvas"], ["ideas.canvas"]]);
  assert.equal(fs.existsSync(local(project, `${id}.move.json`)), false);

  // Git's conflict marks in the repository's file: only the private one can be read.
  fs.writeFileSync(kept, `<<<<<<< HEAD\n${text}`);
  assert.throws(() => move(project, id, true), (err) => err instanceof moves.MoveProblem && /^ideas\.canvas in the project's boards folder cannot be read/.test(err.message));
  assert.deepEqual(names(keptDir(project)), ["ideas.canvas"]);

  // Not even its bytes can be read: another program holds it, or it is not ours to open.
  const { readFileSync } = fs;
  fs.readFileSync = function (file, ...rest) {
    if (file === kept) throw Object.assign(new Error("no permission"), { code: "EACCES" });
    return readFileSync.call(this, file, ...rest);
  };
  try {
    assert.throws(() => move(project, id, true), (err) => err instanceof moves.MoveProblem && /^ideas\.canvas in the project's boards folder cannot be read/.test(err.message));
  } finally {
    fs.readFileSync = readFileSync;
  }
  assert.deepEqual(names(keptDir(project)), ["ideas.canvas"]);
});

test("a picture pasted in another window during a move stays, and an old one nothing names goes", () => {
  const project = newProject();
  const id = boardWith(project, "Ideas", 1);
  const [fresh, old] = ["a", "b"].map((c) => path.join(store.boardsDir(project), `${id}.pictures`, `${c.repeat(16)}.jpg`));
  const after = (step) => {
    if (step !== "original") return;
    for (const file of [fresh, old]) fs.writeFileSync(file, JPEG);
    const before = new Date(Date.now() - HOUR);
    fs.utimesSync(old, before, before);
  };
  move(project, id, true, { after });
  assert.deepEqual([fresh, old].map((file) => fs.existsSync(file)), [true, false]);
  assert.equal(store.picturePath(project, id, path.basename(fresh)), fresh, "its card will show it");
});

/* ------------------------------------------------- what the next look does */

// A Keep stopped with the board in both folders, and the note there.
function stoppedKeep(project, title = "Ideas", pictures = 1) {
  const id = boardWith(project, title, pictures);
  assert.throws(() => move(project, id, true, { after: (step) => { if (step === "board") throw new Error("stopped"); } }), /stopped/);
  assert.ok(fs.existsSync(local(project, `${id}.move.json`)));
  return id;
}
const crlf = (file) => fs.writeFileSync(file, fs.readFileSync(file, "utf8").replaceAll("\n", "\r\n"));
const addCard = (file, text) => {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  raw.nodes.push({ id: "aaaaaaaaaaaaaaaa", type: "text", x: 0, y: 900, width: 320, height: 200, text });
  fs.writeFileSync(file, JSON.stringify(raw));
};

test("a note, and both still match it: the move is finished, whatever line endings git gave the copy", () => {
  const project = newProject();
  const id = stoppedKeep(project);
  crlf(path.join(keptDir(project), "ideas.canvas"));
  watched(project, () => moves.settleMoves(project));
  whole(project, id, { kept: true, title: "Ideas", pictures: 1 });
});

test("a note, and a picture cut short by the stop: it is written again", () => {
  const project = newProject();
  const id = stoppedKeep(project, "Ideas", 2);
  fs.writeFileSync(path.join(keptDir(project), `${id}.pictures`, picturesOf(project, id)[1]), JPEG.subarray(0, 9));
  watched(project, () => moves.settleMoves(project));
  whole(project, id, { kept: true, title: "Ideas", pictures: 2 });
});

test("a note, and either board changed since: both are there afterwards, the private one under a new name", () => {
  for (const changed of ["kept", "private"]) {
    const project = newProject();
    const title = "T".repeat(79);
    const id = stoppedKeep(project, title);
    addCard(path.join(changed === "kept" ? keptDir(project) : store.boardsDir(project), `${"t".repeat(60)}.canvas`), "Changed");
    watched(project, () => moves.settleMoves(project));
    const [kept, own, ...rest] = store.listBoards(project);
    assert.deepEqual(rest, []);
    assert.deepEqual([kept.id, kept.kept, kept.title], [id, true, title]);
    assert.deepEqual([own.kept, own.title], [false, `${"T".repeat(66)}, private copy`]);
    assert.notEqual(own.id, id);
    const texts = (b) => store.readBoard(project, b).board.nodes.filter((n) => n.type === "text").length;
    assert.deepEqual([texts(id), texts(own.id)], changed === "kept" ? [2, 1] : [1, 2]);
    for (const b of [id, own.id]) {
      assert.ok(store.readBoard(project, b).board.nodes.some((n) => n.file === `${b}.pictures/${picturesOf(project, b)[0]}`));
      assert.deepEqual(fs.readFileSync(store.picturePath(project, b, picturesOf(project, b)[0])), jpeg(0));
    }
    assert.deepEqual(names(store.boardsDir(project)).length, 2, "the old file and its pictures are gone");
    assert.equal(fs.existsSync(local(project, `${id}.move.json`)), false);
  }
});

test("a note and no copy yet: the board stays, and what was copied goes", () => {
  const project = newProject();
  const id = boardWith(project, "Ideas", 2);
  assert.throws(() => move(project, id, true, { after: (step) => { if (step.startsWith("picture ")) throw new Error("stopped"); } }));
  assert.equal(names(path.join(keptDir(project), `${id}.pictures`)).length, 1);
  watched(project, () => moves.settleMoves(project));
  whole(project, id, { kept: false, title: "Ideas", pictures: 2 });
});

test("both folders and no note: the same content is one board, and another content is two", () => {
  const project = newProject();
  const id = boardWith(project, "Ideas", 1, true);
  const kept = store.readBoard(project, id).file;
  const own = path.join(store.boardsDir(project), "ideas.canvas");
  fs.copyFileSync(kept, own);
  crlf(kept);
  watched(project, () => moves.settleMoves(project));
  whole(project, id, { kept: true, title: "Ideas", pictures: 1 });

  fs.copyFileSync(kept, own);
  addCard(own, "Mine");
  const before = fs.readFileSync(kept);
  watched(project, () => moves.settleMoves(project));
  assert.deepEqual(fs.readFileSync(kept), before, "the repository's file is not touched");
  const twin = store.listBoards(project).find((b) => !b.kept);
  assert.equal(twin.title, "Ideas, private copy");
  assert.deepEqual(fs.readFileSync(store.picturePath(project, twin.id, picturesOf(project, twin.id)[0])), jpeg(0), "with the picture only the project had");
});

test("a picture only this machine has stays when the repository's file is the board", () => {
  const project = newProject();
  const id = boardWith(project, "Ideas", 1);
  fs.mkdirSync(keptDir(project), { recursive: true });
  fs.copyFileSync(store.readBoard(project, id).file, path.join(keptDir(project), "ideas.canvas")); // pulled without its picture
  watched(project, () => moves.settleMoves(project));
  assert.deepEqual(store.listBoards(project).map((b) => b.kept), [true]);
  assert.deepEqual(fs.readFileSync(store.picturePath(project, id, picturesOf(project, id)[0])), jpeg(0));
});

test("a held board and a board that cannot be read are left alone, and nothing to do writes nothing", () => {
  const project = newProject();
  const id = stoppedKeep(project);
  const look = () => Object.fromEntries(fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => [path.join(e.parentPath, e.name), fs.readFileSync(path.join(e.parentPath, e.name), "hex")]));
  const was = look();
  store.withBoardLock(project, id, "agent", () => moves.settleMoves(project));
  assert.deepEqual(look(), was);

  // Git's conflict marks in the one, and the other gone: nothing says which way to go yet.
  const [mine, theirs] = [store.boardsDir(project), keptDir(project)].map((dir) => path.join(dir, "ideas.canvas"));
  const text = fs.readFileSync(mine);
  fs.rmSync(mine);
  fs.writeFileSync(theirs, `<<<<<<< HEAD\n${text}`);
  const half = look();
  const { paths, stop } = recordWrites(root);
  try {
    moves.settleMoves(project);
  } finally {
    stop();
  }
  assert.deepEqual([look(), paths], [half, []]);
  fs.writeFileSync(theirs, text);
  moves.settleMoves(project);
  whole(project, id, { kept: true, title: "Ideas", pictures: 1 });

  const quiet = recordWrites(root);
  try {
    moves.settleMoves(project);
  } finally {
    quiet.stop();
  }
  assert.deepEqual(quiet.paths, []);
});

for (const kept of [true, false]) {
  test(`${kept ? "Keep" : "Stop keeping"} takes the pictures along past a board beside it that only links to this one`, () => {
    const project = newProject();
    const id = boardWith(project, "Linked to", 2, !kept);
    const other = boardWith(project, "Links", 0);
    store.saveOps(project, other, { ...seen(project, other), ops: [{ op: "add", kind: "board", board: id, text: "Linked to" }], by: "page" });
    if (!kept) move(project, other, true);
    move(project, id, kept);
    assert.equal(fs.existsSync(path.join(dirOf(project, !kept), `${id}.pictures`)), false);
    assert.equal(picturesOf(project, id).every((name) => fs.existsSync(path.join(dirOf(project, kept), `${id}.pictures`, name))), true);
  });
}

test("half-written text a crash left in the project goes after an hour, and nothing else does", () => {
  const project = newProject();
  boardWith(project, "Ideas", 0, true);
  const old = new Date(Date.now() - 2 * HOUR);
  for (const [name, aged] of [["ideas.canvas.12.tmp", true], ["new.canvas.13.tmp", false], ["notes.tmp", true], ["ideas.canvas.x.tmp", true]]) {
    fs.writeFileSync(path.join(keptDir(project), name), "x");
    if (aged) fs.utimesSync(path.join(keptDir(project), name), old, old);
  }
  moves.settleMoves(project);
  assert.deepEqual(names(keptDir(project)), ["ideas.canvas", "ideas.canvas.x.tmp", "new.canvas.13.tmp", "notes.tmp"]);
});

test("deleting a kept board takes its safety copy along, and a private one waiting to be parted becomes its own", () => {
  const project = newProject({ repo: true });
  const id = stoppedKeep(project);
  addCard(path.join(store.boardsDir(project), "ideas.canvas"), "Mine");
  moves.holdPictures(project, id);
  assert.equal(names(local(project, `${id}.held`)).length, 1);
  watched(project, () => moves.removeBoard(project, id));
  assert.deepEqual(names(keptDir(project)), []);
  assert.equal(fs.existsSync(local(project, `${id}.held`)), false);
  assert.deepEqual(store.listBoards(project).map((b) => [b.kept, b.title]), [[false, "Ideas, private copy"]]);
});

test("half-written text that is the only copy of a board is never cleared", () => {
  const project = newProject();
  const id = boardWith(project, "Ideas", 0, true);
  const file = path.join(keptDir(project), "ideas.canvas");
  const temp = `${file}.12.tmp`;
  const old = new Date(Date.now() - 2 * HOUR);
  fs.renameSync(file, temp); // as a power cut leaves it, when the rename never reached the disk
  fs.utimesSync(temp, old, old);
  moves.settleMoves(project);
  assert.ok(fs.existsSync(temp));
  fs.copyFileSync(temp, file);
  moves.settleMoves(project);
  assert.equal(fs.existsSync(temp), false);
  whole(project, id, { kept: true, title: "Ideas", pictures: 0 });
});

/* ------------------------------------------------ a board that went away */

test("a kept board whose file and pictures are gone is saved from the open tab, pictures included", () => {
  const project = newProject();
  const id = boardWith(project, "Ideas", 3, true);
  const { title, board } = store.readBoard(project, id);
  moves.holdPictures(project, id);
  const held = local(project, `${id}.held`);
  const stamp = () => names(held).map((n) => fs.statSync(path.join(held, n)).ino);
  const first = stamp();
  moves.holdPictures(project, id);
  assert.deepEqual(stamp(), first, "one that is there is not copied again");
  assert.equal(first.length, 3);
  fs.rmSync(keptDir(project), { recursive: true });

  const tab = { title, feature: "canvas", starter: "key-docs", nodes: board.nodes, edges: board.edges };
  const saved = watched(project, () => moves.saveCopy(project, id, tab));
  assert.deepEqual([saved.kept, saved.title, saved.board.meta.feature, saved.picturesMissing], [false, "Ideas", "canvas", 0]);
  assert.notEqual(saved.board.meta.id, id);
  assert.equal(saved.board.meta.starter, "key-docs");
  whole(project, saved.board.meta.id, { kept: false, title: "Ideas", pictures: 3 });

  fs.rmSync(path.join(held, names(held)[0]));
  const short = moves.saveCopy(project, id, tab);
  assert.deepEqual([short.picturesMissing, short.board.nodes.length], [1, 4], "its card stays");
  assert.throws(() => moves.saveCopy(project, id, { title, nodes: "no" }), store.BoardProblems);

  // Another window's list leaves this tab out too.
  moves.releaseClosed(project, []);
  assert.ok(fs.existsSync(held));
  moves.releaseClosed(project, [id], Date.now() + 31 * 24 * HOUR);
  assert.ok(fs.existsSync(held));
  moves.releaseClosed(project, [], Date.now() + 31 * 24 * HOUR);
  assert.equal(fs.existsSync(held), false);
});

test("the safety copy of a board that is there outlasts another window's list, and its age counts from when the board was last seen", () => {
  const project = newProject();
  const id = boardWith(project, "Ideas", 1, true);
  const held = local(project, `${id}.held`);
  const { title, board } = store.readBoard(project, id);
  const age = () => {
    const old = new Date(Date.now() - 40 * 24 * HOUR);
    fs.utimesSync(held, old, old);
  };
  moves.holdPictures(project, id);
  age();
  moves.holdPictures(project, id); // seen: it counts from now again
  moves.releaseClosed(project, []); // while the file is there, and this board's tab is behind another
  fs.renameSync(keptDir(project), `${keptDir(project)}-away`);
  assert.equal(moves.saveCopy(project, id, { title, nodes: board.nodes, edges: board.edges }).picturesMissing, 0);

  age();
  moves.holdPictures(project, id); // the board is gone, so it was not seen
  fs.renameSync(`${keptDir(project)}-away`, keptDir(project));
  moves.releaseClosed(project, [id]);
  assert.ok(fs.existsSync(held));
  moves.releaseClosed(project, []);
  assert.equal(fs.existsSync(held), false);
});

test("a private copy from an open tab brings a picture only the private folder has", () => {
  const project = newProject();
  const id = boardWith(project, "Ideas", 1);
  const own = store.readBoard(project, id).file;
  fs.mkdirSync(keptDir(project), { recursive: true });
  fs.copyFileSync(own, path.join(keptDir(project), "ideas.canvas")); // pulled without its picture
  moves.settleMoves(project);
  const { title, board } = store.readBoard(project, id);
  moves.holdPictures(project, id);
  fs.rmSync(keptDir(project), { recursive: true });
  const saved = moves.saveCopy(project, id, { title, nodes: board.nodes, edges: board.edges });
  assert.equal(saved.picturesMissing, 0);
  assert.deepEqual(fs.readFileSync(store.picturePath(project, saved.board.meta.id, picturesOf(project, saved.board.meta.id)[0])), jpeg(0));
});

/* -------------------------------------------------------------- git */

test("what Keep and Delete say first: the pictures and their weight, a folder git ignores, no git, never committed", () => {
  const plain = newProject({ repo: false });
  const loose = boardWith(plain, "Ideas", 2);
  assert.deepEqual(moves.keepFacts(plain, loose), { pictures: 2, bytes: 2 * jpeg(0).length, ignored: false, noGit: true });
  move(plain, loose, true);
  assert.deepEqual(moves.keepFacts(plain, loose), { everCommitted: false });
  assert.throws(() => moves.keepFacts(plain, "0123456789abcdef"), (err) => err.reason === "missing");

  const project = newProject({ repo: true });
  const id = boardWith(project, "Ideas", 1);
  assert.deepEqual(moves.keepFacts(project, id), { pictures: 1, bytes: jpeg(0).length, ignored: false, noGit: false });
  for (const rule of [".plan2code/", ".plan2code/boards/", "*.canvas"]) {
    fs.writeFileSync(path.join(project, ".gitignore"), `${rule}\n`);
    assert.equal(moves.keepFacts(project, id).ignored, true, rule);
  }
  watched(project, () => move(project, id, true));
  whole(project, id, { kept: true, title: "Ideas", pictures: 1 });
  fs.rmSync(path.join(project, ".gitignore"));
  assert.deepEqual(moves.keepFacts(project, id), { everCommitted: false });
  git(project, "add", "-A");
  git(project, "commit", "-qm", "boards");
  assert.deepEqual(moves.keepFacts(project, id), { everCommitted: true });
});

test("which boards have a change to commit: a new one, a changed one and one with a changed picture, also below the repository's top", () => {
  const top = newProject({ repo: true });
  const project = path.join(top, "\u0130 [1]"); // a letter that is two in lowercase
  fs.mkdirSync(project);
  const id = boardWith(project, "Ideas", 1, true);
  const other = boardWith(project, "Plans", 0, true);
  const of = () => {
    const { changed, tracked, ...rest } = facts.boardGitFacts(project);
    assert.deepEqual(rest, { noGit: false, ignored: false });
    return [[...changed].sort(), [...tracked].sort()];
  };
  const all = [`${id}.pictures`, "ideas.canvas", "plans.canvas"].sort();
  assert.deepEqual(of(), [all, []]);
  git(top, "add", "-A");
  git(top, "commit", "-qm", "boards");
  assert.deepEqual(of(), [[], all]);
  fs.appendFileSync(path.join(keptDir(project), `${id}.pictures`, picturesOf(project, id)[0]), "x");
  assert.deepEqual(of()[0], [`${id}.pictures`]);
  assert.equal(facts.everCommitted(project, ".plan2code/boards/plans.canvas"), true);
  git(project, "mv", ".plan2code/boards/plans.canvas", ".plan2code/boards/plans-2.canvas");
  assert.deepEqual(of()[0], [`${id}.pictures`, "plans-2.canvas", "plans.canvas"].sort(), "both names of a rename");
  assert.ok(other);
  git(top, "commit", "-qm", "renamed");
  fs.writeFileSync(path.join(top, ".gitignore"), "*.log\n");
  assert.deepEqual([...facts.ignoredPaths(project, ["a.log", "b.txt", "not there/ü.log"])], ["a.log", "not there/ü.log"]);
  assert.deepEqual([...facts.ignoredPaths(project, [])], []);
});
