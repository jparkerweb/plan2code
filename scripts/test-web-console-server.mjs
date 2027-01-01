// Web console tests, independent sessions: first paint, streams, hand-off, cleanup, overview.
// Run with: node --test scripts/test-web-console-server.mjs
//
// Shared setup (a per-process console home, the CLI runner, fixtures) lives in
// web-console-test-helpers.mjs; see the comment at its top.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import http from "node:http";
import {
  ACCENTS,
  CARD_WIDTHS,
  cardWidth,
  DEFAULT_ACCENT,
  DEFAULT_CARD_WIDTH,
} from "../src/web-console/public/palette.js";
import { activityLabel, BUILD_WORKFLOWS, taskLabel, workingLine } from "../src/web-console/public/labels.js";
import {
  bindLoopback,
  cleanupFindings,
  handOff,
  PROTECTED_CONSOLE_FILES,
  readOverview,
  readSpecFile,
  removeCleanup,
  removeScratch,
  removeSessions,
  repoRoots,
  SESSION_MAX_AGE_MS,
  staleScratch,
  STRAY_GRACE_MS,
  staleSessions,
  terminalLine,
} from "../src/web-console/sessions.mjs";
import { validate } from "../src/web-console/patches.mjs";
import { checkTheme } from "../src/web-console/themes/check.mjs";
import { sessionActions } from "../src/web-console/cmd-post-wait.mjs";
// Scrubs this process's git config, so the Cleanup fixtures and git-repo.mjs agree.
import { gitInit } from "./skill-script-helpers.mjs";
import { joinedCss } from "./css-helpers.mjs";
import {
  ROOT,
  HANDOFFS_DIR,
  HOME,
  ENV,
  MODELS_DIR,
  THEMES_DIR,
  cookieFor,
  cli,
  payload,
  BASE,
  backdate,
  cliIn,
  sessionUrl,
  readState,
  sleep,
  until,
  openSession,
  waitOnce,
} from "./web-console-test-helpers.mjs";

// Every page load used to fetch /state, then /looks, then open the stream,
// before drawing anything real. The first state now rides in the page.
test("the page carries its first state, title and badge, so the first paint needs no fetch", async () => {
  const hostile = "Lunch </script><script>alert(1)</script> $& $' app";
  const res = cli(["open", "--workflow", "implement", "--title", hostile, "--no-open"]);
  const m = res.json.url.match(/^(http:\/\/127\.0\.0\.1:\d+)\/s\/([^/]+)\//);
  const html = await (await fetch(m[1] + "/", { headers: { cookie: cookieFor(m[1], m[2]) } })).text();

  const block = html.match(/<script type="application\/json" id="boot">([\s\S]*?)<\/script>/);
  assert.ok(block, "the boot block is in the page");
  const boot = JSON.parse(block[1]);
  assert.equal(boot.state.sid, res.json.sid);
  assert.equal(boot.state.title, hostile, "the title survives the round trip exactly");
  assert.equal(typeof boot.rev, "number");
  assert.ok(boot.have, "the page gets the key it hands back to /events");
  assert.ok("draft" in boot && "looks" in boot);

  // Agent-written text cannot close the data block or start a script: every
  // `<` inside it is escaped, so the only </script> is the block's own.
  assert.equal(block[1].includes("<"), false);
  assert.equal((html.match(/<script\b/g) || []).length, 2, "the boot block and app.js, nothing else");
  // Written into the markup, escaped, with `$&` and `$'` left as typed.
  assert.ok(html.includes(`<h1 id="title">Lunch &lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt; $&amp; $&#39; app</h1>`));
  assert.ok(html.includes('<span class="pill is-accent is-caps badge" id="badge">Building</span>'));
  assert.ok(html.includes("Starting Implement"), "the static starting screen names the skill");
  assert.ok(html.includes('rel="modulepreload" href="app.js"'));
  cli(["stop", "--session", res.json.sid, "--force"]);
});

test("open without --title names the session after the project folder", () => {
  const res = cli(["open", "--workflow", "pathfinder", "--no-open"]);
  const state = JSON.parse(fs.readFileSync(path.join(res.json.session, "state.json"), "utf8"));
  assert.equal(state.title, path.basename(ROOT));
  cli(["stop", "--session", res.json.sid, "--force"]);
});

// A saved dark theme and accent used to flash the default light accent for as
// long as it took the script to fetch /looks. The server paints them now.
test("saved looks are painted by the server before any script runs", async () => {
  const looksFile = path.join(HOME, "looks.json");
  const before = fs.existsSync(looksFile) ? fs.readFileSync(looksFile) : null;
  fs.writeFileSync(
    looksFile,
    JSON.stringify({ looks: { theme: "dark", accent: "violet", sound: true, width: "wide" } })
  );
  try {
    const res = cli(["open", "--workflow", "plan", "--no-open"]);
    const m = res.json.url.match(/^(http:\/\/127\.0\.0\.1:\d+)\/s\/([^/]+)\//);
    const cookie = cookieFor(m[1], m[2]);
    const html = await (await fetch(m[1] + "/", { headers: { cookie } })).text();
    assert.match(html, /<html lang="en" data-theme="dark" data-looks-accent="violet" data-width="wide">/);
    // The theme's stylesheet follows /app.css, addressed by the ETag /theme.css answers with.
    const themeEtag = (await fetch(m[1] + "/theme.css", { headers: { cookie } })).headers.get("etag");
    assert.ok(html.includes(`<link rel="stylesheet" href="app.css" />
    <link rel="stylesheet" id="theme-css" href="theme.css?v=${themeEtag.replace(/"/g, "")}" />`));
    const css = await (await fetch(m[1] + "/app.css", { headers: { cookie } })).text();
    assert.ok(css.includes(`:root[data-looks-accent="violet"][data-theme="dark"]{--accent:${ACCENTS.violet.dark[0]}`));
    assert.ok(!css.includes(`data-looks-accent="${DEFAULT_ACCENT}"`), "the default needs no rule");
    const boot = JSON.parse(html.match(/id="boot">([\s\S]*?)<\/script>/)[1]);
    assert.equal(boot.looks.accent, "violet");
    cli(["stop", "--session", res.json.sid, "--force"]);
  } finally {
    if (before) fs.writeFileSync(looksFile, before);
    else fs.rmSync(looksFile, { force: true });
  }
});

test("static assets revalidate with an ETag instead of downloading again", async () => {
  const res = cli(["open", "--workflow", "review", "--no-open"]);
  const m = res.json.url.match(/^(http:\/\/127\.0\.0\.1:\d+)\/s\/([^/]+)\//);
  const cookie = cookieFor(m[1], m[2]);
  const first = await fetch(m[1] + "/app.js", { headers: { cookie } });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("cache-control"), "no-cache");
  const etag = first.headers.get("etag");
  assert.ok(etag);
  await first.arrayBuffer();
  const again = await fetch(m[1] + "/app.js", { headers: { cookie, "if-none-match": etag } });
  assert.equal(again.status, 304);
  cli(["stop", "--session", res.json.sid, "--force"]);
});

test("a bundled font is served as font/woff2 with an ETag, and its license file is not served", async () => {
  const res = cli(["open", "--workflow", "review", "--no-open"]);
  const m = res.json.url.match(/^(http:\/\/127\.0\.0\.1:\d+)\/s\/([^/]+)\//);
  const cookie = cookieFor(m[1], m[2]);
  try {
    const font = await fetch(m[1] + "/fonts/nunito.woff2", { headers: { cookie } });
    assert.equal(font.status, 200);
    assert.equal(font.headers.get("content-type"), "font/woff2");
    assert.ok(font.headers.get("etag"), "the font revalidates with an ETag");
    const body = Buffer.from(await font.arrayBuffer());
    assert.equal(body.subarray(0, 4).toString("latin1"), "wOF2", "the bytes are the WOFF2 file");
    const license = await fetch(m[1] + "/fonts/nunito-OFL.txt", { headers: { cookie } });
    assert.equal(license.status, 404, "the license ships in the install but is not served");
    await license.arrayBuffer();
  } finally {
    cli(["stop", "--session", res.json.sid, "--force"]);
  }
});

// The page drew from the inline state; the stream's opening frame would only
// make it draw the same screen again. It is skipped when the page's `have`
// still matches, and sent whenever anything differs.
test("the stream skips its opening frame only when the page already has that exact state", async () => {
  const res = cli(["open", "--file", payload("have.json", BASE), "--no-open"]);
  const m = res.json.url.match(/^(http:\/\/127\.0\.0\.1:(\d+))\/s\/([^/]+)\//);
  const cookie = cookieFor(m[1], m[3]);
  await (await fetch(m[1] + "/state", { headers: { cookie } })).json();

  const firstChunk = (have) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: Number(m[2]),
          path: "/events" + (have ? "?have=" + encodeURIComponent(have) : ""),
          headers: { cookie },
        },
        (r) => {
          let buf = "";
          r.setEncoding("utf8");
          r.on("data", (c) => (buf += c));
          setTimeout(() => {
            req.destroy();
            resolve(buf);
          }, 300);
        }
      );
      req.on("error", reject);
      req.end();
    });

  assert.match(await firstChunk(null), /event: state/, "no key: the frame goes");
  assert.match(await firstChunk("0.0.00"), /event: state/, "a stale key: the frame goes");
  // The ledger poll's first tick pushes a frame to every connected client
  // whatever the key (the newLaunch check in checkLedger), and it lands inside
  // the 300 ms read above when the connection is mid-window. Wait that tick
  // out and re-read the key, or its broadcast reads as the skipped frame.
  await sleep(1200);
  const still = await (await fetch(m[1] + "/state", { headers: { cookie } })).json();
  assert.doesNotMatch(await firstChunk(still.have), /event: state/, "the page's own key: skipped");
  cli(["stop", "--session", res.json.sid, "--force"]);
});

// `open` binds the port and sends the browser before the server has booted.
// Whatever connects in that gap must be served, not refused: queued requests
// wait in the socket, and one `open` already accepted is passed across.
test("a request that arrives before the server takes the socket is still answered", async () => {
  const dir = fs.mkdtempSync(path.join(HOME, "handoff-"));
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ sid: path.basename(dir), phase: "collecting" }));
  const pre = await bindLoopback();
  const port = pre.address().port;
  // In flight before the server process even exists.
  const early = fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(10000) }).then((r) => r.json());
  await new Promise((r) => setTimeout(r, 50));
  const child = spawn(
    process.execPath,
    [path.join(ROOT, "src", "web-console", "server.mjs"), "--session", dir, "--token", "t", "--project", dir, "--handoff"],
    { env: ENV, stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true }
  );
  try {
    await handOff(child, pre);
    assert.equal((await early).sid, path.basename(dir));
    const late = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(late.sid, path.basename(dir), "the server kept the port after the handover");
  } finally {
    child.kill();
  }
});

