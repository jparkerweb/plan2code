// Tests for src/web-console/git-diff.mjs, the reader behind the git board's
// diff window: one listed file's whole diff, or the reason it has none.
//
// It runs against real throwaway repositories. skill-script-helpers.mjs comes
// first: it scrubs the git config for the whole process.

import { gitInit, gitIn, write, tmp, copyFixture, fixtureCleanup } from "./skill-script-helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DIFF_MAX_BYTES, readFileDiff } from "../src/web-console/git-diff.mjs";

test.after(fixtureCleanup);

const WINDOWS = process.platform === "win32";
const LINES = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
const BODY = `${LINES.join("\n")}\n`;
const EDITED = BODY.replace("line 20\n", "line twenty\n");

// A repo whose first commit holds `files` ({ name: text or Buffer }).
function repoWith(name, files) {
  const repo = copyFixture(name, "empty", (dir) => gitInit(dir));
  const g = gitIn(repo);
  for (const [file, content] of Object.entries(files)) write(repo, file, content);
  g("add", "-A");
  g("commit", "-q", "-m", "first");
  return { repo, g };
}

const hunkLines = (diff) => diff.slice(diff.indexOf("\n@@ ") + 1).split("\n").slice(1, -1);
// The two sides a whole-file diff stands for.
const side = (diff, sign) =>
  hunkLines(diff)
    .filter((l) => l[0] === " " || l[0] === sign)
    .map((l) => l.slice(1));

function shape(result, want) {
  const got = Object.fromEntries(Object.keys(want).map((k) => [k, result[k]]));
  assert.deepEqual(got, want, JSON.stringify(result).slice(0, 400));
}
const refused = (result, error = "not-listed") => {
  assert.equal(result.ok, false);
  assert.equal(result.error, error);
  assert.ok(result.message);
  assert.equal("diff" in result, false);
};

/* ------------------------------------------------- the kinds of change */

test("diff: a modified file comes back whole, with every unchanged line", async () => {
  const { repo } = repoWith("gd-mod", { "src/a.txt": BODY });
  write(repo, "src/a.txt", EDITED);
  const r = await readFileDiff(repo, "src/a.txt");
  shape(r, { ok: true, path: "src/a.txt", oldPath: null, state: "modified", kind: "text", added: 1, removed: 1 });
  assert.ok(Math.abs(Date.now() - Date.parse(r.at)) < 60_000);
  assert.match(r.diff, /^diff --git a\/src\/a\.txt b\/src\/a\.txt\n/);
  assert.equal(r.diff.split("\n@@ ").length, 2, "one hunk");
  assert.deepEqual(side(r.diff, "-"), BODY.split("\n").slice(0, -1));
  assert.deepEqual(side(r.diff, "+"), EDITED.split("\n").slice(0, -1));
});

test("diff: a file staged and then edited again is compared as it is on disk", async () => {
  const { repo, g } = repoWith("gd-staged", { "a.txt": BODY });
  write(repo, "a.txt", BODY.replace("line 3\n", "staged\n"));
  g("add", "a.txt");
  write(repo, "a.txt", BODY.replace("line 3\n", "on disk\n"));
  const r = await readFileDiff(repo, "a.txt");
  shape(r, { kind: "text", added: 1, removed: 1 });
  assert.ok(r.diff.includes("\n+on disk\n"));
  assert.equal(r.diff.includes("staged"), false);
});

test("diff: lines that look like diff headers are counted as lines", async () => {
  const { repo } = repoWith("gd-signs", { "a.txt": "keep\n-- old\n\n@@ x\n" });
  write(repo, "a.txt", "keep\n++ new\n\n@@ x\ndiff --git a/x b/x\n");
  shape(await readFileDiff(repo, "a.txt"), { kind: "text", added: 2, removed: 1 });
});

test("diff: deleted, new and unchanged files are refused", async () => {
  const { repo, g } = repoWith("gd-refused", { "gone.txt": BODY, "same.txt": "same\n" });
  fs.rmSync(path.join(repo, "gone.txt"));
  write(repo, "new.txt", "new\n");
  g("add", "new.txt");
  write(repo, "loose.txt", "loose\n");
  for (const file of ["gone.txt", "new.txt", "same.txt", "loose.txt", "nowhere.txt"]) refused(await readFileDiff(repo, file));
});

