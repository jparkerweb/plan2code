// Tests for installing, updating and removing XSI (Phase 14 of specs/xsi-scheduler): the
// question at install, the one line at update, stopping XSI for an update during a run, and
// removing it alone or with everything. Run with: node --test scripts/test-install-xsi.mjs
//
// A throwaway home (HOME, USERPROFILE, npm_config_prefix, APPDATA and LOCALAPPDATA all point into
// it, set before install.js is required, since it reads the home once at load), a local release
// server (PLAN2CODE_RELEASE_BASE) and a stand-in for XSI's local door (a door.json naming a small
// HTTP server). Nothing reaches the network, the skills CLI or a real XSI.

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "version.json"), "utf8")).version;

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-install-xsi-"));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.npm_config_prefix = path.join(HOME, "npm");
process.env.APPDATA = path.join(HOME, "AppData", "Roaming");
process.env.LOCALAPPDATA = path.join(HOME, "AppData", "Local");
delete process.env.PLAN2CODE_XSI_HOME;
const installer = require(path.join(ROOT, "install.js"));
const xsi = require(path.join(ROOT, "src", "installer", "xsi.js"));
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const RECORD = path.join(HOME, ".plan2code", "install.json");
const XSI_HOME = path.join(HOME, ".plan2code", "xsi");
const BIN = xsi.xsiBinPath();
const ASSET = xsi.xsiAssetName(VERSION);
const SUMS = xsi.xsiSumsName(VERSION);
const sha = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const plain = (text) => text.replace(/\x1b\[[0-9;]*m/g, "");

function writeRecord(record) {
  fs.mkdirSync(path.dirname(RECORD), { recursive: true });
  fs.writeFileSync(RECORD, JSON.stringify(record));
}
const readRecord = () => JSON.parse(fs.readFileSync(RECORD, "utf8"));

function fresh() {
  fs.rmSync(path.join(HOME, ".plan2code"), { recursive: true, force: true });
}

/** Run `fn` with console output held: `{ result, out }`. */
async function captured(fn) {
  const lines = [];
  const log = console.log;
  console.log = (...args) => lines.push(args.join(" "));
  try {
    const result = await fn();
    return { result, out: plain(lines.join("\n")) };
  } finally {
    console.log = log;
  }
}

/** A release server for `files` (`{ name: Buffer | string }`); `hits` lists every name asked for. */
async function releaseServer(files) {
  const hits = [];
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent(req.url.slice(1)).replace(/^release\//, "");
    hits.push(name);
    if (name in files) {
      res.writeHead(200, { "Content-Length": Buffer.byteLength(files[name]) });
      res.end(files[name]);
    } else {
      res.writeHead(404);
      res.end("not found");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.PLAN2CODE_RELEASE_BASE = `http://127.0.0.1:${server.address().port}/release`;
  return {
    hits,
    close: () => {
      delete process.env.PLAN2CODE_RELEASE_BASE;
      server.close();
    },
  };
}

/** A release with XSI's file for this system, listed under `listed` (default its real hash). */
const xsiRelease = (bytes, listed = sha(bytes)) => ({ [ASSET]: bytes, [SUMS]: `${listed}  ${ASSET}\n${"0".repeat(64)}  plan2code-xsi-other\n` });

/**
 * A stand-in for XSI's door: door.json in XSI's home names it. `run` is what status reports (null
 * for none); `runFor` status answers keep the run before it ends by itself. A quit call is
 * accepted and the door goes away soon after, as XSI does; `quits: false` keeps it answering.
 * `keepRunningLate: true` is XSI ending at the moment keep-running arrives: that call is never
 * answered, and the door goes away while it is still open.
 */
async function standInDoor({ run = null, runFor = Infinity, quits = true, key = "door-key", keepRunningLate = false } = {}) {
  const calls = [];
  let statusCount = 0;
  let open = true;
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const call = req.url.slice(1);
      calls.push({ call, key: req.headers["x-xsi-key"], body });
      if (req.headers["x-xsi-key"] !== key) {
        res.writeHead(403);
        return res.end();
      }
      if (call === "status") {
        statusCount++;
        const going = run && statusCount <= runFor ? run : null;
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ ok: true, version: "3.4.4", run: going, draining: false }));
      }
      if (call === "keep-running" && keepRunningLate) {
        fs.rmSync(path.join(XSI_HOME, "door.json"), { force: true });
        setTimeout(close, 300);
        return;
      }
      if (call === "keep-running") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ ok: true, accepted: true }));
      }
      if (call === "finish-then-quit" || call === "quit-now") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, accepted: true }));
        if (quits) setTimeout(close, 50);
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  fs.mkdirSync(XSI_HOME, { recursive: true });
  fs.writeFileSync(path.join(XSI_HOME, "door.json"), JSON.stringify({ schema: 1, port: server.address().port, key }));
  function close() {
    if (!open) return;
    open = false;
    fs.rmSync(path.join(XSI_HOME, "door.json"), { force: true });
    server.close();
    for (const socket of sockets) socket.destroy();
  }
  return { calls, close, names: () => calls.map((c) => c.call) };
}

/** A door that takes the connection and never answers. */
async function silentDoor() {
  const sockets = new Set();
  const server = net.createServer((socket) => sockets.add(socket));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  fs.mkdirSync(XSI_HOME, { recursive: true });
  fs.writeFileSync(path.join(XSI_HOME, "door.json"), JSON.stringify({ schema: 1, port: server.address().port, key: "k" }));
  return {
    close: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
      fs.rmSync(path.join(XSI_HOME, "door.json"), { force: true });
    },
  };
}

/** Stand-in update steps that record their pieces and succeed. */
function fakeSteps() {
  const ran = [];
  const steps = {};
  for (const piece of installer.INSTALL_PIECES) {
    steps[piece] = async (options) => {
      ran.push(piece);
      if (piece === "skills") {
        options.outcome.skills = true;
        options.outcome.launcher = true;
      }
      return 0;
    };
  }
  return { steps, ran };
}

/** update() with stand-in steps and the in-place checks off: `{ code, out }`. */
async function runUpdate(steps, options = {}) {
  const { result, out } = await captured(() =>
    installer.update({ steps, cleanShims: () => {}, force: true, skillsCurrent: () => true, consoleCurrent: () => true, progress: () => {}, devTools: { metrics: { maintainable: true }, bot: { maintainable: true } }, ...options })
  );
  return { code: result, out };
}

// ------------------------------------------------------------------------------- the files