// Each skill's Interface step has to put `open` before any reading: a skill
// that says "read console.md" first costs the person a whole model turn of
// staring at a terminal before the page appears.
test("every skill opens the console before it reads anything", () => {
  const skills = fs.readdirSync(path.join(ROOT, "src")).filter((f) => /^plan2code(-.*)?\.md$/.test(f));
  assert.ok(skills.length >= 13);
  for (const f of skills) {
    const text = fs.readFileSync(path.join(ROOT, "src", f), "utf8");
    const open = text.search(/console\.mjs" open(?! --resume)/);
    assert.ok(open > -1, `${f} names the open command`);
    const firstRead = text.search(/read (?:<D>\/)?console\.md/i);
    if (firstRead > -1) assert.ok(open < firstRead, `${f} opens before it reads console.md`);
  }
});

/* ------------------------------------------- polish 2: plumbing (phase 1) */



test("the card-width presets validate a saved width and fall back to ultra wide, the default", () => {
  for (const key of Object.keys(CARD_WIDTHS)) assert.equal(cardWidth(key), key);
  for (const junk of [undefined, "huge", "__proto__", 42]) assert.equal(cardWidth(junk), "ultrawide");
  assert.equal(DEFAULT_CARD_WIDTH, "ultrawide");
  assert.deepEqual(
    Object.values(CARD_WIDTHS).map((w) => w.px),
    [720, 880, 1080, 1440]
  );
});

test("a build's phase-numbered task label is rewritten to count within the phase", () => {
  assert.equal(taskLabel("Task 4.2 of 6: x"), "Task 2 of 6: x");
  assert.equal(taskLabel("Task 12.10 of 14"), "Task 10 of 14");
  for (const same of ["Task 2 of 6: x", "Reading files", "", null]) assert.equal(taskLabel(same), same);
  assert.deepEqual([...BUILD_WORKFLOWS].sort(), ["implement", "implement-review"]);
});

test("only a build's activity line is rewritten", () => {
  assert.equal(activityLabel("Task 4.2 of 6: x", "implement"), "Task 2 of 6: x");
  assert.equal(activityLabel("Task 4.2 of 6: x", "implement-review"), "Task 2 of 6: x");
  assert.equal(activityLabel("Task 4.2 of 6: x", "plan"), "Task 4.2 of 6: x");
  assert.equal(activityLabel("Task 4.2 of 6: x", "quick-task"), "Task 4.2 of 6: x");
  assert.equal(activityLabel("Task 4.2 of 6: x", "dashboard"), "Task 4.2 of 6: x");
});

test("a working agent's line falls back to its headline note", () => {
  const working = { status: "working" };
  assert.equal(workingLine({ ...working, activity: " Task 4.2 of 6: x " }, { note: "n" }, "implement"), "Task 2 of 6: x");
  assert.equal(workingLine(working, { stage: "Writing the spec", note: " Turning the plan into files. " }, "document"), "Turning the plan into files.");
  assert.equal(workingLine(working, { stage: "Writing the spec" }, "document"), "");
  assert.equal(workingLine({ status: "waiting", activity: "x" }, { note: "n" }, "document"), "");
  assert.equal(workingLine(undefined, undefined, "document"), "");
});

test("the terminal line is the exact text every command hands back", () => {
  assert.equal(terminalLine("http://127.0.0.1:1/s/abc/"), "→ Look at the web console: http://127.0.0.1:1/s/abc/");
  // Under the desktop app the page is beside the terminal: no address to print.
  const inApp = terminalLine("http://127.0.0.1:1/s/abc/", { PLAN2CODE_IN_APP: "1" });
  assert.equal(inApp.includes("127.0.0.1"), false, "no address under the app");
  assert.equal(terminalLine("http://127.0.0.1:1/s/abc/", {}), "→ Look at the web console: http://127.0.0.1:1/s/abc/");
});

test("repoRoots reads the branch off disk: named, detached, a linked worktree's own, and none", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-branch-"));
  try {
    const named = path.join(base, "named");
    fs.mkdirSync(path.join(named, ".git"), { recursive: true });
    fs.writeFileSync(path.join(named, ".git", "HEAD"), "ref: refs/heads/feature/x\n");
    assert.equal(repoRoots(named).branch, "feature/x");

    const detached = path.join(base, "detached");
    fs.mkdirSync(path.join(detached, ".git"), { recursive: true });
    fs.writeFileSync(path.join(detached, ".git", "HEAD"), "a".repeat(40) + "\n");
    assert.equal(repoRoots(detached).branch, "");

    // A linked worktree: `.git` is a file naming its own git dir, whose HEAD
    // is on a different branch from the main checkout's.
    const wtGit = path.join(named, ".git", "worktrees", "wt");
    fs.mkdirSync(wtGit, { recursive: true });
    fs.writeFileSync(path.join(wtGit, "HEAD"), "ref: refs/heads/other\n");
    fs.writeFileSync(path.join(wtGit, "commondir"), "../..\n");
    const wt = path.join(base, "wt");
    fs.mkdirSync(wt);
    fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${wtGit}\n`);
    assert.equal(repoRoots(wt).branch, "other");

    const plain = path.join(base, "plain");
    fs.mkdirSync(plain);
    assert.equal(repoRoots(plain).branch, "");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// With git's relocation variables set, repoRoots asks git. A repository with
// no commits yet must still key on the right project and name its branch.
test("repoRoots asks git when GIT_DIR is set, even before the first commit", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-gitdir-"));
  const repo = path.join(base, "repo");
  fs.mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "fresh-start"], { cwd: repo, stdio: "ignore" });
  const before = process.env.GIT_DIR;
  process.env.GIT_DIR = path.join(repo, ".git");
  try {
    const roots = repoRoots(repo);
    const full = fs.realpathSync.native(repo);
    assert.deepEqual(roots, { project: full, worktree: full, branch: "fresh-start" });
  } finally {
    if (before === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = before;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("the session sweep removes only month-old session dirs, never the one being opened", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-sessions-"));
  try {
    const make = (name, { stale = true, state = true } = {}) => {
      const d = path.join(dir, name);
      fs.mkdirSync(d, { recursive: true });
      if (state) {
        fs.writeFileSync(path.join(d, "state.json"), "{}");
        if (stale) backdate(path.join(d, "state.json"));
      }
      return d;
    };
    const old = make("20250801-101010-aaaaaa");
    const fresh = make("20260920-101010-bbbbbb", { stale: false });
    const skip = make("20250801-101010-cccccc");
    const notes = make("notes");
    const noState = make("20250801-101010-dddddd", { state: false });
    const plainFile = path.join(dir, "20250801-101010-eeeeee");
    fs.writeFileSync(plainFile, "x");
    backdate(plainFile);

    const stale = staleSessions(dir, Date.now(), SESSION_MAX_AGE_MS, "20250801-101010-cccccc");
    assert.deepEqual(stale, ["20250801-101010-aaaaaa"]);
    assert.deepEqual(await removeSessions(dir, [...stale, "../escape", "notes"]), ["20250801-101010-aaaaaa"]);
    assert.equal(fs.existsSync(old), false);
    for (const p of [fresh, skip, notes, noState, plainFile]) assert.ok(fs.existsSync(p), p);
    assert.deepEqual(staleSessions(path.join(dir, "missing"), Date.now(), SESSION_MAX_AGE_MS, ""), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the scratch sweep removes old patches and helpers, never looks, the interface, the pointer, the update cache or a directory", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-scratch-"));
  try {
    const file = (name, stale = true) => {
      const p = path.join(dir, name);
      fs.writeFileSync(p, "{}");
      if (stale) backdate(p);
      return p;
    };
    const removable = [file("p2.json"), file("helper.mjs")];
    const kept = [
      file("looks.json"),
      file("interface.json"),
      file("workspaces.json"),
      file("loop-setup.json"),
      file("review-loop-setup.json"),
      file("spec-carry.json"),
      file("loop-reports.json"),
      file("subagents.json"),
      file("pr-hosts.json"),
      file("console-dir"),
      file("update-check.json"),
      file("notes.txt"),
      file("p3.json", false),
    ];
    const subdir = path.join(dir, "x.json");
    fs.mkdirSync(subdir);
    backdate(subdir);
    kept.push(subdir);

    const stale = staleScratch(dir, Date.now(), SESSION_MAX_AGE_MS).sort();
    assert.deepEqual(stale, ["helper.mjs", "p2.json"]);
    assert.deepEqual(
      (await removeScratch(dir, [...stale, "looks.json", "interface.json", "workspaces.json", "loop-setup.json", "review-loop-setup.json", "loop-reports.json", "subagents.json", "spec-carry.json", "pr-hosts.json", "../p.json", "console-dir", "update-check.json"])).sort(),
      ["helper.mjs", "p2.json"]
    );
    for (const p of removable) assert.equal(fs.existsSync(p), false, p);
    for (const p of kept) assert.ok(fs.existsSync(p), p);
    assert.deepEqual([...PROTECTED_CONSOLE_FILES].sort(), [
      "console-dir",
      "interface.json",
      "looks.json",
      "loop-reports.json",
      "loop-setup.json",
      "pr-hosts.json",
      "review-loop-setup.json",
      "spec-carry.json",
      "subagents.json",
      "update-check.json",
      "workspaces.json",
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cleanup never offers the loop's report lock, however old, beside the reports it guards", async () => {
  const plan2code = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-report-lock-"));
  const consoleDir = path.join(plan2code, "console");
  try {
    fs.mkdirSync(consoleDir, { recursive: true });
    const lock = path.join(consoleDir, "loop-reports.lock");
    const reports = path.join(consoleDir, "loop-reports.json");
    fs.writeFileSync(lock, "");
    fs.writeFileSync(reports, "{}");
    backdate(lock);
    backdate(reports);
    assert.deepEqual(staleScratch(consoleDir, Date.now(), SESSION_MAX_AGE_MS), []);
    const { items } = await cleanupFindings({ consoleDir, plan2codeDir: plan2code });
    assert.deepEqual(items.map((i) => i.id), []);
    const done = await removeCleanup(["console:loop-reports.lock"], { consoleDir, plan2codeDir: plan2code });
    assert.deepEqual(done.removed, []);
    assert.ok(fs.existsSync(lock));
  } finally {
    fs.rmSync(plan2code, { recursive: true, force: true });
  }
});

test("cleanup never offers or removes a running loop's mark, however old", async () => {
  const plan2code = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-loop-mark-"));
  const consoleDir = path.join(plan2code, "console");
  try {
    fs.mkdirSync(consoleDir, { recursive: true });
    // The two files the app's loop_mark.rs leaves while a loop runs (a loop may run for hours).
    const lock = path.join(consoleDir, "loop-running-4242-1.lock");
    const text = path.join(consoleDir, "loop-running-4242-1.txt");
    fs.writeFileSync(lock, "");
    fs.writeFileSync(text, "{}");
    backdate(lock);
    backdate(text);
    assert.deepEqual(staleScratch(consoleDir, Date.now(), SESSION_MAX_AGE_MS), []);
    const { items } = await cleanupFindings({ consoleDir, plan2codeDir: plan2code });
    assert.deepEqual(items.map((i) => i.id), []);
    const done = await removeCleanup(["console:loop-running-4242-1.lock", "console:loop-running-4242-1.txt"], { consoleDir, plan2codeDir: plan2code });
    assert.deepEqual(done.removed, []);
    assert.ok(fs.existsSync(lock));
    assert.ok(fs.existsSync(text));
  } finally {
    fs.rmSync(plan2code, { recursive: true, force: true });
  }
});

const SESSION_STATE = JSON.stringify({ title: "shop", workflow: "pathfinder" });

test("cleanup finds old sessions and strays in both folders, and keeps every protected name and this session", async () => {
  const plan2code = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-cleanup-"));
  const consoleDir = path.join(plan2code, "console");
  try {
    // Strays count only once they have sat for the grace period, so every one
    // this test expects to be found is backdated.
    const put = (p, body = "{}") => {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, body);
      return p;
    };
    const stray = (p, body) => {
      put(p, body);
      backdate(p);
      return p;
    };
    const session = (sid, stale) => {
      const state = put(path.join(consoleDir, "sessions", sid, "state.json"), SESSION_STATE);
      if (stale) backdate(state);
      return path.dirname(state);
    };
    const old = session("20250801-101010-aaaaaa", true);
    const current = session("20250801-101010-bbbbbb", true);
    const fresh = session("20260920-101010-cccccc", false);
    // A month-old state.json, but a draft saved today: still in use.
    const drafted = session("20250801-101010-dddddd", true);
    put(path.join(drafted, "draft.json"));
    const kept = [
      ...["looks.json", "interface.json", "workspaces.json", "subagents.json", "console-dir", "update-check.json"].map((n) =>
        put(path.join(consoleDir, n))
      ),
      put(path.join(plan2code, "launcher.json")),
      put(path.join(plan2code, "models.json")),
      put(path.join(plan2code, "bin", "plan2code.js"), "x"),
      current,
      fresh,
      drafted,
    ];
    stray(path.join(consoleDir, "p1.json"), "12345");
    put(path.join(consoleDir, "runtime", "x.json"));
    // The shared console install, one folder per version, however old: never a stray.
    const installed = stray(path.join(consoleDir, "3.0.4", "console.mjs"), "x");
    backdate(path.dirname(installed));
    kept.push(installed);
    // A folder that is not a version stays a stray.
    backdate(put(path.join(consoleDir, "3.0", "x.txt")));
    backdate(path.join(consoleDir, "3.0"));
    backdate(put(path.join(plan2code, "console-dev", "sessions", "x.txt"), "abc"));
    backdate(path.join(plan2code, "console-dev"));
    // An old folder with a file rewritten just now: the folder's own mtime
    // never moves for that, so only its contents show it is in use.
    const busy = put(path.join(plan2code, "busy", "log.txt"));
    backdate(path.join(plan2code, "busy"));
    kept.push(busy);
    stray(path.join(plan2code, "notes.txt"));
    // Handoffs are Plan2Code's own, however old: swept by age on open, never offered here.
    backdate(put(path.join(plan2code, "handoffs", "2025-01-01-0900-handoff.md")));
    backdate(path.join(plan2code, "handoffs"));
    // The desktop app and its settings are Plan2Code's own too, however old.
    backdate(put(path.join(plan2code, "app", "plan2code-app"), "x"));
    backdate(path.join(plan2code, "app"));
    backdate(put(path.join(plan2code, "app.json")));
    backdate(put(path.join(plan2code, "agents.json")));
    // UI Prototype drafts are swept by age by the skill's own script, never offered here.
    backdate(put(path.join(plan2code, "prototypes", "my-app-0123456789ab", "invoices", "invoices-round-1.html"), "x"));
    backdate(path.join(plan2code, "prototypes"));
    // Learning's waiting items and pause are swept by the core's own 30-day rule, never offered here.
    backdate(put(path.join(plan2code, "learning", "my-app-0123456789ab", "pause.json"), "{}"));
    backdate(path.join(plan2code, "learning", "my-app-0123456789ab"));
    backdate(path.join(plan2code, "learning"));
    // The person's own themes and the .previous/ copies Delete keeps, however old: never offered here.
    backdate(put(path.join(plan2code, "themes", ".previous", "mine-20250101-090000.json"), "{}"));
    backdate(put(path.join(plan2code, "themes", "mine.json"), "{}"));
    backdate(path.join(plan2code, "themes", ".previous"));
    backdate(path.join(plan2code, "themes"));
    // Visual overview pictures kept on this machine, however old: never offered here.
    backdate(put(path.join(plan2code, "overviews", "my-app-0123456789ab", "plan.html"), "x"));
    backdate(path.join(plan2code, "overviews", "my-app-0123456789ab"));
    backdate(path.join(plan2code, "overviews"));
    // Canvas boards, their pictures and their record, however old: never offered here.
    backdate(put(path.join(plan2code, "boards", "my-app-0123456789ab", "ideas.canvas"), "{}"));
    backdate(path.join(plan2code, "boards", "my-app-0123456789ab"));
    backdate(path.join(plan2code, "boards"));
    // XSI's program, settings, logs and copies, however old: never offered here.
    backdate(put(path.join(plan2code, "xsi", "settings.json"), "{}"));
    backdate(path.join(plan2code, "xsi"));
    // Notes files the memory step changed or deleted: swept by age by Update
    // AGENTS.md's own script, never offered here.
    backdate(put(path.join(plan2code, "memory-backups", "2025-01-01-my-app", "MEMORY.md"), "x"));
    backdate(path.join(plan2code, "memory-backups", "2025-01-01-my-app"));
    backdate(path.join(plan2code, "memory-backups"));
    // In use right now: a held lock and a temp between its write and rename.
    const live = [put(path.join(consoleDir, "workspaces.json.lock"), ""), put(path.join(plan2code, "models.json.123.tmp"))];
    kept.push(...live);
    stray(path.join(consoleDir, "looks.json.456.tmp"));

    const opts = { consoleDir, plan2codeDir: plan2code, skipSid: "20250801-101010-bbbbbb" };
    const { items, bytes } = await cleanupFindings(opts);
    assert.deepEqual(items.map((i) => i.id).sort(), [
      "console:3.0",
      "console:looks.json.456.tmp",
      "console:p1.json",
      "root:console-dev",
      "root:notes.txt",
      "session:20250801-101010-aaaaaa",
    ]);
    assert.equal(items.some((i) => i.id === "root:handoffs"), false, "the handoffs folder is never a stray");
    for (const id of ["root:app", "root:app.json", "root:agents.json", "root:prototypes", "root:learning", "root:themes", "root:overviews", "root:xsi", "root:memory-backups", "root:boards"]) assert.equal(items.some((i) => i.id === id), false, `${id} is never a stray`);
    assert.equal(STRAY_GRACE_MS, 60 * 60 * 1000);
    assert.equal(items.find((i) => i.id === "console:p1.json").bytes, 5);
    // A session row names itself by title, skill and when it was last touched, never by path.
    const row = items.find((i) => i.id === "session:20250801-101010-aaaaaa");
    assert.equal(row.title, "shop");
    assert.equal(row.workflow, "pathfinder");
    assert.ok(Number.isFinite(Date.parse(row.at)), "at is an ISO time");
    assert.equal(items.find((i) => i.id === "console:p1.json").title, undefined, "a stray carries no title");
    assert.equal(items.find((i) => i.id === "root:console-dev").kind, "folder");
    assert.equal(bytes, items.reduce((n, i) => n + i.bytes, 0));

    // A console running from another home never reaches the folder above it.
    const elsewhere = await cleanupFindings({ ...opts, plan2codeDir: path.join(plan2code, "other") });
    assert.deepEqual(elsewhere.items.map((i) => i.where).sort(), ["console", "console", "console", "session"]);

    // Only ids a fresh scan still finds are removed; anything else is ignored.
    const done = await removeCleanup(
      ["console:p1.json", "session:20250801-101010-aaaaaa", "session:20250801-101010-dddddd", "root:busy", "root:console-dev", "console:looks.json", "root:bin", "session:20250801-101010-bbbbbb", "console:workspaces.json.lock", "root:models.json.123.tmp", "console:../escape", 7],
      opts
    );
    assert.deepEqual(done.removed.sort(), ["console:p1.json", "root:console-dev", "session:20250801-101010-aaaaaa"]);
    assert.deepEqual(done.failed, []);
    assert.equal(done.bytes, 5 + 3 + SESSION_STATE.length);
    assert.equal(fs.existsSync(old), false);
    assert.equal(fs.existsSync(path.join(plan2code, "console-dev")), false);
    assert.ok(fs.existsSync(path.join(plan2code, "notes.txt")), "not asked for, so not removed");
    for (const p of kept) assert.ok(fs.existsSync(p), p);
    assert.ok(fs.existsSync(path.join(consoleDir, "runtime", "x.json")));
  } finally {
    fs.rmSync(plan2code, { recursive: true, force: true });
  }
});

test("cleanup lists the project's completed specs untouched for 30 days, and removes only those", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-cleanup-completed-"));
  const consoleDir = path.join(base, "home", "console");
  const project = path.join(base, "project");
  const completed = path.join(project, "specs--completed");
  try {
    const put = (p, body = "{}") => {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, body);
      return p;
    };
    fs.mkdirSync(consoleDir, { recursive: true });
    fs.mkdirSync(project, { recursive: true });
    const g = gitInit(project);
    const opts = { consoleDir, plan2codeDir: path.join(base, "home"), skipSid: "x", project };

    // No specs--completed/ at all is just nothing to list.
    assert.deepEqual((await cleanupFindings(opts)).items, []);

    backdate(put(path.join(completed, "old-spec", "overview.md"), "abc"));
    backdate(path.join(completed, "old-spec"));
    put(path.join(completed, "fresh-spec", "overview.md"));
    // An old folder with one file finalized today: still recent.
    backdate(put(path.join(completed, "touched-spec", "phase-1.md")));
    put(path.join(completed, "touched-spec", "overview.md"));
    backdate(put(path.join(completed, "README.md")));
    backdate(put(path.join(project, "specs", "live-spec", "overview.md")));
    // Committed, so Cleanup may delete it (an untracked one is refused: see the next test).
    g("add", "specs--completed/old-spec");
    g("commit", "-q", "-m", "archive old-spec");

    const { items } = await cleanupFindings(opts);
    assert.deepEqual(items.map((i) => i.id), ["completed:old-spec"]);
    assert.equal(items[0].where, "completed");
    assert.equal(items[0].kind, "folder");
    assert.equal(items[0].bytes, 3);

    // Without a project, the archive is never looked at.
    const { project: _p, ...noProject } = opts;
    assert.deepEqual((await cleanupFindings(noProject)).items, []);

    const done = await removeCleanup(["completed:old-spec", "completed:fresh-spec", "completed:../specs", "completed:README.md"], opts);
    assert.deepEqual(done.removed, ["completed:old-spec"]);
    assert.equal(fs.existsSync(path.join(completed, "old-spec")), false);
    for (const p of ["fresh-spec", "touched-spec", "README.md"]) assert.ok(fs.existsSync(path.join(completed, p)), p);
    assert.ok(fs.existsSync(path.join(project, "specs", "live-spec")));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("cleanup refuses a completed spec git does not track, says why, and still deletes a tracked one and everything else", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-cleanup-guard-"));
  const home = path.join(base, "home");
  const consoleDir = path.join(home, "console");
  const project = path.join(base, "project");
  const completed = path.join(project, "specs--completed");
  try {
    const put = (p, body = "{}") => {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, body);
      return p;
    };
    const oldSpec = (name, file = "overview.md") => {
      backdate(put(path.join(completed, name, file), "abc"));
      backdate(path.join(completed, name));
    };
    fs.mkdirSync(consoleDir, { recursive: true });
    fs.mkdirSync(project, { recursive: true });
    const g = gitInit(project);
    // The default: Init gitignores the archive, so only a forced add tracks a spec.
    put(path.join(project, ".gitignore"), "specs--completed/\n");
    oldSpec("tracked-spec");
    oldSpec("untracked-spec");
    oldSpec("partly-spec");
    oldSpec("edited-spec");
    g("add", ".gitignore");
    g("add", "-f", "specs--completed/tracked-spec", "specs--completed/partly-spec", "specs--completed/edited-spec");
    g("commit", "-q", "-m", "archive");
    // A file added after the commit: git could not give it back.
    oldSpec("partly-spec", "notes.md");
    // A tracked file edited after the commit: git could give back only the old text.
    backdate(put(path.join(completed, "edited-spec", "overview.md"), "edited"));
    backdate(path.join(completed, "edited-spec"));
    // Not a spec: removed as before, in the same call.
    backdate(put(path.join(consoleDir, "stray.json")));

    const opts = { consoleDir, plan2codeDir: home, skipSid: "x", project };
    const ids = ["completed:tracked-spec", "completed:untracked-spec", "completed:partly-spec", "completed:edited-spec", "console:stray.json"];
    assert.deepEqual((await cleanupFindings(opts)).items.map((i) => i.id).sort(), [...ids].sort(), "the scan still lists all of them");

    const done = await removeCleanup(ids, opts);
    assert.deepEqual(done.removed.sort(), ["completed:tracked-spec", "console:stray.json"]);
    assert.deepEqual(done.refused.sort(), ["completed:edited-spec", "completed:partly-spec", "completed:untracked-spec"]);
    assert.deepEqual(done.failed, []);
    assert.equal(fs.existsSync(path.join(completed, "tracked-spec")), false, "a tracked spec is deleted");
    assert.equal(fs.existsSync(path.join(consoleDir, "stray.json")), false);
    for (const name of ["untracked-spec", "partly-spec", "edited-spec"]) assert.ok(fs.existsSync(path.join(completed, name, "overview.md")), name + " is kept");
    assert.ok(fs.existsSync(path.join(completed, "partly-spec", "notes.md")));
    assert.match(done.refusal, /^Kept 3 completed specs git does not track as they stand, so deleting them would lose them for good: /);
    assert.ok(done.refusal.includes("specs--completed/untracked-spec/"), done.refusal);
    assert.ok(done.refusal.includes("specs--completed/partly-spec/"), done.refusal);
    assert.ok(done.refusal.includes("specs--completed/edited-spec/"), done.refusal);
    assert.equal(fs.readFileSync(path.join(completed, "edited-spec", "overview.md"), "utf8"), "edited", "the uncommitted edit survives");
    assert.equal(done.refusal.includes("specs--completed/tracked-spec/"), false, "the deleted spec is not named");

    // A project that is not a repository at all: nothing there is tracked.
    const loose = path.join(base, "loose");
    backdate(put(path.join(loose, "specs--completed", "only-spec", "overview.md")));
    backdate(path.join(loose, "specs--completed", "only-spec"));
    const alone = await removeCleanup(["completed:only-spec"], { ...opts, project: loose });
    assert.deepEqual(alone.removed, []);
    assert.deepEqual(alone.refused, ["completed:only-spec"]);
    assert.equal(alone.refusal, "Kept specs--completed/only-spec/: git does not track it as it stands, so deleting it would lose it for good. Commit it first, or delete it yourself once it is backed up.");
    assert.ok(fs.existsSync(path.join(loose, "specs--completed", "only-spec")));

    // Nothing refused: no line.
    assert.equal((await removeCleanup([], opts)).refusal, "");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("User Preferences: wider, its body scrolls and the button bar stays put, without touching dialogs that borrow .looks", () => {
  const html = fs.readFileSync(path.join(ROOT, "src", "web-console", "public", "index.html"), "utf8");
  const css = joinedCss();
  const dialog = html.match(/<dialog class="modal looks prefs" id="looks-modal"[^>]*>([\s\S]*?)<\/dialog>/);
  assert.ok(dialog, "the Preferences dialog carries the prefs class");
  const body = dialog[1].indexOf('<div class="prefs-body">');
  const actions = dialog[1].indexOf('<div class="modal-actions">');
  assert.ok(body >= 0 && actions > body, "the fieldsets sit in .prefs-body, before the actions");
  assert.ok(dialog[1].lastIndexOf("</fieldset>") < actions, "every fieldset is inside the scrolling body");
  assert.match(css, /\.modal\.prefs \{ width: min\(1080px, var\(--card-width\), calc\(100vw - 32px\)\); max-width: none; \}/);
  assert.match(css, /\.prefs-body \{[^}]*overflow-y: auto/);
  assert.match(css, /\.modal\.prefs \.modal-actions \{[^}]*flex: none/);
});

// A temp project with specs/a (overview) and specs/b (no overview), and a
// file outside the root for escapes to aim at.
function overviewProject() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-overview-"));
  const root = path.join(base, "project");
  fs.mkdirSync(path.join(root, "specs", "a"), { recursive: true });
  fs.mkdirSync(path.join(root, "specs", "b"), { recursive: true });
  fs.writeFileSync(path.join(root, "specs", "a", "overview.md"), "# Overview A\n");
  fs.writeFileSync(path.join(root, "specs", "a", "phase-1.md"), "- [ ] **Task 1.1:** x\n");
  fs.writeFileSync(path.join(root, "specs", "b", "notes.md"), "notes\n");
  // Planned, not documented: a Pathfinder map and a live draft beside the
  // copy Revise plan keeps of the last one.
  fs.mkdirSync(path.join(root, "specs", "c", "pathfinder"), { recursive: true });
  fs.writeFileSync(path.join(root, "specs", "c", "pathfinder", "map.md"), "# Map C\n");
  fs.writeFileSync(path.join(root, "specs", "c", "PLAN-DRAFT-20261020.md"), "# Draft C\n");
  fs.writeFileSync(path.join(root, "specs", "c", "PLAN-DRAFT-20261020-prev.md"), "# Old draft C\n");
  fs.mkdirSync(path.join(base, "outside"));
  fs.writeFileSync(path.join(base, "outside", "overview.md"), "# SECRET\n");
  return { base, root };
}

test("readOverview reads a spec's overview and nothing outside the root", async () => {
  const { base, root } = overviewProject();
  try {
    assert.equal(await readOverview(root, "specs/a"), "# Overview A\n");
    assert.equal(await readOverview(root, "specs/b"), null);
    assert.equal(await readOverview(root, "../outside"), null);
    assert.equal(await readOverview(root, path.join(base, "outside")), null);
    assert.equal(await readOverview(root, ""), null);
    assert.equal(await readOverview("", "specs/a"), null);
    let linked = true;
    try {
      fs.symlinkSync(path.join(base, "outside"), path.join(root, "specs", "link"), "junction");
    } catch (err) {
      if (err.code !== "EPERM") throw err;
      linked = false;
    }
    if (linked) assert.equal(await readOverview(root, "specs/link"), null);

    // A root that is the drive (or filesystem) root itself still contains
    // its own files: the root already ends in a separator.
    const driveRoot = path.parse(root).root;
    assert.equal(await readOverview(driveRoot, path.relative(driveRoot, path.join(root, "specs", "a"))), "# Overview A\n");
    // A folder whose name merely starts with ".." is inside the root.
    fs.mkdirSync(path.join(root, "..dots"));
    fs.writeFileSync(path.join(root, "..dots", "overview.md"), "# Dots\n");
    assert.equal(await readOverview(root, "..dots"), "# Dots\n");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("readSpecFile reads a spec's map and live plan draft, and names the file", async () => {
  const { base, root } = overviewProject();
  try {
    assert.deepEqual(await readSpecFile(root, "specs/c", "map"), { file: "pathfinder/map.md", text: "# Map C\n" });
    assert.deepEqual(await readSpecFile(root, "specs/c", "draft"), { file: "PLAN-DRAFT-20261020.md", text: "# Draft C\n" });
    assert.deepEqual(await readSpecFile(root, "specs/a", "overview"), { file: "overview.md", text: "# Overview A\n" });
    assert.equal(await readSpecFile(root, "specs/c", "overview"), null);
    assert.equal(await readSpecFile(root, "specs/a", "map"), null);
    assert.equal(await readSpecFile(root, "specs/a", "draft"), null);
    assert.equal(await readSpecFile(root, "specs/c", "phase-1.md"), null, "only the known kinds");
    assert.equal(await readSpecFile(root, "../outside", "draft"), null);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("GET /overview serves the session's spec, and on the dashboard only a scanned one", async () => {
  const { base, root } = overviewProject();
  const sids = [];
  try {
    const get = (s, q = "", cookie = s.cookie) =>
      fetch(`${s.base}/overview${q}`, { headers: cookie ? { cookie, connection: "close" } : { connection: "close" } });

    const plan = cliIn(root, ["open", "--workflow", "plan", "--spec", "specs/a", "--no-open"]);
    sids.push(plan.json.sid);
    const p = sessionUrl(plan.json.url);
    const ok = await get(p, "?spec=specs/b");
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get("content-type"), /^text\/markdown/);
    assert.equal(ok.headers.get("cache-control"), "no-store");
    assert.equal(await ok.text(), "# Overview A\n", "the spec query is ignored outside the dashboard");
    assert.equal((await get(p, "", null)).status, 403);

    const noOverview = cliIn(root, ["open", "--workflow", "plan", "--spec", "specs/b", "--no-open"]);
    sids.push(noOverview.json.sid);
    assert.equal((await get(sessionUrl(noOverview.json.url))).status, 204, "no overview.md is normal: 204, not a failed request in the console");

    const dash = cliIn(root, ["open", "--workflow", "dashboard", "--no-open"]);
    sids.push(dash.json.sid);
    const d = sessionUrl(dash.json.url);
    assert.equal((await get(d, "?spec=specs/a")).status, 200);
    // A scanned spec with no overview.md: the page hides the tab on this 204 (anything but a 200).
    assert.ok(readState(dash.json.session).scan.specs.some((s) => s.dir === "specs/b"), "specs/b is in the scan");
    assert.equal((await get(d, "?spec=specs/b")).status, 204);
    assert.equal((await get(d, "?spec=specs/../..")).status, 204);
    assert.equal((await get(d, "?spec=specs/not-scanned")).status, 204);
    // ?file= picks the map or the live draft, and names it for the page.
    const map = await get(d, "?spec=specs/c&file=map");
    assert.equal(map.status, 200);
    assert.equal(map.headers.get("x-spec-file"), encodeURIComponent("pathfinder/map.md"));
    assert.equal(await map.text(), "# Map C\n");
    const draft = await get(d, "?spec=specs/c&file=draft");
    assert.equal(draft.headers.get("x-spec-file"), "PLAN-DRAFT-20261020.md");
    assert.equal(await draft.text(), "# Draft C\n");
    assert.equal((await get(d, "?spec=specs/c")).status, 204, "no overview.md yet");
    assert.equal((await get(d, "?spec=specs/c&file=nope")).status, 204);
  } finally {
    for (const s of sids) cliIn(root, ["stop", "--session", s, "--force"]);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// The Prototypes tab's routes: the list, one .md, and opening one .html in the
// default browser (PLAN2CODE_NO_BROWSER keeps the suite from starting one).
// The spec is chosen as /overview chooses it, and nothing outside the spec's
// prototypes/ folder is read or opened.
test("the Prototypes routes list, read and open only a scanned spec's prototypes", async () => {
  const { base, root } = overviewProject();
  const protos = path.join(root, "specs", "p", "prototypes");
  fs.mkdirSync(protos, { recursive: true });
  fs.writeFileSync(path.join(protos, "pick.md"), "# Pick\n");
  fs.writeFileSync(path.join(protos, "pick.html"), "<p>pick</p>\n");
  const sids = [];
  try {
    const dash = cliIn(root, ["open", "--workflow", "dashboard", "--no-open"]);
    sids.push(dash.json.sid);
    const d = sessionUrl(dash.json.url);
    const get = (q, cookie = d.cookie) =>
      fetch(`${d.base}${q}`, { headers: cookie ? { cookie, connection: "close" } : { connection: "close" } });
    const open = (body, origin = d.base) =>
      fetch(`${d.base}/open-prototype`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: d.cookie, origin, connection: "close" },
        body: JSON.stringify(body),
      });

    const list = await get("/prototypes?spec=specs/p");
    assert.equal(list.status, 200);
    assert.deepEqual(await list.json(), { files: [{ name: "pick.html", kind: "html" }, { name: "pick.md", kind: "md" }] });
    assert.equal((await get("/prototypes?spec=specs/p", null)).status, 403);
    assert.equal((await get("/prototypes?spec=specs/a")).status, 204, "no prototypes folder: no tab");
    assert.equal((await get("/prototypes?spec=specs/not-scanned")).status, 204);

    const doc = await get("/prototype?spec=specs/p&name=pick.md");
    assert.equal(doc.status, 200);
    assert.equal(await doc.text(), "# Pick\n");
    for (const name of ["pick.html", "../../a/overview.md", "missing.md"]) {
      assert.equal((await get("/prototype?spec=specs/p&name=" + encodeURIComponent(name))).status, 204, name);
    }

    // PLAN2CODE_NO_BROWSER is set for the suite, so nothing opens and the
    // answer says why, with the full path for the page to show.
    const ok = await open({ spec: "specs/p", name: "pick.html" });
    assert.equal(ok.status, 200);
    const okBody = await ok.json();
    assert.equal(okBody.ok, false);
    assert.match(okBody.reason, /NO_BROWSER/);
    assert.equal(okBody.path, fs.realpathSync.native(path.join(protos, "pick.html")));
    for (const body of [
      { spec: "specs/p", name: "pick.md" },
      { spec: "specs/p", name: "../pick.html" },
      { spec: "specs/p", name: path.join(protos, "pick.html") },
      { spec: "specs/not-scanned", name: "pick.html" },
      { spec: "specs/p" },
    ]) {
      assert.equal((await open(body)).status, 404, JSON.stringify(body));
    }
    assert.notEqual((await open({ spec: "specs/p", name: "pick.html" }, "https://evil.example")).status, 200, "another site's page cannot open files");

    // Away from the dashboard, the session's own spec is used and ?spec= is ignored.
    const plan = cliIn(root, ["open", "--workflow", "plan", "--spec", "specs/p", "--no-open"]);
    sids.push(plan.json.sid);
    const p = sessionUrl(plan.json.url);
    const own = await fetch(`${p.base}/prototypes?spec=specs/a`, { headers: { cookie: p.cookie, connection: "close" } });
    assert.equal(own.status, 200);
    assert.equal((await own.json()).files.length, 2);
  } finally {
    for (const s of sids) cliIn(root, ["stop", "--session", s, "--force"]);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("open records worktree and branch, and wakes only a freshly opened dashboard", () => {
  const dash = cli(["open", "--workflow", "dashboard", "--no-open"]);
  try {
    assert.equal(dash.json.terminalLine, terminalLine(dash.json.url));
    const state = readState(dash.json.session);
    assert.equal(state.wake, true);
    assert.equal(state.worktree, repoRoots(ROOT).worktree);
    assert.equal(state.branch, repoRoots(ROOT).branch);

    cli(["open", "--resume", dash.json.sid, "--workflow", "plan", "--no-open"]);
    assert.equal("wake" in readState(dash.json.session), false);
    cli(["open", "--resume", dash.json.sid, "--workflow", "dashboard", "--no-open"]);
    assert.equal("wake" in readState(dash.json.session), false, "a return to the dashboard never replays");
    cli(["open", "--resume", dash.json.sid, "--no-open"]);
    assert.equal("wake" in readState(dash.json.session), false);
  } finally {
    cli(["stop", "--session", dash.json.sid, "--force"]);
  }

  const plan = cli(["open", "--workflow", "plan", "--no-open"]);
  assert.equal("wake" in readState(plan.json.session), false);
  cli(["stop", "--session", plan.json.sid, "--force"]);
});

test("a dashboard open lists the repo's local skills in scan.localSkills, and leaves the field out when there are none", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-local-skills-open-"));
  const sids = [];
  try {
    const withSkills = path.join(base, "with");
    const files = {
      ".claude/skills/demo/SKILL.md": "---\nname: demo\ndescription: A demo.\nargument-hint: \"[file]\"\n---\n",
      ".agents/skills/broken/SKILL.md": "---\nname: [never closed\n",
      ".agents/skills/odd/SKILL.md/inner.txt": "SKILL.md is a folder here",
    };
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(withSkills, rel)), { recursive: true });
      fs.writeFileSync(path.join(withSkills, rel), text);
    }
    const dash = cliIn(withSkills, ["open", "--workflow", "dashboard", "--no-open"]);
    sids.push([withSkills, dash.json.sid]);
    assert.deepEqual(readState(dash.json.session).scan.localSkills, [
      { dir: ".claude/skills/demo", name: "demo", description: "A demo.", hint: "[file]" },
      { dir: ".agents/skills/broken", name: "broken", description: "", hint: "" },
    ]);

    const none = path.join(base, "none");
    fs.mkdirSync(none);
    const empty = cliIn(none, ["open", "--workflow", "dashboard", "--no-open"]);
    sids.push([none, empty.json.sid]);
    assert.equal("localSkills" in readState(empty.json.session).scan, false);
  } finally {
    for (const [root, sid] of sids) cliIn(root, ["stop", "--session", sid, "--force"]);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("open removes a month-old session without printing it", async () => {
  const oldSid = "20250101-101010-abcdef";
  const oldDir = path.join(HOME, "sessions", oldSid);
  fs.mkdirSync(oldDir, { recursive: true });
  fs.writeFileSync(path.join(oldDir, "state.json"), "{}");
  backdate(path.join(oldDir, "state.json"));
  const res = cli(["open", "--workflow", "plan", "--no-open"]);
  cli(["stop", "--session", res.json.sid, "--force"]);
  assert.equal("swept" in res.json, false, "the sweep is housekeeping, not output");
  for (let i = 0; i < 20 && fs.existsSync(oldDir); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(fs.existsSync(oldDir), false);
});

test("open removes a month-old handoff and both its files without printing them", async () => {
  const id = "2025-01-01-0900-handoff";
  fs.mkdirSync(HANDOFFS_DIR, { recursive: true });
  const files = [path.join(HANDOFFS_DIR, id + ".md"), path.join(HANDOFFS_DIR, id + ".json")];
  fs.writeFileSync(files[0], "# Handoff: old\n");
  fs.writeFileSync(files[1], "{}");
  for (const f of files) backdate(f);
  const res = cli(["open", "--workflow", "plan", "--no-open"]);
  cli(["stop", "--session", res.json.sid, "--force"]);
  assert.equal("swept" in res.json, false, "the sweep is housekeeping, not output");
  for (let i = 0; i < 20 && files.some((f) => fs.existsSync(f)); i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(files.filter((f) => fs.existsSync(f)), []);
});

test("open prints the terminal line; post and wait leave it out until it changes; the collected result on disk does not carry it", async () => {
  const res = cli(["open", "--file", payload("tl.json", BASE), "--no-open"]);
  const s = sessionUrl(res.json.url);
  try {
    const posted = cli(["post", "--session", res.json.sid, "--file", payload("tl2.json", { agent: { status: "waiting" } })]);
    assert.equal(res.json.terminalLine, terminalLine(res.json.url));
    assert.equal("terminalLine" in posted.json, false, "unchanged, so not repeated");

    const waiting = cli(["wait", "--session", res.json.sid, "--seconds", "5"]);
    assert.equal(waiting.status, 10);
    assert.deepEqual(waiting.json, { waiting: true, open: 1 });

    const sent = await fetch(`${s.base}/submit`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: s.cookie, connection: "close" },
      body: JSON.stringify({ actions: [{ i: "q1", type: "answer", kind: "choice", k: "A" }], reply: "Export format: a" }),
    });
    assert.equal(sent.status, 200);
    const done = cli(["wait", "--session", res.json.sid, "--seconds", "10"]);
    assert.equal(done.status, 0);
    assert.equal("terminalLine" in done.json, false);
    assert.equal(done.json.reply, "Export format: a");
    const onDisk = JSON.parse(fs.readFileSync(path.join(res.json.session, "result.json"), "utf8"));
    assert.equal("terminalLine" in onDisk, false);
    assert.ok(onDisk.consumedAt);

    const js = await fetch(`${s.base}/labels.js`, { headers: { cookie: s.cookie, connection: "close" } });
    assert.equal(js.status, 200);
    assert.match(js.headers.get("content-type"), /javascript/);
  } finally {
    cli(["stop", "--session", res.json.sid, "--force"]);
  }
});

test("notes/quick-task.md has a quick-task build tick the Plan tab's steps live", () => {
  const md = fs.readFileSync(path.join(ROOT, "src", "web-console", "notes", "quick-task.md"), "utf8");
  const section = md;
  assert.ok(!section.includes('"title":"Build progress"'), "no separate progress tab");
  assert.match(section, /After each step/);
  assert.ok(section.includes('{"id":"steps","state":"settled","md":"## Steps\\n\\n- [ ] **1.**'), "the plan's Steps start as a checklist");
  assert.ok(section.includes('"docs":[{"id":"plan","blocks":[{"id":"steps"'), "a step post reposts the plan's steps block, its version moving by itself");
  assert.ok(section.includes("- [x] **1.** Step one"));
});

test("notes/quick-task.md has the finished quick task offer Back to the dashboard as well as the review", () => {
  const md = fs.readFileSync(path.join(ROOT, "src", "web-console", "notes", "quick-task.md"), "utf8");
  const bullet = md.slice(md.indexOf("**Finish after the build:**"), md.indexOf("**Escalated / aborted:**"));
  assert.ok(bullet.includes('"dashboard":true'));
  assert.ok(bullet.includes("Review it now"));
});

// A review card says "Nothing has been changed yet" unless it sends nothingYet:false
// (screens/cards.js), and both of these come after the build is on disk.
test("notes/quick-task.md has its post-build review cards drop the nothing-changed-yet line", () => {
  const md = fs.readFileSync(path.join(ROOT, "src", "web-console", "notes", "quick-task.md"), "utf8");
  const bullet = md.slice(md.indexOf("**See it running, before the finish:**"), md.indexOf("**Archive a finished folder:**"));
  for (const title of ["See it running", "Does it look right?"]) {
    const at = bullet.indexOf(`\`review\` "${title}" (`);
    assert.ok(at >= 0, `the ${title} card is specified`);
    const spec = bullet.slice(at, bullet.indexOf("with `--wait`", at));
    assert.ok(spec.includes('"nothingYet":false'), `the ${title} card sends nothingYet:false`);
  }
});

