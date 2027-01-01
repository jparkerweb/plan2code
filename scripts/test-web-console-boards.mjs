// Web console tests, the canvas boards over HTTP: the routes in
// board-routes.mjs, and the board event board-watch.mjs sends to every open
// page, with two servers on one project folder.
// Run with: node --test scripts/test-web-console-boards.mjs
//
// Shared setup (a per-process console home, the CLI runner, fixtures) lives in
// web-console-test-helpers.mjs; every board here lands in its throwaway BOARDS_DIR.

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { BASE, ENV, JPEG, cli, consoleSession, payload, sleep, stopSession, tempFolder, until } from "./web-console-test-helpers.mjs";

const store = await import("../src/web-console/board-store.mjs");
const { watchBoards } = await import("../src/web-console/board-watch.mjs");

const NO_BOARD = "0123456789abcdef";
const NO_FINGERPRINT = "0".repeat(64);

let folder; // the project both servers run in
let root; // the same folder, as the servers name it
let a;
let b;
before(async () => {
  folder = tempFolder();
  const open = (name) => consoleSession(["--file", payload(`${name}.json`, BASE)], { cwd: folder });
  a = open("boards-a");
  b = open("boards-b");
  assert.notEqual(a.base, b.base, "two servers");
  root = (await a.get("/boards")).project;
  assert.equal((await b.get("/boards")).project, root);
});
after(() => fs.rmSync(folder, { recursive: true, force: true }));

// One request on a raw socket, so nothing is folded or added on the way.
function raw(s, method, pathname, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: new URL(s.base).port, path: pathname, method, headers: { cookie: s.cookie, connection: "close", ...headers } },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          let json = null;
          try {
            json = JSON.parse(buf.toString("utf8"));
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, buf, json });
        });
      }
    );
    req.on("error", reject);
    req.end(body);
  });
}
const get = (s, pathname) => raw(s, "GET", pathname);
const post = (s, pathname, body, headers = {}) => raw(s, "POST", pathname, { body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });
const sendPicture = (s, id, buf, type = "image/jpeg") => raw(s, "POST", `/board/picture?id=${id}`, { body: buf, headers: { "content-type": type, "content-length": buf.length } });

async function newBoard(title, more = {}) {
  const made = await post(a, "/board/new", { title, ...more });
  assert.equal(made.status, 200, JSON.stringify(made.json));
  return { id: made.json.board.id, fingerprint: made.json.fingerprint };
}
const add = (text) => ({ op: "add", kind: "text", text, as: text });
const fileOf = (id) => store.readBoard(root, id).file;
const agentSet = (id, ops, say = "Did it") => store.saveOps(root, id, { fingerprint: store.readBoard(root, id).fingerprint, ops, by: "agent", say });
const refusal = (res, status, reason) => {
  assert.equal(res.status, status, JSON.stringify(res.json));
  assert.deepEqual(res.json, { ok: false, refused: reason });
};

// The board frames a page would get, from the moment this resolves.
function listen(s) {
  return new Promise((resolve, reject) => {
    const frames = [];
    const req = http.request({ host: "127.0.0.1", port: new URL(s.base).port, path: "/events", headers: { cookie: s.cookie } }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buf += chunk;
        const parts = buf.split("\n\n");
        buf = parts.pop();
        for (const part of parts) if (/^event: board$/m.test(part)) frames.push(JSON.parse(part.match(/^data: (.*)$/m)[1]));
      });
      resolve({ of: (id) => frames.filter((f) => f.id === id), close: () => req.destroy() });
    });
    req.on("error", (err) => (err.code === "ECONNRESET" ? undefined : reject(err)));
    req.end();
  });
}

// Holds a board as the agent until `done` is called.
function hold(id) {
  let done;
  const held = store.withBoardLock(root, id, "agent", () => new Promise((resolve) => (done = resolve)));
  return async () => {
    done();
    await held;
  };
}
function ageLock(id, ms) {
  const file = path.join(store.localDir(root), `${id}.lock.json`);
  const lock = JSON.parse(fs.readFileSync(file, "utf8"));
  const at = new Date(Date.now() - ms).toISOString();
  fs.writeFileSync(file, JSON.stringify({ ...lock, since: at, seen: ms > store.LOCK_QUIET_MS ? at : lock.seen }));
}

test("a board is made, listed, read, changed, renamed and deleted", async () => {
  const made = await post(a, "/board/new", { title: "First ideas", feature: "canvas" });
  assert.equal(made.status, 200);
  const { board, fingerprint, lock, sets } = made.json;
  assert.deepEqual({ ...board, id: null }, { id: null, title: "First ideas", feature: "canvas", starter: null, readOnly: false, nodes: [], edges: [], refused: [] });
  assert.deepEqual([lock, sets], [null, []]);
  const { id } = board;
  const { ok, ...again } = (await get(a, `/board?id=${id}`)).json;
  assert.ok(ok);
  assert.deepEqual({ ok, ...again }, made.json, "reading it answers the same shape");

  const saved = await post(a, "/board/ops", { id, fingerprint, ops: [add("One"), add("Two"), { op: "connect", from: "One", to: "Two" }] });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.deepEqual(Object.keys(saved.json).sort(), ["fingerprint", "names", "ok"]);
  const read = (await get(b, `/board?id=${id}`)).json;
  assert.equal(read.fingerprint, saved.json.fingerprint, "the other server reads it from disk");
  assert.deepEqual(read.board.nodes.map((n) => n.id), [saved.json.names.One, saved.json.names.Two]);
  assert.equal(read.board.edges.length, 1);

  const renamed = await post(a, "/board/ops", { id, fingerprint: read.fingerprint, ops: [{ op: "board", title: "Second ideas" }] });
  assert.equal(renamed.status, 200);
  const entry = (await get(a, "/boards")).json.boards.find((x) => x.id === id);
  assert.deepEqual([entry.title, entry.feature, path.basename(entry.file)], ["Second ideas", "canvas", "second-ideas.canvas"]);

  assert.deepEqual((await post(a, "/board/delete", { id })).json, { ok: true });
  refusal(await get(a, `/board?id=${id}`), 404, "missing");
  refusal(await post(a, "/board/delete", { id }), 404, "missing");
  assert.deepEqual(fs.readdirSync(folder), [], "nothing was written into the project");
});