test("XSI's release file is named by system and cpu, with its own checksum list, and lives in bin/", () => {
  assert.equal(xsi.xsiAssetName("3.5.0", "win32", "x64"), "plan2code-xsi-3.5.0-windows-x64.exe");
  assert.equal(xsi.xsiAssetName("3.5.0", "darwin", "arm64"), "plan2code-xsi-3.5.0-macos-arm64");
  assert.equal(xsi.xsiAssetName("3.5.0", "darwin", "x64"), "plan2code-xsi-3.5.0-macos-x64");
  assert.equal(xsi.xsiAssetName("3.5.0", "linux", "x64"), "plan2code-xsi-3.5.0-linux-x64");
  assert.equal(xsi.xsiAssetName("3.5.0", "freebsd", "x64"), null);
  assert.equal(xsi.xsiSumsName("3.5.0"), "plan2code-xsi-3.5.0-SHA256SUMS.txt");
  assert.equal(xsi.xsiBinPath({ platform: "win32", home: "/h", env: {} }), path.join("/h", ".plan2code", "xsi", "bin", "plan2code-xsi.exe"));
  assert.equal(xsi.xsiBinPath({ platform: "linux", home: "/h", env: {} }), path.join("/h", ".plan2code", "xsi", "bin", "plan2code-xsi"));
  assert.equal(xsi.xsiHome({ env: { PLAN2CODE_XSI_HOME: "/elsewhere" }, home: "/h" }), path.resolve("/elsewhere"));
  assert.ok(installer.INSTALL_PIECES.includes("xsi"));
  assert.equal(installer.PIECE_LABELS.xsi, "XSI");
});

// ------------------------------------------------------------------------- the question

/** offerXsi() at a terminal with `answer` to the y/N question: `{ asked, outcome, out }`. */
async function offer(answer, options = {}) {
  const asked = [];
  const outcome = {};
  const started = [];
  const { out } = await captured(() =>
    installer.offerXsi({ outcome, tty: true, ask: async (prompt) => (asked.push(plain(prompt)), answer), start: () => (started.push(true), true), ...options })
  );
  return { asked, outcome, out, started };
}

test("install: the question says what XSI does with No as the default, and a no is remembered and not asked again", { skip: !ASSET }, async () => {
  fresh();
  writeRecord({ version: VERSION, scope: "global", pieces: ["launcher", "skills"] });
  const first = await offer(false);
  assert.equal(first.asked.length, 1);
  assert.match(first.asked[0], /Also install XSI \(experimental\)\? It runs agents on your projects on a schedule, with nobody watching\. \(y\/N\)/);
  assert.deepEqual(readRecord().skipped, ["xsi"]);
  assert.equal(fs.existsSync(BIN), false);
  const again = await offer(true);
  assert.deepEqual(again.asked, [], "a remembered no is not asked again");
  assert.equal(fs.existsSync(BIN), false);
});

test("install: Enter (the default) is a no", { skip: !ASSET }, async () => {
  fresh();
  writeRecord({ version: VERSION, scope: "global", pieces: ["skills"] });
  // The real question, with Enter as the only key pressed.
  const answerWith = async (keys) => {
    const input = Object.assign(new PassThrough(), { isTTY: true });
    input.end(keys);
    return installer.askYesNo("Install XSI? (y/N): ", { input, output: new PassThrough() });
  };
  const r = await offer(null, { ask: () => answerWith("\n") });
  assert.equal(await answerWith("y\n"), true, "and a y is a yes");
  assert.deepEqual(readRecord().skipped, ["xsi"]);
  assert.equal(r.outcome.xsi, undefined);
});

test("install: a yes downloads, checks and places XSI, records its version, opens its window once and prints the unsigned-app hints", { skip: !ASSET }, async () => {
  fresh();
  writeRecord({ version: VERSION, scope: "global", pieces: ["launcher", "skills"] });
  const bytes = Buffer.from("pretend this is XSI");
  const server = await releaseServer(xsiRelease(bytes));
  try {
    const r = await offer(true);
    assert.equal(r.outcome.xsi, true, r.out);
    assert.deepEqual(fs.readFileSync(BIN), bytes);
    assert.deepEqual(fs.readdirSync(path.dirname(BIN)), [path.basename(BIN)], "nothing left beside it");
    const record = readRecord();
    assert.deepEqual(record.pieces, ["launcher", "skills", "xsi"]);
    assert.equal(record.xsiVersion, VERSION);
    assert.deepEqual(r.started, [true], "its window is started once");
    assert.match(r.out, /XSI is not code-signed\./);
    assert.ok(r.out.includes(installer.appAllowLine()), r.out);
    assert.deepEqual(server.hits, [SUMS, ASSET]);
  } finally {
    server.close();
  }
});

test("install: placing XSI touches only its bin/ folder", { skip: !ASSET }, async () => {
  fresh();
  writeRecord({ version: VERSION, scope: "global", pieces: ["skills"] });
  fs.mkdirSync(path.join(XSI_HOME, "projects", "shop"), { recursive: true });
  fs.writeFileSync(path.join(XSI_HOME, "settings.json"), "{\"schema\":1}");
  fs.writeFileSync(path.join(XSI_HOME, "projects", "shop", "project.json"), "{}");
  const server = await releaseServer(xsiRelease(Buffer.from("xsi")));
  try {
    await offer(true);
    assert.equal(fs.readFileSync(path.join(XSI_HOME, "settings.json"), "utf8"), "{\"schema\":1}");
    assert.ok(fs.existsSync(path.join(XSI_HOME, "projects", "shop", "project.json")));
  } finally {
    server.close();
  }
});

test("install: a wrong checksum throws the file away, places nothing and records nothing", { skip: !ASSET }, async () => {
  fresh();
  writeRecord({ version: VERSION, scope: "global", pieces: ["skills"] });
  const server = await releaseServer(xsiRelease(Buffer.from("tampered"), "1".repeat(64)));
  try {
    const r = await offer(true);
    assert.equal(r.outcome.xsi, false);
    assert.match(r.out, /does not match its checksum/);
    assert.match(r.out, /Everything else is installed and works as before/);
    assert.equal(fs.existsSync(BIN), false);
    assert.deepEqual(readRecord().pieces, ["skills"]);
    assert.deepEqual(r.started, [], "no window for a failed install");
  } finally {
    server.close();
  }
});