// Show me it working: a screenshot saved under <session>/shots/ posts as an
// image block and is served back; nothing else is reachable through /shots/.
test("an image block under the session's shots folder round-trips, and /shots/ serves nothing else", async () => {
  const res = cli(["open", "--workflow", "implement", "--no-open"]);
  const m = res.json.url.match(/^(http:\/\/127\.0\.0\.1:\d+)\/s\/([^/]+)\//);
  const cookie = cookieFor(m[1], m[2]);
  try {
    const shots = path.join(res.json.session, "shots");
    fs.mkdirSync(shots, { recursive: true });
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 7)]);
    fs.writeFileSync(path.join(shots, "home-page.png"), png);
    const patch = { docs: [{ id: "shown", title: "Shown working", blocks: [{ id: "s1", image: "shots/home-page.png", alt: "The home page with the new button" }] }] };
    cli(["post", "--session", res.json.sid, "--file", payload("shots-ok.json", patch)]);
    const block = readState(res.json.session).docs.find((d) => d.id === "shown").blocks[0];
    assert.equal(block.image, "shots/home-page.png", "stored session-relative");
    assert.equal(block.md, undefined);

    // Its alt text is a caption, held to the same vocabulary rule as a title.
    const jargon = { docs: [{ id: "shown", blocks: [{ id: "s1", image: "shots/home-page.png", alt: "Grilling the home page" }] }] };
    const refused = cli(["post", "--session", res.json.sid, "--file", payload("shots-jargon.json", jargon)], { expectFail: true });
    assert.equal(refused.status, 3);
    assert.match(refused.stderr, /alt: contains internal vocabulary/);
    // A changed picture or caption is a new version of the doc.
    const before = readState(res.json.session).docs.find((d) => d.id === "shown").version;
    const recaption = { docs: [{ id: "shown", blocks: [{ id: "s1", image: "shots/home-page.png", alt: "The home page, after the fix" }] }] };
    cli(["post", "--session", res.json.sid, "--file", payload("shots-recaption.json", recaption)]);
    assert.equal(readState(res.json.session).docs.find((d) => d.id === "shown").version, before + 1);

    const got = await fetch(m[1] + "/shots/home-page.png", { headers: { cookie } });
    assert.equal(got.status, 200);
    assert.equal(got.headers.get("content-type"), "image/png");
    assert.equal(got.headers.get("cache-control"), "no-store");
    assert.deepEqual(Buffer.from(await got.arrayBuffer()), png);

    const anon = await fetch(m[1] + "/shots/home-page.png");
    assert.equal(anon.status, 403, "the cookie is still required");
    await anon.arrayBuffer();

    // Raw request lines: fetch would fold the `..` away before sending.
    const raw = (p) =>
      new Promise((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port: Number(new URL(m[1]).port), path: p, headers: { cookie } }, (r) => {
          r.resume();
          r.on("end", () => resolve(r.statusCode));
        });
        req.on("error", reject);
        req.end();
      });
    for (const p of ["/shots/../state.json", "/shots/..%2fstate.json", "/shots/missing.png", "/shots/home-page.png?x=1"]) {
      assert.equal(await raw(p), 404, p);
    }
  } finally {
    cli(["stop", "--session", res.json.sid, "--force"]);
  }
});