test("diff: a file in a conflict is refused", async () => {
  const { repo, g } = repoWith("gd-conflict", { "a.txt": "one\n" });
  g("checkout", "-q", "-b", "other");
  write(repo, "a.txt", "theirs\n");
  g("commit", "-q", "-am", "theirs");
  g("checkout", "-q", "main");
  write(repo, "a.txt", "ours\n");
  g("commit", "-q", "-am", "ours");
  assert.throws(() => g("merge", "-q", "other"));
  refused(await readFileDiff(repo, "a.txt"));
});

test("diff: a renamed file is read under both names, however much it changed", async () => {
  const names = ["plain", "small", "rewritten", "indented"];
  const { repo, g } = repoWith("gd-rename", Object.fromEntries(names.map((n) => [`${n}.txt`, `${n}\n${BODY}`])));
  for (const n of names) g("mv", `${n}.txt`, `${n}-new.txt`);
  write(repo, "small-new.txt", `small\n${EDITED}`);
  // Rewritten on disk after the rename was staged: git still lists a rename.
  write(repo, "rewritten-new.txt", "all\nnew\nwords\n");
  write(repo, "indented-new.txt", `indented\n${LINES.map((l) => `  ${l}`).join("\n")}\n`);

  const renamed = (n) => ({ ok: true, path: `${n}-new.txt`, oldPath: `${n}.txt`, state: "renamed" });
  shape(await readFileDiff(repo, "plain-new.txt"), { ...renamed("plain"), kind: "mode-only", added: 0, removed: 0, diff: null });
  const small = await readFileDiff(repo, "small-new.txt");
  shape(small, { ...renamed("small"), kind: "text", added: 1, removed: 1 });
  assert.match(small.diff, /^diff --git a\/small\.txt b\/small-new\.txt\n/);
  const rewritten = await readFileDiff(repo, "rewritten-new.txt");
  shape(rewritten, { ...renamed("rewritten"), kind: "text", added: 3, removed: 41 });
  assert.equal(rewritten.diff.match(/^diff --git /gm).length, 1, "one section with both names");
  shape(await readFileDiff(repo, "indented-new.txt", { ignoreSpace: true }), { ...renamed("indented"), kind: "whitespace-only", diff: null });
  shape(await readFileDiff(repo, "plain-new.txt", { ignoreSpace: true }), { ...renamed("plain"), kind: "mode-only", diff: null });
  refused(await readFileDiff(repo, "small.txt"));
});

test("diff: a copy is compared with the file it was copied from", async () => {
  const { repo, g } = repoWith("gd-copy", { "a.txt": BODY });
  g("config", "status.renames", "copies");
  write(repo, "b.txt", EDITED);
  write(repo, "a.txt", BODY.replace("line 1\n", "first\n"));
  g("add", "-A");
  shape(await readFileDiff(repo, "b.txt"), { ok: true, path: "b.txt", oldPath: "a.txt", state: "renamed", kind: "text", added: 1, removed: 1 });
});

test("diff: whitespace and line endings only", async () => {
  const { repo } = repoWith("gd-space", { "space.txt": BODY, "eol.txt": BODY, "mixed.txt": BODY });
  write(repo, "space.txt", BODY.replace("line 5\n", "line   5\n"));
  write(repo, "eol.txt", BODY.replace(/\n/g, "\r\n"));
  write(repo, "mixed.txt", EDITED.replace("line 5\n", "\tline 5\n"));
  shape(await readFileDiff(repo, "space.txt"), { kind: "text", added: 1, removed: 1 });
  shape(await readFileDiff(repo, "space.txt", { ignoreSpace: true }), { kind: "whitespace-only", diff: null });
  const eol = await readFileDiff(repo, "eol.txt");
  shape(eol, { kind: "text", added: 40, removed: 40 });
  assert.ok(eol.diff.includes("+line 1\r\n"), "the line ending is in the text");
  shape(await readFileDiff(repo, "eol.txt", { ignoreSpace: true }), { kind: "whitespace-only", diff: null });
  shape(await readFileDiff(repo, "mixed.txt"), { kind: "text", added: 2, removed: 2 });
  shape(await readFileDiff(repo, "mixed.txt", { ignoreSpace: true }), { kind: "text", added: 1, removed: 1 });
});

