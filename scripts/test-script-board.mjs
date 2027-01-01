// Tests for the shared scripts/board.mjs, the agent's way to read and change a
// canvas board, run from the built skills/ tree with no console server running.
// Run with: node scripts/node-test.mjs scripts/test-script-board.mjs

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runScript, SKILLS, tmp, write } from "./skill-script-helpers.mjs";

const LINE = "1 board change was not made: boards are not changed in unattended runs";

// The store reads PLAN2CODE_BOARDS_DIR once, at load, so it is set before the import.
let root;
let work;
let store;
let moves;
let projects = 0;
before(async () => {
  root = tmp("script-board");
  work = tmp("script-board-work");
  process.env.PLAN2CODE_BOARDS_DIR = root;
  delete process.env.PLAN2CODE_UNATTENDED; // this file may run inside a loop phase
  store = await import("../src/web-console/board-store.mjs");
  moves = await import("../src/web-console/board-moves.mjs");
});
after(() => {
  for (const dir of [root, work]) fs.rmSync(dir, { recursive: true, force: true });
});

const newProject = () => {
  const dir = path.join(work, `project-${++projects}`);
  fs.mkdirSync(dir);
  return dir;
};
const board = (project, args, { env, input } = {}) =>
  runScript("plan2code", "board.mjs", args, { cwd: project, input, env: { PLAN2CODE_BOARDS_DIR: root, PLAN2CODE_CONSOLE_HOME: path.join(work, "no-console"), ...env } });
const ok = (r) => {
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.ok, true);
  return r.json;
};
const refused = (r, code, more) => {
  assert.equal(r.code, code, r.stdout + r.stderr);
  assert.equal(r.json.ok, false);
  for (const [key, value] of Object.entries(more)) assert.deepEqual(r.json[key], value, key);
  return r.json;
};
const apply = (project, batch, { flags = [], env } = {}) => board(project, ["apply", "--file", "-", ...flags], { env, input: typeof batch === "string" ? batch : JSON.stringify(batch) });
const make = (project, title, ...more) => ok(board(project, ["new", "--title", title, ...more]));
const card = (text, more = {}) => ({ op: "add", kind: "text", text, ...more });
// Moved into the project the way the page's Keep does it.
const keep = (project, id) => moves.keepBoard(project, id, { fingerprint: store.readBoard(project, id).fingerprint }).file;

// Everything under a folder, as { path: content }, to show that nothing was written.
function contents(dir) {
  const files = {};
  if (!fs.existsSync(dir)) return files;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) Object.assign(files, { [`${p}/`]: null }, contents(p));
    else files[p] = fs.readFileSync(p, "utf8");
  }
  return files;
}

test("--help names the five commands and the exit codes", () => {
  const r = board(work, ["--help"]);
  assert.equal(r.code, 0);
  for (const name of ["list", "find", "read", "new", "apply"]) assert.match(r.stdout, new RegExp(`node board\\.mjs ${name}`));
  assert.match(r.stdout, /^Exit: 0 ok · 2 bad arguments · 3 board not found · 4 the batch has problems · 5 refused$/m);
});

test("every skill ships board.mjs and its reference, and points at both", () => {
  const skills = fs.readdirSync(SKILLS).filter((s) => fs.existsSync(path.join(SKILLS, s, "SKILL.md")));
  assert.ok(skills.length > 20);
  for (const skill of skills) {
    for (const file of ["scripts/board.mjs", "references/board.md"]) assert.ok(fs.existsSync(path.join(SKILLS, skill, file)), `${skill}/${file}`);
    const pointers = fs.readFileSync(path.join(SKILLS, skill, "SKILL.md"), "utf8").match(/\*\*Boards:\*\* when the person asks for something on a canvas board, read `references\/board\.md` first/g);
    assert.equal(pointers?.length, 1, `${skill}/SKILL.md has one pointer`);
  }
});

