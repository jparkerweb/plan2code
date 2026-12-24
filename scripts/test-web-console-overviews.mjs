// Web console tests, the Visual overview's server side: the honest opener
// (open-link.mjs), where overviews live (files.mjs, sessions.mjs), the
// /overviews and /open-overview routes, the `overview` patch key and the
// console-overview.md pointer.
// Run with: node --test scripts/test-web-console-overviews.mjs
//
// web-console-test-helpers.mjs sets PLAN2CODE_NO_BROWSER=1, a test HOME and a
// temp console home. PLAN2CODE_OVERVIEWS_DIR points at a temp folder, set
// before the console modules load and handed to every server this file starts.

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noOpenReason, openFile } from "../src/web-console/open-link.mjs";
import { projectKey as draftsProjectKey } from "../src/skill-scripts/ui-prototype-drafts.mjs";

const OVERVIEWS = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-overviews-home-"));
process.env.PLAN2CODE_OVERVIEWS_DIR = OVERVIEWS;
const OV_ENV = { PLAN2CODE_OVERVIEWS_DIR: OVERVIEWS };
// Everything that loads files.mjs (the helpers do too) comes after the
// variable is set: files.mjs reads it once, at load, and a static import would
// run first and point the suite at the real ~/.plan2code/overviews/.
const { ROOT, cli, payload, readState, sessionUrl, waitOnce } = await import("./web-console-test-helpers.mjs");
const { OVERVIEWS_DIR, projectKey } = await import("../src/web-console/files.mjs");
assert.equal(OVERVIEWS_DIR, OVERVIEWS, "the suite never touches the real overviews folder");
const { listOverviews, overviewPath } = await import("../src/web-console/sessions.mjs");
const { overviewProblems, switchWorkflow } = await import("../src/web-console/patches.mjs");
const { claimOverviewOpen, recordOverviewFailure } = await import("../src/web-console/routes.mjs");

const TOPIC = path.join(ROOT, "src", "web-console", "console-overview.md");
const SPEC = "specs/v";

// A project with a spec's overviews/ folder holding the two real pictures and
// the things a list must ignore, plus a file outside the project.
function project() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-overviews-"));
  const root = path.join(base, "project");
  const dir = path.join(root, SPEC, "overviews");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(root, SPEC, "overview.md"), "# V\n");
  fs.writeFileSync(path.join(dir, "map.html"), "<p>map</p>\n");
  fs.writeFileSync(path.join(dir, "plan.html"), "<p>plan</p>\n");
  fs.writeFileSync(path.join(dir, "build.html"), "<p>build</p>\n");
  fs.writeFileSync(path.join(dir, "notes.html"), "<p>not an overview name</p>\n");
  fs.mkdirSync(path.join(dir, "diagnosis.html"), { recursive: true });
  fs.writeFileSync(path.join(root, SPEC, "map.html"), "<p>one folder up</p>\n");
  fs.writeFileSync(path.join(base, "outside.html"), "<p>outside</p>\n");
  // A link out of the folder: Windows may refuse to make one without the right.
  let linked = false;
  try {
    fs.symlinkSync(path.join(base, "outside.html"), path.join(dir, "xray-out.html"));
    linked = true;
  } catch {}
  return { base, root, dir, linked };
}

// This project's folder on this machine, keyed the way the server keys it.
function machineFolder(projectRoot, files) {
  const dir = path.join(OVERVIEWS_DIR, projectKey(projectRoot));
  fs.mkdirSync(dir, { recursive: true });
  for (const name of files) fs.writeFileSync(path.join(dir, name), `<p>${name}</p>\n`);
  return dir;
}