test("diff: a file committed with CRLF is compared the way the commit takes it", async () => {
  const crlf = (text) => text.replace(/\n/g, "\r\n");
  const files = { "edit.txt": BODY, "plain.txt": `plain\n${BODY}`, "moved.txt": `moved\n${BODY}`, ".env": BODY };
  const { repo, g } = repoWith("gd-crlf", Object.fromEntries(Object.entries(files).map(([n, text]) => [n, crlf(text)])));
  write(repo, "edit.txt", crlf(EDITED));
  write(repo, ".env", crlf(EDITED));
  g("mv", "plain.txt", "plain-new.txt");
  g("mv", "moved.txt", "moved-new.txt");
  write(repo, "moved-new.txt", crlf(`moved\n${EDITED}`));
  const check = async (how) => {
    const edit = await readFileDiff(repo, "edit.txt");
    shape(edit, { kind: "text", added: 1, removed: 1 });
    assert.ok(edit.diff.includes("\n line 1\r\n"), `${how}: an unchanged line keeps its ending`);
    shape(await readFileDiff(repo, ".env"), { kind: "hidden", added: 1, removed: 1 });
    shape(await readFileDiff(repo, "plain-new.txt"), { kind: "mode-only", oldPath: "plain.txt" });
    shape(await readFileDiff(repo, "moved-new.txt"), { kind: "text", oldPath: "moved.txt", added: 1, removed: 1 });
  };
  // Git leaves such a file's line endings alone, whatever these say.
  g("config", "core.autocrlf", "true");
  await check("core.autocrlf");
  g("config", "core.autocrlf", "false");
  write(repo, ".gitattributes", "* text=auto\n");
  await check("text=auto");
});

test("diff: no newline at the end of the file", async () => {
  const { repo } = repoWith("gd-noeol", { "a.txt": "one\ntwo\n" });
  write(repo, "a.txt", "one\ntwo");
  const r = await readFileDiff(repo, "a.txt");
  shape(r, { kind: "text", added: 1, removed: 1 });
  assert.ok(r.diff.includes("\\ No newline at end of file"));
});

test("diff: only the permissions changed", async () => {
  const { repo, g } = repoWith("gd-mode", { "run.sh": "echo hi\n" });
  g("update-index", "--chmod=+x", "run.sh");
  const want = { ok: true, oldPath: null, state: "modified", kind: "mode-only", added: 0, removed: 0, diff: null };
  shape(await readFileDiff(repo, "run.sh"), want);
  shape(await readFileDiff(repo, "run.sh", { ignoreSpace: true }), want);
});

/* ----------------------------------------------- limits and odd cases */

test("diff: a file that became a link is named, not shown as two files", async () => {
  const { repo, g } = repoWith("gd-type", { "a.txt": "one\n", "b.txt": "target\n" });
  // Without core.symlinks the link is a plain file on disk, so Windows can run this too.
  g("config", "core.symlinks", "false");
  g("update-index", "--cacheinfo", `120000,${g("rev-parse", "HEAD:b.txt").trim()},a.txt`);
  for (const ignoreSpace of [false, true]) {
    shape(await readFileDiff(repo, "a.txt", { ignoreSpace }), { ok: true, state: "modified", kind: "type-changed", diff: null });
  }
});

test("diff: a binary file has no lines", async () => {
  const { repo } = repoWith("gd-binary", { "a.bin": Buffer.from([0, 1, 2, 3, 0]) });
  write(repo, "a.bin", Buffer.from([0, 1, 2, 4, 0]));
  shape(await readFileDiff(repo, "a.bin"), { ok: true, kind: "binary", added: null, removed: null, diff: null });
});

test("diff: a file that may hold a secret gives its counts and none of its text", async () => {
  const { repo, g } = repoWith("gd-secret", { ".env": "TOKEN=old-hush\nA=1\nB=2\n", "cfg/.env": "KEY=old-hush\nA=1\nB=2\nC=3\n" });
  write(repo, ".env", "TOKEN=new-hush\nA=1\nB=2\nMORE=new-hush\n");
  g("mv", "cfg/.env", "cfg/plain.txt");
  write(repo, "cfg/plain.txt", "KEY=new-hush\nA=1\nB=2\nC=3\n");
  const env = await readFileDiff(repo, ".env");
  shape(env, { ok: true, kind: "hidden", added: 2, removed: 1, diff: null });
  const plain = await readFileDiff(repo, "cfg/plain.txt");
  shape(plain, { ok: true, kind: "hidden", oldPath: "cfg/.env", added: 1, removed: 1, diff: null });
  assert.equal(JSON.stringify([env, plain]).includes("hush"), false);
});