test("new, list and find: boards by feature and by the words of their title", () => {
  const project = newProject();
  assert.deepEqual(ok(board(project, ["list"])).boards, []);
  const made = make(project, "File Format options", "--feature", "canvas");
  assert.match(made.board.id, /^[0-9a-f]{16}$/);
  assert.deepEqual(made.board, { id: made.board.id, title: "File Format options", feature: "canvas", starter: null, file: path.join(store.boardsDir(project), "file-format-options.canvas"), kept: false });
  assert.equal(made.read, store.fingerprint(fs.readFileSync(made.board.file)));
  const loose = make(project, "Ideas");
  assert.equal(loose.board.feature, null);

  const titles = (...args) => ok(board(project, args)).boards.map((b) => b.title).sort();
  assert.deepEqual(titles("list"), ["File Format options", "Ideas"]);
  assert.deepEqual(titles("list", "--feature", "canvas"), ["File Format options"]);
  assert.deepEqual(titles("list", "--feature", ""), ["Ideas"], "an empty feature is Project");
  assert.deepEqual(titles("find", "--name", "OPTIONS file"), ["File Format options"]);
  assert.deepEqual(titles("find", "--name", "file ideas"), []);
  assert.deepEqual(titles("find", "--feature", "canvas"), ["File Format options"]);
  assert.deepEqual(titles("find", "--name", "ideas", "--feature", "canvas"), []);
  // Another folder is named with --project.
  assert.deepEqual(ok(board(work, ["list", "--project", project])).boards.length, 2);
  assert.deepEqual(fs.readdirSync(project), [], "nothing is written into the project");
});

test("read gives every item with its region, every arrow, and leaves out what does not apply", () => {
  const project = newProject();
  const { board: made, read } = make(project, "Everything");
  const picture = store.addPicture(project, made.id, Buffer.from([0xff, 0xd8, 0xff, 0xe0])).file;
  const { names, read: next } = ok(
    apply(project, {
      board: made.id,
      read,
      say: "Added one of each.",
      ops: [
        { op: "add", kind: "region", label: "Group", layout: "row", as: "group" },
        card("# In it", { place: { in: "group" }, look: "note", color: "3", as: "note" }),
        card("Outside", { place: { x: 2000, y: 0 }, as: "out" }),
        { op: "add", kind: "link", url: "https://example.com/", as: "link" },
        { op: "add", kind: "image", file: picture, as: "picture" },
        { op: "add", kind: "image", file: "docs/logo.png", as: "logo" },
        { op: "connect", from: "note", to: "out", label: "then", as: "arrow" },
        { op: "connect", from: "out", to: "link", as: "bare" },
      ],
    })
  );
  const got = ok(board(project, ["read", "--board", made.id]));
  assert.deepEqual(got.board, made);
  assert.deepEqual([got.read, got.locked, got.readOnly], [next, null, false]);
  const item = (name) => got.items.find((i) => i.id === names[name]);
  const { x, y, width, height, ...note } = item("note");
  assert.ok([x, y, width, height].every(Number.isInteger));
  assert.deepEqual(note, { id: names.note, kind: "text", title: "In it", color: "3", look: "note", text: "# In it", region: names.group });
  assert.deepEqual(item("out"), { id: names.out, kind: "text", title: "Outside", x: 2000, y: 0, width: 320, height: 200, look: "card", text: "Outside" });
  assert.deepEqual([item("group").kind, item("group").title, item("group").layout, "region" in item("group")], ["region", "Group", "row", false]);
  assert.deepEqual([item("link").kind, item("link").url], ["link", "https://example.com/"]);
  assert.deepEqual([item("picture").kind, item("picture").file], ["image", picture]);
  assert.deepEqual([item("logo").kind, item("logo").file, item("logo").missing], ["image", "docs/logo.png", true]);
  assert.equal("missing" in item("picture"), false, "a pasted picture is no project file");
  assert.deepEqual(got.arrows, [
    { id: names.arrow, from: names.note, to: names.out, label: "then" },
    { id: names.bare, from: names.out, to: names.link },
  ]);
  const lost = refused(board(project, ["read", "--board", "0123456789abcdef"]), 3, { error: "board-not-found" });
  assert.match(lost.next, /list/);
});