test("install: a release with no XSI file yet is no build yet, not a failure", { skip: !ASSET }, async () => {
  for (const files of [{}, { [SUMS]: `${"2".repeat(64)}  some-other-file\n` }]) {
    fresh();
    writeRecord({ version: VERSION, scope: "global", pieces: ["skills"] });
    const server = await releaseServer(files);
    try {
      const outcome = {};
      const { result, out } = await captured(() => installer.installXsiPiece({ quiet: true, outcome }));
      assert.equal(result, 0, out);
      assert.equal(outcome.xsi, false);
      assert.ok(outcome.xsiMissing);
      assert.match(out, /No XSI build yet/);
      assert.equal(fs.existsSync(BIN), false);
      assert.deepEqual(readRecord().pieces, ["skills"]);
    } finally {
      server.close();
    }
  }
});

test("install: with no terminal, or unattended, nothing is asked and nothing is added", { skip: !ASSET }, async () => {
  fresh();
  writeRecord({ version: VERSION, scope: "global", pieces: ["skills"] });
  for (const options of [{ tty: false }, { unattended: true }]) {
    const r = await offer(true, options);
    assert.deepEqual(r.asked, []);
    assert.equal(r.outcome.xsi, undefined);
  }
  assert.equal(fs.existsSync(BIN), false);
  assert.equal(readRecord().skipped, undefined, "not asked is not a no");
});

test("install: the Advanced menu offers X to add XSI where it is not installed, and R to remove it where it is", () => {
  const on = { present: true, maintainable: true, reason: null };
  const add = installer.advancedMenu({ metrics: on, bot: on, xsi: { add: true, remove: false } });
  assert.deepEqual(add.letters, ["L", "M", "S", "B", "D", "X", "E", "Q"]);
  assert.ok(add.lines.map(plain).some((l) => /^X\.\s+XSI\s+Add XSI \(experimental\)/.test(l)));
  const remove = installer.advancedMenu({ metrics: on, bot: on, xsi: { add: false, remove: true } });
  assert.deepEqual(remove.letters, ["L", "M", "S", "B", "D", "R", "E", "Q"]);
  const none = installer.advancedMenu({ metrics: on, bot: on, xsi: { add: false, remove: false } });
  assert.deepEqual(none.letters, ["L", "M", "S", "B", "D", "E", "Q"], "no build and nothing installed: no XSI lines");
});

// --------------------------------------------------------------------------- the door

test("askXsi: no door.json, a door that never answers, a wrong key and a dead port all mean not running", async () => {
  fresh();
  assert.equal(await xsi.askXsi("status"), null, "no door.json");
  const silent = await silentDoor();
  try {
    const at = Date.now();
    assert.equal(await xsi.askXsi("status"), null);
    assert.ok(Date.now() - at < 3500, "two seconds at most");
  } finally {
    silent.close();
  }
  const door = await standInDoor({ key: "the-real-key" });
  try {
    fs.writeFileSync(path.join(XSI_HOME, "door.json"), JSON.stringify({ port: JSON.parse(fs.readFileSync(path.join(XSI_HOME, "door.json"), "utf8")).port, key: "wrong" }));
    assert.equal(await xsi.askXsi("status"), null, "refused");
  } finally {
    door.close();
  }
  fs.writeFileSync(path.join(XSI_HOME, "door.json"), JSON.stringify({ port: 1, key: "k" }));
  assert.equal(await xsi.askXsi("status"), null, "dead port");
  fs.writeFileSync(path.join(XSI_HOME, "door.json"), "not json");
  assert.equal(await xsi.askXsi("status"), null, "unreadable door.json");
});

test("askXsi: a status answer comes back with its run, sent with the door's key", async () => {
  fresh();
  const door = await standInDoor({ run: { project: "shop", step: "build", started: "2026-12-19T10:00:00Z" } });
  try {
    const status = await xsi.askXsi("status");
    assert.equal(status.ok, true);
    assert.deepEqual(xsi.runOf(status), { project: "shop", step: "build", started: "2026-12-19T10:00:00Z" });
    assert.equal(door.calls[0].key, "door-key");
  } finally {
    door.close();
  }
});

// ---------------------------------------------------------------- stopping for an update

test("stop for an update: XSI with no run is quit at once, and nothing is asked", async () => {
  fresh();
  const door = await standInDoor();
  const asked = [];
  const { result } = await captured(() => xsi.stopXsiForUpdate({ ask: async () => (asked.push(1), "after"), pollMs: 50 }));
  door.close();
  assert.deepEqual(result, { wasRunning: true, stopped: true, how: "now" });
  assert.deepEqual(door.names(), ["status", "quit-now", "status"]);
  assert.deepEqual(asked, []);
});

test("stop for an update: XSI not running is left alone", async () => {
  fresh();
  const { result } = await captured(() => xsi.stopXsiForUpdate({ answer: "now" }));
  assert.deepEqual(result, { wasRunning: false, stopped: true, how: null });
});

test("stop for an update during a run: now cuts the run off at once", async () => {
  fresh();
  const door = await standInDoor({ run: { project: "shop", step: "plan", started: "x" } });
  const { result } = await captured(() => xsi.stopXsiForUpdate({ ask: async () => "now", pollMs: 50 }));
  door.close();
  assert.equal(result.how, "now");
  assert.equal(result.stopped, true);
  assert.ok(door.names().includes("quit-now"));
  assert.ok(!door.names().includes("finish-then-quit"));
});

test("something pressed in XSI's window is told apart from a run in every question", async () => {
  fresh();
  const run = { project: "shop", step: "something you asked for in its window", started: "x", window: true };
  const questionFor = async (about) => {
    const input = Object.assign(new PassThrough(), { isTTY: true });
    const output = new PassThrough();
    input.end("\n");
    assert.equal(await installer.askXsiWhen(about, { input, output }), "after");
    return plain(output.read().toString());
  };
  const window = await questionFor(run);
  assert.match(window, /XSI is still working on something you asked for on shop/);
  assert.match(window, /you have to ask for it again/);
  assert.doesNotMatch(window, /carries on later/);
  assert.match(await questionFor({ project: "shop", step: "plan" }), /carries on later from its last finished step/);
  const door = await standInDoor({ run });
  assert.equal(xsi.runOf(await xsi.askXsi("status")).window, true);
  const refused = await captured(() => xsi.quitXsiForRemoval({ pollMs: 50 }));
  assert.match(refused.result.failed[0], /still working on something you asked for on shop/);
  const { out } = await captured(() => xsi.stopXsiForUpdate({ answer: "after", pollMs: 50, onWaiting: () => () => {} }));
  door.close();
  assert.match(out, /Waiting for XSI to finish what you asked for on shop in its window\./);
});