test("a request with no token, or a change from another origin, is refused", async () => {
  const { id, fingerprint } = await newBoard("Guarded");
  assert.equal((await raw({ ...a, cookie: "" }, "GET", "/boards")).status, 403);
  assert.equal((await post({ ...a, cookie: "" }, "/board/new", { title: "No" })).status, 403);
  const headers = { origin: "http://evil.example" };
  for (const [route, body] of [
    ["/board/new", { title: "No" }],
    ["/board/delete", { id }],
    ["/board/keep", { id, fingerprint }],
    ["/board/unkeep", { id, fingerprint }],
    ["/board/save-copy", { id, board: { title: "No", nodes: [], edges: [] } }],
    ["/board/ops", { id, fingerprint, ops: [add("No")] }],
    [`/board/picture?id=${id}`, {}],
    ["/board/undo", { id, set: NO_BOARD, fingerprint }],
    ["/board/put-back", { id, set: NO_BOARD, fingerprint }],
    ["/board/take-back", { id }],
    ["/board/ui", { last: id }],
    ["/board/move-group", { from: "guarded", to: "" }],
    ["/board/send-tab", { tab: "0123456789ab", board: id }],
  ]) {
    const res = await post(a, route, body, headers);
    assert.deepEqual([res.status, res.json], [403, { error: "bad origin" }], route);
  }
  assert.equal(store.readBoard(root, id).fingerprint, fingerprint);
  assert.equal(store.listBoards(root).some((x) => x.title === "No"), false);
});

test("a board says which starter built it, and only the agent's batch may set that", async () => {
  const { id, fingerprint } = await newBoard("Started");
  for (const starter of ["key-docs", ""]) {
    const res = await post(a, "/board/ops", { id, fingerprint, ops: [add("No"), { op: "board", starter }] });
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.match(res.json.problems[0].message, /starter/);
  }
  assert.equal((await get(a, `/board?id=${id}`)).json.fingerprint, fingerprint, "nothing changed");
  agentSet(id, [{ op: "board", starter: "key-docs" }, add("Doc")]);
  assert.equal((await get(a, `/board?id=${id}`)).json.board.starter, "key-docs");
});

test("a save against an older copy is refused and changes nothing", async () => {
  const { id, fingerprint } = await newBoard("Stale");
  assert.equal((await post(a, "/board/ops", { id, fingerprint, ops: [add("Kept")] })).status, 200);
  const before = fs.readFileSync(fileOf(id));
  refusal(await post(a, "/board/ops", { id, fingerprint, ops: [add("Late")] }), 409, "stale");
  for (const missing of [undefined, null, "", 5, "abc"]) {
    const res = await post(a, "/board/ops", { id, fingerprint: missing, ops: [add("Late")] });
    assert.equal(res.status, 400);
    assert.equal(res.json.problems.length, 1);
  }
  const now = store.readBoard(root, id).fingerprint;
  assert.equal((await post(a, "/board/ops", { id, fingerprint: now, ops: Array.from({ length: 501 }, () => add("x")) })).status, 400);
  for (const ops of [undefined, "add", [{ op: "nothing" }]]) assert.equal((await post(a, "/board/ops", { id, fingerprint: now, ops })).status, 400);
  assert.equal((await raw(a, "POST", "/board/ops", { body: "{", headers: { "content-type": "application/json" } })).status, 400);
  assert.equal((await post(a, "/board/ops", [])).status, 400);
  assert.deepEqual(fs.readFileSync(fileOf(id)), before);
});

test("a board saved by a newer Plan2Code reads as read-only and is not changed", async () => {
  const { id } = await newBoard("Newer");
  const file = fileOf(id);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"version":1', '"version":2'));
  const { board, fingerprint } = (await get(a, `/board?id=${id}`)).json;
  assert.equal(board.readOnly, true);
  refusal(await post(a, "/board/ops", { id, fingerprint, ops: [add("No")] }), 409, "newer");
});

test("the short answer: same only while the fingerprint and the lock are", async () => {
  const { id, fingerprint } = await newBoard("Same");
  const check = async (have, lock) => (await get(a, `/board?id=${id}&have=${have}&lock=${encodeURIComponent(lock)}`)).json;
  assert.deepEqual(await check(fingerprint, ""), { ok: true, same: true });
  assert.ok((await check(NO_FINGERPRINT, "")).board);
  const letGo = hold(id);
  try {
    const { lock } = await check(fingerprint, "");
    assert.equal(lock.by, "agent");
    assert.deepEqual(await check(fingerprint, lock.since), { ok: true, same: true });
  } finally {
    await letGo();
  }
});