test("read gives doc, page and image cards, and marks the project files that are not there", () => {
  const project = newProject();
  const { board: made, read } = make(project, "Files");
  write(project, "docs/a.md", "# A");
  write(project, "p.html", "<title>P</title>");
  write(project, "logo.png", "x");
  const cards = { doc: "docs/a.md", page: "p.html", image: "logo.png", lostDoc: "gone.md", lostPage: "gone.html", lostImage: "gone.png" };
  const kindOf = (name) => (name.startsWith("lost") ? name.slice(4).toLowerCase() : name);
  const ops = Object.entries(cards).map(([name, file]) => ({ op: "add", kind: kindOf(name), file, as: name }));
  const { names } = ok(apply(project, { board: made.id, read, say: "Added the files.", ops }));
  const { items } = ok(board(project, ["read", "--board", made.id]));
  for (const [name, file] of Object.entries(cards)) {
    const item = items.find((i) => i.id === names[name]);
    assert.deepEqual([item.kind, item.file, item.missing], [kindOf(name), file, name.startsWith("lost") ? true : undefined], name);
  }
});

test("a batch writes byte for byte what saveOps writes for the same operations", () => {
  const project = newProject();
  const twin = newProject();
  const { board: made, read } = make(project, "Same bytes", "--feature", "canvas");
  const start = fs.readFileSync(made.file);
  write(store.boardsDir(twin), path.basename(made.file), start);
  const id = (n) => String(n).padStart(16, "0");
  const ops = [
    { op: "add", kind: "region", label: "Ways", layout: "column", id: id(1), as: "ways" },
    card("One, with ünïcode\nand a line", { place: { in: "ways" }, id: id(2) }),
    card("Two", { place: { beside: id(2) }, look: "note", id: id(3) }),
    { op: "connect", from: id(2), to: id(3), label: "then", id: id(4) },
    { op: "board", title: "Same bytes, renamed" },
  ];
  // Through a file this time, saved the way some Windows shells do.
  const file = write(work, "batch.json", `\uFEFF${JSON.stringify({ board: made.id, read, say: "Two ways, joined.", ops })}`);
  const done = ok(board(project, ["apply", "--file", file]));
  const direct = store.saveOps(twin, made.id, { fingerprint: read, ops, by: "agent", say: "Two ways, joined." });

  assert.deepEqual(done.board, { id: made.id, title: "Same bytes, renamed", feature: "canvas", starter: null, file: path.join(store.boardsDir(project), "same-bytes-renamed.canvas"), kept: false });
  const bytes = fs.readFileSync(done.board.file);
  assert.ok(bytes.equals(fs.readFileSync(store.readBoard(twin, made.id).file)));
  assert.ok(!bytes.equals(start));
  assert.equal(done.read, direct.fingerprint);
  assert.deepEqual(done.names, { ways: id(1) });
  // One batch is one set, by the agent, with the sentence and the counts.
  const sets = store.readSets(project, made.id);
  assert.deepEqual(sets.map((s) => [s.id, s.by, s.say, s.state]), [[done.set, "agent", "Two ways, joined.", "done"]]);
  assert.equal(done.summary, sets[0].summary);
  assert.match(done.summary, /^Added 4 cards?, renamed the board$/);
  // What changes nothing answers so, with no set.
  const same = ok(apply(project, { board: made.id, read: done.read, say: "Nothing.", ops: [{ op: "board", feature: "canvas" }] }));
  assert.deepEqual([same.read, same.set, same.summary], [done.read, null, ""]);
});

test("a batch with a problem exits 4, names it and changes nothing", () => {
  const project = newProject();
  const { board: made, read } = make(project, "Whole or not at all");
  const was = contents(root);
  const batch = { board: made.id, read, say: "Tried.", ops: [card("Fine"), { op: "move", id: "nothing", x: 0, y: 0 }] };
  const { problems } = refused(apply(project, batch), 4, { error: "batch-problems" });
  assert.equal(problems.length, 1);
  assert.equal(problems[0].at, 1);
  assert.match(problems[0].message, /nothing/);

  const wrong = (change, ...messages) => {
    const found = refused(apply(project, { ...batch, ...change }), 4, { error: "batch-problems" }).problems.map((p) => p.message);
    assert.equal(found.length, messages.length, found.join("; "));
    messages.forEach((m, i) => assert.match(found[i], m));
  };
  wrong({ board: undefined, read: undefined, say: undefined, ops: undefined }, /^board/, /^read/, /^say/, /^ops/);
  wrong({ say: "  " }, /^say is missing/);
  wrong({ say: "x".repeat(201) }, /over 200/);
  wrong({ ops: [] }, /empty/);
  wrong({ ops: Array(501).fill(card("x")) }, /501/);
  refused(apply(project, "[]"), 4, { error: "batch-problems" });
  assert.deepEqual(contents(root), was);
  // The longest sentence is fine, counted as a reader would.
  ok(apply(project, { ...batch, say: "🙂".repeat(200), ops: [card("Fine")] }));

  refused(board(project, ["new", "--title", " "]), 4, { error: "batch-problems" });
});

