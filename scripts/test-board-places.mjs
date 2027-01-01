// Web console tests, the two board folders: board-places.mjs is the only source
// of a path to write in a project, it refuses links and odd names, and nothing
// the board store does to a kept board writes anywhere else in the project.
// No browser and no server.
// Run with: node --test scripts/test-board-places.mjs

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { recordWrites, strayWrites } from "./board-write-recorder.mjs";

const MINUTE = 60000;
const ID = "0123456789abcdef";
const PICTURE = "fedcba9876543210.jpg";
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);
const FOLDS = process.platform === "win32" || process.platform === "darwin";

// The places read PLAN2CODE_BOARDS_DIR once, at load, so it is set before the import.
let root;
let places;
let store;
let count = 0;
before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-board-places-"));
  process.env.PLAN2CODE_BOARDS_DIR = path.join(root, "boards");
  places = await import("../src/web-console/board-places.mjs");
  store = await import("../src/web-console/board-store.mjs");
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

const outside = (err) => err instanceof places.BoardRefusal && err.reason === "outside";
const keptDir = (project) => path.join(project, ".plan2code", "boards");
const boardText = (id = ID) => JSON.stringify({ plan2code: { version: 1, id, title: "Ideas" }, nodes: [], edges: [] });

function newProject() {
  const project = path.join(root, `project-${++count}`);
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, "README.md"), "theirs");
  return project;
}

function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
}

// Everything under a folder as { path: bytes }, to compare before and after.
function snapshot(dir) {
  const all = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    all[path.relative(dir, file)] = entry.isFile() ? fs.readFileSync(file, "hex") : "folder";
  }
  return all;
}

test("the two folders: the private one follows the variable, the kept one is fixed and only there once it exists", () => {
  const project = newProject();
  const own = places.privatePlace(project);
  assert.deepEqual(own, { kept: false, dir: store.boardsDir(project) });
  assert.equal(path.dirname(own.dir), path.join(root, "boards"));
  assert.deepEqual(places.keptPlace(project), { kept: true, dir: keptDir(project) });
  assert.deepEqual(places.placesOf(project), [own]);
  assert.equal(places.keptFolderProblem(project), null, "a folder that is not there has no problem");
  fs.mkdirSync(keptDir(project), { recursive: true });
  assert.equal(places.keptFolderProblem(project), null);
  assert.deepEqual(places.placesOf(project), [places.keptPlace(project), own]);
  assert.equal(store.BoardRefusal, places.BoardRefusal, "one class, whichever file it is taken from");
});

test("a project reached through a link still has its kept boards", () => {
  const project = newProject();
  write(path.join(keptDir(project), "ideas.canvas"), boardText());
  const link = path.join(root, "linked-project");
  fs.symlinkSync(project, link, "junction");
  assert.equal(places.keptFolderProblem(link), null);
  assert.equal(places.keptTarget(link, "ideas.canvas"), path.join(keptDir(link), "ideas.canvas"));
  assert.deepEqual(store.listBoards(link).map((b) => [b.id, b.kept]), [[ID, true]]);
});

test("a kept folder spelled in another case is fine where case is ignored", (t) => {
  const project = newProject();
  fs.mkdirSync(path.join(project, ".Plan2Code", "Boards"), { recursive: true });
  if (!FOLDS || !fs.existsSync(keptDir(project))) return t.skip("case counts here");
  assert.equal(places.keptFolderProblem(project), null);
  assert.equal(places.keptTarget(project, "ideas.canvas"), path.join(keptDir(project), "ideas.canvas"));
});