test("two servers: a lock shows in both, and both refuse a save while it holds", async () => {
  const { id, fingerprint } = await newBoard("Held");
  const pages = await Promise.all([listen(a), listen(b)]);
  const letGo = hold(id);
  try {
    for (const s of [a, b]) {
      const { lock } = (await get(s, `/board?id=${id}`)).json;
      assert.deepEqual([lock.by, lock.stale, lock.takeBack], ["agent", false, false]);
      assert.equal((await get(s, "/boards")).json.boards.find((x) => x.id === id).locked, "agent");
      refusal(await post(s, "/board/ops", { id, fingerprint, ops: [add("No")] }), 409, "locked");
      refusal(await post(s, "/board/delete", { id }), 409, "locked");
    }
    for (const page of pages) assert.ok(await until(() => page.of(id).some((f) => f.lock?.by === "agent"), 2000), "the lock reached the page");
  } finally {
    await letGo();
  }
  for (const page of pages) {
    assert.ok(await until(() => page.of(id).at(-1)?.lock === null, 2000), "and so did its end");
    page.close();
  }
  assert.equal((await post(b, "/board/ops", { id, fingerprint, ops: [add("Yes")] })).status, 200);
});

test("a change through one server reaches the other's page once, and so do a rename, a hand edit and a delete", async () => {
  const { id, fingerprint } = await newBoard("Told");
  await sleep(700); // the new board's own event
  const page = await listen(b);
  try {
    const once = async (what, wanted) => {
      const from = page.of(id).length;
      const expected = await what();
      assert.ok(await until(() => page.of(id).length > from, 2000), `${wanted} reached the page`);
      await sleep(700);
      const got = page.of(id).slice(from);
      assert.deepEqual(got, [{ id, fingerprint: expected, lock: null, gone: expected === null }], wanted);
    };
    let now = fingerprint;
    const save = async (ops) => {
      const res = await post(a, "/board/ops", { id, fingerprint: now, ops });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      return (now = res.json.fingerprint);
    };
    await once(() => save([add("One")]), "a save");
    await once(() => save([{ op: "board", title: "Told again" }]), "a rename");
    await once(() => (now = agentSet(id, [add("Two")]).fingerprint), "the agent's set");
    await once(() => {
      const file = fileOf(id);
      const text = fs.readFileSync(file, "utf8").replaceAll('"One"', '"Uno"');
      fs.writeFileSync(file, text);
      return (now = store.fingerprint(text));
    }, "a hand edit");
    await post(a, "/board/ui", { last: id });
    await sleep(700);
    assert.equal(page.of(id).length, 4, "what the page remembers is no board event");
    await once(async () => {
      assert.equal((await post(a, "/board/delete", { id })).status, 200);
      return null;
    }, "a delete");
  } finally {
    page.close();
  }
});

test("the watcher starts, hears changes and stops even when its first look at the folder fails", async () => {
  const project = path.join(folder, "first-look");
  const made = store.createBoard(project, { title: "Busy" });
  const id = made.board.meta.id;
  const told = [];
  const real = fs.readdirSync;
  let failed = 0;
  fs.readdirSync = () => {
    failed++;
    throw Object.assign(new Error("busy"), { code: "EBUSY" });
  };
  let stop;
  try {
    stop = watchBoards(project, (change) => told.push(change));
  } finally {
    fs.readdirSync = real;
  }
  try {
    assert.ok(failed > 0, "the first look did fail");
    store.saveOps(project, id, { fingerprint: store.readBoard(project, id).fingerprint, ops: [add("One")], by: "page" });
    await sleep(900);
    assert.equal(told.at(-1)?.id, id, "a change is told");
  } finally {
    stop();
  }
});

test("the watcher: nothing at the start, a half-written file is not gone, and stop() ends it", async () => {
  const project = path.join(folder, "never-made");
  const made = store.createBoard(project, { title: "Watched" });
  const id = made.board.meta.id;
  const told = [];
  const stop = watchBoards(project, (change) => told.push(change));
  try {
    await sleep(700);
    assert.deepEqual(told, [], "what was there already is not news");
    const text = fs.readFileSync(made.file, "utf8");
    fs.writeFileSync(made.file, text.slice(0, 20));
    await sleep(700);
    fs.writeFileSync(made.file, text.slice(0, 30));
    await sleep(700);
    assert.deepEqual(told, [], "nor at a second broken save");
    const { board } = store.createBoard(project, { title: "Another" });
    assert.ok(await until(() => told.length === 1, 2000));
    assert.equal(told[0].id, board.meta.id);
    const edited = text.replace("Watched", "Watched 2");
    fs.writeFileSync(made.file, edited);
    assert.ok(await until(() => told.length === 2, 2000));
    assert.deepEqual(told[1], { id, fingerprint: store.fingerprint(edited), lock: null, gone: false });
    fs.writeFileSync(made.file, text.slice(0, 20));
    await sleep(700);
    fs.rmSync(made.file);
    assert.ok(await until(() => told.length === 3, 2000), "a broken file that is deleted is gone");
    assert.deepEqual(told[2], { id, fingerprint: null, lock: null, gone: true });
    // Overwritten with a copy of a board that has a shorter name.
    const longer = store.createBoard(project, { title: "Another with a longer name" });
    assert.ok(await until(() => told.length === 4, 2000));
    fs.copyFileSync(store.readBoard(project, board.meta.id).file, longer.file);
    assert.ok(await until(() => told.length === 5, 2000), "a board overwritten by another's copy is gone");
    assert.deepEqual(told[4], { id: longer.board.meta.id, fingerprint: null, lock: null, gone: true });
  } finally {
    stop();
  }
  store.createBoard(project, { title: "After" });
  await sleep(700);
  assert.equal(told.length, 5);
  assert.equal(fs.existsSync(project), false);
});