test("bad arguments exit 2: no file, no JSON, no command, no title, no such project", () => {
  const project = newProject();
  refused(board(project, ["apply", "--file", path.join(work, "gone.json")]), 2, { error: "unreadable-file" });
  refused(apply(project, "{ not json"), 2, { error: "not-json" });
  for (const args of [[], ["draw"], ["constructor"], ["list", "extra"], ["apply"], ["read"], ["new"], ["find"], ["find", "--name", " "], ["list", "--project", path.join(work, "nowhere")]]) {
    assert.equal(board(project, args).code, 2, args.join(" "));
  }
  assert.equal(fs.existsSync(store.boardsDir(project)), false);
});

test("a board changed since it was read, held by someone, or saved by a newer version is refused with exit 5", () => {
  const project = newProject();
  const { board: made, read } = make(project, "Held");
  const batch = { board: made.id, read, say: "Late.", ops: [card("Late")] };
  store.saveOps(project, made.id, { fingerprint: read, ops: [card("From the page")], by: "page" });
  const was = fs.readFileSync(made.file, "utf8");
  const stale = refused(apply(project, batch), 5, { reason: "stale", next: "Run read again and rebuild the batch." });
  assert.equal(stale.error, "refused");
  refused(apply(project, batch, { flags: ["--dry-run"] }), 5, { reason: "stale" });

  batch.read = ok(board(project, ["read", "--board", made.id])).read;
  store.withBoardLock(project, made.id, "page", () => {
    refused(apply(project, batch), 5, { reason: "locked", next: "Another change is being applied. Wait a few seconds and try again." });
    assert.equal(ok(board(project, ["read", "--board", made.id])).locked, "page");
  });
  assert.equal(fs.readFileSync(made.file, "utf8"), was);
  refused(apply(project, { ...batch, board: "0123456789abcdef" }), 3, { error: "board-not-found" });

  fs.writeFileSync(made.file, was.replace('"version":1', '"version":2'));
  const newer = ok(board(project, ["read", "--board", made.id]));
  assert.equal(newer.readOnly, true);
  for (const flags of [[], ["--dry-run"]]) {
    refused(apply(project, { ...batch, read: newer.read }, { flags }), 5, { reason: "newer", next: "This board was saved by a newer Plan2Code and cannot be changed from here." });
  }
  assert.equal(fs.readFileSync(made.file, "utf8"), was.replace('"version":1', '"version":2'));
});

test("--dry-run says what would happen and writes nothing", () => {
  const project = newProject();
  const planned = ok(board(project, ["new", "--title", "Ideas", "--dry-run"]));
  assert.equal(planned.dryRun, true);
  assert.equal(fs.existsSync(store.boardsDir(project)), false, "not even a folder");
  refused(board(project, ["new", "--title", "x".repeat(81), "--dry-run"]), 4, { error: "batch-problems" });

  const { board: made, read } = make(project, "Ideas");
  assert.deepEqual({ ...planned.board, id: made.id }, made, "the same shape and file name");
  assert.match(ok(board(project, ["new", "--title", "Ideas", "--dry-run"])).board.file, /ideas-2\.canvas$/);
  const batch = { board: made.id, read, say: "Two.", ops: [card("One", { as: "one" }), card("Two"), { op: "board", title: "More" }] };
  const was = contents(root);
  const { names, ...rest } = ok(apply(project, batch, { flags: ["--dry-run"] }));
  assert.deepEqual(rest, { ok: true, dryRun: true, summary: "Added 2 cards, renamed the board" });
  assert.deepEqual(Object.keys(names), ["one"]);
  assert.deepEqual(contents(root), was);
  // The run it stood for says the same.
  assert.equal(ok(apply(project, batch)).summary, rest.summary);
});

