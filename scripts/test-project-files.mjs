// Web console tests, the project's own files as a board shows them:
// project-files.mjs (the one way in, the facts, the search) and the read routes
// of board-routes.mjs that serve them, called in this process. Nothing here may
// write in the project. No browser and no server.
// Run with: node --test scripts/test-project-files.mjs

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { recordWrites } from "./board-write-recorder.mjs";
// Also gives every git here a config of its own.
import { tmp } from "./skill-script-helpers.mjs";

const KB = 1024;
const ID = "0123456789abcdef";

// The board store reads its folder once, at load, so it is set before the import.
let root;
let files;
let store;
let routes;
let count = 0;
before(async () => {
  root = fs.realpathSync.native(tmp("project-files"));
  process.env.PLAN2CODE_BOARDS_DIR = path.join(root, "boards");
  process.env.PLAN2CODE_CONSOLE_HOME = path.join(root, "home");
  files = await import("../src/web-console/project-files.mjs");
  store = await import("../src/web-console/board-store.mjs");
  const { boardRoutes } = await import("../src/web-console/board-routes.mjs");
  // A response is only what the route hands to json() or send().
  const json = (res, status, body) => Object.assign(res, { status, body });
  const send = (res, status, body, type, headers) => Object.assign(res, { status, body, type, headers });
  routes = boardRoutes({ json, send });
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

function write(dir, file, data = "x") {
  const full = path.join(dir, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, data);
  return full;
}

const git = (dir, ...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: dir, stdio: "pipe" });

function newProject(contents = {}, { repo = false } = {}) {
  const dir = path.join(root, `project-${++count}`);
  fs.mkdirSync(dir);
  if (repo) git(dir, "init", "-q");
  for (const [file, data] of Object.entries(contents)) write(dir, file, data);
  return dir;
}

// A file link, or false where this machine does not allow one.
function fileLink(t, target, at) {
  try {
    fs.symlinkSync(target, at, "file");
    return true;
  } catch (e) {
    if (e.code !== "EPERM") throw e;
    t.skip("file links need admin rights here");
    return false;
  }
}

// Everything under a folder, .git included, as { path: bytes }.
function snapshot(dir) {
  const all = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    all[path.relative(dir, file)] = entry.isFile() ? fs.readFileSync(file, "hex") : "folder";
  }
  return all;
}

function call(project, pathname, query = {}) {
  const url = new URL(pathname, "http://127.0.0.1");
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  const res = {};
  routes.find((r) => r.path === pathname && r.method === "GET").run({ headers: {} }, res, { project, worktree: () => null }, url);
  return res;
}

const paths = (found) => found.map((f) => f.path);
const title = (project, file) => files.fileFacts(project, [file])[0].title;

/* ---------------------------------------------------------- the one way in */

test("a file of the project is reached, with its real path", () => {
  const project = newProject({ "docs/a.md": "A" });
  assert.equal(files.projectFile(project, "docs/a.md"), path.join(project, "docs", "a.md"));
  assert.equal(files.locateFile(project, "docs/a.md").stat.size, 1);
});

test("refused: a path that climbs out, is absolute, has a backslash or a null byte", () => {
  const project = newProject({ "docs/a.md": "A" });
  write(root, "outside.md", "secret");
  for (const file of ["../outside.md", "docs/../../outside.md", "docs/../docs/a.md", path.join(root, "outside.md").replaceAll("\\", "/"), "/etc/passwd", "~/a.md", "docs\\a.md", "docs/a.md\0", "", "  "]) {
    assert.deepEqual(files.locateFile(project, file), { refused: "outside" }, JSON.stringify(file));
    assert.equal(files.projectFile(project, file), null, JSON.stringify(file));
  }
});

test("refused: anything under .git, in any case", () => {
  const project = newProject({ ".git/config": "x", "sub/.git/notes.md": "x", ".github/a.md": "x" });
  for (const file of [".git/config", ".GIT/config", ".Git/config", "sub/.git/notes.md", "sub/.gIt/notes.md"]) {
    assert.deepEqual(files.locateFile(project, file), { refused: "outside" }, file);
  }
  assert.ok(files.projectFile(project, ".github/a.md"), "a name that only starts like it is fine");
});