// A console session in `root`, its server told where overviews live.
function session(root, args) {
  const res = cli(["open", ...args, "--no-open"], { env: OV_ENV, cwd: root });
  const s = sessionUrl(res.json.url);
  const state = readState(res.json.session);
  const post = (pathname, body, origin = s.base) =>
    fetch(`${s.base}${pathname}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: s.cookie, origin, connection: "close" },
      body: JSON.stringify(body),
    });
  const get = (q) => fetch(`${s.base}${q}`, { headers: { cookie: s.cookie, connection: "close" } });
  return { sid: res.json.sid, dir: res.json.session, root: state.worktree || state.project, ...s, post, get };
}
const stop = (s) => cli(["stop", "--session", s.sid, "--force"]);

/* ------------------------------------------------------- the honest opener */

test("noOpenReason names each variable that keeps a browser from opening, in order", () => {
  assert.equal(noOpenReason({}), null);
  assert.match(noOpenReason({ NO_BROWSER: "1" }), /NO_BROWSER/);
  assert.match(noOpenReason({ PLAN2CODE_NO_BROWSER: "1" }), /NO_BROWSER/);
  assert.match(noOpenReason({ SSH_CONNECTION: "1.2.3.4 5 6.7.8.9 22" }), /SSH/);
  assert.match(noOpenReason({ SSH_TTY: "/dev/pts/0" }), /SSH/);
  assert.match(noOpenReason({ CODESPACES: "true" }), /remote container/);
  assert.match(noOpenReason({ REMOTE_CONTAINERS: "true" }), /remote container/);
  assert.match(noOpenReason({ NO_BROWSER: "1", SSH_TTY: "x" }), /NO_BROWSER/, "NO_BROWSER comes first");
});

// A child process stand-in: emits what the test tells it to, on the next turn.
function fakeSpawn(emit) {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const child = new EventEmitter();
    child.unref = () => {};
    if (emit) setImmediate(() => emit(child));
    return child;
  };
  return { spawn, calls };
}

test("openFile answers ok on spawn, not ok with the code on error, and ok after the cap", async () => {
  const started = fakeSpawn((c) => c.emit("spawn"));
  assert.deepEqual(await openFile("/tmp/x.html", { env: {}, spawn: started.spawn }), { ok: true });
  assert.equal(started.calls.length, 1);
  assert.equal(started.calls[0].opts.detached, true);
  assert.equal(started.calls[0].opts.shell, undefined, "never through a shell");
  assert.ok(started.calls[0].args.includes("/tmp/x.html"), "the file travels as one argument");

  const failed = fakeSpawn((c) => c.emit("error", Object.assign(new Error("not found"), { code: "ENOENT" })));
  const no = await openFile("/tmp/x.html", { env: {}, spawn: failed.spawn });
  assert.equal(no.ok, false);
  assert.match(no.reason, /could not start \(ENOENT\)/);

  const silent = fakeSpawn(null);
  assert.deepEqual(await openFile("/tmp/x.html", { env: {}, spawn: silent.spawn, capMs: 30 }), { ok: true }, "a slow start is not a failure");

  const held = fakeSpawn((c) => c.emit("spawn"));
  const off = await openFile("/tmp/x.html", { env: { NO_BROWSER: "1" }, spawn: held.spawn });
  assert.equal(off.ok, false);
  assert.match(off.reason, /NO_BROWSER/);
  assert.equal(held.calls.length, 0, "nothing spawns when no browser may open");
});

test("files.mjs projectKey matches ui-prototype-drafts.mjs projectKey", () => {
  const roots = [path.join(os.tmpdir(), "My Project"), path.join(os.tmpdir(), "Trailing") + path.sep, path.join(os.tmpdir(), "with some spaces here")];
  for (const r of roots) assert.equal(projectKey(r), draftsProjectKey(r), r);
});

/* --------------------------------------------------- where overviews live */

test("listOverviews and overviewPath keep to the two folders and the overview names", async () => {
  const { base, root, dir, linked } = project();
  const machine = machineFolder(root, ["plan.html", "xray-auth.html", "map.html", "notes.html"]);
  try {
    const files = await listOverviews(root, SPEC);
    assert.deepEqual(
      files.map(({ name, where, picture }) => ({ name, where, picture })),
      [
        { name: "build.html", where: "spec", picture: "build" },
        { name: "map.html", where: "spec", picture: "map" },
        { name: "plan.html", where: "spec", picture: "plan" },
        { name: "plan.html", where: "machine", picture: "plan" },
        { name: "xray-auth.html", where: "machine", picture: "xray" },
      ],
      "spec files first, then this project's machine files; map.html is never a machine file"
    );
    for (const f of files) assert.ok(Number.isFinite(Date.parse(f.saved)) && f.saved.endsWith("Z"), `saved is an ISO time: ${f.saved}`);
    assert.equal(await overviewPath(root, SPEC, "spec", "map.html"), fs.realpathSync.native(path.join(dir, "map.html")));
    assert.equal(await overviewPath(root, SPEC, "spec", "build.html"), fs.realpathSync.native(path.join(dir, "build.html")));
    assert.equal(await overviewPath(root, SPEC, "machine", "build.html"), null, "a build picture is never a machine file");
    assert.equal(await overviewPath(root, SPEC, "machine", "xray-auth.html"), fs.realpathSync.native(path.join(machine, "xray-auth.html")));
    for (const [where, name] of [["spec", "../map.html"], ["spec", "notes.html"], ["spec", "diagnosis.html"], ["machine", "map.html"], ["elsewhere", "map.html"], ["spec", path.join(dir, "map.html")]]) {
      assert.equal(await overviewPath(root, SPEC, where, name), null, `${where}/${name}`);
    }
    if (linked) assert.equal(await overviewPath(root, SPEC, "spec", "xray-out.html"), null, "a link pointing outside is refused");
    assert.deepEqual(
      (await listOverviews(root, "")).map((f) => f.where),
      ["machine", "machine"],
      "no spec: the machine files only"
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(machine, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ routes */

test("GET /overviews lists the session spec's files and this project's machine files", async () => {
  const { base, root, linked } = project();
  const sids = [];
  let machine;
  try {
    const s = session(root, ["--workflow", "plan", "--spec", SPEC]);
    sids.push(s);
    machine = machineFolder(s.root, ["plan.html", "xray-auth.html"]);
    const res = await s.get(`/overviews?spec=specs/elsewhere`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const { files } = await res.json();
    assert.deepEqual(
      files.map((f) => `${f.where}/${f.name}`),
      ["spec/build.html", "spec/map.html", "spec/plan.html", "machine/plan.html", "machine/xray-auth.html"],
      `notes.html, a folder named diagnosis.html${linked ? ", a link pointing outside" : ""} and map.html one folder up are not listed`
    );
    for (const f of files) assert.ok(Number.isFinite(Date.parse(f.saved)));

    // No spec in view: the machine files only.
    const bare = session(root, ["--workflow", "xray"]);
    sids.push(bare);
    const only = await (await bare.get("/overviews")).json();
    assert.deepEqual(only.files.map((f) => f.where), ["machine", "machine"]);

    fs.rmSync(machine, { recursive: true, force: true });
    assert.equal((await bare.get("/overviews")).status, 204, "none: a 204");
  } finally {
    for (const s of sids) stop(s);
    fs.rmSync(base, { recursive: true, force: true });
    if (machine) fs.rmSync(machine, { recursive: true, force: true });
  }
});

test("POST /open-overview opens only a real overview, says why nothing opened, and opens a drawing once", async () => {
  const { base, root, dir } = project();
  let s;
  try {
    s = session(root, ["--workflow", "plan", "--spec", SPEC]);
    for (const body of [
      { where: "spec", name: "notes.html" },
      { where: "spec", name: "../map.html" },
      { where: "spec", name: "diagnosis.html" },
      { where: "machine", name: "map.html" },
      { where: "elsewhere", name: "map.html" },
      { where: "spec" },
    ]) {
      const res = await s.post("/open-overview", body);
      assert.equal(res.status, 404, JSON.stringify(body));
      assert.deepEqual(await res.json(), { error: "no such overview" });
    }
    assert.equal((await s.post("/open-overview", { where: "spec", name: "map.html" }, "https://evil.example")).status, 403);

    // PLAN2CODE_NO_BROWSER is set for the suite: an honest not-opened.
    const held = await s.post("/open-overview", { where: "spec", name: "map.html" });
    assert.equal(held.status, 200);
    const body = await held.json();
    assert.equal(body.ok, false);
    assert.match(body.reason, /NO_BROWSER/);
    assert.equal(body.path, fs.realpathSync.native(path.join(dir, "map.html")));

    // A drawn time already opened in this session: no second open.
    const drawn = "2026-12-07T10:00:00.000Z";
    fs.writeFileSync(path.join(s.dir, "overviews-opened.json"), JSON.stringify({ "spec/plan.html": drawn }));
    const again = await s.post("/open-overview", { where: "spec", name: "plan.html", drawn });
    assert.deepEqual(await again.json(), { ok: true, already: true });

    // A new drawn time is tried, then recorded in the session folder only;
    // under NO_BROWSER it failed, so a reload replays the reason and path.
    const later = "2026-12-07T11:00:00.000Z";
    const fresh = await (await s.post("/open-overview", { where: "spec", name: "plan.html", drawn: later })).json();
    assert.equal(fresh.ok, false);
    const planPath = fs.realpathSync.native(path.join(dir, "plan.html"));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.dir, "overviews-opened.json"), "utf8")), {
      "spec/plan.html": { drawn: later, reason: fresh.reason, path: planPath },
    });
    assert.deepEqual(await (await s.post("/open-overview", { where: "spec", name: "plan.html", drawn: later })).json(), {
      ok: false,
      reason: fresh.reason,
      path: planPath,
      replayed: true,
    });

    // Two tabs posting the same drawing at once: exactly one tries the open;
    // the other answers `already` (still opening) or replays that failure,
    // marked `replayed`, never a second try of its own.
    const both = await Promise.all([1, 2].map(() => s.post("/open-overview", { where: "spec", name: "map.html", drawn: later }).then((r) => r.json())));
    const mapPath = fs.realpathSync.native(path.join(dir, "map.html"));
    const tried = { ok: false, reason: fresh.reason, path: mapPath };
    const tries = both.filter((b) => JSON.stringify(b) === JSON.stringify(tried));
    const others = both.filter((b) => b !== tries[0]);
    assert.equal(tries.length, 1, `one try: ${JSON.stringify(both)}`);
    assert.ok(others[0].already === true || JSON.stringify(others[0]) === JSON.stringify({ ...tried, replayed: true }), JSON.stringify(both));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.dir, "overviews-opened.json"), "utf8"))["spec/map.html"], { drawn: later, reason: fresh.reason, path: mapPath });
    assert.equal(fs.existsSync(path.join(root, SPEC, "overviews", "overviews-opened.json")), false, "nothing written in the project");

    const bad = await fetch(`${s.base}/open-overview`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: s.cookie, origin: s.base, connection: "close" },
      body: "{ not json",
    });
    assert.equal(bad.status, 400);
  } finally {
    if (s) stop(s);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// The opener under NO_BROWSER answers before another request can run, so the
// route test above never sees a claim in flight. These drive the record the
// way two requests can interleave around a slow opener.
test("an overview claim holds while its open runs, and a failure write keeps what others wrote", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-overviews-opened-"));
  const file = path.join(dir, "overviews-opened.json");
  const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
  const t1 = "2026-12-07T10:00:00.000Z";
  const t2 = "2026-12-07T11:00:00.000Z";
  try {
    assert.equal(claimOverviewOpen(file, "spec/map.html", t1), null, "the first request claims it");
    assert.deepEqual(claimOverviewOpen(file, "spec/map.html", t1), { ok: true, already: true }, "a second tab finds the claim");
    // While map.html's opener runs, another picture is claimed.
    assert.equal(claimOverviewOpen(file, "spec/plan.html", t1), null);
    recordOverviewFailure(file, "spec/map.html", t1, { reason: "no", path: "/x/map.html" });
    assert.deepEqual(read(), { "spec/map.html": { drawn: t1, reason: "no", path: "/x/map.html" }, "spec/plan.html": t1 }, "the other claim stays");
    assert.deepEqual(claimOverviewOpen(file, "spec/map.html", t1), { ok: false, reason: "no", path: "/x/map.html", replayed: true });
    // A newer drawing claimed while an older try was still opening: the older
    // failure does not overwrite it.
    assert.equal(claimOverviewOpen(file, "spec/plan.html", t2), null);
    recordOverviewFailure(file, "spec/plan.html", t1, { reason: "late", path: "/x/plan.html" });
    assert.equal(read()["spec/plan.html"], t2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------ the contract */

test("overviewProblems takes the three forms and names each bad field with an example", () => {
  assert.deepEqual(overviewProblems({ state: "drawing", picture: "plan" }), []);
  assert.deepEqual(overviewProblems({ state: "drawing", picture: "build" }), []);
  assert.deepEqual(overviewProblems({ state: "done", picture: "build", file: "build.html", where: "spec", drawn: "2026-12-07T10:00:00.000Z", gaps: 0 }), []);
  assert.deepEqual(overviewProblems({ state: "done", picture: "xray-explain", file: "xray-auth.html", where: "machine", drawn: "2026-12-07T10:00:00.000Z", gaps: 2 }), []);
  assert.deepEqual(overviewProblems({ state: "failed", picture: "diagnose", reason: "The cause is not written yet." }), []);
  const cases = [
    ["x", /overview must be an object/],
    [{ state: "begun", picture: "plan" }, /overview\.state/],
    [{ state: "drawing", picture: "chart" }, /overview\.picture/],
    [{ state: "drawing", picture: "plan", file: "plan.html" }, /overview\.file is not a field of a drawing overview/],
    [{ state: "done", picture: "plan", file: "notes.html", where: "spec", drawn: "2026-12-07T10:00:00.000Z", gaps: 0 }, /overview\.file/],
    [{ state: "done", picture: "plan", file: "plan.html", where: "disk", drawn: "2026-12-07T10:00:00.000Z", gaps: 0 }, /overview\.where/],
    [{ state: "done", picture: "plan", file: "plan.html", where: "spec", drawn: "today", gaps: 0 }, /overview\.drawn/],
    [{ state: "done", picture: "plan", file: "plan.html", where: "spec", drawn: "2026-12-07T10:00:00.000Z", gaps: -1 }, /overview\.gaps/],
    [{ state: "failed", picture: "plan" }, /overview\.reason/],
    [{ state: "failed", picture: "plan", reason: "x".repeat(201) }, /overview\.reason/],
    [{ state: "failed", picture: "plan", reason: "Done. PHASE_COMPLETE" }, /loop completion marker/],
  ];
  for (const [v, re] of cases) {
    const p = overviewProblems(v);
    assert.ok(p.some((m) => re.test(m)), `${JSON.stringify(v)}: ${p.join(" | ")}`);
    assert.ok(p.every((m) => m.includes("Like this:")), "every message carries an example");
  }
});

test("a bad overview patch is exit 3 naming the field; a good one is stored, and null deletes it", () => {
  const { base, root } = project();
  let s;
  try {
    s = session(root, ["--workflow", "plan", "--spec", SPEC]);
    const bad = cli(["post", "--session", s.sid, "--file", payload("overview-bad.json", { overview: { state: "done", picture: "plan", file: "plan.html", where: "disk", drawn: "2026-12-07T10:00:00.000Z", gaps: 0 } })], { expectFail: true });
    assert.equal(bad.status, 3);
    assert.match(bad.stderr, /overview\.where/);
    assert.equal(readState(s.dir).overview, undefined);

    const good = { state: "done", picture: "plan", file: "plan.html", where: "spec", drawn: "2026-12-07T10:00:00.000Z", gaps: 0 };
    assert.equal(cli(["post", "--session", s.sid, "--file", payload("overview-good.json", { overview: good })]).status, 0);
    assert.deepEqual(readState(s.dir).overview, good);

    assert.equal(cli(["post", "--session", s.sid, "--file", payload("overview-null.json", { overview: null })]).status, 0);
    assert.equal(readState(s.dir).overview, undefined);
  } finally {
    if (s) stop(s);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("a hop to another skill drops the overview", () => {
  const state = { sid: "s", project: "/p", workflow: "plan", created: "2026-12-07T10:00:00.000Z", overview: { state: "drawing", picture: "plan" } };
  assert.equal(switchWorkflow(state, { workflow: "implement", title: "x", specDir: SPEC }).overview, undefined);
});

test("a send carrying __overview points at console-overview.md once", async () => {
  const { base, root } = project();
  let s;
  try {
    s = session(root, ["--workflow", "plan", "--spec", SPEC]);
    const send = async () => {
      const res = await s.post("/submit", { actions: [{ i: "__overview", type: "overview", picture: "plan", note: "" }], reply: "Draw the plan" });
      assert.equal(res.status, 200);
      return waitOnce(s.sid, 10, { env: OV_ENV });
    };
    const first = await send();
    assert.equal(first.code, 0);
    assert.deepEqual(first.out.read, [TOPIC]);
    const second = await send();
    assert.equal(second.code, 0);
    assert.equal(second.out.read, undefined, "named once per session");
  } finally {
    if (s) stop(s);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test.after(() => {
  fs.rmSync(OVERVIEWS, { recursive: true, force: true });
});