test("a session resumed from another worktree is told of that folder's boards, not the old one's", async () => {
  const repo = path.join(tempFolder(), "main");
  const linked = path.join(path.dirname(repo), "linked");
  const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { env: ENV, stdio: "pipe" });
  fs.mkdirSync(repo);
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "start");
  git("worktree", "add", "-q", linked);
  const s = consoleSession(["--file", payload("boards-moved.json", BASE)], { cwd: repo });
  const old = (await s.get("/boards")).project;
  cli(["open", "--resume", s.sid, "--no-open"], { cwd: linked });
  assert.ok(await until(async () => (await s.get("/boards")).project !== old), "the session moved");
  const now = (await s.get("/boards")).project;
  await sleep(1500); // the server looks once a second
  const page = await listen(s);
  try {
    const here = store.createBoard(now, { title: "Here" }).board.meta.id;
    const there = store.createBoard(old, { title: "There" }).board.meta.id;
    assert.ok(await until(() => page.of(here).length === 1, 2000));
    await sleep(700);
    assert.equal(page.of(there).length, 0);
  } finally {
    page.close();
    stopSession(s.sid, { cwd: linked });
  }
});

test("a lock gone quiet is let go by the next save; Take the board back waits 20 seconds", async () => {
  const { id, fingerprint } = await newBoard("Stuck");
  const quiet = hold(id);
  ageLock(id, store.LOCK_QUIET_MS + 1000);
  assert.equal((await get(a, `/board?id=${id}`)).json.lock, null, "a lock that holds nobody off is not shown");
  const saved = await post(a, "/board/ops", { id, fingerprint, ops: [add("After")] });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  await quiet();

  const letGo = hold(id);
  refusal(await post(a, "/board/take-back", { id }), 409, "tooSoon");
  assert.equal((await get(a, `/board?id=${id}`)).json.lock.by, "agent");
  ageLock(id, store.TAKE_BACK_AFTER_MS + 1000);
  assert.equal((await get(a, `/board?id=${id}`)).json.lock.takeBack, true);
  assert.deepEqual((await post(a, "/board/take-back", { id })).json, { ok: true, lock: null });
  assert.equal((await get(b, `/board?id=${id}`)).json.lock, null);
  await letGo();
});

test("a bad id answers 400 on every route that takes one, and a bad picture name 404", async () => {
  const { id, fingerprint } = await newBoard("Ids");
  for (const bad of ["../x", "0123456789abcde", "0123456789ABCDEF", ""]) {
    const q = encodeURIComponent(bad);
    const set = NO_BOARD;
    const answers = [
      await get(a, `/board?id=${q}`),
      await sendPicture(a, q, JPEG),
      await post(a, "/board/delete", { id: bad }),
      await get(a, `/board/keep?id=${q}`),
      await post(a, "/board/keep", { id: bad, fingerprint }),
      await post(a, "/board/keep", { id, fingerprint: bad }),
      await post(a, "/board/unkeep", { id: bad, fingerprint }),
      await post(a, "/board/save-copy", { id: bad, board: { title: "No", nodes: [], edges: [] } }),
      await post(a, "/board/save-copy", { id, board: bad }),
      await post(a, "/board/ops", { id: bad, fingerprint, ops: [] }),
      await post(a, "/board/undo", { id: bad, set, fingerprint }),
      await post(a, "/board/undo", { id, set: bad, fingerprint }),
      await post(a, "/board/put-back", { id: bad, set, fingerprint }),
      await post(a, "/board/put-back", { id, set: bad, fingerprint }),
      await post(a, "/board/take-back", { id: bad }),
      await post(a, "/board/ui", { last: bad }),
      await post(a, "/board/ui", { open: [id, bad] }),
      await post(a, "/board/ui", { seen: { [bad]: "2026-12-28T00:00:00.000Z" } }),
    ];
    assert.deepEqual(answers.map((r) => r.status), answers.map(() => 400), JSON.stringify(bad));
    for (const { json } of answers) assert.ok(json.ok === false && json.problems[0].message);
  }
  assert.equal((await get(a, "/board")).status, 400);
  refusal(await get(a, `/board?id=${NO_BOARD}`), 404, "missing");
  refusal(await post(a, "/board/undo", { id, set: NO_BOARD, fingerprint }), 404, "missing");

  const { file } = (await sendPicture(a, id, JPEG)).json;
  const name = path.basename(file);
  for (const at of [`${id}/x/${name}`, `${id}/../${id}/${name}`, `../pictures/${id}/${name}`, `${id}/..`, `${id}/%2e%2e%2f${name}`, `${NO_BOARD}/${name}`, `${id}/${NO_BOARD}.jpg`, `${id}/${name}.png`]) {
    assert.equal((await get(a, `/board/pictures/${at}`)).status, 404, at);
  }
});