// The Changes tab: a `diff` block names a .diff file saved directly in the
// session folder (changes.mjs diff). The server reads it like a file block,
// keeps the name and the text on the block and never lets it reach outside.
test("a diff block reads a .diff file in the session folder, refreshes and turns back into text", () => {
  const res = cli(["open", "--workflow", "implement", "--no-open"]);
  const sid = res.json.sid;
  const dir = res.json.session;
  const post = (name, patch, opts) => cli(["post", "--session", sid, "--file", payload(name, patch)], opts);
  const doc = () => readState(dir).docs.find((d) => d.id === "changes");
  try {
    const first = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new TASK_COMPLETE\n";
    fs.writeFileSync(path.join(dir, "changes.diff"), first);
    post("diff-ok.json", { docs: [{ id: "changes", title: "Changes", blocks: [{ id: "c1", diff: "changes.diff" }] }] });
    const block = doc().blocks[0];
    assert.equal(block.diff, "changes.diff");
    assert.equal(block.text, first, "the file's text, loop markers in a diff are not the agent's words");
    assert.equal(block.md, undefined, "a diff block holds no markdown");
    assert.equal(block.state, "settled");

    // The same file again is not a new version; a changed one is, re-sent or refreshed.
    const v1 = doc().version;
    post("diff-same.json", { docs: [{ id: "changes", blocks: [{ id: "c1", diff: "changes.diff" }] }] });
    assert.equal(doc().version, v1);
    const second = first + "+more\n";
    fs.writeFileSync(path.join(dir, "changes.diff"), second);
    post("diff-resend.json", { docs: [{ id: "changes", blocks: [{ id: "c1", diff: "changes.diff" }] }] });
    assert.equal(doc().blocks[0].text, second);
    assert.equal(doc().version, v1 + 1);
    const third = second + "+again\n";
    fs.writeFileSync(path.join(dir, "changes.diff"), third);
    post("diff-refresh.json", { docs: [{ id: "changes", refresh: true }] });
    assert.equal(doc().blocks[0].text, third);
    assert.equal(doc().version, v1 + 2);

    // An empty file is the page's empty state, not an error.
    fs.writeFileSync(path.join(dir, "changes.diff"), "");
    post("diff-empty.json", { docs: [{ id: "changes", refresh: true }] });
    assert.equal(doc().blocks[0].text, "");

    // A diff block cannot carry other content.
    const both = post("diff-md.json", { docs: [{ id: "changes", blocks: [{ id: "c2", diff: "changes.diff", md: "text" }] }] }, { expectFail: true });
    assert.equal(both.status, 3);
    assert.match(both.stderr, /cannot also carry "md", "file" or "image"/);

    // Text over it: the block stops being a diff and a refresh no longer reads it.
    post("diff-to-md.json", { docs: [{ id: "changes", blocks: [{ id: "c1", md: "Plain words." }] }] });
    assert.equal(doc().blocks[0].diff, undefined);
    assert.equal(doc().blocks[0].text, undefined);
    assert.equal(doc().blocks[0].md, "Plain words.");
    const none = post("diff-none.json", { docs: [{ id: "changes", refresh: true }] }, { expectFail: true });
    assert.match(none.stderr, /found no file or diff blocks to re-read/);
  } finally {
    cli(["stop", "--session", sid, "--force"]);
  }
});

// When the changes could not be read, the agent sends the plain reason as the
// block's `error` instead of a diff; a diff sent later replaces it.
test("a diff block may carry one line of error instead of a diff, never both", () => {
  const res = cli(["open", "--workflow", "implement", "--no-open"]);
  const sid = res.json.sid;
  const dir = res.json.session;
  const post = (name, patch, opts) => cli(["post", "--session", sid, "--file", payload(name, patch)], opts);
  const block = () => readState(dir).docs.find((d) => d.id === "changes").blocks[0];
  try {
    post("err-ok.json", { docs: [{ id: "changes", title: "Changes", blocks: [{ id: "c1", error: "  No snapshot was taken at the start of this run.  " }] }] });
    assert.equal(block().error, "No snapshot was taken at the start of this run.");
    assert.equal(block().diff, undefined);
    assert.equal(block().text, undefined);
    assert.equal(block().state, "settled");

    for (const [name, b, why] of [
      ["err-both.json", { id: "c1", diff: "changes.diff", error: "x" }, /carries "diff" or "error", never both/],
      ["err-md.json", { id: "c1", error: "x", md: "text" }, /an error block cannot also carry "md", "file" or "image"/],
      ["err-lines.json", { id: "c1", error: "one\ntwo" }, /must be one line of prose/],
      ["err-blank.json", { id: "c1", error: "   " }, /must be one line of prose/],
      ["err-type.json", { id: "c1", error: 3 }, /must be one line of prose/],
    ]) {
      fs.writeFileSync(path.join(dir, "changes.diff"), "diff --git a/a b/a\n");
      const r = post(name, { docs: [{ id: "changes", blocks: [b] }] }, { expectFail: true });
      assert.equal(r.status, 3, name);
      assert.match(r.stderr, why, name);
    }

    // A diff over it clears the error, and an error over a diff clears the text.
    const text = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n";
    fs.writeFileSync(path.join(dir, "changes.diff"), text);
    post("err-to-diff.json", { docs: [{ id: "changes", blocks: [{ id: "c1", diff: "changes.diff" }] }] });
    assert.equal(block().text, text);
    assert.equal(block().error, undefined);
    post("diff-to-err.json", { docs: [{ id: "changes", blocks: [{ id: "c1", error: "The snapshot is gone." }] }] });
    assert.equal(block().error, "The snapshot is gone.");
    assert.equal(block().diff, undefined);
    assert.equal(block().text, undefined);
  } finally {
    cli(["stop", "--session", sid, "--force"]);
  }
});