test("a folder and a file that is not there are no file", () => {
  const project = newProject({ "docs/a.md": "A" });
  for (const file of ["docs", "docs/", "nothing.md", "docs/a.md/more"]) {
    assert.deepEqual(files.locateFile(project, file), { refused: "missing" }, file);
  }
});

test("a folder link that leads out of the project is refused, and one that stays inside works", () => {
  const away = newProject({ "secret.md": "secret", ".keep/x": "x" });
  const project = newProject({ "docs/a.md": "A", ".git/config": "x" });
  fs.symlinkSync(away, path.join(project, "out"), "junction");
  fs.symlinkSync(path.join(project, "docs"), path.join(project, "in"), "junction");
  fs.symlinkSync(path.join(project, ".git"), path.join(project, "dotgit"), "junction");
  assert.deepEqual(files.locateFile(project, "out/secret.md"), { refused: "outside" });
  assert.deepEqual(files.locateFile(project, "dotgit/config"), { refused: "outside" }, "a link cannot spell .git another way");
  assert.equal(files.projectFile(project, "in/a.md"), path.join(project, "docs", "a.md"));
});

test("a project reached through a link still gives its files", () => {
  const project = newProject({ "a.md": "A" });
  const link = path.join(root, "linked-project");
  fs.symlinkSync(project, link, "junction");
  assert.equal(files.projectFile(link, "a.md"), path.join(project, "a.md"));
});

test("a file link that leads out of the project is refused, and one that stays inside works", (t) => {
  const away = newProject({ "secret.md": "secret" });
  const project = newProject({ "a.md": "A" });
  if (!fileLink(t, path.join(away, "secret.md"), path.join(project, "out.md"))) return;
  assert.ok(fileLink(t, path.join(project, "a.md"), path.join(project, "in.md")));
  assert.deepEqual(files.locateFile(project, "out.md"), { refused: "outside" });
  assert.equal(files.projectFile(project, "in.md"), path.join(project, "a.md"));
});

/* ------------------------------------------------------------------ facts */

test("facts: one entry per path, with its kind, stamp, missing and ignored", () => {
  const project = newProject({ ".gitignore": "private.md\n", "a.md": "A", "b.markdown": "BB", "p.html": "<title>Page</title>", "q.HTM": "", "i.PNG": "123", "private.md": "x" }, { repo: true });
  const asked = ["a.md", "b.markdown", "p.html", "q.HTM", "i.PNG", "private.md", "gone.md", "../out.md"];
  const facts = files.fileFacts(project, asked);
  assert.deepEqual(facts.map((f) => f.path), asked);
  assert.deepEqual(facts.map((f) => f.kind), ["doc", "doc", "page", "page", "picture", "doc", "doc", "doc"]);
  assert.deepEqual(facts.map((f) => f.missing), [false, false, false, false, false, false, true, true]);
  assert.deepEqual(facts.map((f) => f.ignored), [false, false, false, false, false, true, false, false]);
  assert.deepEqual(facts.map((f) => f.title), ["", "", "Page", "", "", "", "", ""]);
  const stat = fs.statSync(path.join(project, "i.PNG"));
  assert.equal(facts[4].stamp, `${Math.floor(stat.mtimeMs)}-3`);
  assert.equal(facts[6].stamp, "");
  assert.deepEqual(files.fileFacts(project, []), []);
});

test("facts: a path with a null byte is a missing file, and the others are still answered", () => {
  const project = newProject({ "a.md": "A" }, { repo: true });
  const facts = files.fileFacts(project, ["a.md", "x\0y/b.md"]);
  assert.deepEqual(facts.map((f) => f.missing), [false, true]);
});

test("facts: a path git will not take does not hide the other marks", () => {
  const project = newProject({ ".gitignore": "private.md\n", "private.md": "x", "b.md": "B" }, { repo: true });
  const [hidden] = files.fileFacts(project, ["private.md", "b.md", ":(bad)x.md"]);
  assert.equal(hidden.ignored, true);
});

test("facts: outside a repository nothing is ignored", () => {
  const project = newProject({ ".gitignore": "a.md\n", "a.md": "A" });
  assert.equal(files.fileFacts(project, ["a.md"])[0].ignored, false);
});