test("pictures: served back byte for byte, JPEG only, 4 MB at most, 200 to a board", async () => {
  const { id } = await newBoard("Pictures");
  const sent = await sendPicture(a, id, JPEG);
  assert.equal(sent.status, 200, JSON.stringify(sent.json));
  assert.match(sent.json.file, new RegExp(`^${id}\\.pictures/[a-f0-9]{16}\\.jpg$`));
  const served = await get(b, `/board/pictures/${sent.json.file.replace(".pictures", "")}`);
  assert.deepEqual([served.status, served.headers["content-type"], served.headers["x-content-type-options"]], [200, "image/jpeg", "nosniff"]);
  assert.match(served.headers["cache-control"], /^private, max-age=\d{6,}/);
  assert.deepEqual(served.buf, JPEG);

  const png = Buffer.from("\x89PNG\r\n\x1a\n0000", "latin1");
  refusal(await sendPicture(a, id, png), 409, "notJpeg");
  refusal(await sendPicture(a, id, png, "image/png"), 409, "notJpeg");
  refusal(await sendPicture(a, id, Buffer.concat([JPEG, Buffer.alloc(store.PICTURE_MAX_BYTES)])), 409, "tooBig");
  refusal(await sendPicture(a, NO_BOARD, JPEG), 404, "missing");

  const dir = path.dirname(store.picturePath(root, id, path.basename(sent.json.file)));
  for (let n = 1; n < store.PICTURES_MAX; n++) fs.writeFileSync(path.join(dir, `${n.toString(16).padStart(16, "0")}.jpg`), JPEG);
  refusal(await sendPicture(a, id, JPEG), 409, "full");
});

test("the agent's sets: listed, undone, put back, and grayed once a card changed", async () => {
  const { id, fingerprint } = await newBoard("Record");
  const first = agentSet(id, [add("One"), add("Two")], "Two ideas");
  const listed = (await get(a, "/boards")).json.sets.find((s) => s.id === first.set);
  assert.ok(Date.parse(listed.at));
  assert.deepEqual({ ...listed, at: 0 }, {
    board: id,
    boardTitle: "Record",
    id: first.set,
    at: 0,
    say: "Two ideas",
    summary: "Added 2 cards",
    state: "done",
    cards: ["One", "Two"].map((title) => ({ id: first.names[title], title, change: "added" })),
    canPutBack: false,
  });

  refusal(await post(a, "/board/undo", { id, set: first.set, fingerprint }), 409, "stale");
  assert.equal((await post(a, "/board/undo", { id, set: first.set })).status, 400, "the fingerprint is required");
  // The person changes one card, so Undo keeps that one.
  const edited = await post(a, "/board/ops", { id, fingerprint: first.fingerprint, ops: [{ op: "edit", id: first.names.Two, text: "Mine" }] });
  const undone = await post(a, "/board/undo", { id, set: first.set, fingerprint: edited.json.fingerprint });
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  assert.deepEqual(undone.json.kept, [{ id: first.names.Two, title: "Mine" }]);
  const read = (await get(a, `/board?id=${id}`)).json;
  assert.deepEqual([read.fingerprint, read.sets[0].state, read.sets[0].canPutBack], [undone.json.fingerprint, "undone", false]);
  refusal(await post(a, "/board/put-back", { id, set: first.set, fingerprint: read.fingerprint }), 409, "stale");

  const second = agentSet(id, [add("Three")]);
  const off = await post(a, "/board/undo", { id, set: second.set, fingerprint: second.fingerprint });
  assert.deepEqual(off.json.kept, []);
  const canPutBack = async () => [
    (await get(a, `/board?id=${id}`)).json.sets.find((s) => s.id === second.set).canPutBack,
    (await get(a, "/boards")).json.sets.find((s) => s.id === second.set).canPutBack,
  ];
  assert.deepEqual(await canPutBack(), [true, true]);
  const back = await post(a, "/board/put-back", { id, set: second.set, fingerprint: off.json.fingerprint });
  assert.deepEqual([back.status, back.json.kept], [200, []]);
  assert.equal(back.json.fingerprint, second.fingerprint);
  assert.deepEqual(await canPutBack(), [false, false]);
});

test("the list holds the newest 20 sets across boards", async () => {
  const one = await newBoard("Many one");
  const two = await newBoard("Many two");
  const made = [];
  for (let n = 0; n < 11; n++) for (const { id } of [one, two]) made.unshift(agentSet(id, [add(`Card ${n}`)]).set);
  const { sets } = (await get(a, "/boards")).json;
  assert.equal(sets.length, 20);
  assert.deepEqual(new Set(sets.slice(0, 18).map((s) => s.id)), new Set(made.slice(0, 18)));
});

test("a feature with no spec folder still lists, and deleting a spec folder changes no board", async () => {
  const spec = path.join(folder, "specs", "short-lived");
  fs.mkdirSync(spec, { recursive: true });
  const gone = await newBoard("Never had one", { feature: "no-such-feature" });
  const kept = await newBoard("Had one", { feature: "short-lived" });
  const text = fs.readFileSync(fileOf(kept.id));
  fs.rmSync(path.join(folder, "specs"), { recursive: true });
  const { boards } = (await get(a, "/boards")).json;
  assert.equal(boards.find((x) => x.id === gone.id).feature, "no-such-feature");
  assert.equal(boards.find((x) => x.id === kept.id).feature, "short-lived");
  assert.deepEqual(fs.readFileSync(fileOf(kept.id)), text);
});

test("searching finds a board by its title or by one text card that holds every word", async () => {
  const one = await newBoard("Zebra crossing");
  const two = await newBoard("Search two");
  const { names } = agentSet(two.id, [add("The Quokka sleeps\nall day"), add("A quokka"), { op: "add", kind: "region", label: "Quokka sleeps" }]);
  const search = async (q) => (await get(a, `/boards?q=${encodeURIComponent(q)}`)).json;
  const byCard = await search("  SLEEPS quokka ");
  assert.deepEqual(byCard.boards.map((x) => x.id), [two.id]);
  assert.deepEqual(byCard.matches, [{ board: two.id, card: names["The Quokka sleeps\nall day"], title: "The Quokka sleeps" }]);
  const byTitle = await search("zebra CROSS");
  assert.deepEqual([byTitle.boards.map((x) => x.id), byTitle.matches], [[one.id], []]);
  assert.deepEqual((await search("zebra quokka")).boards, [], "every word in one place");
  const all = await search("  ");
  assert.equal(all.boards.length, store.listBoards(root).length);

  agentSet(two.id, Array.from({ length: 60 }, (_, n) => add(`Wombat ${n}`)));
  assert.equal((await search("wombat")).matches.length, 50);
});