test("stop for an update during a run: after the run asks XSI to finish and quit at once, so no new turn starts, then waits and says the step once", async () => {
  fresh();
  // The stand-in door goes away a little after finish-then-quit, as XSI does once its run ends.
  const door = await standInDoor({ run: { project: "shop", step: "review", started: "x" } });
  const { result, out } = await captured(() => xsi.stopXsiForUpdate({ ask: async () => "after", pollMs: 50, onWaiting: () => () => {} }));
  door.close();
  assert.equal(result.how, "after");
  assert.equal(result.stopped, true);
  const names = door.names();
  assert.deepEqual(names.slice(0, 2), ["status", "finish-then-quit"], "drained before any waiting");
  assert.equal(names.filter((n) => n === "finish-then-quit").length, 1);
  assert.ok(!names.includes("quit-now"));
  assert.equal(out.split("\n").filter((l) => l.includes("Waiting for XSI's run on shop to finish (step: review)")).length, 1);
  assert.match(out, /Press Ctrl\+C to stop waiting; nothing is changed\./);
});

test("stop for an update during a run: with nobody to answer it waits for the run; --xsi decides without asking", async () => {
  fresh();
  let door = await standInDoor({ run: { project: "shop", step: "build", started: "x" }, runFor: 2 });
  let r = await captured(() => xsi.stopXsiForUpdate({ ask: null, pollMs: 50, onWaiting: () => () => {} }));
  door.close();
  assert.equal(r.result.how, "after", "nobody there: after the run");
  door = await standInDoor({ run: { project: "shop", step: "build", started: "x" } });
  const asked = [];
  r = await captured(() => xsi.stopXsiForUpdate({ answer: "now", ask: async () => (asked.push(1), "after"), pollMs: 50 }));
  door.close();
  assert.equal(r.result.how, "now");
  assert.deepEqual(asked, [], "the flag's answer is not asked again");
});

test("stop for an update: Ctrl+C while waiting tells XSI keep-running, so it is as it was, and ends the installer", async () => {
  fresh();
  const door = await standInDoor({ quits: false });
  const lines = [];
  let exited = null;
  const release = xsi.holdCtrlC((line) => lines.push(line), XSI_HOME, (code) => (exited = code));
  try {
    process.emit("SIGINT");
    for (let i = 0; i < 100 && exited === null; i++) await new Promise((r) => setTimeout(r, 20));
  } finally {
    release();
    door.close();
  }
  assert.equal(exited, 130);
  assert.ok(door.names().includes("keep-running"));
  assert.ok(lines.some((l) => /Nothing was changed: XSI and Plan2Code are as they were/.test(l)), lines.join("\n"));
});

test("stop for an update: a closed terminal or a stop signal while waiting takes the wait back too", async () => {
  for (const [signal, code] of [["SIGTERM", 143], ["SIGHUP", 129]]) {
    fresh();
    const door = await standInDoor({ quits: false });
    let exited = null;
    const before = process.listenerCount(signal);
    const release = xsi.holdCtrlC(() => {}, XSI_HOME, (c) => (exited = c));
    try {
      process.emit(signal);
      for (let i = 0; i < 100 && exited === null; i++) await new Promise((r) => setTimeout(r, 20));
    } finally {
      await release();
      door.close();
    }
    assert.equal(exited, code, signal);
    assert.equal(door.names().filter((n) => n === "keep-running").length, 1, signal);
    assert.equal(process.listenerCount(signal), before, "the handlers are taken away again");
  }
});

test("stop for an update: Ctrl+C at the moment the run ends still ends the installer before anything is changed", async () => {
  fresh();
  const door = await standInDoor({ run: { project: "shop", step: "review", started: "x" }, quits: false, keepRunningLate: true });
  const lines = [];
  let exited = null;
  // Ctrl+C as soon as the wait starts; XSI goes away before it answers keep-running.
  const onWaiting = (log, home) => {
    const release = xsi.holdCtrlC((line) => lines.push(line), home, (code) => (exited = code));
    process.emit("SIGINT");
    return release;
  };
  let result;
  try {
    ({ result } = await captured(() => xsi.stopXsiForUpdate({ answer: "after", pollMs: 20, onWaiting })));
  } finally {
    door.close();
  }
  assert.equal(exited, 130, "the installer has ended by the time the wait is over, not later in the middle of the update");
  assert.equal(result.stopped, false, "nothing may be replaced after a Ctrl+C");
  assert.ok(lines.some((l) => /Stopped waiting\./.test(l)), lines.join("\n"));
});

test("stop for an update: a door that never answers counts as XSI not running", async () => {
  fresh();
  const silent = await silentDoor();
  try {
    const { result } = await captured(() => xsi.stopXsiForUpdate({ answer: "after" }));
    assert.deepEqual(result, { wasRunning: false, stopped: true, how: null });
  } finally {
    silent.close();
  }
});

test("stop for an update: XSI that will not quit is reported, and its program is then never replaced", { skip: !ASSET }, async () => {
  fresh();
  const door = await standInDoor({ quits: false });
  const r = await captured(() => xsi.stopXsiForUpdate({ answer: "now", pollMs: 50, quitLimitMs: 300 }));
  assert.equal(r.result.stopped, false);
  writeRecord({ version: "3.4.4", scope: "global", pieces: ["skills", "xsi"], xsiVersion: "3.4.4" });
  fs.mkdirSync(path.dirname(BIN), { recursive: true });
  fs.writeFileSync(BIN, "old xsi");
  const server = await releaseServer(xsiRelease(Buffer.from("new xsi")));
  try {
    const stopped = await captured(() => installer.stopXsiBeforeChanges({ answer: "now", pollMs: 50, quitLimitMs: 300 }));
    assert.equal(stopped.result.stopped, false);
    const outcome = {};
    const { result, out } = await captured(() => installer.installXsiPiece({ quiet: true, outcome }));
    assert.equal(result, 1);
    assert.match(out, /XSI is still running, so its program was not replaced/);
    assert.equal(fs.readFileSync(BIN, "utf8"), "old xsi");
    assert.deepEqual(server.hits, [], "nothing was even downloaded");
  } finally {
    installer.restartXsiIfStopped();
    server.close();
    door.close();
  }
});

// ------------------------------------------------------------------------------ updating