test("only a board file, a pictures folder and a picture have a path among the kept boards", () => {
  const project = newProject();
  assert.equal(places.keptTarget(project, "ideas.canvas"), path.join(keptDir(project), "ideas.canvas"));
  assert.equal(places.keptTarget(project, "My Notes.v2.canvas"), path.join(keptDir(project), "My Notes.v2.canvas"));
  assert.equal(places.keptTarget(project, `${ID}.pictures`), path.join(keptDir(project), `${ID}.pictures`));
  assert.equal(places.keptTarget(project, `${ID}.pictures`, PICTURE), path.join(keptDir(project), `${ID}.pictures`, PICTURE));
  assert.deepEqual(fs.readdirSync(project), ["README.md"], "asking makes nothing");

  const names = ["", ".canvas", "..", "../up.canvas", "..\\up.canvas", "a/b.canvas", "a\\b.canvas", "C:up.canvas", "C:\\up.canvas", "/up.canvas", "ideas.canvas:stream", "a:b.canvas"];
  names.push(".hidden.canvas", "...canvas", "dot..canvas", "space .canvas", "ideas.canvas ", "ideas.canvas.", "ideas.txt", "ideas.canvas.1.tmp", "nul\0.canvas", ".pictures", "short.pictures", `${ID}.PICTURES`);
  for (const name of names) assert.throws(() => places.keptTarget(project, name, { make: true }), outside, JSON.stringify(name));
  const lists = [[], [undefined], [ID], [`${ID}.pictures`, "ideas.canvas"], [`${ID}.pictures`, ".."], [`${ID}.pictures`, `../${PICTURE}`], ["ideas.canvas", PICTURE], ["..", PICTURE], [`${ID}.pictures`, PICTURE, PICTURE]];
  for (const parts of lists) assert.throws(() => places.keptTarget(project, ...parts, { make: true }), outside, JSON.stringify(parts));
  assert.deepEqual(fs.readdirSync(project), ["README.md"], "a refusal makes nothing either");
});

test("make creates the folders one level at a time, and takes the ones that are there", () => {
  const project = newProject();
  places.keptTarget(project, "ideas.canvas", { make: true });
  assert.deepEqual(fs.readdirSync(keptDir(project)), []);
  const file = places.keptTarget(project, `${ID}.pictures`, PICTURE, { make: true });
  assert.deepEqual(fs.readdirSync(keptDir(project)), [`${ID}.pictures`]);
  assert.equal(fs.existsSync(file), false);
  assert.equal(places.keptTarget(project, `${ID}.pictures`, PICTURE, { make: true }), file);
});

test("a file where a folder should be is refused, and the private boards still list", () => {
  const project = newProject();
  store.createBoard(project, { title: "Mine" });
  write(path.join(project, ".plan2code", "boards"), "a file");
  assert.equal(places.keptFolderProblem(project), "outside");
  assert.throws(() => places.keptTarget(project, "ideas.canvas", { make: true }), outside);
  assert.deepEqual(store.listBoards(project).map((b) => [b.title, b.kept]), [["Mine", false]]);
});

/* ------------------------------------------------------------------ links */

// Tries every way in on a project whose kept folder, or a part of it, leads
// to `target`, and checks that nothing there changed.
function refusedAllOver(project, target, tries) {
  const was = snapshot(target);
  const mine = snapshot(project);
  for (const go of tries) assert.throws(go, outside, String(go));
  assert.deepEqual(snapshot(target), was, "what the link points to is unchanged");
  assert.deepEqual(snapshot(project), mine, "and so is the project");
}

for (const [what, at, inner] of [
  [".plan2code", ".plan2code", "boards"],
  [".plan2code/boards", path.join(".plan2code", "boards"), "."],
]) {
  test(`${what} as a link is refused, and the board behind it is neither read nor written`, () => {
    // One to a folder elsewhere, and one to another folder of the same project.
    for (const inside of [false, true]) {
      const project = newProject();
      const target = inside ? path.join(project, "docs") : path.join(root, `elsewhere-${count}`);
      write(path.join(target, inner, "ideas.canvas"), boardText());
      write(path.join(target, inner, `${ID}.pictures`, PICTURE), JPEG);
      const link = path.join(project, at);
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(target, link, "junction");
      assert.ok(fs.existsSync(path.join(keptDir(project), "ideas.canvas")), "the link works");

      assert.equal(places.keptFolderProblem(project), "outside");
      refusedAllOver(project, target, [
        () => places.keptTarget(project, "ideas.canvas"),
        () => places.keptTarget(project, "new.canvas", { make: true }),
        () => places.keptTarget(project, `${ID}.pictures`),
        () => places.keptTarget(project, `${ID}.pictures`, PICTURE, { make: true }),
      ]);
      assert.deepEqual(places.placesOf(project), [places.privatePlace(project)]);
      assert.deepEqual(store.listBoards(project), []);
      assert.equal(store.readBoard(project, ID), null);
      assert.equal(store.picturePath(project, ID, PICTURE), null);
    }
  });
}