test("a diff block refuses a path, a wrong extension, a missing file and a link out of the session folder", () => {
  const res = cli(["open", "--workflow", "implement", "--no-open"]);
  const sid = res.json.sid;
  const dir = res.json.session;
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-diff-outside-"));
  const post = (name, diff) => cli(["post", "--session", sid, "--file", payload(name, { docs: [{ id: "changes", blocks: [{ id: "c1", diff }] }] })], { expectFail: true });
  try {
    fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
    fs.writeFileSync(path.join(dir, "sub", "changes.diff"), "x\n");
    fs.writeFileSync(path.join(dir, "notes.txt"), "x\n");
    fs.writeFileSync(path.join(outside, "secret.diff"), "x\n");
    const cases = [
      ["sub/changes.diff", /needs a plain name/],
      ["sub\\changes.diff", /needs a plain name/],
      ["../changes.diff", /needs a plain name/],
      [path.join(outside, "secret.diff"), /needs a plain name/],
      ["notes.txt", /needs a plain name/],
      ["missing.diff", /does not exist in the session folder. Run changes.mjs diff first/],
    ];
    for (const [name, message] of cases) {
      const r = post("diff-bad.json", name);
      assert.equal(r.status, 3, name);
      assert.match(r.stderr, message, name);
    }
    try {
      fs.symlinkSync(path.join(outside, "secret.diff"), path.join(dir, "link.diff"), "file");
    } catch {
      console.log("skipped the link case: this platform cannot create a symbolic link here");
      return;
    }
    const linked = post("diff-link.json", "link.diff");
    assert.equal(linked.status, 3);
    assert.match(linked.stderr, /is outside the session folder/);
  } finally {
    cli(["stop", "--session", sid, "--force"]);
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("a diff file over 512 KB is cut at a whole line with the too-large line, never an error", () => {
  const res = cli(["open", "--workflow", "implement", "--no-open"]);
  const sid = res.json.sid;
  const dir = res.json.session;
  try {
    const line = "+" + "x".repeat(99) + "\n";
    fs.writeFileSync(path.join(dir, "big.diff"), line.repeat(Math.ceil((600 * 1024) / line.length)));
    cli(["post", "--session", sid, "--file", payload("diff-big.json", { docs: [{ id: "changes", blocks: [{ id: "c1", diff: "big.diff" }] }] })]);
    const text = readState(dir).docs.find((d) => d.id === "changes").blocks[0].text;
    const notice = "\\ No more lines shown: this change is too large to show in full.\n";
    assert.ok(text.endsWith(notice), "ends with the plain line");
    const kept = text.slice(0, -notice.length);
    assert.ok(Buffer.byteLength(kept) <= 512 * 1024, "within the cap");
    assert.ok(kept.endsWith("\n") && kept.split("\n").every((l) => l === "" || l === line.trimEnd()), "only whole lines");
    // A file changes.mjs already cut, and that carries the line, does not get a second one.
    fs.writeFileSync(path.join(dir, "cut.diff"), "diff --git a/a b/a\n" + notice);
    cli(["post", "--session", sid, "--file", payload("diff-cut.json", { docs: [{ id: "changes", blocks: [{ id: "c1", diff: "cut.diff" }] }] })]);
    assert.equal(readState(dir).docs.find((d) => d.id === "changes").blocks[0].text.split(notice).length, 2);
  } finally {
    cli(["stop", "--session", sid, "--force"]);
  }
});

// The server and changes.mjs each spell the too-large line: they must match.
test("the too-large line the server adds is the one changes.mjs adds", async () => {
  const { capPatch } = await import("../src/skill-scripts/changes.mjs");
  const { DIFF_TOO_LARGE } = await import("../src/web-console/patches.mjs");
  const patch = "diff --git a/a b/a\n" + "+x\n".repeat(50) + "diff --git a/b b/b\n" + "+y\n".repeat(50);
  const cut = capPatch(patch, 200);
  assert.equal(cut.truncated, true);
  assert.ok(cut.patch.includes(DIFF_TOO_LARGE + "\n"));
});

// /app.css is the files under public/styles/ joined in CSS_ORDER (one newline
// after each), then the accent rules. The files themselves are never served.
test("/app.css is the style files joined in CSS_ORDER with the accent rules last", async () => {
  const { CSS_ORDER, asset, etagOf } = await import("../src/web-console/static.mjs");
  const dir = path.join(ROOT, "src", "web-console", "public", "styles");
  const res = cli(["open", "--workflow", "review", "--no-open"]);
  const m = res.json.url.match(/^(http:\/\/127\.0\.0\.1:\d+)\/s\/([^/]+)\//);
  const cookie = cookieFor(m[1], m[2]);
  try {
    const r = await fetch(m[1] + "/app.css", { headers: { cookie } });
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /^text\/css/);
    const body = await r.text();
    // One newline between files: each file's own last newline is that one.
    const joined = CSS_ORDER.map((f) => fs.readFileSync(path.join(dir, f), "utf8").replace(/\n$/, "")).join("\n") + "\n";
    assert.ok(body.startsWith(joined), "the body opens with the files, in CSS_ORDER, one newline between");
    const accents = body.slice(joined.length);
    assert.match(accents, /^\n*\/\* Generated by server\.mjs from palette\.js/, "the accent rules come last");
    assert.ok(accents.includes(`:root[data-looks-accent="violet"]`));
    // The tests' helper joins through the server's own function, so the two agree.
    assert.equal(body, joinedCss() + accents, "joinedCss() plus the accent rules is the body the server returns");
    // The ETag is a hash of the whole body, so a change to any one file moves it.
    assert.equal(r.headers.get("etag"), etagOf(Buffer.from(body)));
    assert.equal(asset("app.css").etag, etagOf(Buffer.from(body)));
    for (const f of CSS_ORDER) {
      const text = fs.readFileSync(path.join(dir, f), "utf8").replace(/\n$/, "");
      assert.notEqual(etagOf(Buffer.from(body.replace(text, text + "\n/* changed */"))), r.headers.get("etag"), `a change to ${f} moves the ETag`);
    }
    for (const f of CSS_ORDER) {
      const own = await fetch(m[1] + "/styles/" + f, { headers: { cookie } });
      assert.equal(own.status, 404, `/styles/${f} is not served on its own`);
      await own.arrayBuffer();
    }
  } finally {
    cli(["stop", "--session", res.json.sid, "--force"]);
  }
});

// The skills the build writes carry public/styles/ with every file in CSS_ORDER,
// and a console started from that tree serves the same /app.css as this one.
test("the built shared console serves the same /app.css as the source console", async (t) => {
  const { CSS_ORDER, asset } = await import("../src/web-console/static.mjs");
  // The console is built once, as skills/_console/<version>/, and every skill forwards to it.
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, "version.json"), "utf8")).version;
  const built = path.join(ROOT, "skills", "_console", version);
  // npm test builds first; a bare run of this file may not have.
  if (!fs.existsSync(path.join(built, "console.mjs"))) return t.skip("skills/ is not built: run npm run build:skills");
  for (const f of CSS_ORDER) assert.ok(fs.existsSync(path.join(built, "public", "styles", f)), `the build is missing public/styles/${f}`);
  const out = execFileSync(process.execPath, [path.join(built, "console.mjs"), "open", "--workflow", "review", "--no-open"], { env: ENV, encoding: "utf8", cwd: ROOT });
  const json = JSON.parse(out.trim().split("\n").pop());
  const m = json.url.match(/^(http:\/\/127\.0\.0\.1:\d+)\/s\/([^/]+)\//);
  try {
    const res = await fetch(m[1] + "/app.css", { headers: { cookie: cookieFor(m[1], m[2]) } });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), asset("app.css").body.toString("utf8"));
  } finally {
    execFileSync(process.execPath, [path.join(built, "console.mjs"), "stop", "--session", json.sid, "--force"], { env: ENV, cwd: ROOT });
  }
});

/* ----------------------------- themes: the stylesheet, the list, copy and delete ----------------------------- */

// Yours lives in PLAN2CODE_THEMES_DIR (THEMES_DIR, set in ENV by the helpers),
// never the real ~/.plan2code/themes/. Each test starts with an empty folder and no looks.
const DEFAULT_THEME = JSON.parse(fs.readFileSync(path.join(ROOT, "src", "web-console", "themes", "builtin", "default.json"), "utf8"));

async function withThemeServer(fn) {
  const looksFile = path.join(HOME, "looks.json");
  const before = fs.existsSync(looksFile) ? fs.readFileSync(looksFile) : null;
  fs.rmSync(looksFile, { force: true });
  fs.rmSync(THEMES_DIR, { recursive: true, force: true });
  const res = cli(["open", "--workflow", "review", "--no-open"]);
  const m = res.json.url.match(/^(http:\/\/127\.0\.0\.1:\d+)\/s\/([^/]+)\//);
  const cookie = cookieFor(m[1], m[2]);
  const saveLooks = (looks) => fs.writeFileSync(looksFile, JSON.stringify({ looks }));
  const readLooks = () => JSON.parse(fs.readFileSync(looksFile, "utf8")).looks;
  const putTheme = (file, theme) => {
    fs.mkdirSync(path.dirname(path.join(THEMES_DIR, file)), { recursive: true });
    fs.writeFileSync(path.join(THEMES_DIR, file), typeof theme === "string" ? theme : JSON.stringify(theme));
  };
  const post = (route, body, origin = m[1]) =>
    fetch(m[1] + route, {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin, connection: "close" },
      body: JSON.stringify(body),
    });
  try {
    await fn({ base: m[1], cookie, saveLooks, readLooks, putTheme, post, sid: res.json.sid, dir: res.json.session });
  } finally {
    cli(["stop", "--session", res.json.sid, "--force"]);
    if (before) fs.writeFileSync(looksFile, before);
    else fs.rmSync(looksFile, { force: true });
    fs.rmSync(THEMES_DIR, { recursive: true, force: true });
  }
}

test("/theme.css is empty for Default, holds :root rules for one of Yours, falls back when it is broken, and revalidates", async () => {
  await withThemeServer(async ({ base, cookie, saveLooks, putTheme }) => {
    const get = (headers = {}) => fetch(base + "/theme.css", { headers: { cookie, ...headers } });
    const first = await get();
    assert.equal(first.status, 200);
    assert.match(first.headers.get("content-type"), /^text\/css; charset=utf-8/);
    assert.equal(first.headers.get("cache-control"), "no-cache");
    assert.equal(await first.text(), "", "Default adds no rules");
    const etag = first.headers.get("etag");
    assert.ok(etag);
    const again = await get({ "if-none-match": etag });
    assert.equal(again.status, 304);
    await again.arrayBuffer();
    const noCookie = await fetch(base + "/theme.css");
    assert.equal(noCookie.status, 403);
    await noCookie.arrayBuffer();

    // The first paint links the same stylesheet, versioned by its ETag.
    let html = await (await fetch(base + "/", { headers: { cookie } })).text();
    assert.ok(html.includes(`<link rel="stylesheet" href="app.css" />\n    <link rel="stylesheet" id="theme-css" href="theme.css?v=${etag.replace(/"/g, "")}" />`));
    assert.match(html, /<html lang="en">/, "Default writes no new attribute");

    putTheme("mine.json", { ...DEFAULT_THEME, name: "Mine" });
    saveLooks({ themeId: "yours/mine.json" });
    const mine = await get();
    const css = await mine.text();
    assert.ok(css.includes(":root{--bg:#f6f3ee;"), "one of Yours writes its colors under :root");
    assert.ok(css.includes(':root[data-theme="dark"]{--bg:#171513;'));
    assert.notEqual(mine.headers.get("etag"), etag);
    const mineAgain = await get({ "if-none-match": mine.headers.get("etag") });
    assert.equal(mineAgain.status, 304, "one of Yours revalidates on its own ETag");
    await mineAgain.arrayBuffer();
    html = await (await fetch(base + "/", { headers: { cookie } })).text();
    assert.ok(html.includes(`id="theme-css" href="theme.css?v=${mine.headers.get("etag").replace(/"/g, "")}"`), "a changed theme gets a new address");
    assert.match(html, /<html lang="en" data-theme-id="yours\/mine\.json">/);

    putTheme("mine.json", { format: 1, name: "Mine, broken" });
    const broken = await get();
    assert.equal(await broken.text(), "", "a broken active theme is never applied");
    assert.equal(broken.headers.get("etag"), etag);
  });
});

test("/theme.css serves a Themes skill draft while the session names one, until a saved themeId dismisses it", async () => {
  await withThemeServer(async ({ base, cookie, saveLooks, post, sid, dir }) => {
    const get = async () => {
      const r = await fetch(base + "/theme.css", { headers: { cookie } });
      return { css: await r.text(), etag: r.headers.get("etag") };
    };
    const state = () => JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
    saveLooks({ themeId: "builtin/default" });
    const saved = await get();
    assert.equal(saved.css, "", "Default before any draft");

    // The command checks the name and the draft before it changes anything.
    fs.writeFileSync(path.join(dir, "draft-bad.json"), JSON.stringify({ format: 1, name: "Bad" }));
    assert.equal(cli(["theme", "--session", sid, "--draft", "draft-bad.json"], { expectFail: true }).status, 4, "a broken draft");
    assert.equal(cli(["theme", "--session", sid, "--draft", "../draft.json"], { expectFail: true }).status, 2, "a path, not a bare name");
    assert.equal(cli(["theme", "--session", sid, "--draft", "draft-missing.json"], { expectFail: true }).status, 3, "no such draft");
    assert.equal(cli(["theme", "--session", sid, "--draft", "draft.json"], { expectFail: true }).status, 2, "never the page's own draft.json");
    assert.equal(cli(["theme", "--draft", "draft-1.json"], { expectFail: true }).status, 2, "a draft needs its session");
    assert.equal(state().theme, undefined, "nothing written by a refusal");

    fs.writeFileSync(path.join(dir, "draft-1.json"), JSON.stringify({ ...DEFAULT_THEME, name: "Draft one" }));
    const up = cli(["theme", "--session", sid, "--draft", "draft-1.json"]);
    assert.equal(up.status, 0, up.stderr);
    assert.deepEqual(state().theme, { draft: "draft-1.json" });
    const draft = await get();
    assert.ok(draft.css.includes(":root{--bg:#f6f3ee;"), "the draft is served");
    assert.notEqual(draft.etag, saved.etag);
    const html = await (await fetch(base + "/", { headers: { cookie } })).text();
    assert.ok(html.includes(`id="theme-css" href="theme.css?v=${draft.etag.replace(/"/g, "")}"`), "the first paint links the draft");
    const looks = await (await fetch(base + "/looks", { headers: { cookie } })).json();
    assert.equal(looks.themeCss, `theme.css?v=${draft.etag.replace(/"/g, "")}`, "GET /looks points the page at the draft");

    // A theme saved through POST /looks (here Default again) ends the preview.
    const picked = await (await post("/looks", { set: { themeId: "builtin/default" } })).json();
    assert.equal(picked.themeCss, `theme.css?v=${saved.etag.replace(/"/g, "")}`);
    assert.equal((await get()).css, "", "dismissed");
    assert.equal(cli(["theme", "--session", sid, "--draft", "draft-1.json"]).status, 0);
    assert.equal((await get()).css, "", "the same draft name stays dismissed");
    // A dark-only draft: while it is served, the boot info is the draft's, so
    // the page forces its half; the saved theme's id stays.
    fs.writeFileSync(path.join(dir, "draft-dark.json"), JSON.stringify({ format: 1, name: "Dark draft", dark: DEFAULT_THEME.dark }));
    assert.equal(cli(["theme", "--session", sid, "--draft", "draft-dark.json"]).status, 0);
    const darkLooks = await (await fetch(base + "/looks", { headers: { cookie } })).json();
    assert.deepEqual(darkLooks.theme.halves, ["dark"], "the draft's halves");
    assert.equal(darkLooks.theme.id, "builtin/default", "the saved theme's id");
    assert.match(await (await fetch(base + "/", { headers: { cookie } })).text(), /<html lang="en" data-theme="dark"/, "the first paint forces the draft's half");
    // An earlier draft shown again after another one is served again.
    assert.equal(cli(["theme", "--session", sid, "--draft", "draft-1.json"]).status, 0);
    assert.ok((await get()).css.includes(":root{"), "a dismissed name comes back once another draft came between");
    await (await post("/looks", { set: { themeId: "builtin/default" } })).arrayBuffer();
    // Another setting saved leaves a draft alone.
    fs.writeFileSync(path.join(dir, "draft-2.json"), JSON.stringify({ ...DEFAULT_THEME, name: "Draft two" }));
    assert.equal(cli(["theme", "--session", sid, "--draft", "draft-2.json"]).status, 0);
    assert.ok((await get()).css.includes(":root{"), "a new draft name is served");
    await (await post("/looks", { set: { width: "wide" } })).arrayBuffer();
    assert.ok((await get()).css.includes(":root{"), "a saved width keeps the draft");

    // --clear-draft takes it down; theme default replaces the whole signal.
    assert.equal(cli(["theme", "--session", sid, "--clear-draft"]).status, 0);
    assert.deepEqual(state().theme, { draft: null });
    assert.equal((await get()).css, "");
    assert.equal(cli(["theme", "--session", sid, "--draft", "draft-1.json"]).status, 0);
    assert.equal(cli(["theme", "default", "--session", sid]).status, 0);
    assert.deepEqual(Object.keys(state().theme), ["reset"], "the way back takes the draft down");
  });
});

test("draft picture tiles: /draft-previews describes each, /theme.css?draft= serves one without changing the session", async () => {
  await withThemeServer(async ({ base, cookie, saveLooks, dir }) => {
    saveLooks({ themeId: "builtin/default" });
    fs.writeFileSync(path.join(dir, "draft-1.json"), JSON.stringify({ ...DEFAULT_THEME, name: "Draft one" }));
    fs.writeFileSync(path.join(dir, "draft-dark.json"), JSON.stringify({ format: 1, name: "Dark draft", dark: DEFAULT_THEME.dark }));
    fs.writeFileSync(path.join(dir, "draft-bad.json"), JSON.stringify({ format: 1, name: "Bad" }));
    const get = (at) => fetch(base + at, { headers: { cookie } });
    const r = await get("/draft-previews?names=current,draft-1.json,draft-dark.json,draft-bad.json,draft-none.json,../state.json,state.json");
    assert.equal(r.status, 200);
    const { entries } = await r.json();
    assert.deepEqual(Object.keys(entries), ["current", "draft-1.json", "draft-dark.json"], "broken, missing and foreign names are left out");
    assert.equal(entries.current.name, "Default");
    assert.equal(entries["draft-1.json"].name, "Draft one");
    assert.ok(entries["draft-1.json"].card.light, "a card to draw the tile from");
    assert.deepEqual(entries["draft-dark.json"].halves, ["dark"]);
    assert.deepEqual(entries["draft-dark.json"].theme.halves, ["dark"], "the boot info the page follows");
    assert.equal(entries["draft-dark.json"].theme.id, "builtin/default");
    for (const name of ["current", "draft-1.json", "draft-dark.json"]) assert.match(entries[name].themeCss, /^theme\.css\?draft=/);
    assert.ok((await (await get("/" + entries["draft-1.json"].themeCss)).text()).includes(":root{--bg:#f6f3ee;"), "the named draft's sheet");
    assert.equal(await (await get("/" + entries.current.themeCss)).text(), "", "the saved theme's sheet");
    assert.equal(await (await get("/theme.css?draft=../state.json")).text(), "", "not a draft name: the saved theme");
    assert.equal(await (await get("/theme.css")).text(), "", "looking at a draft changes nothing");
    assert.equal((await fetch(base + "/draft-previews?names=draft-1.json")).status, 403, "behind the token");
  });
});