test("update: XSI stops before the skills change, its file is swapped, and it is started again hidden", { skip: !ASSET }, async () => {
  fresh();
  writeRecord({ version: "3.4.4", scope: "global", pieces: ["launcher", "skills", "xsi"], xsiVersion: "3.4.4" });
  fs.mkdirSync(path.dirname(BIN), { recursive: true });
  fs.writeFileSync(BIN, "old xsi");
  const door = await standInDoor();
  const server = await releaseServer(xsiRelease(Buffer.from("new xsi")));
  const order = [];
  const { steps } = fakeSteps();
  const skills = steps.skills;
  steps.skills = async (options) => (order.push(`skills, XSI ${fs.existsSync(path.join(XSI_HOME, "door.json")) ? "running" : "stopped"}`), skills(options));
  steps.xsi = installer.UPDATE_STEPS.xsi;
  const realStart = xsi.startXsiHidden;
  const starts = [];
  xsi.startXsiHidden = () => (starts.push(fs.readFileSync(BIN, "utf8")), true);
  try {
    const r = await runUpdate(steps);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(order, ["skills, XSI stopped"], "stopped before the skills changed");
    assert.ok(door.names().includes("quit-now"));
    assert.equal(fs.readFileSync(BIN, "utf8"), "new xsi");
    assert.deepEqual(starts, ["new xsi"], "started again once, after the swap");
    assert.equal(readRecord().xsiVersion, VERSION);
    assert.match(r.out, /XSI: updated/);
  } finally {
    xsi.startXsiHidden = realStart;
    door.close();
    server.close();
  }
});

test("update: Ctrl+C after XSI quit starts it again before the installer ends", { skip: !ASSET }, async () => {
  fresh();
  writeRecord({ version: "3.4.4", scope: "global", pieces: ["skills", "xsi"], xsiVersion: "3.4.4" });
  const door = await standInDoor();
  const realStart = xsi.startXsiHidden;
  const realExit = process.exit;
  const before = process.listenerCount("SIGINT");
  const starts = [];
  const exits = [];
  xsi.startXsiHidden = () => (starts.push(fs.existsSync(path.join(XSI_HOME, "door.json")) ? "still running" : "gone"), true);
  process.exit = (code) => void exits.push(code);
  try {
    let ended = 0;
    const { result, out } = await captured(async () => {
      const stopping = installer.stopXsiBeforeChanges({ answer: "now", pollMs: 50 });
      for (let i = 0; i < 100 && process.listenerCount("SIGINT") === before; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(process.listenerCount("SIGINT"), before + 1, "held from the quit on");
      process.emit("SIGINT");
      process.emit("SIGINT");
      const stopped = await stopping;
      ended = exits.length;
      return stopped;
    });
    assert.match(out, /Stopping\. XSI is started again first/, "said at the press");
    assert.equal(result.stopped, false, "nothing may be changed after a Ctrl+C");
    assert.equal(ended, 1, "the installer had ended when the stop came back");
    assert.deepEqual(starts, ["gone"], "once, and only after it was gone");
    assert.deepEqual(exits, [130]);
    assert.match(out, /Stopped before everything was installed; XSI was started again/);
    assert.equal(process.listenerCount("SIGINT"), before);
    // The ordinary way: the restart takes the handlers away.
    installer.restartXsiIfStopped();
    assert.equal(process.listenerCount("SIGINT"), before);
  } finally {
    process.exit = realExit;
    xsi.startXsiHidden = realStart;
    door.close();
  }
});

test("update: Ctrl+C later in the update, once XSI has quit, starts it again too", { skip: !ASSET }, async () => {
  fresh();
  writeRecord({ version: "3.4.4", scope: "global", pieces: ["skills", "xsi"], xsiVersion: "3.4.4" });
  const door = await standInDoor();
  const realStart = xsi.startXsiHidden;
  const realExit = process.exit;
  const starts = [];
  const exits = [];
  xsi.startXsiHidden = () => (starts.push(1), true);
  process.exit = (code) => void exits.push(code);
  try {
    const { result } = await captured(async () => {
      const stopped = await installer.stopXsiBeforeChanges({ answer: "now", pollMs: 50 });
      process.emit("SIGINT");
      for (let i = 0; i < 100 && !exits.length; i++) await new Promise((r) => setTimeout(r, 20));
      return stopped;
    });
    assert.equal(result.stopped, true);
    assert.deepEqual([starts, exits], [[1], [130]]);
  } finally {
    installer.restartXsiIfStopped();
    process.exit = realExit;
    xsi.startXsiHidden = realStart;
    door.close();
  }
});

test("a yes or no question passes Ctrl+C on to whatever holds it, and leaves without one", async () => {
  const realExit = process.exit;
  const exits = [];
  process.exit = (code) => void exits.push(code);
  const press = async () => {
    const input = new PassThrough();
    input.isTTY = true;
    input.setRawMode = () => input;
    const output = new PassThrough();
    output.isTTY = true;
    void installer.askYesNo("Install XSI? (y/N): ", { input, output });
    input.write("\x03");
    await new Promise((r) => setTimeout(r, 50));
  };
  let held = 0;
  const holder = () => (held += 1);
  try {
    process.on("SIGINT", holder);
    await press();
    assert.deepEqual([held, exits], [1, []], "its holder ends the installer");
    process.removeListener("SIGINT", holder);
    if (process.listenerCount("SIGINT") === 0) {
      await press();
      assert.deepEqual(exits, [130]);
    }
  } finally {
    process.removeListener("SIGINT", holder);
    process.exit = realExit;
  }
});

test("update: XSI that does not stop means nothing is changed at all", { skip: !ASSET }, async () => {
  fresh();
  writeRecord({ version: "3.4.4", scope: "global", pieces: ["launcher", "skills", "xsi"], xsiVersion: "3.4.4" });
  fs.mkdirSync(path.dirname(BIN), { recursive: true });
  fs.writeFileSync(BIN, "old xsi");
  const before = readRecord();
  const door = await standInDoor({ quits: false });
  const listening = process.listenerCount("SIGINT");
  const realStart = xsi.startXsiHidden;
  const starts = [];
  xsi.startXsiHidden = () => (starts.push(1), true);
  try {
    const { steps, ran } = fakeSteps();
    const stopXsi = (options) => installer.stopXsiBeforeChanges({ ...options, answer: "now", pollMs: 50, quitLimitMs: 300 });
    const r = await runUpdate(steps, { stopXsi });
    assert.equal(r.code, 1);
    assert.match(r.out, /XSI is still running, so nothing was changed\. Quit it from its icon, then run plan2code update again\./);
    assert.deepEqual(ran, [], "no piece was touched, the skills least of all");
    assert.deepEqual(readRecord(), before);
    installer.restartXsiIfStopped();
    assert.deepEqual(starts, [], "it never stopped, so it is not started");
    assert.equal(process.listenerCount("SIGINT"), listening, "no handler is left");
  } finally {
    xsi.startXsiHidden = realStart;
    door.close();
  }
});

test("update: XSI that was not running is not started; plan2code update never adds XSI", { skip: !ASSET }, async () => {
  fresh();
  writeRecord({ version: "3.4.4", scope: "global", pieces: ["skills", "xsi"], xsiVersion: "3.4.4" });
  const server = await releaseServer(xsiRelease(Buffer.from("new xsi")));
  const realStart = xsi.startXsiHidden;
  const starts = [];
  xsi.startXsiHidden = () => (starts.push(1), true);
  try {
    const { steps } = fakeSteps();
    steps.xsi = installer.UPDATE_STEPS.xsi;
    const r = await runUpdate(steps);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(starts, []);
    // Never added: a record without XSI runs no XSI step at all.
    fresh();
    writeRecord({ version: "3.4.4", scope: "global", pieces: ["skills"] });
    const other = fakeSteps();
    const again = await runUpdate(other.steps);
    assert.equal(again.code, 0);
    assert.ok(!other.ran.includes("xsi"));
    assert.equal(fs.existsSync(BIN), false);
  } finally {
    xsi.startXsiHidden = realStart;
    server.close();
  }
});

test("update: a failed XSI step keeps the old version on the record, and the other pieces still update", { skip: !ASSET }, async () => {
  fresh();
  writeRecord({ version: "3.4.4", scope: "global", pieces: ["launcher", "skills", "xsi"], xsiVersion: "3.4.4" });
  fs.mkdirSync(path.dirname(BIN), { recursive: true });
  fs.writeFileSync(BIN, "old xsi");
  const server = await releaseServer(xsiRelease(Buffer.from("tampered"), "3".repeat(64)));
  try {
    const { steps, ran } = fakeSteps();
    steps.xsi = installer.UPDATE_STEPS.xsi;
    const r = await runUpdate(steps);
    assert.equal(r.code, 1);
    assert.ok(ran.includes("skills"), "the other pieces ran");
    assert.match(r.out, /Skills: updated/);
    assert.match(r.out, /Update failed for: XSI/);
    const record = readRecord();
    assert.equal(record.version, "3.4.4", "the retry path: the old version stays");
    assert.equal(record.xsiVersion, "3.4.4");
    assert.equal(fs.readFileSync(BIN, "utf8"), "old xsi");
  } finally {
    server.close();
  }
});

test("update: a release with no XSI file yet keeps the installed XSI and does not fail", { skip: !ASSET }, async () => {
  fresh();
  writeRecord({ version: "3.4.4", scope: "global", pieces: ["skills", "xsi"], xsiVersion: "3.4.4" });
  fs.mkdirSync(path.dirname(BIN), { recursive: true });
  fs.writeFileSync(BIN, "old xsi");
  const server = await releaseServer({});
  try {
    const { steps } = fakeSteps();
    steps.xsi = installer.UPDATE_STEPS.xsi;
    const r = await runUpdate(steps);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /XSI: kept \(no new XSI file yet\)/);
    assert.equal(fs.readFileSync(BIN, "utf8"), "old xsi");
    assert.equal(readRecord().version, "3.4.4", "so the next update fetches XSI once it is attached");
  } finally {
    server.close();
  }
});