test("a pictures folder that is a link is refused: no picture is read, added, swept or deleted through it", () => {
  const project = newProject();
  const target = path.join(root, `elsewhere-${count}`);
  const old = new Date(Date.now() - 60 * MINUTE);
  fs.utimesSync(write(path.join(target, PICTURE), JPEG), old, old);
  write(path.join(keptDir(project), "ideas.canvas"), boardText());
  fs.symlinkSync(target, path.join(keptDir(project), `${ID}.pictures`), "junction");
  refusedAllOver(project, target, [
    () => places.keptTarget(project, `${ID}.pictures`),
    () => places.keptTarget(project, `${ID}.pictures`, PICTURE),
    () => places.keptTarget(project, `${ID}.pictures`, PICTURE, { make: true }),
    () => store.addPicture(project, ID, JPEG),
    () => store.deleteBoard(project, ID),
  ]);
  assert.equal(store.picturePath(project, ID, PICTURE), null);
  assert.deepEqual(store.sweepPictures(project, ID), []);
  assert.deepEqual(fs.readdirSync(target), [PICTURE]);
  assert.equal(store.readBoard(project, ID).title, "Ideas", "the board itself still opens");
});

test("a board file that is a link is refused and not listed", (t) => {
  const project = newProject();
  const target = path.join(root, `elsewhere-${count}`);
  const file = write(path.join(target, "real.canvas"), boardText());
  fs.mkdirSync(keptDir(project), { recursive: true });
  try {
    fs.symlinkSync(file, path.join(keptDir(project), "ideas.canvas"), "file");
    fs.symlinkSync(file, path.join(keptDir(project), `other.canvas.${process.pid}.tmp`), "file");
  } catch (err) {
    if (err.code === "EPERM") return t.skip("a file link needs admin rights here");
    throw err;
  }
  refusedAllOver(project, target, [() => places.keptTarget(project, "ideas.canvas"), () => places.keptTarget(project, "other.canvas")]);
  assert.deepEqual(store.listBoards(project), []);
  assert.equal(store.readBoard(project, ID), null);
});

test("a folder swapped for a link while a save is under way is caught right before the file takes its place", () => {
  const project = newProject();
  write(path.join(keptDir(project), "ideas.canvas"), boardText());
  const target = path.join(root, `elsewhere-${count}`);
  write(path.join(target, "ideas.canvas"), boardText());
  const was = snapshot(target);
  const { fingerprint } = store.readBoard(project, ID);
  const { closeSync } = fs;
  let swapped = false;
  // The new text is on disk and closed; the rename comes next.
  fs.closeSync = (fd) => {
    closeSync(fd);
    if (swapped || !fs.readdirSync(keptDir(project)).some((n) => n.endsWith(".tmp"))) return;
    swapped = true;
    fs.renameSync(keptDir(project), path.join(project, "moved"));
    fs.symlinkSync(target, keptDir(project), "junction");
  };
  try {
    const ops = [{ op: "add", kind: "text", text: "One" }];
    assert.throws(() => store.saveOps(project, ID, { fingerprint, ops, by: "page" }), outside);
  } finally {
    fs.closeSync = closeSync;
  }
  assert.equal(swapped, true);
  assert.deepEqual(snapshot(target), was);
});

/* --------------------------------------------- nothing else in the project */

test("the recorder sees a write anywhere in the project, by any family of node:fs, and nothing outside it", async () => {
  const project = newProject();
  const { paths, stop } = recordWrites(project);
  try {
    fs.writeFileSync(path.join(project, "stray.txt"), "x");
    fs.readFileSync(path.join(project, "README.md"));
    fs.closeSync(fs.openSync(path.join(project, "opened.txt"), "a"));
    await fs.promises.mkdir(path.join(project, "src"));
    await new Promise((done) => fs.rename(path.join(project, "stray.txt"), path.join(project, "src", "a.txt"), done));
    fs.writeFileSync(path.join(root, "not-ours.txt"), "x");
    fs.mkdirSync(keptDir(project), { recursive: true });
    fs.writeFileSync(path.join(keptDir(project), "notes.md"), "x");
  } finally {
    stop();
  }
  fs.writeFileSync(path.join(project, "later.txt"), "x");
  assert.deepEqual(paths, ["stray.txt", "opened.txt", "src", "stray.txt", "src/a.txt", ".plan2code/boards", ".plan2code/boards/notes.md"]);
  assert.deepEqual(strayWrites(paths), paths.filter((p) => p !== ".plan2code/boards"));
});