test("a Themes launch from the picker reaches the agent with its task and theme", () => {
  const launch = { i: "__launch", type: "launch", skill: "plan2code-themes", workflow: "themes", title: "Themes", task: "export", theme: "builtin/campfire" };
  const { type, ...kept } = launch;
  assert.deepEqual(sessionActions({ actions: [launch] }), [kept], "type only repeats i, so it is left out");
});

test("/themes lists Default first, then Yours A to Z with broken reasons, never .previous/ or a sub-folder", async () => {
  await withThemeServer(async ({ base, cookie, putTheme }) => {
    putTheme("zeta.json", { ...DEFAULT_THEME, name: "Zeta" });
    putTheme("alpha.json", { ...DEFAULT_THEME, name: "alpha", highlight: { light: ["#123456", "#eeeeee", "#ffffff", "#123456"], dark: ["#abcdef", "#222222", "#000000", "#abcdef"] } });
    putTheme("broken.json", "{ not json");
    putTheme(".previous/old-20260101-000000.json", { ...DEFAULT_THEME, name: "Old" });
    putTheme("nested/inner.json", { ...DEFAULT_THEME, name: "Inner" });
    const r = await fetch(base + "/themes", { headers: { cookie } });
    assert.equal(r.status, 200);
    const { active, themes } = await r.json();
    assert.equal(active, "builtin/default");
    assert.equal(themes[0].id, "builtin/default");
    assert.equal(themes[0].group, "builtin");
    assert.equal(themes[0].name, "Default");
    assert.equal(themes[0].broken, null);
    assert.deepEqual(themes[0].halves, ["light", "dark"]);
    assert.equal(themes[0].fixedHighlight, false);
    assert.deepEqual(themes[0].card.light, {
      bg: "#f6f3ee", panel: "#ffffff", ink: "#1d1a17", ink2: "#5d564d", rule: "#e4ddd1",
      accent: ACCENTS[DEFAULT_ACCENT].light[0].toLowerCase(), accentInk: ACCENTS[DEFAULT_ACCENT].light[2].toLowerCase(),
      ok: "#2f6b45", warn: "#9c3327", working: "#8f620f",
      bgImage: themes[0].card.light.bgImage, pattern: null, background: null, corner: null,
    });
    assert.equal(themes[0].card.corners, "soft");
    assert.equal(themes[0].card.headingFont, DEFAULT_THEME.fonts.headings);
    assert.deepEqual(themes.filter((t) => t.group === "builtin").map((t) => [t.id, t.name, t.broken]), [
      ["builtin/default", "Default", null],
      ["builtin/outrun", "Outrun", null],
      ["builtin/evergreen", "Evergreen", null],
      ["builtin/fjord", "Fjord", null],
      ["builtin/harbor-day", "Harbor Day", null],
      ["builtin/moonlit-apothecary", "Moonlit Apothecary", null],
      ["builtin/south-beach", "South Beach", null],
      ["builtin/sunset-limited", "Sunset Limited", null],
      ["builtin/blueprint", "Blueprint", null],
      ["builtin/pixel-garden", "Pixel Garden", null],
      ["builtin/graphite", "Graphite", null],
      ["builtin/mirage", "Mirage", null],
      ["builtin/skyline", "Skyline", null],
      ["builtin/elvenwood", "Elvenwood", null],
      ["builtin/honeybee", "Honeybee", null],
      ["builtin/canopy", "Canopy", null],
      ["builtin/paper", "Paper", null],
      ["builtin/solstice", "Solstice", null],
      ["builtin/arcade", "Arcade", null],
      ["builtin/tidepool", "Tidepool", null],
      ["builtin/groove", "Groove", null],
      ["builtin/meadow", "Meadow", null],
      ["builtin/campfire", "Campfire", null],
      ["builtin/boba", "Boba", null],
      ["builtin/slate", "Slate", null],
      ["builtin/toadstool", "Toadstool", null],
      ["builtin/winter-wonderland", "Winter Wonderland", null],
      ["builtin/maplewood", "Maplewood", null],
      ["builtin/bamboo-grove", "Bamboo Grove", null],
      ["builtin/book-nook", "Book Nook", null],
      ["builtin/sweater-weather", "Sweater Weather", null],
      ["builtin/rubber-duck", "Rubber Duck", null],
      ["builtin/lo-fi", "Lo-Fi", null],
      ["builtin/up-and-away", "Up and Away", null],
      ["builtin/lanterns", "Lanterns", null],
      ["builtin/rosewood", "Rosewood", null],
      ["builtin/warcamp", "Warcamp", null],
      ["builtin/dragon-hoard", "Dragon Hoard", null],
      ["builtin/orbit", "Orbit", null],
      ["builtin/deep-forge", "Deep Forge", null],
      ["builtin/wizard-tower", "Wizard Tower", null],
      ["builtin/alchemist", "Alchemist", null],
      ["builtin/tavern", "Tavern", null],
      ["builtin/crypt", "Crypt", null],
      ["builtin/old-map", "Old Map", null],
      ["builtin/macaron", "Macaron", null],
      ["builtin/sakura", "Sakura", null],
      ["builtin/nightshade", "Nightshade", null],
      ["builtin/deep-sea", "Deep Sea", null],
      ["builtin/aurora", "Aurora", null],
      ["builtin/faerie-ring", "Faerie Ring", null],
      ["builtin/ink-wave", "Ink Wave", null],
    ], "every built-in, in order, none broken");
    for (const t of themes) {
      assert.equal("theme" in t, false, "the checked theme stays on the server");
      assert.equal(JSON.stringify(t).includes("<svg"), false, "no art is sent");
    }
    const yours = themes.filter((t) => t.group === "yours");
    assert.deepEqual(yours.map((t) => t.name), ["alpha", "broken", "Zeta"], "A to Z by name, any case");
    assert.equal(yours[0].fixedHighlight, true);
    assert.equal(yours[0].card.light.accent, "#123456");
    assert.match(yours.find((t) => t.id === "yours/broken.json").broken, /^Not a theme file/);
    assert.equal(themes.some((t) => /previous|inner/i.test(t.id + t.name)), false);
  });
});

test("Make a copy of each starter writes <name> (copy) into Yours", async () => {
  await withThemeServer(async ({ post }) => {
    for (const [stem, name] of [["campfire", "Campfire"], ["arcade", "Arcade"], ["pixel-garden", "Pixel Garden"]]) {
      const r = await post("/themes/copy", { id: `builtin/${stem}` });
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), { ok: true, id: `yours/${stem}-copy.json` });
      const copy = JSON.parse(fs.readFileSync(path.join(THEMES_DIR, `${stem}-copy.json`), "utf8"));
      assert.equal(copy.name, `${name} (copy)`);
      assert.equal(checkTheme(copy).broken, null, `${name} (copy) still passes the checker`);
    }
  });
});

test("copy and delete take only a theme id, refuse built-ins, bad ids and other sites, and delete of the active theme goes back to Default", async () => {
  await withThemeServer(async ({ base, saveLooks, readLooks, putTheme, post }) => {
    const copied = await post("/themes/copy", { id: "builtin/default", path: "../../etc/passwd" });
    assert.equal(copied.status, 200);
    assert.deepEqual(await copied.json(), { ok: true, id: "yours/default-copy.json" });
    assert.equal(JSON.parse(fs.readFileSync(path.join(THEMES_DIR, "default-copy.json"), "utf8")).name, "Default (copy)");
    const second = await post("/themes/copy", { id: "builtin/default" });
    assert.deepEqual(await second.json(), { ok: true, id: "yours/default-copy-2.json" });
    assert.equal(JSON.parse(fs.readFileSync(path.join(THEMES_DIR, "default-copy-2.json"), "utf8")).name, "Default (copy 2)");
    // One of Yours copies the same way; a broken one is refused.
    putTheme("sunset.json", { ...DEFAULT_THEME, name: "Sunset" });
    const yoursCopy = await post("/themes/copy", { id: "yours/sunset.json" });
    assert.deepEqual(await yoursCopy.json(), { ok: true, id: "yours/sunset-copy.json" });
    assert.equal(JSON.parse(fs.readFileSync(path.join(THEMES_DIR, "sunset-copy.json"), "utf8")).name, "Sunset (copy)");
    putTheme("broken.json", "{ not json");
    const brokenCopy = await post("/themes/copy", { id: "yours/broken.json" });
    assert.equal(brokenCopy.status, 409);
    assert.deepEqual(await brokenCopy.json(), { error: "broken" });

    // A refused delete of the saved theme leaves the saved look alone.
    saveLooks({ themeId: "builtin/default", accent: "violet" });
    const builtin = await post("/themes/delete", { id: "builtin/default" });
    assert.equal(builtin.status, 403);
    assert.deepEqual(await builtin.json(), { error: "builtin" });
    assert.deepEqual(readLooks(), { themeId: "builtin/default", accent: "violet" }, "a refused built-in delete changes nothing");
    saveLooks({ themeId: "yours/gone.json", accent: "violet" });
    const gone = await post("/themes/delete", { id: "yours/gone.json" });
    assert.equal(gone.status, 404);
    assert.deepEqual(await gone.json(), { error: "not-found" });
    assert.deepEqual(readLooks(), { themeId: "yours/gone.json", accent: "violet" }, "a refused missing-file delete changes nothing");
    for (const bad of ["yours/../x.json", "yours/a\\b.json", "builtin/nope", "../looks.json", 7, null]) {
      const no = await post("/themes/delete", { id: bad });
      assert.equal(no.status, 400, `${JSON.stringify(bad)} was not refused`);
      assert.deepEqual(await no.json(), { error: "bad-id" });
    }
    const missing = await post("/themes/copy", { id: "yours/nobody.json" });
    assert.equal(missing.status, 404);
    await missing.arrayBuffer();
    const foreign = await post("/themes/delete", { id: "yours/default-copy-2.json" }, "https://evil.example");
    assert.equal(foreign.status, 403);
    await foreign.arrayBuffer();
    assert.ok(fs.existsSync(path.join(THEMES_DIR, "default-copy-2.json")), "another site's page deletes nothing");

    saveLooks({ themeId: "yours/default-copy.json", accent: "violet" });
    const del = await post("/themes/delete", { id: "yours/default-copy.json" });
    assert.equal(del.status, 200);
    assert.deepEqual(await del.json(), { ok: true, active: "builtin/default" });
    assert.deepEqual(readLooks(), { themeId: "builtin/default", accent: "ocean" }, "a delete reset takes Default's own accent");
    assert.equal(fs.existsSync(path.join(THEMES_DIR, "default-copy.json")), false);
    const kept = fs.readdirSync(path.join(THEMES_DIR, ".previous"));
    assert.equal(kept.length, 1);
    assert.match(kept[0], /^default-copy-\d{8}-\d{6}\.json$/);
    const noCookie = await fetch(base + "/themes");
    assert.equal(noCookie.status, 403);
    await noCookie.arrayBuffer();
  });
});

test("Moving art off reaches the first paint as html.art-still; on or unsaved writes no class", async () => {
  await withThemeServer(async ({ base, cookie, saveLooks }) => {
    const first = async () => (await (await fetch(base + "/", { headers: { cookie } })).text()).match(/<html[^>]*>/)[0];
    assert.equal(await first(), '<html lang="en">', "nothing saved: Default's first paint is unchanged");
    saveLooks({ movingArt: true });
    assert.equal(await first(), '<html lang="en">', "Moving art on writes no class");
    saveLooks({ movingArt: false });
    assert.equal(await first(), '<html lang="en" class="art-still">', "Moving art off holds the art still from the first paint");
    saveLooks({ theme: "dark", movingArt: false });
    assert.equal(await first(), '<html lang="en" data-theme="dark" class="art-still">', "beside the other first-paint attributes");
  });
});