test("a starter batch fills a board in one set, and one Undo empties it again", () => {
  const project = newProject();
  const { board: made, read } = make(project, "Key docs");
  write(project, "docs/design.md", "# Design");
  const ops = [
    { op: "board", starter: "key-docs" },
    { op: "add", kind: "region", label: "Design", layout: "column", as: "design" },
    { op: "add", kind: "doc", file: "docs/design.md", place: { in: "design" } },
  ];
  const done = ok(apply(project, { board: made.id, read, say: "Laid out the key docs.", ops }));
  assert.equal(store.readBoard(project, made.id).board.meta.starter, "key-docs");
  assert.equal(store.readSets(project, made.id).length, 1);
  store.undoSet(project, made.id, done.set);
  const { board: now } = store.readBoard(project, made.id);
  assert.deepEqual([now.nodes, now.edges, now.meta.starter], [[], [], undefined]);
});

test("addOnly refuses a batch that changes what is there, and must be true or false", () => {
  const project = newProject();
  const { board: made, read } = make(project, "Up to date");
  const first = ok(apply(project, { board: made.id, read, say: "One.", ops: [card("One", { as: "one" })] }));
  const batch = { board: made.id, read: first.read, say: "More.", addOnly: true, ops: [card("Two"), { op: "edit", id: first.names.one, text: "Mine" }] };
  const was = contents(root);
  for (const flags of [[], ["--dry-run"]]) {
    const { problems } = refused(apply(project, batch, { flags }), 4, { error: "batch-problems" });
    assert.equal(problems.length, 1);
    assert.match(problems[0].message, /"One".*reworded/);
  }
  const wrong = refused(apply(project, { ...batch, addOnly: "yes" }), 4, { error: "batch-problems" });
  assert.deepEqual(wrong.problems.map((p) => p.message), ["addOnly must be true or false"]);
  assert.deepEqual(contents(root), was);
  ok(apply(project, { ...batch, ops: [card("Two")] }));
  assert.equal(ok(board(project, ["read", "--board", made.id])).items.length, 2);
});

test("in an unattended run new and apply are refused with the report's line, and reading works", () => {
  const project = newProject();
  const { board: made, read } = make(project, "Left alone");
  // A board someone dropped in, with no id yet: even a listing gives it none here.
  write(store.boardsDir(project), "by-hand.canvas", '{"nodes":[],"edges":[]}');
  const was = contents(root);
  const env = { PLAN2CODE_UNATTENDED: "1" };
  const batch = { board: made.id, read, say: "No.", ops: [card("No")] };
  for (const flags of [[], ["--dry-run"]]) {
    refused(apply(project, batch, { flags, env }), 5, { reason: "unattended", line: LINE });
    refused(board(project, ["new", "--title", "No", ...flags], { env }), 5, { reason: "unattended", line: LINE });
  }
  // Refused before the batch is looked at.
  refused(board(project, ["apply", "--file", path.join(work, "gone.json")], { env }), 5, { reason: "unattended" });
  assert.equal(ok(board(project, ["read", "--board", made.id], { env })).read, read);
  const listed = ok(board(project, ["list"], { env })).boards;
  assert.deepEqual(listed.map((b) => [b.title, b.id, b.broken ?? false]).sort(), [["Left alone", made.id, false], ["by-hand.canvas", null, true]]);
  assert.equal(ok(board(project, ["find", "--name", "left"], { env })).boards.length, 1);
  assert.deepEqual(contents(root), was);
  // Any other value is not the signal, and an attended listing takes the dropped board in.
  assert.equal(ok(board(project, ["list"], { env: { PLAN2CODE_UNATTENDED: "0" } })).boards.every((b) => b.id), true);
});

test("in a subfolder of a repository it works on the repository's boards, as the console does", () => {
  const project = newProject();
  fs.mkdirSync(path.join(project, ".git"));
  write(project, ".git/HEAD", "ref: refs/heads/main\n");
  write(project, "packages/app/x.txt", "x");
  const sub = path.join(project, "packages", "app");
  const made = make(project, "Shared").board;
  assert.deepEqual(ok(board(sub, ["list"])).boards.map((b) => b.id), [made.id]);
  assert.equal(ok(board(work, ["read", "--board", made.id, "--project", sub])).board.id, made.id);
  make(sub, "From below");
  assert.deepEqual(store.listBoards(project).map((b) => b.title).sort(), ["From below", "Shared"]);
  assert.equal(fs.existsSync(store.boardsDir(sub)), false);
});