test("facts: git is asked about ignored paths again after 30 seconds, or for another list", (t) => {
  const project = newProject({ "a.md": "A", "b.md": "B" }, { repo: true });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const ignored = (list) => files.fileFacts(project, list)[0].ignored;
  assert.equal(ignored(["a.md"]), false);
  write(project, ".gitignore", "a.md\n");
  assert.equal(ignored(["a.md"]), false, "the answer is kept");
  assert.equal(ignored(["a.md", "b.md"]), true, "another list is asked");
  t.mock.timers.tick(30_001);
  assert.equal(ignored(["a.md"]), true);
});

test("titles: entities decoded, spaces folded, cut at 120 characters", () => {
  const project = newProject({
    "e.html": '<html><head><TITLE data-x="1">\n  Fish &amp; &lt;Chips&gt;\t&quot;&#65;&#x42;&apos; &ndash;\r\n  &bogus; &#0;  </title >',
    "long.html": `<title>${"a".repeat(200)}</title>`,
    "astral.html": `<title>${"\u{1F600}".repeat(130)}</title>`,
    "none.html": "<h1>No title</h1>",
  });
  assert.equal(title(project, "e.html"), "Fish & <Chips> \"AB' \u2013 &bogus; &#0;");
  assert.equal(title(project, "long.html"), "a".repeat(120));
  assert.equal(title(project, "astral.html"), "\u{1F600}".repeat(120), "counted in characters, none cut in half");
  assert.equal(title(project, "none.html"), "");
  write(project, "less.html", "<title>Tabs < spaces</title>");
  assert.equal(title(project, "less.html"), "Tabs < spaces");
});

test("titles: only the first 64 KB of a page is read", () => {
  const tag = "<title>Near</title>";
  const project = newProject({
    "inside.html": " ".repeat(64 * KB - tag.length) + tag,
    "past.html": " ".repeat(64 * KB - tag.length + 1) + tag,
  });
  assert.equal(title(project, "inside.html"), "Near");
  assert.equal(title(project, "past.html"), "");
});

test("titles: read again only when the stamp changed", () => {
  const project = newProject();
  const at = new Date("2026-01-01T00:00:00Z");
  const put = (text, time = at) => fs.utimesSync(write(project, "p.html", `<title>${text}</title>`), time, time);
  put("One");
  assert.equal(title(project, "p.html"), "One");
  put("Two"); // the same size and time, so the same stamp
  assert.equal(title(project, "p.html"), "One");
  put("Two", new Date("2026-01-02T00:00:00Z"));
  assert.equal(title(project, "p.html"), "Two");
});

/* ----------------------------------------------------------------- search */

const SEARCHED = {
  ".gitignore": "specs/\nspecs--completed/\nbuild/\nnode_modules/\n",
  "README.md": "x",
  "docs/page.html": "x",
  "docs/logo.svg": "x",
  "src/code.js": "x",
  "ideas.canvas": "x",
  "specs/one/overview.md": "x",
  "specs/one/prototype.html": "x",
  "specs--completed/two/shot.png": "x",
  "build/out.md": "x",
  "node_modules/pkg/readme.md": "x",
  ".plan2code/boards/note.md": "x",
  [`.plan2code/boards/${ID}.pictures/p.jpg`]: "x",
  "sub/.plan2code/boards/other.png": "x",
};
const LISTED = ["README.md", "docs/logo.svg", "docs/page.html", "specs/one/overview.md", "specs/one/prototype.html", "specs--completed/two/shot.png"];

test("search with git: tracked and new files, ignored specs/ folders too, never boards or other ignored files", () => {
  const project = newProject(SEARCHED, { repo: true });
  write(project, "staged.md");
  write(project, "deleted.md");
  git(project, "add", "README.md", "staged.md", "deleted.md");
  git(project, "add", "-f", ".plan2code");
  fs.rmSync(path.join(project, "deleted.md"));
  assert.deepEqual(paths(files.findFiles(project, "")).sort(), [...LISTED, "staged.md"].sort());
  assert.deepEqual(files.findFiles(project, "logo"), [{ path: "docs/logo.svg", kind: "picture" }]);
  assert.deepEqual(files.findFiles(project, "proto"), [{ path: "specs/one/prototype.html", kind: "page" }]);
  assert.deepEqual(files.findFiles(project, "readme"), [{ path: "README.md", kind: "doc" }]);
});