test("diff: a rename where a name was or became a folder shows only that file", async () => {
  const secret = "TOKEN=hush\nB=2\nC=3\n";
  const check = async (repo, file, oldPath) => {
    shape(await readFileDiff(repo, file), { ok: true, kind: "mode-only", oldPath, added: 0, removed: 0, diff: null });
    write(repo, file, EDITED);
    const r = await readFileDiff(repo, file);
    shape(r, { ok: true, kind: "text", oldPath, added: 1, removed: 1 });
    assert.equal(r.diff.includes("hush"), false);
  };
  const into = repoWith("gd-into", { conf: BODY });
  fs.rmSync(path.join(into.repo, "conf"));
  write(into.repo, "conf/main", BODY);
  write(into.repo, "conf/.env", secret);
  into.g("add", "-A");
  await check(into.repo, "conf/main", "conf");

  const out = repoWith("gd-out", { "conf/main": BODY, "conf/.env": secret });
  fs.rmSync(path.join(out.repo, "conf"), { recursive: true });
  write(out.repo, "conf", BODY);
  out.g("add", "-A");
  await check(out.repo, "conf", "conf/main");

  // The old name is a folder now, and the new name was one.
  const both = repoWith("gd-both", { a: BODY, "b/.env": secret });
  both.g("mv", "a", "c");
  both.g("rm", "-q", "-r", "b");
  both.g("mv", "c", "b");
  write(both.repo, "a/.env", secret.replace("B=2", "B=3"));
  both.g("add", "-A");
  await check(both.repo, "b", "a");
});

test("diff: over 2 MB on either side is too large", async () => {
  const big = "0123456789abcde\n".repeat(DIFF_MAX_BYTES / 16);
  const { repo } = repoWith("gd-large", { "disk.txt": "small\n", "commit.txt": `${big}x\n`, "limit.txt": "small\n" });
  write(repo, "disk.txt", `${big}x\n`);
  write(repo, "commit.txt", "small\n");
  write(repo, "limit.txt", big);
  const lines = DIFF_MAX_BYTES / 16;
  shape(await readFileDiff(repo, "disk.txt"), { ok: true, kind: "too-large", added: lines + 1, removed: 1, diff: null });
  shape(await readFileDiff(repo, "commit.txt"), { ok: true, kind: "too-large", added: 1, removed: lines + 1, diff: null });
  shape(await readFileDiff(repo, "limit.txt"), { kind: "text", added: lines, removed: 1 });
});

test("diff: names git could misread", async (t) => {
  const names = ["with space.txt", "[x].txt", "h\u00e9llo \u65e5\u672c.txt", "-U1", "x.txt"];
  const { repo } = repoWith("gd-names", Object.fromEntries(names.map((n) => [n, "one\n"])));
  // Each its own text: a name read as a pattern would bring back another file.
  for (const n of names) write(repo, n, `now ${n}\n`);
  for (const n of names) {
    const r = await readFileDiff(repo, n);
    shape(r, { ok: true, path: n, kind: "text", added: 1, removed: 1 });
    assert.ok(r.diff.includes(`+now ${n}\n`), n);
    assert.ok(r.diff.startsWith(`diff --git a/${n} b/${n}\n`), "the name is written plainly");
  }
  await t.test("a leading colon", { skip: WINDOWS && "Windows has no such file name" }, async () => {
    const odd = repoWith("gd-colon", { ":(top)a.txt": "one\n" });
    write(odd.repo, ":(top)a.txt", "two\n");
    shape(await readFileDiff(odd.repo, ":(top)a.txt"), { ok: true, kind: "text", added: 1, removed: 1 });
  });
});

test("diff: the person's own git config changes nothing", async () => {
  const { repo, g } = repoWith("gd-config", { "a.txt": BODY, ".env": "A=1\n" });
  write(repo, "a.txt", EDITED);
  write(repo, ".env", "A=2\n");
  const read = async () => {
    const both = [await readFileDiff(repo, "a.txt"), await readFileDiff(repo, ".env")];
    return both.map(({ at, ...rest }) => rest);
  };
  const before = await read();
  shape(before[0], { kind: "text", added: 1, removed: 1 });
  shape(before[1], { kind: "hidden", added: 1, removed: 1 });
  g("config", "diff.noprefix", "true");
  g("config", "diff.mnemonicPrefix", "true");
  g("config", "color.ui", "always");
  g("config", "diff.external", "no-such-diff-tool");
  assert.deepEqual(await read(), before);
});

