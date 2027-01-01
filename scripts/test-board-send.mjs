// Web console tests, Send to board: board-send.mjs puts a note's words and
// pictures on a board in one change, or leaves the board as it was. No browser
// and no server; the route and the tab's mark are tested with the Notebook's.
// Run with: node --test scripts/test-board-send.mjs

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";

import { recordWrites, strayWrites } from "./board-write-recorder.mjs";

// The store reads PLAN2CODE_BOARDS_DIR once, at load, so it is set before the import.
let root;
let store;
let moves;
let sendNote;
let jpegSize;
let projects = 0;
before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-board-send-"));
  process.env.PLAN2CODE_BOARDS_DIR = path.join(root, "boards");
  store = await import("../src/web-console/board-store.mjs");
  moves = await import("../src/web-console/board-moves.mjs");
  ({ sendNote, jpegSize } = await import("../src/web-console/board-send.mjs"));
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

function newProject() {
  const project = path.join(root, `project-${++projects}`);
  fs.mkdirSync(project);
  return project;
}

// A JPEG header only: a table to skip, then the frame that holds the size.
function jpeg(width, height, frame = 0xc0) {
  const size = [height >> 8, height & 255, width >> 8, width & 255];
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2, 0xff, frame, 0, 11, 8, ...size, 1, 1, 0x11, 0, 0xff, 0xd9]);
}

const cardsOf = (project, id) => store.readBoard(project, id).board.nodes;
const bytesOf = (project, id) => fs.readFileSync(store.readBoard(project, id).file);
const picturesOf = (project, id) => {
  const board = store.readBoard(project, id);
  const dir = path.join(path.dirname(board.file), `${id}.pictures`);
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
};
const overlap = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const apart = (nodes) => nodes.forEach((a, i) => nodes.slice(i + 1).forEach((b) => assert.equal(overlap(a, b), false, `${a.id} overlaps ${b.id}`)));
const refused = (reason) => (e) => e.name === "BoardRefusal" && e.reason === reason;

// Runs `work` with one of node:fs's sync functions replaced, as every module sees it.
function withFs(name, stand, work) {
  const real = fs[name];
  fs[name] = (...args) => stand(real, ...args);
  syncBuiltinESMExports();
  try {
    return work();
  } finally {
    fs[name] = real;
    syncBuiltinESMExports();
  }
}
const noSpace = () => Object.assign(new Error("no space left"), { code: "ENOSPC" });

function madeBoard(project, title = "Ideas") {
  const made = store.createBoard(project, { title });
  const id = made.board.meta.id;
  store.saveOps(project, id, { fingerprint: made.fingerprint, ops: [{ op: "add", kind: "text", text: "Already here" }], by: "page" });
  return id;
}

test("jpegSize reads baseline and progressive headers, and nothing else", () => {
  assert.deepEqual(jpegSize(jpeg(640, 480)), { width: 640, height: 480 });
  assert.deepEqual(jpegSize(jpeg(30, 4000, 0xc2)), { width: 30, height: 4000 });
  assert.equal(jpegSize(Buffer.from([0xff, 0xd8, 0xff, 0xd9])), null);
  assert.equal(jpegSize(Buffer.from([0xff, 0xd8, 0xff])), null);
  assert.equal(jpegSize(Buffer.from("not a picture")), null);
  assert.equal(jpegSize(jpeg(640, 480).subarray(0, 12)), null, "cut short");
  assert.equal(jpegSize(jpeg(0, 480)), null);
});

test("a note lands on a new board as a named card and pictures in rows of three", () => {
  const project = newProject();
  const pictures = [jpeg(960, 480), jpeg(200, 400), jpeg(100, 100), Buffer.from([0xff, 0xd8, 0xff, 0xd9])];
  const sent = sendNote(project, { title: "Ideas", feature: "canvas" }, { name: "Ideas", text: "## Ideas\n\n\nFirst thought\n", pictures });
  assert.equal(sent.title, "Ideas");
  const board = store.readBoard(project, sent.board);
  assert.equal(board.board.meta.feature, "canvas");
  const [note, ...images] = board.board.nodes;
  assert.equal(note.text, "## Ideas\n\nFirst thought", "the seeded heading is not said twice");
  assert.deepEqual(images.map((n) => [n.width, n.height]), [[480, 240], [200, 400], [100, 100], [320, 240]]);
  assert.equal(images[0].y, note.y, "beside the note");
  assert.equal(images[0].x, note.x + note.width + 24);
  assert.equal(images[2].y, images[0].y);
  assert.equal(images[3].x, images[0].x, "the fourth starts a row");
  assert.equal(images[3].y, images[1].y + images[1].height + 24, "under the tallest of the row");
  apart(board.board.nodes);
  assert.deepEqual(images.map((n) => n.file).map((f) => f.split("/")[1]).sort(), picturesOf(project, sent.board));
  assert.deepEqual(store.readSets(project, sent.board), [], "the send is the person's own change");
});

test("on a board with cards the send takes free room, and an empty note still gets its name", () => {
  const project = newProject();
  const id = madeBoard(project);
  sendNote(project, { board: id }, { name: "Shots", text: "## Shots\n\n\n", pictures: [jpeg(300, 300)] });
  const nodes = cardsOf(project, id);
  assert.equal(nodes.length, 3);
  assert.equal(nodes[1].text, "## Shots");
  apart(nodes);
});