test("every function of the store, run on a kept board, writes only kept boards and their pictures in the project", () => {
  const project = newProject();
  write(path.join(keptDir(project), "ideas.canvas"), '{"nodes":[],"edges":[]}');
  const called = new Set();
  // The store with each call noted, so a function added later has to be run here too.
  const s = new Proxy(store, {
    get(target, name) {
      called.add(name);
      return target[name];
    },
  });
  const seen = (id) => ({ fingerprint: s.readBoard(project, id).fingerprint });
  const save = (id, by, ops) => s.saveOps(project, id, { ...seen(id), ops, by });
  const card = (text) => ({ op: "add", kind: "text", text });
  const AGED = 31 * 24 * 60 * MINUTE;
  const old = new Date(Date.now() - 2 * AGED);

  const { paths, stop } = recordWrites(project);
  try {
    const [{ id }] = s.listBoards(project);
    assert.deepEqual(paths, [], "looking writes nothing");
    save(id, "page", [card("One")]);
    save(id, "page", [{ op: "board", title: "Renamed" }]);
    const { file } = s.addPicture(project, id, JPEG);
    save(id, "page", [{ op: "add", kind: "image", file }]);
    const loose = path.basename(s.addPicture(project, id, JPEG).file);
    fs.utimesSync(s.picturePath(project, id, loose), old, old);
    assert.deepEqual(s.sweepPictures(project, id, Date.now() - AGED), [], "first found unnamed");
    assert.deepEqual(s.sweepPictures(project, id), [loose]);
    const room = s.pictureRoom(project, id);
    const taken = s.addPicture(project, id, JPEG).file;
    assert.equal(s.pictureRoom(project, id), room - 1);
    s.removePictures(project, id, [taken]);
    assert.equal(s.pictureRoom(project, id), room, "a picture no card named is taken away again");

    const { set } = save(id, "agent", [card("Two"), { op: "board", title: "By the agent" }]);
    s.previewOps(project, id, { ops: [card("Three")] });
    s.undoSet(project, id, set, seen(id));
    assert.equal(s.canPutBack(project, id, set), true);
    assert.equal(s.fitsBack(s.readBoard(project, id).board, s.readSets(project, id)[0]), true);
    s.putBack(project, id, set, seen(id));
    s.markUnfinished(project, id, set);
    s.markDone(project, id, set);

    const { board, fingerprint } = s.readBoard(project, id);
    const next = structuredClone(board);
    next.nodes[0].text = "By saveBoard";
    s.recordSet(project, id, { say: "By hand", by: "agent", before: board, after: next });
    assert.equal(s.saveBoard(project, next, { fingerprint }), s.fingerprint(fs.readFileSync(s.readBoard(project, id).file)));
    s.withBoardLock(project, id, "agent", () => {
      assert.equal(s.lockState(project, id).by, "agent");
      s.takeBack(project, id);
    });
    s.saveUi(project, { last: id, open: [id] });
    assert.equal(s.readUi(project).last, id);

    const made = s.createBoard(project, { title: "Private" });
    assert.ok(made.file.startsWith(s.boardsDir(project)) && s.localDir(project).startsWith(s.boardsRoot()));
    s.deleteBoard(project, made.board.meta.id);
    assert.equal(s.readBoard(project, id).kept, true, "it was the kept board all along");
    s.deleteBoard(project, id);
    assert.deepEqual(s.listBoards(project), []);
  } finally {
    stop();
  }
  assert.deepEqual(strayWrites(paths), []);
  for (const part of [/renamed\.canvas$/, /by-the-agent\.canvas$/, /\.canvas\.\d+\.tmp$/, /\.pictures$/, /\.pictures\/[a-f0-9]{16}\.jpg$/]) {
    assert.ok(paths.some((p) => part.test(p)), `the test reached ${part}`);
  }
  assert.deepEqual(snapshot(project), { ".plan2code": "folder", [path.join(".plan2code", "boards")]: "folder", "README.md": Buffer.from("theirs").toString("hex") });
  const functions = Object.keys(store).filter((name) => typeof store[name] === "function" && !name.startsWith("Board"));
  assert.deepEqual(functions.filter((name) => !called.has(name)), [], "run every exported function here");
});