test("what the page remembers: merged, capped, and without the boards that are gone", async () => {
  const ids = [];
  for (let n = 0; n < 14; n++) ids.push((await newBoard(`Tab ${n}`)).id);
  const save = async (patch) => {
    const res = await post(a, "/board/ui", patch);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return res.json.ui;
  };
  const at = "2026-12-28T10:00:00.000Z";
  let ui = await save({ last: ids[13], open: ids, recent: ids, askOpen: true });
  assert.deepEqual(ui.open, ids.slice(2), "the tab opened last stays");
  assert.deepEqual(ui.recent, ids.slice(0, 8));
  await save({ views: { [ids[2]]: { x: 1, y: 2, z: 0.5 } }, seen: { [ids[2]]: at } });
  ui = await save({ views: { [ids[3]]: { x: 0, y: 0, z: 1 } } });
  assert.deepEqual(Object.keys(ui.views).sort(), [ids[2], ids[3]].sort(), "one board's place never drops another's");
  assert.deepEqual([ui.last, ui.askOpen, ui.seen], [ids[13], true, { [ids[2]]: at }]);

  await post(a, "/board/delete", { id: ids[13] });
  await post(a, "/board/delete", { id: ids[2] });
  ui = (await get(b, "/boards")).json.ui;
  assert.equal(ui.last, null);
  assert.deepEqual(ui.open, ids.slice(3, 13));
  assert.deepEqual([Object.keys(ui.views), ui.seen], [[ids[3]], {}]);

  // A save while a board is half-written keeps what is remembered of it.
  const file = fileOf(ids[3]);
  const text = fs.readFileSync(file);
  fs.writeFileSync(file, "{ half");
  assert.deepEqual((await save({ last: ids[3] })).open, ids.slice(4, 13));
  fs.writeFileSync(file, text);
  ui = { ...ui, last: ids[3] };
  assert.deepEqual((await get(a, "/boards")).json.ui, ui, "and of what this save says of it");

  const view = { x: 0, y: 0, z: 1 };
  for (const bad of [{ other: 1 }, { last: 5 }, { open: ids[3] }, { askOpen: "yes" }, { seen: { [ids[3]]: "soon" } }, { views: { [ids[3]]: { ...view, z: 0 } } }, { views: { [ids[3]]: { x: 0, y: 0 } } }]) {
    assert.equal((await post(a, "/board/ui", bad)).status, 400, JSON.stringify(bad));
  }
  assert.deepEqual((await get(a, "/boards")).json.ui, ui);
  fs.writeFileSync(path.join(store.localDir(root), "ui.json"), "{ half");
  assert.deepEqual((await get(a, "/boards")).json.ui, { last: null, open: [], recent: [], seen: {}, views: {}, askOpen: null });
});

/* ------------------------------------------- boards kept with the repository */

const keptDir = () => path.join(folder, ".plan2code", "boards");
const heldDir = (id) => path.join(store.localDir(root), `${id}.held`);
const entryOf = async (s, id) => (await get(s, "/boards")).json.boards.find((x) => x.id === id);

test("a board is kept, moved back and deleted through the routes, and the list says where it is", async () => {
  const { id } = await newBoard("Kept one");
  const { file } = (await sendPicture(a, id, JPEG)).json;
  const { fingerprint } = agentSet(id, [{ op: "add", kind: "image", file }]);
  assert.deepEqual((await get(a, `/board/keep?id=${id}`)).json, { ok: true, pictures: 1, bytes: JPEG.length, ignored: false, noGit: true });
  refusal(await post(a, "/board/keep", { id, fingerprint: NO_FINGERPRINT }), 409, "stale");
  refusal(await post(a, "/board/unkeep", { id, fingerprint }), 409, "notKept");
  refusal(await get(a, `/board/keep?id=${NO_BOARD}`), 404, "missing");
  assert.equal((await get(a, `/board?id=${id}`)).json.kept, false);
  assert.equal("onlyHere" in (await entryOf(a, id)), false, "nothing is asked of git about a private board");

  const page = await listen(b);
  try {
    const kept = await post(a, "/board/keep", { id, fingerprint });
    assert.equal(kept.status, 200, JSON.stringify(kept.json));
    assert.deepEqual([kept.json.kept, kept.json.fingerprint, kept.json.file], [true, fingerprint, path.join(root, ".plan2code", "boards", "kept-one.canvas")]);
    assert.deepEqual(kept.json, (await get(b, `/board?id=${id}`)).json, "as reading it answers");
    assert.ok(await until(() => page.of(id).length > 0, 4000), "the other window hears of the move");
  } finally {
    page.close();
  }
  refusal(await post(a, "/board/keep", { id, fingerprint }), 409, "kept");
  assert.deepEqual((await get(a, `/board/keep?id=${id}`)).json, { ok: true, everCommitted: false });
  const { kept, onlyHere, uncommitted } = await entryOf(a, id);
  assert.deepEqual([kept, onlyHere, uncommitted], [true, true, false], "no git here");
  assert.deepEqual((await get(a, `/board/pictures/${file.replace(".pictures", "")}`)).buf, JPEG);

  assert.deepEqual(fs.readdirSync(heldDir(id)), [path.basename(file)], "reading it kept a safety copy");
  const more = (await sendPicture(a, id, JPEG)).json.file;
  assert.equal(fs.readdirSync(heldDir(id)).length, 2);
  await post(a, "/board/ui", { last: id });
  assert.ok(fs.existsSync(heldDir(id)), "only a list of open tabs says one was closed");
  await post(a, "/board/ui", { open: [id] });
  assert.ok(fs.existsSync(path.join(heldDir(id), path.basename(more))));

  const back = await post(a, "/board/unkeep", { id, fingerprint });
  assert.deepEqual([back.status, back.json.kept], [200, false], JSON.stringify(back.json));
  assert.equal(fs.existsSync(heldDir(id)), false);
  assert.deepEqual(fs.readdirSync(keptDir()), []);

  assert.equal((await post(a, "/board/keep", { id, fingerprint })).status, 200);
  assert.deepEqual((await post(a, "/board/delete", { id })).json, { ok: true });
  assert.deepEqual(fs.readdirSync(keptDir()), []);
  refusal(await get(a, `/board?id=${id}`), 404, "missing");
});