test("update: XSI on an older recorded version is not Already on", () => {
  assert.equal(installer.xsiCurrent("3.5.0", { pieces: ["skills"] }), true);
  assert.equal(installer.xsiCurrent("3.5.0", { pieces: ["xsi"], xsiVersion: "3.5.0" }), true);
  assert.equal(installer.xsiCurrent("3.5.0", { pieces: ["xsi"], xsiVersion: "3.4.4" }), false);
  assert.equal(installer.xsiCurrent("3.5.0", { pieces: ["xsi"] }), false, "a record from before xsiVersion");
});

test("update with XSI not installed prints what it printed before apart from one line, once", { skip: !ASSET }, async () => {
  fresh();
  writeRecord({ version: "3.4.4", scope: "global", pieces: ["launcher", "skills"] });
  const first = await runUpdate(fakeSteps().steps);
  // The same update again, from the same version: only the one line is gone.
  writeRecord({ ...readRecord(), version: "3.4.4" });
  const second = await runUpdate(fakeSteps().steps);
  assert.equal(first.code, 0);
  assert.equal(second.code, 0);
  const a = first.out.split("\n");
  const b = second.out.split("\n");
  const extra = a.filter((line) => !b.includes(line));
  assert.equal(extra.length, 1, extra.join("\n"));
  assert.match(extra[0], /XSI \(experimental\) runs agents on your projects on a schedule; add it from the installer's Advanced menu \(X\)/);
  assert.equal(a.length, b.length + 1);
  assert.equal(readRecord().xsiMentioned, true);
  assert.ok(!readRecord().pieces.includes("xsi"));
});

test("update: a person who said no to XSI hears nothing about it", async () => {
  fresh();
  writeRecord({ version: "3.4.4", scope: "global", pieces: ["skills"], skipped: ["xsi"] });
  const r = await runUpdate(fakeSteps().steps);
  assert.doesNotMatch(r.out, /XSI/);
});

test("update: --xsi after|now is the only new option, and anything else is still refused", () => {
  assert.deepEqual(installer.parseXsiFlag([]), { answer: null, rest: [] });
  assert.deepEqual(installer.parseXsiFlag(["--force", "--xsi", "now"]), { answer: "now", rest: ["--force"] });
  assert.deepEqual(installer.parseXsiFlag(["--xsi", "after"]), { answer: "after", rest: [] });
  assert.equal(installer.parseXsiFlag(["--xsi"]), null);
  assert.equal(installer.parseXsiFlag(["--xsi", "later"]), null);
  assert.equal(installer.parseXsiFlag(["--xsi", "now", "--xsi", "now"]), null);
  assert.equal(installer.parseXsiFlag(["--bogus"]), null);
});

test("an older install record without XSI's fields still reads, and each write keeps them once set", () => {
  fresh();
  writeRecord({ version: "3.4.4", scope: "global", pieces: ["app", "launcher", "skills"], appVersion: "3.4.4" });
  const record = installer.readInstallRecord();
  assert.deepEqual(record.pieces, ["app", "launcher", "skills"]);
  assert.equal(record.xsiVersion, undefined);
  installer.recordInstalled("xsi", { xsiVersion: "3.5.0" });
  installer.recordInstalled("hooks");
  const after = readRecord();
  assert.equal(after.xsiVersion, "3.5.0");
  assert.equal(after.appVersion, "3.4.4");
  installer.forgetInstalled("xsi");
  assert.equal(readRecord().xsiVersion, undefined, "dropped with the piece");
});

test("update from a copy of 3.4.4's install record: no XSI step, no question, the one line, every field kept", { skip: !ASSET }, async () => {
  fresh();
  // What a 3.4.4 install wrote: the app installed, the status line declined.
  writeRecord({ version: "3.4.4", scope: "global", pieces: ["app", "hooks", "launcher", "skills"], appVersion: "3.4.4", skipped: ["statusline"] });
  const { steps, ran } = fakeSteps();
  const r = await runUpdate(steps);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(ran, ["skills", "hooks", "app"]);
  assert.match(r.out, /add it from the installer's Advanced menu \(X\)/);
  const record = readRecord();
  assert.equal(record.version, VERSION);
  assert.equal(record.appVersion, "3.4.4", "the stand-in app step placed nothing");
  assert.deepEqual(record.skipped, ["statusline"]);
  assert.equal(record.xsiMentioned, true);
});

// ------------------------------------------------------------------------------- removing

/** A stand-in for `plan2code-xsi --remove-copies`: records its call and answers `code`. */
function standInCopies(code = 0) {
  const calls = [];
  const real = xsi.removeCopies;
  xsi.removeCopies = (options) => (calls.push(options), { code, lines: code === 0 ? ["Removed the copy of shop.", "Skipped gone-project: its folder is gone."] : ["The copy of shop could not be removed."] });
  return { calls, restore: () => (xsi.removeCopies = real) };
}

/** XSI installed, with settings, a log and kept work beside the program. */
function installedXsi() {
  fresh();
  writeRecord({ version: VERSION, scope: "global", pieces: ["skills", "xsi"], xsiVersion: VERSION });
  fs.mkdirSync(path.dirname(BIN), { recursive: true });
  fs.writeFileSync(BIN, "xsi");
  fs.mkdirSync(path.join(XSI_HOME, "projects", "shop", "runs", "1"), { recursive: true });
  fs.writeFileSync(path.join(XSI_HOME, "settings.json"), JSON.stringify({ schema: 1 }));
  fs.writeFileSync(path.join(XSI_HOME, "projects", "shop", "runs", "1", "log.md"), "x".repeat(4096));
}

test("remove XSI alone: copies through XSI itself, then the program; data kept on No, and branches are never touched", async () => {
  installedXsi();
  const copies = standInCopies();
  const asked = [];
  const answers = [true, false];
  try {
    const { result, out } = await captured(() => installer.uninstallXsiAlone({ ask: async (q) => (asked.push(plain(q)), answers.shift()) }));
    assert.equal(result, 0, out);
    assert.equal(copies.calls.length, 1);
    assert.equal(fs.existsSync(BIN), false);
    assert.ok(!readRecord().pieces.includes("xsi"));
    assert.match(asked[1], /Also delete XSI's settings, logs and kept work in .* \(\d+ KB\)\? \(y\/N\)/);
    assert.ok(fs.existsSync(path.join(XSI_HOME, "settings.json")), "kept on No");
    assert.ok(fs.existsSync(path.join(XSI_HOME, "projects", "shop", "runs", "1", "log.md")));
    assert.match(out, /Skipped gone-project/);
  } finally {
    copies.restore();
  }
});

test("remove XSI alone: a yes to the data question deletes XSI's folder and nothing else of Plan2Code", async () => {
  installedXsi();
  fs.writeFileSync(path.join(HOME, ".plan2code", "launcher.json"), "{}");
  const copies = standInCopies();
  try {
    const answers = [true, true];
    const { result } = await captured(() => installer.uninstallXsiAlone({ ask: async () => answers.shift() }));
    assert.equal(result, 0);
    assert.equal(fs.existsSync(XSI_HOME), false);
    assert.ok(fs.existsSync(path.join(HOME, ".plan2code", "launcher.json")));
    assert.ok(fs.existsSync(RECORD));
  } finally {
    copies.restore();
  }
});

test("remove XSI alone: during a run it asks to stop the run first, refuses without that, and stops it on a yes", async () => {
  installedXsi();
  const copies = standInCopies();
  let door = await standInDoor({ run: { project: "shop", step: "build", started: "x" } });
  try {
    let answers = [true, false];
    let r = await captured(() => installer.uninstallXsiAlone({ ask: async () => answers.shift() }));
    assert.equal(r.result, 1);
    assert.match(r.out, /a run is going on shop \(step: build\); stop it first/);
    assert.ok(fs.existsSync(BIN), "refused: nothing removed");
    assert.equal(copies.calls.length, 0);
    assert.ok(!door.names().includes("quit-now"));
    door.close();
    door = await standInDoor({ run: { project: "shop", step: "build", started: "x" } });
    answers = [true, true, false];
    r = await captured(() => installer.uninstallXsiAlone({ ask: async () => answers.shift() }));
    assert.equal(r.result, 0, r.out);
    assert.ok(door.names().includes("quit-now"));
    assert.equal(copies.calls.length, 1);
    assert.equal(fs.existsSync(BIN), false);
  } finally {
    door.close();
    copies.restore();
  }
});

test("remove XSI alone: with its program missing and projects set up, nothing is reported as removed", async () => {
  installedXsi();
  fs.rmSync(BIN);
  const copies = standInCopies();
  try {
    const { result, out } = await captured(() => installer.uninstallXsiAlone({ ask: async () => true }));
    assert.equal(result, 1, out);
    assert.match(out, /XSI's program is missing, so its copies and its start at sign-in were not removed/);
    assert.match(out, /plan2code update --force/);
    assert.equal(copies.calls.length, 0);
    assert.ok(readRecord().pieces.includes("xsi"), "still on the record, so it can be put back and removed");
    assert.ok(fs.existsSync(path.join(XSI_HOME, "projects", "shop", "runs", "1", "log.md")), "no data question, nothing deleted");
    // With no project set up there is no copy and nothing to save: the removal goes through.
    fs.rmSync(path.join(XSI_HOME, "projects"), { recursive: true });
    const again = await captured(() => installer.uninstallXsiAlone({ ask: async () => true }));
    assert.equal(again.result, 0, again.out);
    assert.ok(!readRecord().pieces.includes("xsi"));
  } finally {
    copies.restore();
  }
});

test("a person who removed XSI is not told about it as new at the next update", async () => {
  installedXsi();
  const copies = standInCopies();
  try {
    const { result } = await captured(() => installer.uninstallXsiAlone({ ask: async () => true }));
    assert.equal(result, 0);
  } finally {
    copies.restore();
  }
  assert.equal(readRecord().xsiMentioned, true);
  const { result: said, out } = await captured(() => installer.mentionXsi());
  assert.equal(said, false);
  assert.doesNotMatch(out, /New and optional/);
});

test("remove XSI alone: when XSI cannot remove every copy, the program is kept so it can be tried again", async () => {
  installedXsi();
  const copies = standInCopies(1);
  try {
    const { result, out } = await captured(() => installer.uninstallXsiAlone({ ask: async () => true }));
    assert.equal(result, 1);
    assert.match(out, /could not remove every copy/);
    assert.ok(fs.existsSync(BIN));
    assert.ok(readRecord().pieces.includes("xsi"));
  } finally {
    copies.restore();
  }
});

test("plan2code uninstall removes XSI with everything; its data is listed as kept, or deleted with --purge", async () => {
  for (const purge of [false, true]) {
    installedXsi();
    const copies = standInCopies();
    try {
      const report = installer.newUninstallReport();
      const { result: code, out } = await captured(async () => {
        await installer.prepareXsiRemoval({ yes: true });
        return installer.uninstallAll({ report, removeConsole: () => {}, steps: { ...installer.UNINSTALL_STEPS, skills: () => ({ removed: 0, failed: [] }) } });
      });
      assert.equal(code, 0, out);
      assert.ok(report.removed.includes("XSI"), report.removed.join(", "));
      // XSI's own lines about its copies reach the person, not only the tally.
      assert.match(out, /Removed the copy of shop\./);
      assert.match(out, /Skipped gone-project: its folder is gone\./);
      assert.equal(fs.existsSync(BIN), false);
      assert.equal(copies.calls.length, 1);
      const kept = installer.listKeptData();
      const row = kept.find((item) => item.name === "xsi");
      assert.equal(row.label, "XSI settings, logs and kept work");
      if (purge) {
        const { result } = await captured(() => installer.purgeData());
        assert.equal(result, 0);
        assert.equal(fs.existsSync(XSI_HOME), false);
      } else {
        assert.ok(fs.existsSync(path.join(XSI_HOME, "settings.json")));
      }
    } finally {
      copies.restore();
    }
  }
});

test("plan2code uninstall: during an XSI run it asks to stop it, and a no keeps XSI and says why", async () => {
  installedXsi();
  const copies = standInCopies();
  const door = await standInDoor({ run: { project: "shop", step: "review", started: "x" } });
  try {
    const asked = [];
    const { result: code, out } = await captured(() =>
      installer.uninstall({
        ask: async (q) => (asked.push(plain(q)), /Remove everything/.test(q)),
        remove: (report) => installer.uninstallAll({ report, removeConsole: () => {}, steps: { ...installer.UNINSTALL_STEPS, skills: () => ({ removed: 0, failed: [] }) } }),
        purgeIt: () => 0,
        purgeWebview: () => 0,
        running: () => false,
      })
    );
    assert.equal(code, 1);
    assert.ok(asked.some((q) => /XSI is running a run on shop \(step: review\)\. Stop it now/.test(q)), asked.join("\n"));
    assert.match(out, /XSI was not removed: a run is going on shop/);
    assert.ok(fs.existsSync(BIN));
    assert.equal(copies.calls.length, 0);
  } finally {
    door.close();
    copies.restore();
  }
});

test("plan2code uninstall: when XSI was not removed, deleting the data keeps XSI's folder and its copies", async () => {
  installedXsi();
  fs.mkdirSync(path.join(XSI_HOME, "copies", "shop"), { recursive: true });
  fs.writeFileSync(path.join(XSI_HOME, "copies", "shop", "work.txt"), "unfinished");
  fs.writeFileSync(path.join(HOME, ".plan2code", "launcher.json"), "{}");
  const copies = standInCopies();
  const door = await standInDoor({ run: { project: "shop", step: "build", started: "x" } });
  const webview = [];
  try {
    const { result: code, out } = await captured(() =>
      installer.uninstall({
        // Yes to removing everything, no to stopping the run, yes to deleting the data.
        ask: async (q) => !/Stop it now/.test(q),
        remove: (report) => installer.uninstallAll({ report, removeConsole: () => {}, steps: { ...installer.UNINSTALL_STEPS, skills: () => ({ removed: 0, failed: [] }) } }),
        purgeWebview: (dirs) => (webview.push(dirs), 0),
        running: () => false,
      })
    );
    assert.equal(code, 1, out);
    assert.match(out, /XSI was not removed, so its folder .* is kept with its copies/);
    assert.equal(fs.readFileSync(path.join(XSI_HOME, "copies", "shop", "work.txt"), "utf8"), "unfinished");
    assert.ok(fs.existsSync(BIN), "the program stays with it");
    assert.equal(fs.existsSync(path.join(HOME, ".plan2code", "launcher.json")), false, "the rest of the data went");
    assert.ok(!webview[0].some((dir) => dir.includes("com.plan2code.xsi")), "XSI's webview folders stay too");
  } finally {
    door.close();
    copies.restore();
  }
});

test("uninstall: XSI's webview folders join the app's under the existing data question", () => {
  const home = path.join(HOME, "wv");
  const env = { LOCALAPPDATA: path.join(home, "Local"), APPDATA: path.join(home, "Roaming") };
  assert.deepEqual(installer.xsiWebviewDirs({ platform: "win32", home, env }), [path.join(home, "Local", "com.plan2code.xsi"), path.join(home, "Roaming", "com.plan2code.xsi")]);
  assert.ok(installer.xsiWebviewDirs({ platform: "darwin", home, env: {} }).includes(path.join(home, "Library", "WebKit", "plan2code-xsi")));
  assert.deepEqual(installer.xsiWebviewDirs({ platform: "linux", home, env: {} })[0], path.join(home, ".local", "share", "com.plan2code.xsi"));
});

test("uninstall: the XSI probe finds a program the record lost", () => {
  fresh();
  assert.equal(installer.UNINSTALL_PROBES.xsi(), false);
  fs.mkdirSync(path.dirname(BIN), { recursive: true });
  fs.writeFileSync(BIN, "xsi");
  assert.equal(installer.UNINSTALL_PROBES.xsi(), true);
  fresh();
});

test("XSI is started in the home folder, not in the one the installer runs in", () => {
  const folders = [];
  const run = (_bin, _args, options) => (folders.push(options.cwd), null);
  assert.equal(xsi.startXsiHidden({ bin: process.execPath, run }), true);
  assert.equal(xsi.startXsiWindow({ bin: process.execPath, run }), true);
  assert.deepEqual(folders, [os.homedir(), os.homedir()]);
});