test("Random theme on: a new session's first page rolls a working theme other than the one in use, once per session, keeping Mode", async () => {
  await withThemeServer(async ({ base, cookie, saveLooks, readLooks, putTheme, post, sid }) => {
    putTheme("bad.json", { format: 1, name: "Bad, broken" });
    const page = async () => {
      const html = await (await fetch(base + "/", { headers: { cookie } })).text();
      const boot = JSON.parse(html.match(/id="boot">([\s\S]*?)<\/script>/)[1]);
      const tag = html.match(/<html\b[^>]*>/)[0];
      return { tag, id: (tag.match(/data-theme-id="([^"]+)"/) || [])[1] || "builtin/default", boot };
    };

    // A session of its own (each runs its own server), and its first page.
    const openSession = () => {
      const opened = cli(["open", "--workflow", "review", "--no-open"]);
      const [, origin, key] = opened.json.url.match(/^(http:\/\/127\.0\.0\.1:\d+)\/s\/([^/]+)\//);
      const load = async () => {
        const html = await (await fetch(origin + "/", { headers: { cookie: cookieFor(origin, key) } })).text();
        const tag = html.match(/<html\b[^>]*>/)[0];
        return { tag, id: (tag.match(/data-theme-id="([^"]+)"/) || [])[1] || "builtin/default" };
      };
      return { sid: opened.json.sid, load, stop: () => cli(["stop", "--session", opened.json.sid, "--force"]) };
    };

    // On: this session's first page is drawn in another working theme, saved.
    saveLooks({ theme: "dark", themeId: "builtin/default", accent: "violet", randomTheme: true });
    const first = await page();
    assert.notEqual(first.id, "builtin/default", "a theme other than the one in use");
    assert.notEqual(first.id, "yours/bad.json", "never a broken theme");
    assert.match(first.tag, /data-theme="dark"|data-theme="light"/, "Mode stays, or a one-half theme forces its half");
    const rolled = readLooks();
    assert.equal(rolled.themeId, first.id, "looks.json holds the rolled theme");
    assert.equal(rolled.theme, "dark", "Mode is never rolled");
    assert.equal(rolled.randomTheme, true, "the box stays ticked");
    assert.equal(rolled.randomRolledFor, sid, "the roll is recorded against this session");
    assert.equal(first.boot.randomRoll.from.themeId, "builtin/default", "the boot data says what Undo goes back to");
    assert.equal(first.boot.randomRoll.from.accent, "violet");
    assert.equal(typeof first.boot.randomRoll.name, "string");
    assert.ok(first.boot.randomRoll.name.length > 0);

    // A second page in the same session keeps it, and says nothing.
    const again = await page();
    assert.equal(again.id, first.id, "a reload in the same session keeps the rolled theme");
    assert.equal(again.boot.randomRoll, undefined, "only the page that rolled says so");

    // Another session rolling meanwhile (looks.json now names it) does not
    // re-roll this one on its next reload.
    saveLooks({ ...readLooks(), randomRolledFor: "20250101-000000-ffffff" });
    assert.equal((await page()).id, first.id, "another session's roll leaves this session's theme alone");
    assert.equal(readLooks().randomRolledFor, "20250101-000000-ffffff", "and writes nothing");

    // A hand pick in this session sticks until the next session.
    await (await post("/looks", { set: { themeId: "builtin/default" } })).arrayBuffer();
    assert.equal((await page()).id, "builtin/default", "a hand pick is not rolled over in the same session");

    // Each new session rolls again: never the theme in use, never a broken one.
    let current = readLooks().themeId;
    for (let i = 0; i < 4; i++) {
      const other = openSession();
      try {
        const { id } = await other.load();
        assert.notEqual(id, current, "a new session moves off the theme in use");
        assert.notEqual(id, "yours/bad.json", "never a broken theme");
        assert.equal(readLooks().randomRolledFor, other.sid);
        current = id;
      } finally {
        other.stop();
      }
    }

    // Off: a new session's first paint is exactly what is saved, and ticking
    // the box mid-session waits for the next session.
    saveLooks({ theme: "dark", themeId: "builtin/default" });
    const off = openSession();
    try {
      assert.equal((await off.load()).tag, '<html lang="en" data-theme="dark">', "off: nothing rolls");
      assert.deepEqual(readLooks(), { theme: "dark", themeId: "builtin/default" }, "off: looks.json is left alone");
      saveLooks({ theme: "dark", themeId: "builtin/default", randomTheme: true });
      assert.equal((await off.load()).id, "builtin/default", "ticked mid-session: no roll until the next session");
      assert.equal(readLooks().randomRolledFor, undefined);
    } finally {
      off.stop();
    }

    // The switch is kept only as true or false.
    const notBoolean = await post("/looks", { set: { randomTheme: "yes" } });
    await notBoolean.arrayBuffer();
    assert.equal(notBoolean.status, 400, "a non-boolean alone is refused");
    assert.equal(readLooks().randomTheme, true, "a non-boolean leaves the saved switch alone");
    await (await post("/looks", { set: { randomTheme: false } })).arrayBuffer();
    assert.equal(readLooks().randomTheme, false);
  });
});

test("the theme in use reaches the first paint, the boot data and both /looks answers", async () => {
  await withThemeServer(async ({ base, cookie, putTheme, post }) => {
    const darkHalf = { colors: { page: "#101418", panel: "#182028", ink: "#e8eef4", line: "#2a3644", ok: "#7fc79a", warn: "#f08a7c", working: "#e3b85c" } };
    // One half and its own highlight: Mode is forced, the person's accent kept but not painted.
    putTheme("night.json", { format: 1, name: "Night", dark: darkHalf, highlight: { dark: ["#ffcc00", "#332a00", "#1a1400", "#ffcc00"] }, fonts: { headings: "Fraunces" } });
    // Both halves and a named default highlight (Default's own ocean).
    putTheme("duo.json", { ...DEFAULT_THEME, name: "Duo" });
    // Both halves and the person's highlight, plainly "yours".
    putTheme("plain.json", { ...DEFAULT_THEME, name: "Plain", highlight: "yours" });
    const page = async () => {
      const html = await (await fetch(base + "/", { headers: { cookie } })).text();
      const boot = JSON.parse(html.match(/id="boot">([\s\S]*?)<\/script>/)[1]);
      return { tag: html.match(/<html\b[^>]*>/)[0], link: html.match(/id="theme-css" href="([^"]+)"/)[1], boot };
    };

    const saved = await post("/looks", { set: { themeId: "yours/night.json", theme: "light", accent: "violet" } });
    assert.equal(saved.status, 200);
    const answer = await saved.json();
    assert.equal(answer.ok, true);
    assert.equal(answer.theme.id, "yours/night.json");
    assert.equal(answer.theme.name, "Night");
    assert.deepEqual(answer.theme.halves, ["dark"]);
    assert.equal(answer.theme.fixedHighlight, true);
    assert.equal(answer.theme.clashes, null, "a fixed highlight has no clashes to mark");
    assert.equal(answer.theme.values.halves.dark.bg, "#101418", "the app's values come with it");
    assert.match(answer.themeCss, /^theme\.css\?v=[\w-]+$/);

    let first = await page();
    assert.match(first.tag, /data-theme="dark"/, "a one-half theme forces its half over Mode's light");
    assert.doesNotMatch(first.tag, /data-looks-accent/, "a theme with its own highlight leaves the accent out");
    assert.equal(first.link, answer.themeCss, "the first paint links what the answer named");
    assert.deepEqual(first.boot.theme, answer.theme, "the boot data carries the theme in use");

    const got = await (await fetch(base + "/looks", { headers: { cookie } })).json();
    assert.deepEqual(got.theme, answer.theme);
    assert.equal(got.themeCss, answer.themeCss);
    assert.equal(got.looks.accent, "violet", "the person's pick stays saved");

    const duo = await (await post("/looks", { set: { themeId: "yours/duo.json" } })).json();
    assert.deepEqual(duo.theme.halves, ["light", "dark"]);
    assert.equal(duo.theme.fixedHighlight, false);
    assert.equal(duo.theme.defaultAccent, "ocean", "the boot data names the theme's default accent");
    assert.deepEqual(Object.keys(duo.theme.clashes), ["light", "dark"]);
    first = await page();
    assert.match(first.tag, /data-theme="light"/, "Mode decides again");
    assert.doesNotMatch(first.tag, /data-looks-accent/, "the theme's default took the pick's place: ocean is the stylesheet's own");
    const afterDuo = await (await fetch(base + "/looks", { headers: { cookie } })).json();
    assert.equal(afterDuo.looks.accent, "ocean", "a themeId save applies the theme's named default");

    // An accent in the same write wins over a named default; "yours" leaves the pick alone.
    await post("/looks", { set: { themeId: "yours/duo.json", accent: "violet" } });
    const duoPick = await (await fetch(base + "/looks", { headers: { cookie } })).json();
    assert.equal(duoPick.looks.accent, "violet", "an accent in the same write wins over the named default");
    await post("/looks", { set: { themeId: "yours/plain.json" } });
    const plain = await (await fetch(base + "/looks", { headers: { cookie } })).json();
    assert.equal(plain.looks.accent, "violet", "a yours theme keeps the person's pick");

    // A card's bundled heading font comes with its file, a system stack without.
    const { themes } = await (await fetch(base + "/themes", { headers: { cookie } })).json();
    assert.deepEqual(themes.find((t) => t.id === "yours/night.json").card.headingFace, { file: "fonts/fraunces.woff2", weight: "100 900" });
    assert.equal(themes.find((t) => t.id === "builtin/default").card.headingFace, null);
  });
});

test("saved looks keep a theme id only when it is one, and the Moving art switch only as true or false", async () => {
  await withThemeServer(async ({ readLooks, post }) => {
    const ok = await post("/looks", { looks: { theme: "dark", themeId: "yours/mine.json", movingArt: false } });
    assert.equal(ok.status, 200);
    await ok.arrayBuffer();
    assert.deepEqual(readLooks(), { theme: "dark", themeId: "yours/mine.json", movingArt: false });
    const bad = await post("/looks", { looks: { theme: "light", themeId: "yours/../x.json", movingArt: "yes" } });
    await bad.arrayBuffer();
    assert.deepEqual(readLooks(), { theme: "light" }, "a bad id and a non-boolean switch are dropped");
  });
});

// The desktop app's webview opens no new windows, so a link the page shows
// there goes through /open-link, which hands it to the default browser. Only
// http and https: anything else would be the page asking the machine to run
// whatever a link names.
test("/open-link takes an http or https link and refuses every other kind", async () => {
  const res = cli(["open", "--workflow", "git", "--no-open"]);
  const m = res.json.url.match(/^(http:\/\/127\.0\.0\.1:\d+)\/s\/([^/]+)\//);
  const cookie = cookieFor(m[1], m[2]);
  const open = (url) =>
    fetch(`${m[1]}/open-link`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: m[1], connection: "close" },
      body: JSON.stringify({ url }),
    });
  try {
    // PLAN2CODE_NO_BROWSER is set for the suite: nothing opens, and the
    // answer is an honest not-opened with the reason and the link.
    const href = "https://github.com/jparkerweb/plan2code/compare/main...feature?expand=1";
    const ok = await open(href);
    assert.equal(ok.status, 200);
    const okBody = await ok.json();
    assert.equal(okBody.ok, false);
    assert.match(okBody.reason, /NO_BROWSER/);
    assert.equal(okBody.path, href);
    for (const bad of ["javascript:alert(1)", "file:///C:/Windows/System32/calc.exe", "ms-settings:", "not a link", "", 42]) {
      const no = await open(bad);
      assert.equal(no.status, 400, `${JSON.stringify(bad)} was not refused`);
    }
    const foreign = await fetch(`${m[1]}/open-link`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: "https://evil.example", connection: "close" },
      body: JSON.stringify({ url: "https://example.com/" }),
    });
    assert.notEqual(foreign.status, 200, "another site's page cannot open links through the console");
  } finally {
    cli(["stop", "--session", res.json.sid, "--force"]);
  }
});

/* ------------------------- first-run agent setup (the setup workflow) ------------------------- */

// `open --workflow setup` is the agent-less page the launcher opens when no agent
// can run: the session state carries the hand-over the launcher's agent posts
// back to /handover, and `open` prints it for the launcher to read.
test("open --workflow setup records the hand-over data and prints it, and a plain resume keeps its token", () => {
  const res = cli(["open", "--workflow", "setup", "--for-cli", "devin", "--no-open"], { env: NO_APP });
  try {
    const state = readState(res.json.session);
    assert.equal(state.workflow, "setup");
    assert.equal(state.setup.forCli, "devin");
    assert.match(state.setup.token, /^[A-Za-z0-9_-]{10,}$/);
    assert.ok(state.setup.created);
    assert.deepEqual(res.json.setup, { url: res.json.url, token: state.setup.token });
    assert.match(res.json.setup.url, /\/s\/[A-Za-z0-9_-]+\/$/, "the page's own sign-in link");

    cli(["open", "--resume", res.json.sid, "--workflow", "setup", "--no-open"], { env: NO_APP });
    assert.equal(readState(res.json.session).setup.token, state.setup.token, "a plain resume keeps the token the launcher's agent holds");

    // A resume naming --for-cli is a new hand-over: a fresh token and target.
    const retarget = cli(["open", "--resume", res.json.sid, "--workflow", "setup", "--for-cli", "codex", "--no-open"], { env: NO_APP });
    const now = readState(res.json.session).setup;
    assert.equal(now.forCli, "codex");
    assert.notEqual(now.token, state.setup.token);
    assert.equal(retarget.json.setup.token, now.token);
  } finally {
    cli(["stop", "--session", res.json.sid, "--force"]);
  }
});

// The shipped and custom agent lists the setup page shows. Commands carry .cmd
// so one file name is found on every OS. The env points npm's global folder at
// a fixture dir and kills the saved PATH: a builtin goes "outside" through its
// installDirs, a custom agent through the npm folder (agentsGet looks custom
// commands up by name only, so installDirs never applies to them).
const NO_APP = {
  PLAN2CODE_IN_APP: undefined,
  PLAN2CODE_APP_TOKEN: undefined,
  PLAN2CODE_APP_ANNOUNCE: undefined,
  PLAN2CODE_EMBED_ORIGIN: undefined,
  PLAN2CODE_CONSOLE_SID: undefined,
  PLAN2CODE_APP_VERSION: undefined,
};

function agentFixtures(base) {
  const outside = path.join(base, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "testagent.cmd"), "@rem stand-in\r\n");
  const onPath = path.join(base, "onpath.cmd");
  fs.writeFileSync(onPath, "@rem stand-in\r\n");
  // npm's global bin: the prefix itself on Windows, <prefix>/bin elsewhere.
  const npmBin = process.platform === "win32" ? path.join(base, "npm-prefix") : path.join(base, "npm-prefix", "bin");
  fs.mkdirSync(npmBin, { recursive: true });
  const inNpm = path.join(npmBin, "agenttwo.cmd");
  fs.writeFileSync(inNpm, "@rem stand-in\r\n");

  const shipped = {
    schema: 1,
    agents: [
      {
        id: "testagent",
        name: "Test Agent",
        kind: "builtin",
        command: "testagent.cmd",
        prompt: "/plan2code",
        args: ["{prompt}"],
        bypassArgs: ["--yes"],
        modelArgs: ["--model", "{model}"],
        installUrl: "https://example.com/get",
        install: {
          win: [{ label: "PowerShell", run: "irm x | iex", note: "n" }],
          mac: [{ label: "Terminal", run: "curl x" }],
          linux: [],
        },
        installDirs: { win: [outside], mac: [outside], linux: [outside] },
      },
      { id: "gone", name: "Gone Agent", kind: "builtin", command: "gone-agent-xyz.cmd" },
      { id: "templ", name: "Templ", kind: "template", command: "templ", prompt: "Use plan2code", args: ["{prompt}"], note: "a starter" },
    ],
  };
  const user = {
    schema: 1,
    agents: [
      { id: "myagent", name: "My Agent", command: onPath },
      { id: "agenttwo", name: "Agent Two", command: "agenttwo.cmd" },
    ],
  };
  const shippedFile = path.join(MODELS_DIR, "bin", "agents.json");
  const userFile = path.join(MODELS_DIR, "agents.json");
  fs.mkdirSync(path.dirname(shippedFile), { recursive: true });
  fs.writeFileSync(shippedFile, JSON.stringify(shipped));
  fs.writeFileSync(userFile, JSON.stringify(user));
  return { outside, onPath, inNpm, shipped, shippedFile, userFile };
}

const AGENT_ENV = (base) => ({ PLAN2CODE_NO_SAVED_PATH: "1", npm_config_prefix: path.join(base, "npm-prefix"), ...NO_APP });