test("diff: a linked repository is a submodule, not a file", async () => {
  const repo = tmp("gd-sub");
  try {
    const g = gitInit(repo);
    const sub = path.join(repo, "lib");
    fs.mkdirSync(sub);
    const sg = gitInit(sub);
    write(sub, "s.txt", "one\n");
    sg("add", "-A");
    sg("commit", "-q", "-m", "one");
    g("add", "-A");
    g("commit", "-q", "-m", "first");
    write(sub, "s.txt", "two\n");
    sg("commit", "-q", "-am", "two");
    shape(await readFileDiff(repo, "lib"), { ok: true, path: "lib", kind: "submodule", added: null, removed: null, diff: null });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("diff: a folder that is no repository is git's own error", async () => {
  const dir = tmp("gd-none");
  try {
    const r = await readFileDiff(dir, "a.txt");
    refused(r, "git-failed");
    assert.match(r.message, /^fatal: .+/);
    assert.equal(r.message.includes("\n"), false, "one line");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* --------------------------------------------------------------- safety */

const quietStatus = (repo) =>
  execFileSync("git", ["status", "--porcelain=v2", "-z"], {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });

function workingFiles(repo) {
  const found = {};
  for (const entry of fs.readdirSync(repo, { withFileTypes: true, recursive: true })) {
    const file = path.join(entry.parentPath || entry.path, entry.name);
    const rel = path.relative(repo, file);
    if (rel.split(path.sep)[0] !== ".git" && entry.isFile()) found[rel] = fs.readFileSync(file).toString("hex");
  }
  return found;
}

test("diff: reading leaves the index, git status and every file as they were", async () => {
  const { repo, g } = repoWith("gd-safe", { "a.txt": BODY, "b.txt": `b\n${BODY}`, ".env": "A=1\n", "same.txt": "same\n" });
  write(repo, "a.txt", EDITED);
  g("mv", "b.txt", "c.txt");
  write(repo, ".env", "A=2\n");
  // An unchanged file with a new time: a git allowed to would refresh the index for it.
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(repo, "same.txt"), later, later);
  const look = () => ({ index: fs.readFileSync(path.join(repo, ".git", "index")).toString("hex"), status: quietStatus(repo), files: workingFiles(repo) });
  const before = look();
  shape(await readFileDiff(repo, "a.txt"), { kind: "text" });
  shape(await readFileDiff(repo, "a.txt", { ignoreSpace: true }), { kind: "text" });
  shape(await readFileDiff(repo, "c.txt"), { kind: "mode-only" });
  shape(await readFileDiff(repo, ".env"), { kind: "hidden" });
  assert.deepEqual(look(), before);
});

test("diff: a slow git ends at the time limit and never holds up the process", async () => {
  const { repo, g } = repoWith("gd-slow", { "a.txt": BODY });
  // Git runs this on the file before it can compare it. It waits for the
  // release file, so nothing is left running once the test is over.
  const box = tmp("gd-slow-filter");
  const release = path.join(box, "release");
  const started = path.join(box, "started");
  const done = path.join(box, "done");
  const script = write(
    box,
    "wait.mjs",
    `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(started)}, "");
const end = Date.now() + 30000;
const timer = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(release)}) && Date.now() < end) return;
  clearInterval(timer);
  fs.writeFileSync(${JSON.stringify(done)}, "");
  process.exit(0);
}, 20);
`,
  );
  const slash = (p) => p.replace(/\\/g, "/");
  g("config", "filter.slow.clean", `"${slash(process.execPath)}" "${slash(script)}"`);
  write(repo, ".gitattributes", "a.txt filter=slow\n");
  write(repo, "a.txt", EDITED);
  let ticks = 0;
  const timer = setInterval(() => ticks++, 20);
  try {
    const from = Date.now();
    const r = await readFileDiff(repo, "a.txt", { timeout: 1500 });
    const took = Date.now() - from;
    refused(r, "timeout");
    assert.ok(fs.existsSync(started), "git was waiting on the filter");
    assert.ok(took >= 1400 && took < 6000, `took ${took} ms`);
    assert.ok(ticks >= 10, `the timer fired ${ticks} times`);
  } finally {
    clearInterval(timer);
    fs.writeFileSync(release, "");
    // The filter runs inside the repo, and Windows keeps a folder in use.
    for (let i = 0; i < 100 && !fs.existsSync(done); i++) await new Promise((r) => setTimeout(r, 50));
    for (const dir of [repo, box]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