test("search without git: the project is walked, skipping node_modules and dot folders", () => {
  const project = newProject({ ...SEARCHED, ".hidden/h.md": "x" });
  assert.deepEqual(paths(files.findFiles(project, undefined)).sort(), [...LISTED, "build/out.md"].sort());
});

test("search without git stops after 20,000 files", (t) => {
  const project = newProject({ "in.md": "x", "out.md": "x" });
  const names = [...Array.from({ length: 19_999 }, (_, i) => `f${i}.txt`), "in.md", "out.md"];
  t.mock.method(fs, "readdirSync", () => names.map((name) => ({ name, isDirectory: () => false })));
  assert.deepEqual(paths(files.findFiles(project, "")), ["in.md"]);
});

test("search: a link that leads out is not listed", () => {
  const away = newProject({ "secret.md": "x" });
  for (const repo of [true, false]) {
    const project = newProject({ "a.md": "x", "specs/b.md": "x" }, { repo });
    fs.symlinkSync(away, path.join(project, "specs", "out"), "junction");
    fs.symlinkSync(away, path.join(project, "linked"), "junction");
    assert.deepEqual(paths(files.findFiles(project, "")), ["a.md", "specs/b.md"], `repo: ${repo}`);
  }
});

test("search: every word in any case; a match in the name first, then the shortest path, then by name", () => {
  const project = newProject(Object.fromEntries(["plan/readme.md", "notes/plan.md", "a/plan-b.md", "z/plan-a.md", "plan.md", "other.md"].map((f) => [f, "x"])));
  assert.deepEqual(paths(files.findFiles(project, "PLAN")), ["plan.md", "z/plan-a.md", "a/plan-b.md", "notes/plan.md", "plan/readme.md"]);
  assert.deepEqual(paths(files.findFiles(project, "  Read   plan ")), ["plan/readme.md"]);
  assert.deepEqual(files.findFiles(project, "plan nothing"), []);
});

test("search: at most 50, the best ones", () => {
  const project = newProject(Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`n${String(i).padStart(2, "0")}.md`, "x"])));
  const found = paths(files.findFiles(project, "n"));
  assert.equal(found.length, 50);
  assert.deepEqual([found[0], found[49]], ["n00.md", "n49.md"]);
});

test("search: the list of files is kept for 10 seconds", (t) => {
  const project = newProject({ "a.md": "x" });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  assert.deepEqual(paths(files.findFiles(project, "")), ["a.md"]);
  write(project, "b.md");
  assert.deepEqual(paths(files.findFiles(project, "")), ["a.md"]);
  t.mock.timers.tick(10_001);
  assert.deepEqual(paths(files.findFiles(project, "")), ["a.md", "b.md"]);
});

/* ------------------------------------------------------------- the routes */

test("GET /board/doc: 512 KB at most, cut at a line end", () => {
  const line = `${"a".repeat(99)}\n`;
  const long = line.repeat(6000); // 600,000 bytes
  const exact = "b".repeat(512 * KB);
  const project = newProject({ "long.md": long, "exact.md": exact, "one-line.md": `${exact}more` });
  const cut = call(project, "/board/doc", { path: "long.md" });
  assert.equal(cut.status, 200);
  assert.equal(cut.body.cut, true);
  assert.equal(cut.body.text, line.repeat(Math.floor((512 * KB) / line.length)));
  assert.equal(cut.body.stamp, files.fileFacts(project, ["long.md"])[0].stamp);
  const whole = call(project, "/board/doc", { path: "exact.md" }).body;
  assert.deepEqual([whole.cut, whole.text === exact], [false, true], "exactly 512 KB is whole");
  const unbroken = call(project, "/board/doc", { path: "one-line.md" }).body;
  assert.deepEqual([unbroken.cut, unbroken.text === exact], [true, true], "no line end to cut at");
});