test("GET /agents reports found, outside and missing for the custom and shipped lists", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-agents-"));
  const res = cli(["open", "--workflow", "setup", "--no-open"], { env: AGENT_ENV(base) });
  try {
    const f = agentFixtures(base);
    const { base: url, cookie } = sessionUrl(res.json.url);
    const got = await (await fetch(`${url}/agents`, { headers: { cookie, connection: "close" } })).json();

    const mine = got.agents.find((a) => a.id === "myagent");
    assert.deepEqual(
      { state: mine.state, path: mine.path, where: mine.where, folder: mine.folder },
      { state: "found", path: f.onPath, where: "path", folder: path.dirname(f.onPath) }
    );
    const two = got.agents.find((a) => a.id === "agenttwo");
    assert.deepEqual({ state: two.state, path: two.path, where: two.where }, { state: "outside", path: f.inNpm, where: "npm" });

    const testagent = got.builtins.find((b) => b.id === "testagent");
    assert.deepEqual({ state: testagent.state, where: testagent.where }, { state: "outside", where: "install-dir" });
    assert.equal(testagent.name, "Test Agent");
    assert.equal(testagent.command, "testagent.cmd");
    assert.equal(testagent.prompt, "/plan2code");
    assert.deepEqual(testagent.args, ["{prompt}"]);
    assert.deepEqual(testagent.bypassArgs, ["--yes"]);
    assert.deepEqual(testagent.modelArgs, ["--model", "{model}"]);
    assert.equal(testagent.installUrl, "https://example.com/get");
    const OS_KEY = process.platform === "win32" ? "win" : process.platform === "darwin" ? "mac" : "linux";
    assert.deepEqual(testagent.install, f.shipped.agents[0].install[OS_KEY], "only this OS's install steps");

    const gone = got.builtins.find((b) => b.id === "gone");
    assert.deepEqual(
      { state: gone.state, path: gone.path, where: gone.where, folder: gone.folder },
      { state: "missing", path: null, where: null, folder: null }
    );
    // Templates come back as the form fields only: no `kind`, no found state.
    assert.deepEqual(got.templates, [{ id: "templ", name: "Templ", command: "templ", prompt: "Use plan2code", args: ["{prompt}"], note: "a starter" }]);
    assert.deepEqual(got.warnings, []);
  } finally {
    cli(["stop", "--session", res.json.sid, "--force"]);
    fs.rmSync(path.join(MODELS_DIR, "agents.json"), { force: true });
    fs.rmSync(path.join(MODELS_DIR, "bin", "agents.json"), { force: true });
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("POST /agents/use-path writes findAgent's hit into agents.json, and only that", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-agents-"));
  const res = cli(["open", "--workflow", "setup", "--no-open"], { env: AGENT_ENV(base) });
  try {
    const f = agentFixtures(base);
    const { base: url, cookie } = sessionUrl(res.json.url);
    const usePath = (body) =>
      fetch(`${url}/agents/use-path`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie, origin: url, connection: "close" },
        body: JSON.stringify(body),
      });
    const readUser = () => JSON.parse(fs.readFileSync(f.userFile, "utf8"));

    const missing = await usePath({ id: "gone" });
    assert.equal(missing.status, 409, "not on PATH and nowhere else either");
    assert.deepEqual(await missing.json(), { error: "not-found" });
    const unknown = await usePath({ id: "nope" });
    assert.equal(unknown.status, 404, "no such agent at all");
    assert.deepEqual(await unknown.json(), { error: "not-found" });

    // Already on PATH: a 200 and no write.
    const before = fs.readFileSync(f.userFile, "utf8");
    const found = await usePath({ id: "myagent" });
    assert.equal(found.status, 200);
    assert.deepEqual(await found.json(), { ok: true, id: "myagent", command: f.onPath });
    assert.equal(fs.readFileSync(f.userFile, "utf8"), before);

    // Off PATH ("outside"): the command becomes where it was found. A path in
    // the body is never taken.
    const outside = await usePath({ id: "agenttwo", command: "should-not-be-taken", path: "should-not-be-taken" });
    assert.equal(outside.status, 200);
    const wanted = f.inNpm;
    assert.deepEqual(await outside.json(), { ok: true, id: "agenttwo", command: wanted });
    assert.equal(readUser().agents.find((a) => a.id === "agenttwo").command, wanted);

    // A built-in is materialized as a new custom entry under a generated id;
    // the file's other entries stand.
    const builtin = await usePath({ id: "testagent" });
    assert.equal(builtin.status, 200);
    const saved = await builtin.json();
    assert.equal(saved.id, "test-agent", "makeId kebab-cases the name");
    const created = readUser().agents.find((a) => a.id === "test-agent");
    assert.equal(created.command, path.join(f.outside, "testagent.cmd"));
    assert.equal(created.name, "Test Agent");
    assert.equal(created.prompt, "/plan2code");
    assert.equal(readUser().schema, 1);
    assert.deepEqual(readUser().agents.map((a) => a.id), ["myagent", "agenttwo", "test-agent"]);
  } finally {
    cli(["stop", "--session", res.json.sid, "--force"]);
    fs.rmSync(path.join(MODELS_DIR, "agents.json"), { force: true });
    fs.rmSync(path.join(MODELS_DIR, "bin", "agents.json"), { force: true });
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// The setup tab's move: another Plan2Code process POSTs the session's sign-in
// link here, the page's stream gets a `move` event and state.setup.moved is
// set. Only a setup session answers, only for the token `open` printed, and
// only a loopback console /s/ link is a legal destination.
test("POST /handover takes only the setup token and a console sign-in link, and moves the page", async () => {
  const res = cli(["open", "--workflow", "setup", "--no-open"], { env: NO_APP });
  const m = res.json.url.match(/^(http:\/\/127\.0\.0\.1:(\d+))\/s\/([^/]+)\//);
  const cookie = cookieFor(m[1], m[3]);
  const port = Number(m[2]);
  const token = res.json.setup.token;
  const handover = (body, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: "/handover",
          method: "POST",
          headers: { "content-type": "application/json", "x-plan2code-token": token, connection: "close", ...headers },
        },
        (r) => {
          const chunks = [];
          r.on("data", (c) => chunks.push(c));
          r.on("end", () => resolve({ status: r.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
        }
      );
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  const other = cli(["open", "--workflow", "plan", "--no-open"], { env: NO_APP });
  try {
    // No cookie at all: the hand-over has its own token, which is the point.
    for (const headers of [{ "x-plan2code-token": "wrong-token" }, { "x-plan2code-token": "" }]) {
      const no = await handover({ url: "http://127.0.0.1:9/s/abc/" }, headers);
      assert.equal(no.status, 403, JSON.stringify(headers));
      assert.deepEqual(JSON.parse(no.body), { error: "forbidden" });
    }
    for (const url of [
      "https://127.0.0.1:9/s/abc/",
      "http://example.com/s/abc/",
      "http://127.0.0.1/s/abc/",
      "http://127.0.0.1:9/x/abc/",
      "http://127.0.0.1:9/s/a b/",
      "javascript:alert(1)",
      "",
      42,
      null,
    ]) {
      const no = await handover({ url });
      assert.equal(no.status, 400, JSON.stringify(url));
      assert.deepEqual(JSON.parse(no.body), { error: "bad-url" });
    }

    // The stream sees the move the POST causes.
    const events = new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: "/events", headers: { cookie } }, (r) => {
        let buf = "";
        r.setEncoding("utf8");
        r.on("data", (c) => (buf += c));
        setTimeout(() => {
          req.destroy();
          resolve(buf);
        }, 1500);
      });
      req.on("error", reject);
      req.end();
    });
    await sleep(150); // the GET must land before the POST
    const target = "http://localhost:9/s/NewAgent_1-2/";
    const ok = await handover({ url: target });
    assert.equal(ok.status, 204);
    const stream = await events;
    assert.ok(stream.includes(`event: move\ndata: ${JSON.stringify({ url: target })}`), stream);
    const setup = readState(res.json.session).setup;
    assert.equal(setup.moved.url, target);
    assert.ok(setup.moved.at);

    // A session that is not the setup page never answers, whatever the header.
    const otherPort = Number(other.json.url.match(/^http:\/\/127\.0\.0\.1:(\d+)\//)[1]);
    const notSetup = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: otherPort,
          path: "/handover",
          method: "POST",
          headers: { "content-type": "application/json", "x-plan2code-token": token },
        },
        (r) => {
          const chunks = [];
          r.on("data", (c) => chunks.push(c));
          r.on("end", () => resolve({ status: r.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
        }
      );
      req.on("error", reject);
      req.end(JSON.stringify({ url: "http://127.0.0.1:9/s/abc/" }));
    });
    assert.equal(notSetup.status, 404);
    assert.deepEqual(JSON.parse(notSetup.body), { error: "not-found" });
  } finally {
    cli(["stop", "--session", res.json.sid, "--force"]);
    cli(["stop", "--session", other.json.sid, "--force"]);
  }
});

// The other half of the hand-over: an agent opened under PLAN2CODE_SETUP_* posts
// its link to the setup console's /handover instead of opening a browser, and a
// refused post falls back to the browser with a note saying so.
test("an agent opened with the setup hand-over posts its link, and a refused post says so", async () => {
  const setup = cli(["open", "--workflow", "setup", "--no-open"], { env: NO_APP });
  const token = readState(setup.json.session).setup.token;
  let agent;
  try {
    // setup.url is the setup session's own link; /handover resolves off it, so
    // the running server answers. No --no-open: that flag is what skips this.
    agent = cli(["open", "--workflow", "plan"], {
      env: { ...NO_APP, PLAN2CODE_SETUP_ANNOUNCE: setup.json.setup.url, PLAN2CODE_SETUP_TOKEN: token },
    });
    assert.equal(agent.json.handover, true);
    const moved = readState(setup.json.session).setup.moved;
    assert.equal(moved.url, agent.json.url, "the setup session learned where its tab went");

    const bad = cli(["open", "--workflow", "plan"], {
      env: { ...NO_APP, PLAN2CODE_SETUP_ANNOUNCE: setup.json.setup.url, PLAN2CODE_SETUP_TOKEN: "wrong-token" },
    });
    try {
      assert.equal("handover" in bad.json, false);
      assert.match(bad.json.note, /Could not move the setup tab/);
    } finally {
      cli(["stop", "--session", bad.json.sid, "--force"]);
    }
  } finally {
    if (agent) cli(["stop", "--session", agent.json.sid, "--force"]);
    cli(["stop", "--session", setup.json.sid, "--force"]);
  }
});

// The idle deadline is the only thing that stops an orphan server (server.mjs's
// comment says why it must not be optimized away); a setup session honors it too.
test("a setup session still stops on --idle-ms", async () => {
  const res = cli(["open", "--workflow", "setup", "--idle-ms", "300", "--no-open"], { env: NO_APP });
  try {
    const events = path.join(res.json.session, "events.ndjson");
    // The deadline is checked on a 20s tick, so the exit lands within a tick of the cap.
    const gone = await until(() => fs.existsSync(events) && fs.readFileSync(events, "utf8").includes('"reason":"idle"'), 40000);
    assert.ok(gone, "the server never recorded its idle exit");
  } finally {
    cli(["stop", "--session", res.json.sid, "--force"]);
  }
});

// NFR-2: the launcher scrubs the app-window variables before spawning the setup
// console (test-launcher.mjs has the spawn half), so nothing can leak the page
// into an app window. Even with an announce URL left in the environment a
// console without the full signal never calls it; with the signal it does.
test("a setup console without the app signal never calls a leftover announce URL", async () => {
  const calls = [];
  const stub = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      calls.push(`${req.method} ${req.url}`);
      res.writeHead(req.url === "/session" ? 404 : 204).end();
    });
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const announce = `http://127.0.0.1:${stub.address().port}`;
  try {
    const res = cli(["open", "--workflow", "setup", "--no-open"], { env: { ...NO_APP, PLAN2CODE_APP_ANNOUNCE: announce } });
    try {
      assert.equal(res.json.inApp, undefined);
      assert.equal(res.json.announced, undefined);
      assert.deepEqual(calls, [], "a stray announce URL alone is not the signal");
    } finally {
      cli(["stop", "--session", res.json.sid, "--force"]);
    }

    // With the full signal the same open announces, as the in-app tests cover.
    // Spawned asynchronously: the announce endpoint lives in this process, so a
    // blocking spawn would deadlock (the same reason test-in-app uses openAsync).
    const inApp = await new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [path.join(ROOT, "src", "web-console", "console.mjs"), "open", "--workflow", "setup", "--no-open"],
        {
          cwd: ROOT,
          env: { ...ENV, ...NO_APP, PLAN2CODE_IN_APP: "1", PLAN2CODE_APP_ANNOUNCE: announce, PLAN2CODE_APP_TOKEN: "tok" },
          windowsHide: true,
        }
      );
      let out = "";
      child.stdout.on("data", (c) => (out += c));
      child.on("close", (status) => resolve({ status, json: JSON.parse(out.trim().split("\n").filter(Boolean).pop()) }));
    });
    try {
      assert.equal(inApp.json.announced, true);
      assert.ok(calls.some((c) => c.startsWith("POST /page")), JSON.stringify(calls));
    } finally {
      cli(["stop", "--session", inApp.json.sid, "--force"]);
    }
  } finally {
    stub.close();
  }
});

/* ------------------------------------------------- terminal or web console */

// Its own console home, so a default saved here never reaches another test.
function interfaceCli(home, args) {
  return cli(["interface", ...args], { expectFail: true, env: { PLAN2CODE_CONSOLE_HOME: home } });
}

test("interface reports no default on a fresh home, and its rule says to ask and save nothing", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-interface-"));
  try {
    const res = interfaceCli(home, []);
    assert.equal(res.status, 0);
    assert.equal(res.json.interface, null);
    assert.match(res.json.rule, /Save nothing from the answer/);
    assert.match(res.json.rule, /make the terminal \(or web console\) my default/);
    assert.equal(fs.existsSync(path.join(home, "interface.json")), false);
    assert.match(res.json.rule, /interface --set web\|terminal/);
    assert.match(res.json.rule, /--web/);
    assert.match(res.json.rule, /--terminal/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("interface --set saves one default that every later call reads back, and ask clears it", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-interface-"));
  try {
    for (const choice of ["terminal", "web"]) {
      assert.deepEqual(interfaceCli(home, ["--set", choice]).json, { ok: true, interface: choice });
      const res = interfaceCli(home, []);
      assert.equal(res.json.interface, choice);
      assert.match(res.json.rule, /saved default, so do not ask/);
      assert.doesNotMatch(res.json.rule, /Save nothing/);
    }
    assert.deepEqual(interfaceCli(home, ["--set", "ask"]).json, { ok: true, interface: null });
    assert.equal(fs.existsSync(path.join(home, "interface.json")), false);
    assert.equal(interfaceCli(home, []).json.interface, null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("interface refuses an unknown or missing value, and reads a damaged file as no default", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-interface-"));
  try {
    for (const bad of [["--set", "browser"], ["--set"]]) {
      const res = interfaceCli(home, bad);
      assert.equal(res.status, 2, bad.join(" "));
      assert.equal(fs.existsSync(path.join(home, "interface.json")), false);
    }
    for (const body of ["{not json", JSON.stringify({ interface: "browser" }), "[]"]) {
      fs.writeFileSync(path.join(home, "interface.json"), body);
      assert.equal(interfaceCli(home, []).json.interface, null, body);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// What a person sees break: the box is ticked, and Finalize asks anyway.
test("prefs says whether the rating question is hidden: only a saved true hides it, and it writes nothing", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-prefs-"));
  const looksFile = path.join(home, "looks.json");
  const prefs = () => cli(["prefs"], { expectFail: true, env: { PLAN2CODE_CONSOLE_HOME: home } });
  try {
    const fresh = prefs();
    assert.equal(fresh.status, 0);
    assert.deepEqual(fresh.json, { hideRating: false }, "nothing saved: ask");
    assert.equal(fs.existsSync(looksFile), false);
    fs.writeFileSync(looksFile, JSON.stringify({ looks: { hideRating: true, theme: "dark" } }));
    assert.deepEqual(prefs().json, { hideRating: true });
    for (const body of ["{not json", "[]", "null", JSON.stringify({ looks: null }), JSON.stringify({ looks: { hideRating: "yes" } }), JSON.stringify({ looks: { hideRating: false } })]) {
      fs.writeFileSync(looksFile, body);
      const res = prefs();
      assert.equal(res.status, 0, body);
      assert.deepEqual(res.json, { hideRating: false }, body);
      assert.equal(fs.readFileSync(looksFile, "utf8"), body, "the file is left as it was");
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// The rule lives in the interface command, so no skill may go back to asking
// up front or spell out its own version of the rule.
test("every skill but the dashboard picks its interface through the interface command", () => {
  const skills = fs.readdirSync(path.join(ROOT, "src")).filter((f) => /^plan2code-.*\.md$/.test(f));
  assert.equal(skills.length, 22);
  for (const f of skills) {
    const text = fs.readFileSync(path.join(ROOT, "src", f), "utf8");
    const iface = text.indexOf('console.mjs" interface`');
    assert.ok(iface > -1, `${f} runs the interface command`);
    assert.ok(iface < text.search(/console\.mjs" open(?! --resume)/), `${f} runs it before open`);
    assert.doesNotMatch(text, /ask \*\*web console\*\*/, `${f} no longer asks up front`);
  }
});

// A page that goes away without its `/bye` (the app crashed or was force quit)
// still shortens the server's deadline, once no page is left: the closed stream
// alone counts as a closed tab. Driven through the router with a stand-in
// request, since the deadline it moves is two minutes long.
test("the last event stream closing counts as a closed tab, even with no /bye", async () => {
  const { EventEmitter } = await import("node:events");
  const { handle } = await import("../src/web-console/routes.mjs");
  const clients = new Set();
  let closedTabs = 0;
  const ctx = {
    port: () => 4321,
    token: "",
    touch() {},
    clients,
    browsers: 0,
    readState: () => null,
    haveKey: () => "",
    stateFrame: (s) => s,
    // As server.mjs's closedTab(): it acts only once no page is left.
    closedTab: () => {
      if (clients.size === 0) closedTabs++;
    },
  };
  const page = () => {
    const req = Object.assign(new EventEmitter(), { method: "GET", url: "/events", headers: { host: "127.0.0.1:4321" } });
    const res = { writeHead() {}, flushHeaders() {}, setTimeout() {}, write() {} };
    handle(req, res, ctx);
    return req;
  };
  const first = page();
  const second = page();
  assert.equal(ctx.browsers, 2);
  first.emit("close");
  assert.equal(closedTabs, 0, "another page is still there");
  second.emit("close");
  assert.equal(ctx.browsers, 0);
  assert.equal(closedTabs, 1, "the last page gone: the deadline moves as for a /bye");
});

/* ------------------------------------------- presses on an ended session */

// An ended session (here, a collected Done press) takes nothing more: a press
// or a chat message is answered 409 "ended" and not one byte lands on disk.
test("a press or a chat message on an ended session is refused 409 ended, and nothing is written", async () => {
  const s = openSession();
  try {
    cli(["post", "--session", s.sid, "--file", payload("ended-press-finish.json", { finish: { headline: "Test done" } })]);
    assert.equal((await s.send("/submit", { actions: [{ i: "__done", type: "done" }], reply: "Done" })).status, 200);
    assert.equal(waitOnce(s.sid).code, 0, "the agent collects the Done press");
    const files = ["result.json", "state.json", "events.ndjson", "chat.ndjson"].map((f) => path.join(s.session, f));
    const snap = () => files.map((f) => (fs.existsSync(f) ? fs.readFileSync(f) : null));
    const before = snap();

    const press = await s.send("/submit", { actions: [{ i: "__review", type: "review" }], reply: "Review it" });
    assert.equal(press.status, 409);
    assert.equal((await press.json()).error, "ended");
    const chat = await s.send("/chat", { text: "Anyone there?", conversation: 1 });
    assert.equal(chat.status, 409);
    assert.equal((await chat.json()).error, "ended");

    const after = snap();
    files.forEach((f, n) => assert.deepEqual(after[n], before[n], `${path.basename(f)} is unchanged`));
  } finally {
    cli(["stop", "--session", s.sid, "--force"]);
  }
});

test("a second press while the first is uncollected still answers 409 pending, not ended", async () => {
  const s = openSession();
  try {
    assert.equal((await s.send("/submit", { actions: [{ i: "q1", type: "answer", kind: "choice", k: "A" }], reply: "a" })).status, 200);
    const again = await s.send("/submit", { actions: [{ i: "q1", type: "answer", kind: "choice", k: "B" }], reply: "b" });
    assert.equal(again.status, 409);
    assert.equal((await again.json()).error, "pending");
    assert.equal(readState(s.session).ended, undefined);
  } finally {
    cli(["stop", "--session", s.sid, "--force"]);
  }
});
