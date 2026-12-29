// Web console tests, GET /git-diff: one file's changes for the git board.
// Run with: node --test scripts/test-web-console-git-diff.mjs
//
// What the reader answers for each kind of change is in test-git-diff.mjs;
// these check the route around it. Shared setup lives in
// web-console-test-helpers.mjs.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { CONSOLE_CLI, ENV, cliIn, sessionUrl } from "./web-console-test-helpers.mjs";
import { copyFixture, slashed, fixtureCleanup } from "./fixture-helpers.mjs";

test.after(() => {
  // A stopped server can take a while to let go of its working directory on
  // Windows; a temp folder left behind then is not a test failure.
  try {
    fixtureCleanup();
  } catch {}
});

const gitRunner = (repo) => (...a) => {
  const r = spawnSync("git", a, { cwd: repo, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout;
};

// A repo with one commit, two modified files, a renamed one, an ignored one
// and an untracked one.
function changedRepo(name) {
  const repo = copyFixture(name, "changed", (dir) => {
    const git = gitRunner(dir);
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "T");
    git("config", "commit.gpgsign", "false");
    git("config", "core.autocrlf", "false");
    fs.mkdirSync(path.join(dir, "app"));
    fs.writeFileSync(path.join(dir, "a.txt"), "one\ntwo\n");
    fs.writeFileSync(path.join(dir, "app", "b.txt"), "one\ntwo\n");
    fs.writeFileSync(path.join(dir, "same.txt"), "same\n");
    fs.writeFileSync(path.join(dir, "old.txt"), "a\nb\nc\nd\n");
    fs.writeFileSync(path.join(dir, ".gitignore"), "ignored.txt\n");
    git("add", "-A");
    git("commit", "-q", "-m", "first");
    fs.writeFileSync(path.join(dir, "a.txt"), "one\n  two\n");
    fs.writeFileSync(path.join(dir, "app", "b.txt"), "one\n2\n");
    git("mv", "old.txt", "new.txt");
    fs.writeFileSync(path.join(dir, "ignored.txt"), "ignored\n");
    fs.writeFileSync(path.join(dir, "loose.txt"), "loose\n");
  });
  const stop = (sid) => spawnSync(process.execPath, [CONSOLE_CLI, "stop", "--session", sid, "--force"], { env: ENV, encoding: "utf8", cwd: repo });
  const open = (cwd, workflow) => {
    const { url, sid } = cliIn(cwd, ["open", "--no-open", "--workflow", workflow]).json;
    return { ...sessionUrl(url), sid };
  };
  return { repo, git: gitRunner(repo), open, stop };
}

const get = (s, query, headers = { cookie: s.cookie }) => fetch(`${s.base}/git-diff${query}`, { headers: { connection: "close", ...headers } });
const ask = (s, file, more = "") => get(s, `?path=${encodeURIComponent(file)}${more}`);

async function refused(res, status, error) {
  assert.equal(res.status, status);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = await res.json();
  assert.deepEqual(Object.keys(body).sort(), ["error", "message"]);
  assert.equal(body.error, error);
  assert.ok(body.message);
}

test("git-diff: refuses a session that is not the Git page", async () => {
  const r = changedRepo("gdr-plan");
  const s = r.open(r.repo, "plan");
  try {
    await refused(await ask(s, "a.txt"), 400, "not-git");
  } finally {
    r.stop(s.sid);
  }
});

test("git-diff: answers a listed file, and refuses every other path", async () => {
  const r = changedRepo("gdr-git");
  const s = r.open(r.repo, "git");
  try {
    const good = await ask(s, "a.txt");
    assert.equal(good.status, 200);
    assert.equal(good.headers.get("cache-control"), "no-store");
    const body = await good.json();
    assert.deepEqual(Object.keys(body).sort(), ["added", "at", "diff", "kind", "ok", "oldPath", "path", "removed", "state"]);
    assert.deepEqual([body.ok, body.path, body.kind, body.added, body.removed], [true, "a.txt", "text", 1, 1]);
    assert.ok(body.diff.includes("\n one\n-two\n+  two\n"));
    assert.equal((await (await ask(s, "a.txt", "&ws=1")).json()).kind, "whitespace-only");
    const renamed = await (await ask(s, "new.txt")).json();
    assert.deepEqual([renamed.kind, renamed.oldPath, renamed.state], ["mode-only", "old.txt", "renamed"]);

    await refused(await get(s, ""), 400, "bad-path");
    await refused(await get(s, "?path="), 400, "bad-path");
    await refused(await ask(s, "a".repeat(4097)), 400, "bad-path");
    await refused(await ask(s, "a.txt\0"), 400, "bad-path");

    const outside = [
      "same.txt",
      "ignored.txt",
      "loose.txt",
      "old.txt",
      "a".repeat(4096),
      "../a.txt",
      "app/../a.txt",
      "./a.txt",
      `../${path.basename(r.repo)}/a.txt`,
      path.join(r.repo, "a.txt"),
      slashed(path.join(r.repo, "a.txt")),
      ".git/config",
      "*.txt",
      ":(top)a.txt",
    ];
    for (const file of outside) await refused(await ask(s, file), 404, "not-listed");

    assert.equal((await get(s, "?path=a.txt", {})).status, 403, "no cookie, no answer");
  } finally {
    r.stop(s.sid);
  }
});

test("git-diff: a console opened in a subfolder reads paths from the repository's top", async () => {
  const r = changedRepo("gdr-sub");
  const s = r.open(path.join(r.repo, "app"), "git");
  try {
    for (const file of ["app/b.txt", "a.txt"]) {
      const res = await ask(s, file);
      assert.equal(res.status, 200, file);
      assert.equal((await res.json()).path, file);
    }
    await refused(await ask(s, "b.txt"), 404, "not-listed");
  } finally {
    r.stop(s.sid);
  }
});

test("git-diff: a git that fails answers 500 with git's own line", async () => {
  const r = changedRepo("gdr-fail");
  const s = r.open(r.repo, "git");
  try {
    fs.rmSync(path.join(r.repo, ".git", "HEAD"));
    const res = await ask(s, "a.txt");
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.equal(body.error, "git-failed");
    assert.match(body.message, /^fatal: /);
  } finally {
    r.stop(s.sid);
  }
});

test("git-diff: a slow git answers 504, and the server serves others meanwhile", async () => {
  const r = changedRepo("gdr-slow");
  // Git runs this on the file before it can compare it. It ends on its own a
  // little after the reader's 10 second limit.
  const script = path.join(r.repo, ".git", "wait.mjs");
  fs.writeFileSync(script, "setTimeout(() => process.exit(0), 12000);\n");
  const s = r.open(r.repo, "git");
  try {
    r.git("config", "filter.slow.clean", `"${slashed(process.execPath)}" "${slashed(script)}"`);
    fs.writeFileSync(path.join(r.repo, ".gitattributes"), "a.txt filter=slow\n");
    let settled = false;
    const slow = ask(s, "a.txt").finally(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const from = Date.now();
    assert.equal((await fetch(`${s.base}/version`, { headers: { cookie: s.cookie, connection: "close" } })).status, 200);
    assert.ok(Date.now() - from < 3000, "answered while git waits");
    assert.equal(settled, false, "the slow read was still going");
    await refused(await slow, 504, "timeout");
  } finally {
    r.stop(s.sid);
  }
});