test("GET /board/image: 10 MB at most, by ending, never run", () => {
  const project = newProject({ "max.png": Buffer.alloc(10 * KB * KB), "big.png": Buffer.alloc(10 * KB * KB + 1), "v.SVG": "<svg/>", "a.md": "x" });
  const max = call(project, "/board/image", { path: "max.png", stamp: "1" });
  assert.deepEqual([max.status, max.type, max.body.length], [200, "image/png", 10 * KB * KB]);
  assert.deepEqual(max.headers, { "content-security-policy": "sandbox; default-src 'none'", "x-content-type-options": "nosniff", "cache-control": "no-cache" });
  assert.equal(call(project, "/board/image", { path: "v.SVG" }).type, "image/svg+xml");
  const big = call(project, "/board/image", { path: "big.png" });
  assert.deepEqual([big.status, big.body], [409, { ok: false, refused: "tooBig" }]);
  assert.equal(call(project, "/board/image", { path: "a.md" }).status, 400);
});

test("GET /board/doc and /board/image: a missing file is 404, one outside the project 409", () => {
  const project = newProject({ ".git/x.md": "x", "a.html": "x" });
  for (const [route, ending] of [["/board/doc", "md"], ["/board/image", "png"]]) {
    const missing = call(project, route, { path: `gone.${ending}` });
    assert.deepEqual([missing.status, missing.body], [404, { ok: false, refused: "missing" }], route);
    for (const file of [`../out.${ending}`, `.git/x.${ending}`]) {
      const out = call(project, route, { path: file });
      assert.deepEqual([out.status, out.body], [409, { ok: false, refused: "outside" }], `${route} ${file}`);
    }
  }
  assert.equal(call(project, "/board/doc", { path: "a.html" }).status, 400);
});

test("GET /board/find-file and /board/files: the search, and the facts of a board's project files", () => {
  const project = newProject({ "a.md": "x", "p.png": "x" });
  assert.deepEqual(call(project, "/board/find-file", { q: "a.md" }).body, { ok: true, files: [{ path: "a.md", kind: "doc" }] });
  const { meta } = store.createBoard(project, { title: "Files" }).board;
  const pasted = store.addPicture(project, meta.id, Buffer.from([0xff, 0xd8, 0xff, 0xe0])).file;
  const ops = [
    { op: "add", kind: "doc", file: "a.md" },
    { op: "add", kind: "doc", file: "a.md" },
    { op: "add", kind: "image", file: "p.png" },
    { op: "add", kind: "image", file: pasted },
    { op: "add", kind: "text" },
  ];
  store.saveOps(project, meta.id, { fingerprint: store.readBoard(project, meta.id).fingerprint, ops, by: "page" });
  const res = call(project, "/board/files", { id: meta.id });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.files, files.fileFacts(project, ["a.md", "p.png"]));
  assert.deepEqual(Object.keys(res.body), ["ok", "files", "canRun"]);
  assert.equal(call(project, "/board/files", { id: "f".repeat(16) }).status, 404);
});

/* ------------------------------------------------------------- read only */

test("nothing here writes in the project", () => {
  const project = newProject({ ".gitignore": "specs/\n", "a.md": "x", "p.html": "<title>P</title>", "i.png": "x", "specs/s.md": "x", ".plan2code/boards/b.canvas": "{}" }, { repo: true });
  git(project, "add", "-A");
  git(project, "commit", "-qm", "first");
  // A changed time alone makes a plain git status rewrite its index.
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(project, "a.md"), later, later);
  const bare = newProject({ "a.md": "x" });
  const was = [snapshot(project), snapshot(bare)];
  const recorders = [recordWrites(project), recordWrites(bare)];
  try {
    for (const dir of [project, bare]) {
      files.ignoredPaths(dir, ["a.md", "specs/s.md"]);
      files.boardGitFacts(dir);
      files.everCommitted(dir, "a.md");
      files.stampOf(files.locateFile(dir, "a.md").stat);
      files.readStart(files.projectFile(dir, "a.md"), 10);
      files.fileFacts(dir, ["a.md", "p.html", "i.png", "gone.md"]);
      files.findFiles(dir, "md");
      call(dir, "/board/doc", { path: "a.md" });
      call(dir, "/board/image", { path: "i.png" });
      call(dir, "/board/find-file", { q: "a" });
    }
  } finally {
    for (const recorder of recorders.reverse()) recorder.stop();
  }
  assert.deepEqual(recorders.flatMap((r) => r.paths), []);
  assert.deepEqual([snapshot(project), snapshot(bare)], was, "git wrote nothing either");
});