test("a board in both folders is one again before a command reads it, and not in an unattended run", () => {
  const project = newProject();
  const { board: made } = make(project, "Both");
  const kept = path.join(project, ".plan2code", "boards", "both.canvas");
  fs.mkdirSync(path.dirname(kept), { recursive: true });
  fs.copyFileSync(made.file, kept);
  const files = () => ok(board(project, ["list"], { env: { PLAN2CODE_UNATTENDED: "1" } })).boards.map((b) => b.file);
  assert.deepEqual(files(), [kept]);
  assert.ok(fs.existsSync(made.file), "nothing is moved in an unattended run");
  assert.equal(ok(board(project, ["read", "--board", made.id])).board.file, kept);
  assert.equal(fs.existsSync(made.file), false);
});

test("list, find and read say which boards are kept, and a kept one is changed where it is", () => {
  const project = newProject();
  const { board: made } = make(project, "Shared plan", "--feature", "canvas");
  const own = make(project, "Own plan").board;
  const file = keep(project, made.id);
  assert.equal(file, path.join(project, ".plan2code", "boards", "shared-plan.canvas"));

  const found = (...args) => ok(board(project, args)).boards.map((b) => [b.title, b.kept]);
  assert.deepEqual(found("list"), [["Shared plan", true], ["Own plan", false]]);
  assert.deepEqual(found("find", "--name", "plan"), [["Shared plan", true], ["Own plan", false]]);
  assert.deepEqual(found("find", "--feature", "canvas"), [["Shared plan", true]]);
  assert.equal(ok(board(project, ["read", "--board", own.id])).board.kept, false);
  const got = ok(board(project, ["read", "--board", made.id]));
  assert.deepEqual(got.board, { ...made, file, kept: true });

  const done = ok(apply(project, { board: made.id, read: got.read, say: "Added one.", ops: [card("One")] }));
  assert.deepEqual(done.board, got.board);
  assert.match(fs.readFileSync(file, "utf8"), /One/);
  assert.equal(fs.existsSync(made.file), false, "no private copy comes back");
});

test("a kept board whose write would go through a link is refused as outside, and nothing changes", () => {
  const project = newProject();
  const { board: made } = make(project, "Linked");
  const file = keep(project, made.id);
  const read = store.readBoard(project, made.id).fingerprint;
  const was = fs.readFileSync(file, "utf8");
  const elsewhere = path.join(work, "elsewhere");
  fs.mkdirSync(elsewhere);
  // The save writes beside the board first, under a name with the script's own
  // process id in it, so the link is planted from inside that process.
  const plant = write(work, "plant.mjs", `import fs from "node:fs";\nfs.symlinkSync(${JSON.stringify(elsewhere)}, \`\${${JSON.stringify(file)}}.\${process.pid}.tmp\`, "junction");\n`);
  const batch = { board: made.id, read, say: "No.", ops: [card("No")] };
  const r = refused(apply(project, batch, { env: { NODE_OPTIONS: `--import=${pathToFileURL(plant).href}` } }), 5, { error: "refused", reason: "outside" });
  assert.match(r.next, /tell the person/);
  assert.equal(fs.readFileSync(file, "utf8"), was);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  assert.deepEqual(store.readSets(project, made.id), [], "no set for a change that did not happen");
});

test("read and add give board links: the title filled in, and gone once no board has the id", () => {
  const project = newProject();
  const target = make(project, "File format");
  const home = make(project, "Home");
  const add = (more) => ({ board: home.board.id, read: ok(board(project, ["read", "--board", home.board.id])).read, say: "Linked it.", ops: [{ op: "add", kind: "board", ...more }] });
  ok(apply(project, add({ board: target.board.id })));
  ok(apply(project, add({ board: target.board.id, text: "My words" })));
  const items = ok(board(project, ["read", "--board", home.board.id])).items;
  assert.deepEqual(items.map((i) => [i.kind, i.board, i.text, i.gone, i.look]), [
    ["board", target.board.id, "File format", undefined, undefined],
    ["board", target.board.id, "My words", undefined, undefined],
  ]);
  const r = refused(apply(project, add({ board: "f".repeat(16) })), 4, { error: "batch-problems" });
  assert.match(r.problems[0].message, /no board with the id/);
  fs.rmSync(target.board.file);
  assert.equal(ok(board(project, ["read", "--board", home.board.id])).items[0].gone, true);
});