test("a kept board whose file goes away: its tab can still save a private copy, whatever tabs another window has", async () => {
  const { id } = await newBoard("Going away");
  const { file } = (await sendPicture(a, id, JPEG)).json;
  const { fingerprint } = agentSet(id, [add("One"), { op: "add", kind: "image", file }]);
  const { board } = (await post(a, "/board/keep", { id, fingerprint })).json;
  assert.equal(fs.readdirSync(heldDir(id)).length, 1, "Keep makes the safety copy itself");
  await post(b, "/board/ui", { open: [] }); // another window, without this tab
  assert.equal(fs.readdirSync(heldDir(id)).length, 1, "a tab that is not on show would not make it again");
  fs.rmSync(heldDir(id), { recursive: true });
  assert.deepEqual((await get(a, `/board?id=${id}&have=${fingerprint}&lock=`)).json, { ok: true, same: true });
  assert.equal(fs.readdirSync(heldDir(id)).length, 1, "and the page's own check makes it again");
  fs.rmSync(keptDir(), { recursive: true });
  await post(a, "/board/ui", { open: [id] });
  await post(b, "/board/ui", { open: [] });
  assert.equal(fs.readdirSync(heldDir(id)).length, 1);

  const { title, feature, nodes, edges } = board;
  const saved = await post(b, "/board/save-copy", { id, board: { title, feature, nodes, edges } });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.deepEqual([saved.json.kept, saved.json.board.title, saved.json.picturesMissing], [false, "Going away", 0]);
  const image = saved.json.board.nodes.find((n) => n.type === "file").file;
  assert.ok(image.startsWith(`${saved.json.board.id}.pictures/`));
  assert.deepEqual((await get(a, `/board/pictures/${image.replace(".pictures", "")}`)).buf, JPEG);
  assert.equal((await post(a, "/board/save-copy", { id, board: { title } })).status, 400);
});

test("a move that fails answers with its reason, and a cut-short one is finished when the boards are read", async () => {
  const { id, fingerprint } = await newBoard("Reasons");
  // A folder where the note is written makes the first step fail.
  const note = path.join(store.localDir(root), `${id}.move.json`);
  fs.mkdirSync(path.join(note, "in-the-way"), { recursive: true });
  const failed = await post(a, "/board/keep", { id, fingerprint });
  assert.equal(failed.status, 500);
  assert.match(failed.json.error, /^[A-Z].*\.$/);
  assert.notEqual(failed.json.error, "the board could not be read or saved");
  assert.equal(store.readBoard(root, id).kept, false);
  fs.rmSync(note, { recursive: true, force: true });

  fs.mkdirSync(keptDir(), { recursive: true });
  fs.copyFileSync(fileOf(id), path.join(keptDir(), "reasons.canvas"));
  assert.equal((await get(a, `/board?id=${id}`)).json.kept, true);
  assert.equal(fs.existsSync(path.join(store.boardsDir(root), "reasons.canvas")), false, "one board again");
});

test("a server that a loop's agent opened, so unattended by its environment, still finishes a cut-short move", async () => {
  const own = tempFolder();
  let s;
  try {
    s = consoleSession(["--file", payload("boards-loop.json", BASE)], { cwd: own, env: { PLAN2CODE_UNATTENDED: "1" } });
    const { project } = await s.get("/boards");
    const made = store.createBoard(project, { title: "Both" });
    const kept = path.join(project, ".plan2code", "boards", "both.canvas");
    fs.mkdirSync(path.dirname(kept), { recursive: true });
    fs.copyFileSync(made.file, kept);
    assert.deepEqual((await s.get("/boards")).boards.map((x) => x.kept), [true]);
    assert.equal(fs.existsSync(made.file), false, "one board again");
  } finally {
    if (s) cli(["stop", "--session", s.sid, "--force"], { cwd: own });
    fs.rmSync(own, { recursive: true, force: true });
  }
});