test("a send that would pass 200 pictures is refused whole", () => {
  const project = newProject();
  assert.throws(() => sendNote(project, { title: "Too many" }, { name: "n", pictures: Array(201).fill(jpeg(1, 1)) }), refused("full"));
  assert.deepEqual(store.listBoards(project), [], "no board was made");

  const id = madeBoard(project);
  for (let i = 0; i < 199; i++) store.addPicture(project, id, jpeg(1, 1));
  const before = bytesOf(project, id);
  assert.throws(() => sendNote(project, { board: id }, { name: "n", pictures: [jpeg(1, 1), jpeg(1, 1)] }), refused("full"));
  assert.deepEqual(bytesOf(project, id), before);
  assert.equal(picturesOf(project, id).length, 199);
});

test("a held, missing or newer board, and a picture too large, change nothing", async () => {
  const project = newProject();
  const id = madeBoard(project);
  const before = bytesOf(project, id);
  const note = { name: "n", text: "words", pictures: [jpeg(10, 10)] };

  let done;
  const held = store.withBoardLock(project, id, "agent", () => new Promise((resolve) => (done = resolve)));
  assert.throws(() => sendNote(project, { board: id }, note), refused("locked"));
  done();
  await held;

  assert.throws(() => sendNote(project, { board: "0123456789abcdef" }, note), refused("missing"));
  const large = Buffer.concat([jpeg(10, 10), Buffer.alloc(store.PICTURE_MAX_BYTES)]);
  assert.throws(() => sendNote(project, { board: id }, { ...note, pictures: [large] }), refused("tooBig"));
  assert.deepEqual(bytesOf(project, id), before);
  assert.deepEqual(picturesOf(project, id), []);

  const file = store.readBoard(project, id).file;
  fs.writeFileSync(file, before.toString("utf8").replace('"version":1', '"version":99'));
  assert.throws(() => sendNote(project, { board: id }, note), refused("newer"));
  assert.deepEqual(picturesOf(project, id), []);
});

// The second picture's write, then the board's own: the two places a send can break.
const failures = {
  "a picture": (work) => {
    let pictures = 0;
    withFs("writeFileSync", (real, file, ...rest) => {
      if (String(file).endsWith(".jpg") && ++pictures === 2) {
        real(file, Buffer.from([0xff, 0xd8]), ...rest); // cut short, as on a full disk
        throw noSpace();
      }
      return real(file, ...rest);
    }, work);
  },
  "the board": (work) =>
    withFs("renameSync", (real, from, to) => {
      if (String(to).endsWith(".canvas") && String(from).endsWith(".tmp") && fs.existsSync(to)) throw noSpace();
      return real(from, to);
    }, work),
};

for (const [what, fail] of Object.entries(failures)) {
  test(`a failed write of ${what} leaves the board byte for byte, with no stray picture`, () => {
    const project = newProject();
    const id = madeBoard(project);
    const before = bytesOf(project, id);
    fail(() => assert.throws(() => sendNote(project, { board: id }, { name: "n", text: "w", pictures: [jpeg(10, 10), jpeg(20, 20)] })));
    assert.deepEqual(bytesOf(project, id), before);
    assert.deepEqual(picturesOf(project, id), []);
    assert.equal(store.lockState(project, id), null);
  });
}

test("a board made for a send that fails is taken back", () => {
  const project = newProject();
  failures["a picture"](() => assert.throws(() => sendNote(project, { title: "Gone" }, { name: "n", pictures: [jpeg(10, 10), jpeg(20, 20)] })));
  assert.deepEqual(store.listBoards(project), []);
  assert.deepEqual(fs.readdirSync(store.boardsDir(project)).filter((n) => n !== ".local"), []);
});

test("a board changed in between is read again, and the send tried once more", () => {
  const project = newProject();
  const id = madeBoard(project);
  let changed = false;
  withFs("writeFileSync", (real, file, ...rest) => {
    const done = real(file, ...rest);
    if (!changed && String(file).endsWith(".jpg")) {
      changed = true;
      const { fingerprint } = store.readBoard(project, id);
      store.saveOps(project, id, { fingerprint, ops: [{ op: "add", kind: "text", text: "Meanwhile" }], by: "page" });
    }
    return done;
  }, () => sendNote(project, { board: id }, { name: "n", text: "w", pictures: [jpeg(10, 10)] }));
  const nodes = cardsOf(project, id);
  assert.equal(nodes.length, 4);
  apart(nodes);
});

test("a kept board takes a send, writing nothing else in the project", () => {
  const project = newProject();
  const id = madeBoard(project);
  moves.keepBoard(project, id, { fingerprint: store.readBoard(project, id).fingerprint });
  const record = recordWrites(project);
  try {
    sendNote(project, { board: id }, { name: "n", text: "w", pictures: [jpeg(10, 10)] });
  } finally {
    record.stop();
  }
  assert.ok(record.paths.length, "the board was written");
  assert.deepEqual(strayWrites(record.paths), []);
  assert.equal(store.readBoard(project, id).kept, true);
  assert.equal(picturesOf(project, id).length, 1);
});