test("words typed in a card land by what it said, whatever the fingerprint, and never over somebody else's", async () => {
  const { id } = await newBoard("Typed");
  const made = await post(a, "/board/ops", { id, fingerprint: store.readBoard(root, id).fingerprint, ops: [add("One")] });
  const card = made.json.names.One;
  const typed = (text, known, more = {}) => post(a, "/board/typed", { id, card, field: "text", text, known, ...more });
  const now = () => store.readBoard(root, id).board.nodes[0].text;
  assert.equal((await typed("One two", ["One"])).status, 200);
  assert.equal((await typed("One two", ["One"])).status, 200, "there already");
  refusal(await typed("Mine", ["One"]), 409, "changed");
  refusal(await typed("Mine", ["One two"], { card: "gone" }), 409, "changed");
  refusal(await typed("Mine", ["One two"], { id: NO_BOARD }), 404, "missing");
  const letGo = hold(id);
  refusal(await typed("Mine", ["One two"]), 409, "locked");
  await letGo();
  for (const more of [{ field: "file" }, { text: 1 }, { known: "One two" }, { card: null }, { id: "../x" }]) assert.equal((await typed("Mine", ["One two"], more)).status, 400);
  assert.equal(now(), "One two");
  const other = await raw(a, "POST", "/board/typed", { body: JSON.stringify({ id, card, field: "text", text: "Mine", known: ["One two"] }), headers: { "content-type": "application/json", origin: "http://evil.example" } });
  assert.equal(other.status, 403);
});

test("the watcher follows the project's boards folder: before it is there, after it went away and when it is back", async () => {
  const project = path.join(tempFolder(), "watched");
  fs.mkdirSync(project);
  const { board, file } = store.createBoard(project, { title: "Pulled" });
  const id = board.meta.id;
  const text = fs.readFileSync(file, "utf8");
  store.deleteBoard(project, id);
  const own = store.createBoard(project, { title: "Pulled" }).board.meta.id; // the same file name in the other folder
  const dir = path.join(project, ".plan2code", "boards");
  const pull = (content) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "pulled.canvas"), content);
  };
  const told = [];
  const stop = watchBoards(project, (change) => told.push(change));
  const next = async (what, wanted) => {
    const from = told.length;
    what();
    assert.ok(await until(() => told.length > from, 5000), "told");
    await sleep(700);
    assert.deepEqual(told.slice(from), [{ id, fingerprint: wanted && store.fingerprint(wanted), lock: null, gone: !wanted }]);
  };
  try {
    await sleep(700);
    assert.equal(fs.existsSync(path.join(project, ".plan2code")), false, "the project's folder is never made");
    await next(() => pull(text), text);
    const edited = text.replace("Pulled", "Pulled 2");
    await next(() => pull(edited), edited);
    await next(() => fs.rmSync(path.join(project, ".plan2code"), { recursive: true }), null);
    await next(() => pull(text), text);
    await next(() => pull(edited), edited);
    assert.equal(store.readBoard(project, own).title, "Pulled");
  } finally {
    stop();
  }
});

/* ----------------------------------------------- finished and moved features */

const featureFile = (name, rel) => {
  const file = path.join(folder, name, rel, "overview.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "# Overview\n");
};

test("GET /boards names the finished features and the ones with no folder, and writes no board", async () => {
  featureFile("specs", "running");
  featureFile("specs", "both");
  featureFile("specs--completed", "both");
  featureFile("specs--completed", "done");
  const made = {};
  for (const feature of ["running", "both", "done", "lost"]) made[feature] = (await newBoard(`In ${feature}`, { feature })).id;
  const before = Object.values(made).map((id) => fs.readFileSync(fileOf(id), "utf8"));
  const res = (await get(a, "/boards")).json;
  assert.ok(res.finished.includes("done") && res.noFolder.includes("lost"));
  for (const name of ["running", "both"]) assert.ok(!res.finished.includes(name) && !res.noFolder.includes(name), `${name} is running`);
  assert.ok(!res.finished.includes("lost") && !res.noFolder.includes("done"));
  assert.deepEqual(Object.values(made).map((id) => fs.readFileSync(fileOf(id), "utf8")), before);
});

test("move-group moves every board of a feature, and names the one the agent holds", async () => {
  const ids = [];
  for (const title of ["One", "Two", "Held"]) ids.push((await newBoard(title, { feature: "to-move" })).id);
  const newer = (await newBoard("Newer", { feature: "to-move" })).id;
  fs.writeFileSync(fileOf(newer), fs.readFileSync(fileOf(newer), "utf8").replace('"version":1', '"version":9'));
  const featureOf = (id) => store.readBoard(root, id).board.meta.feature ?? "";
  let res;
  await store.withBoardLock(root, ids[2], "agent", () => {
    res = raw(a, "POST", "/board/move-group", { body: JSON.stringify({ from: "to-move", to: "" }), headers: { "content-type": "application/json" } });
    return res;
  });
  res = (await res).json;
  assert.equal(res.moved, 2, JSON.stringify(res));
  assert.deepEqual(res.left.map((b) => [b.title, b.refused]).sort(), [["Held", "locked"], ["Newer", "newer"]]);
  assert.deepEqual(ids.map(featureOf), ["", "", "to-move"]);
  assert.deepEqual((await post(b, "/board/move-group", { from: "to-move", to: "elsewhere" })).json.moved, 1);
  assert.equal(featureOf(ids[2]), "elsewhere");
  for (const bad of [{ from: "", to: "x" }, { from: "elsewhere" }, { from: "elsewhere", to: "a/b" }]) assert.equal((await post(a, "/board/move-group", bad)).status, 400, JSON.stringify(bad));
  assert.equal(featureOf(ids[2]), "elsewhere");
});

test("a board file that cannot be read still says which id it had", async () => {
  const { id } = await newBoard("Torn");
  fs.appendFileSync(fileOf(id), "<<<<<<< theirs\n");
  const entry = (await get(a, "/boards")).json.boards.find((x) => x.lostId === id);
  assert.deepEqual([entry.id, entry.broken], [null, true]);
});
