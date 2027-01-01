// Web console tests, an HTML page that runs on a board, on the server's side:
// page-frame.mjs (the keys, the rules sent along, the WebRTC script's place, the
// files served and refused, the reports) and its routes, against a real server.
// What a browser makes of it is scripts/test-web-console-page-canvas-pages.mjs.
// Run with: node scripts/node-test.mjs scripts/test-page-frame.mjs

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { cookieFor, ENV, HOME, ROOT } from "./web-console-test-helpers.mjs";

const store = await import("../src/web-console/board-store.mjs");
const frame = await import("../src/web-console/page-frame.mjs");

const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
const SAFARI = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15";
const FILE_RULES = "sandbox; default-src 'none'; style-src 'unsafe-inline'";
const hex = (n) => n.toString(16).padStart(16, "0");

let child;
let port;
let project;
let board;

const FILES = {
  "docs/page.html": "<!doctype html><title>Page</title><p>hi",
  "docs/other.HTM": "<p>other",
  "docs/a.css": "p{}",
  "docs/a.js": "1",
  "docs/m.mjs": "1",
  "docs/pic.svg": "<svg/>",
  "docs/font.woff2": "x",
  "docs/clip.mp4": "0123456789",
  "docs/empty.wav": "",
  "docs/with space #1.js": "2",
  "docs/data.json": "{}",
  "docs/data.csv": "a",
  "docs/data.xml": "<a/>",
  "docs/notes.md": "x",
  "docs/noending": "x",
  ".env": "SECRET=1",
  ".env.js": "secret",
  ".hidden/a.js": "secret",
  ".git/hooks/a.js": "secret",
  ".preview/page.html": "<p>p",
  ".preview/own.js": "own",
  ".preview/.deep/a.js": "secret",
  "docs/.preview/a.js": "secret",
};

before(async () => {
  const dir = fs.mkdtempSync(path.join(HOME, "pages-"));
  project = fs.realpathSync.native(dir);
  for (const [rel, text] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(project, rel)), { recursive: true });
    fs.writeFileSync(path.join(project, rel), text);
  }
  const away = fs.mkdtempSync(path.join(HOME, "away-"));
  fs.writeFileSync(path.join(away, "a.js"), "outside");
  fs.symlinkSync(away, path.join(project, "docs", "out"), "junction");
  fs.symlinkSync(path.join(project, ".hidden"), path.join(project, "docs", "sly"), "junction");
  const session = path.join(project, "session");
  fs.mkdirSync(session);
  fs.writeFileSync(path.join(session, "state.json"), JSON.stringify({ sid: "session", phase: "collecting" }));

  board = store.createBoard(project, { title: "Pages" }).board.meta.id;
  const cards = [[1, "page", "docs/page.html"], [2, "page", ".preview/page.html"], [3, "page", "gone.html"], [4, "doc", "docs/notes.md"]];
  const ops = cards.map(([n, kind, file]) => ({ op: "add", id: hex(n), kind, file }));
  store.saveOps(project, board, { fingerprint: store.readBoard(project, board).fingerprint, ops, by: "page" });

  child = spawn(process.execPath, [path.join(ROOT, "src", "web-console", "server.mjs"), `--session=${session}`, "--token=t", `--project=${project}`], { env: ENV, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  port = await new Promise((resolve, reject) => {
    let text = "";
    child.stdout.on("data", (c) => {
      text += c;
      const line = text.split("\n").find((l) => l.includes('"ready"'));
      if (line) resolve(JSON.parse(line).port);
    });
    child.on("exit", () => reject(new Error("server exited before it was ready")));
  });
});
after(() => child?.kill());

// A raw request, so that nothing in the path is folded away first.
function ask(at, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: at, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(body);
  });
}
const cookie = () => cookieFor(`http://127.0.0.1:${port}`, "t");
async function act(at, body, headers = {}) {
  const res = await ask(at, { method: body ? "POST" : "GET", headers: { cookie: cookie(), "user-agent": CHROME, "content-type": "application/json", ...headers }, body: body && JSON.stringify(body) });
  return { status: res.status, body: JSON.parse(res.text) };
}
// Starts a card and answers the path of its key's folder, "/page/<key>/".
async function start(n = 1) {
  const { status, body } = await act("/board/run", { id: board, card: hex(n) });
  assert.equal(status, 200, JSON.stringify(body));
  return /^http:\/\/127\.0\.0\.1:\d+(\/page\/[a-f0-9]{32}\/)/.exec(body.src)[1];
}

test("a page is served with its own address in its rules, and nothing of the console's", async () => {
  const at = await start();
  const res = await ask(`${at}docs/page.html`);
  const own = `http://127.0.0.1:${port}${at}`;
  assert.equal(res.status, 200);
  assert.equal(
    res.headers["content-security-policy"],
    `sandbox allow-scripts; default-src 'none'; script-src ${own} 'unsafe-inline'; style-src ${own} 'unsafe-inline'; img-src ${own} data:; font-src ${own} data:; media-src ${own} data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; report-uri ${own}~blocked`
  );
  assert.equal(res.headers["content-type"], "text/html; charset=utf-8");
  assert.equal(res.headers["set-cookie"], undefined);
  const local = await ask(`${at}docs/other.HTM`, { headers: { host: `localhost:${port}` } });
  assert.ok(local.headers["content-security-policy"].includes(`script-src http://localhost:${port}${at} 'unsafe-inline'`), "by the host asked, on any page it leads to");
});

test("every answer under /page/ carries the same guards, the other files and a refusal with no script", async () => {
  const at = await start();
  for (const file of ["docs/page.html", "docs/a.js", "docs/pic.svg", "docs/data.json"]) {
    const { headers } = await ask(at + file);
    assert.equal(headers["access-control-allow-origin"], "null", file);
    assert.equal(headers["connection-allowlist"], "(response-origin)", file);
    assert.equal(headers["referrer-policy"], "no-referrer", file);
    assert.equal(headers["x-content-type-options"], "nosniff", file);
    assert.equal(headers["x-dns-prefetch-control"], "off", file);
    assert.equal(headers["cache-control"], "no-store", file);
    if (!file.endsWith("html")) assert.equal(headers["content-security-policy"], FILE_RULES, file);
  }
});

test("served by ending; data files, dot folders, .git and what lies outside are not there", async () => {
  const at = await start();
  const types = { "docs/a.css": "text/css", "docs/a.js": "text/javascript", "docs/m.mjs": "text/javascript", "docs/pic.svg": "image/svg+xml", "docs/font.woff2": "font/woff2", "docs/clip.mp4": "video/mp4", "docs/with%20space%20%231.js?v=2": "text/javascript" };
  for (const [file, type] of Object.entries(types)) {
    const res = await ask(at + file);
    assert.deepEqual([res.status, res.headers["content-type"].split(";")[0]], [200, type], file);
  }
  const refused = [
    "docs/data.json", "docs/data.csv", "docs/data.xml", "docs/notes.md", "docs/noending", "docs/gone.js", "docs", "docs/", "", "~blocked",
    ".env", ".env.js", ".hidden/a.js", ".preview/own.js", "docs/.preview/a.js", ".git/hooks/a.js", ".GIT/hooks/a.js",
    "docs/out/a.js", "docs/sly/a.js", "../a.js", "docs/../docs/a.js", "docs/%2e%2e/docs/a.js", "docs%5ca.js", "docs/a.js%00", "%zz.js", "/docs/a.js", "C:/a.js",
  ];
  for (const file of refused) assert.equal((await ask(at + file)).status, 404, file);
  for (const method of ["HEAD", "POST", "PUT", "OPTIONS"]) assert.equal((await ask(`${at}docs/a.js`, { method })).status, 404, method);
});

test("sound and video go out in ranges, with the same guards; nothing else does", async () => {
  const at = await start();
  const part = async (range, file = "docs/clip.mp4") => {
    const res = await ask(at + file, { headers: range ? { range } : {} });
    assert.equal(res.headers["content-security-policy"], file.endsWith("html") ? res.headers["content-security-policy"] : FILE_RULES);
    assert.equal(res.headers["connection-allowlist"], "(response-origin)");
    return [res.status, res.text, res.headers["content-range"]];
  };
  assert.deepEqual(await part(), [200, "0123456789", undefined]);
  assert.deepEqual(await part("bytes=0-"), [206, "0123456789", "bytes 0-9/10"]);
  assert.deepEqual(await part("bytes=3-5"), [206, "345", "bytes 3-5/10"]);
  assert.deepEqual(await part("bytes=8-99"), [206, "89", "bytes 8-9/10"]);
  assert.deepEqual(await part("bytes=-3"), [206, "789", "bytes 7-9/10"]);
  assert.deepEqual(await part("bytes=-99"), [206, "0123456789", "bytes 0-9/10"]);
  for (const range of ["bytes=10-", "bytes=-0"]) assert.deepEqual(await part(range), [416, "", "bytes */10"], range);
  for (const range of ["bytes=5-3", "bytes=-", "bytes=0-1,3-4", "lines=1-2"]) assert.equal((await part(range))[0], 200, range);
  assert.deepEqual(await part(null, "docs/empty.wav"), [200, "", undefined]);
  assert.equal((await part("bytes=0-", "docs/empty.wav"))[0], 416);
  for (const file of ["docs/a.js", "docs/page.html"]) assert.equal((await part("bytes=0-1", file))[0], 200, file);
});

test("a large video is read as the browser takes it, never whole into memory", async () => {
  const SIZE = 96 * 1024 * 1024;
  const big = path.join(project, "docs", "big.mp4");
  fs.closeSync(fs.openSync(big, "w"));
  fs.truncateSync(big, SIZE);
  const key = frame.startPage(project, board, hex(1), "docs/page.html");
  const head = (res, code, type, extra = {}) => res.writeHead(code, { "content-type": type, ...extra });
  const send = (res, code, body, type, extra) => {
    head(res, code, type, extra);
    res.end(body);
  };
  const server = http.createServer(frame.pageRoute({ send, sendStream: head, readRaw() {} }));
  await new Promise((go) => server.listen(0, "127.0.0.1", go));
  const open = (range) => new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port: server.address().port, path: `/page/${key}/docs/big.mp4`, agent: false, headers: range ? { range } : {} }, resolve).on("error", reject);
  });
  try {
    for (const range of [undefined, "bytes=0-"]) {
      const was = process.memoryUsage().arrayBuffers;
      const res = await open(range); // and takes none of it yet
      await new Promise((go) => setTimeout(go, 200));
      const grew = process.memoryUsage().arrayBuffers - was;
      assert.ok(grew < SIZE / 4, `${range}: ${grew} bytes held`);
      let got = 0;
      for await (const chunk of res) got += chunk.length;
      assert.equal(got, SIZE);
    }
    // A browser that goes away lets go of the file.
    (await open("bytes=0-")).destroy();
    await new Promise((go) => setTimeout(go, 200));
    fs.rmSync(big);
    assert.equal(fs.existsSync(big), false);
  } finally {
    frame.stopPage(board, hex(1));
    server.closeAllConnections();
    await new Promise((go) => server.close(go));
  }
});

test("a page in a dot folder has that folder's files, and no other hidden one", async () => {
  const at = await start(2);
  assert.equal((await ask(`${at}.preview/page.html`)).status, 200);
  assert.equal((await ask(`${at}.preview/own.js`)).text, "own");
  assert.equal((await ask(`${at}docs/a.js`)).status, 200);
  for (const file of [".preview/.deep/a.js", ".hidden/a.js", "docs/.preview/a.js", ".env.js"]) assert.equal((await ask(at + file)).status, 404, file);
});

test("the key alone decides: no cookie is needed with it, and none helps without it", async () => {
  const at = await start();
  const bare = await ask(`${at}docs/page.html`, { headers: {} });
  assert.equal(bare.status, 200, "a key and no cookie");
  const signed = { headers: { cookie: cookie() } };
  for (const key of ["0".repeat(32), "", "x", at.slice(6, -2)]) assert.equal((await ask(`/page/${key}/docs/page.html`, signed)).status, 404, key);
  assert.equal((await ask(`${at}../../state`, signed)).status, 404, "matched before the dots are folded away");
  assert.equal((await ask(`/x/..${at}docs/page.html`, signed)).status, 404);
  assert.equal((await ask("/state")).status, 403, "and a key opens nothing else");
});

test("a key ends with Stop, with the board, and when the card is run again", async () => {
  const works = async (at) => (await ask(`${at}docs/page.html`)).status === 200;
  const first = await start();
  const again = await start();
  assert.deepEqual([await works(first), await works(again)], [false, true]);
  const other = await start(2);
  assert.equal((await act("/board/stop", { id: board, card: hex(1) })).status, 200);
  assert.deepEqual([await works(again), await works(other)], [false, true], "that card only");
  const third = await start();
  await act("/board/stop", { id: board });
  assert.deepEqual([await works(third), await works(other)], [false, false], "every card of the board");
});

test("POST /board/run: only a card that is an HTML page and is there, in an engine that may, from this console", async () => {
  const run = (body, headers) => act("/board/run", { id: board, ...body }, headers);
  assert.deepEqual(await run({ card: hex(3) }), { status: 404, body: { ok: false, refused: "missing" } });
  assert.deepEqual(await run({ card: hex(9) }), { status: 404, body: { ok: false, refused: "missing" } });
  assert.equal((await run({ card: hex(4) })).status, 400, "a doc");
  assert.equal((await run({})).status, 400);
  assert.equal((await run({ id: "nope", card: hex(1) })).status, 400);
  assert.deepEqual(await run({ card: hex(1) }, { "user-agent": SAFARI }), { status: 409, body: { ok: false, refused: "engine" } });
  for (const route of ["run", "stop", "open-page"]) assert.equal((await act(`/board/${route}`, { id: board, card: hex(1) }, { origin: "null" })).status, 403, route);
  for (const route of ["run", "stop", "open-page"]) assert.equal((await ask(`/board/${route}`, { method: "POST", body: "{}" })).status, 403, `${route} without signing in`);
  assert.equal((await ask(`/board/blocked?id=${board}&card=${hex(1)}`)).status, 403);
  const files = (ua) => act(`/board/files?id=${board}`, null, { "user-agent": ua });
  assert.deepEqual([(await files(CHROME)).body.canRun, (await files(SAFARI)).body.canRun], [true, false]);
  const opened = await act("/board/open-page", { id: board, card: hex(1) });
  assert.deepEqual([opened.status, opened.body.ok, opened.body.path], [200, false, path.join(project, "docs", "page.html")], "no browser opens in a test, and the page says where the file is");
  assert.equal((await act("/board/open-page", { id: board, card: hex(4) })).status, 400);
});

test("reports of what was blocked: both formats, web addresses only, 20 at most, 200 characters each", async () => {
  const at = await start();
  const report = (body, type = "application/csp-report") => ask(`${at}~blocked`, { method: "POST", headers: { "content-type": type, origin: "null" }, body: typeof body === "string" ? body : JSON.stringify(body) });
  const old = (uri) => report({ "csp-report": { "blocked-uri": uri } });
  const list = async () => (await act(`/board/blocked?id=${board}&card=${hex(1)}`)).body.blocked;
  assert.deepEqual(await list(), []);
  for (const uri of ["inline", "eval", "data", "blob:x", "wss://a.test/", "file:///c:/x", `http://127.0.0.1:${port}/page/x/data.json`]) assert.equal((await old(uri)).status, 204, uri);
  for (const body of ["not json", "null", "[]", "[null]", { "csp-report": null }]) assert.equal((await report(body)).status, 204);
  assert.equal((await report({ "csp-report": { "blocked-uri": "https://big.test/" }, pad: "x".repeat(17 * 1024) })).status, 204);
  assert.equal((await report({ "csp-report": { "blocked-uri": "https://typed.test/" } }, "text/plain")).status, 204);
  assert.deepEqual(await list(), []);
  await old("https://a.test/x.js");
  await old("https://a.test/x.js");
  await report([{ type: "csp-violation", body: { blockedURL: "https://b.test/y.css" } }], "application/reports+json");
  await old(`https://c.test/${"x".repeat(500)}`);
  const now = await list();
  assert.deepEqual(now.slice(0, 2), ["https://a.test/x.js", "https://b.test/y.css"]);
  assert.equal(now[2].length, 200);
  for (let i = 0; i < 30; i++) await old(`https://n${i}.test/`);
  assert.equal((await list()).length, 20);
  assert.equal((await ask(`/page/${"0".repeat(32)}/~blocked`, { method: "POST", body: "{}" })).status, 404);
  await start();
  assert.deepEqual(await list(), [], "a page run again starts with none");
});

test("the WebRTC script stands before anything of the page's own", () => {
  const html = (text) => frame.guardedHtml(Buffer.isBuffer(text) ? text : Buffer.from(text));
  const script = html("");
  assert.match(script, /^<script>[^<]*RTCPeerConnection[^<]*webkitRTCPeerConnection[^<]*configurable:false[^<]*<\/script>$/);
  const own = "<script>first()</script>";
  const DOC = "<!doctype html>";
  assert.equal(html(`${DOC}${own}`), `${DOC}${script}${own}`);
  assert.equal(html(` \r\n\t<!DOCTYPE HTML PUBLIC "a>b">${own}`), ` \r\n\t<!DOCTYPE HTML PUBLIC "a>${script}b">${own}`, "a browser ends a doctype at its first >");
  assert.equal(html(own), script + own, "no doctype: the page keeps its old layout rules");
  for (const start of ["<!-->", "<!-- x -->", "\u00a0", "x"]) assert.equal(html(`${start}${own}${DOC}`), `${DOC}${script}${start}${own}${DOC}`, JSON.stringify(start));
  assert.equal(html(`<!doctype html ${""}`), `${DOC}${script}<!doctype html `, "a doctype that never ends");
  assert.equal(html(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(DOC + own)])), `${DOC}${script}${own}`, "a byte order mark is dropped");
  const wide = Buffer.from(`\ufeff${DOC}é${own}`, "utf16le");
  assert.equal(html(wide), `${DOC}${script}é${own}`, "UTF-16, little end first");
  assert.equal(html(Buffer.from(wide).swap16()), `${DOC}${script}é${own}`, "and big end first");
});

test("canRunPages: every Chromium that has the whole lock, and no other engine", () => {
  const webkit = "AppleWebKit/605.1.15 (KHTML, like Gecko)";
  const yes = {
    chrome: CHROME,
    edge: `${CHROME} Edg/159.0.0.0`,
    "the app on Windows": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0",
    headless: CHROME.replace("Chrome/", "HeadlessChrome/"),
    "the first with the header": CHROME.replace("158", "152"),
  };
  const no = {
    firefox: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:146.0) Gecko/20100101 Firefox/146.0",
    nothing: undefined,
    safari: SAFARI,
    "the app on Mac": `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${webkit}`,
    "the app on Linux": `Mozilla/5.0 (X11; Linux x86_64) ${webkit} Version/26.0 Safari/605.1.15`,
    "chrome on an iPhone": `Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) ${webkit} CriOS/158.0.0.0 Mobile/15E148 Safari/604.1`,
    "a chromium from before the header": CHROME.replace("158", "151"),
  };
  for (const [name, ua] of Object.entries(yes)) assert.equal(frame.canRunPages(ua), true, name);
  for (const [name, ua] of Object.entries(no)) assert.equal(frame.canRunPages(ua), false, name);
});

test("20 pages run at once, and running one of them again is not one more", () => {
  for (let i = 0; i < 20; i++) frame.startPage(project, "b", `c${i}`, "a.html");
  assert.throws(() => frame.startPage(project, "b", "more", "a.html"), (e) => e.reason === "full");
  assert.ok(frame.pageFor(frame.startPage(project, "b", "c3", "a.html")));
  frame.stopBoard("b");
});

test("every page ends 30 seconds after the last console page went away, and not when one came back", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const key = frame.startPage(project, "b", "c", "a.html");
  frame.consolePages(0);
  t.mock.timers.tick(29_000);
  frame.consolePages(1);
  t.mock.timers.tick(60_000);
  assert.ok(frame.pageFor(key), "a reload");
  frame.consolePages(0);
  t.mock.timers.tick(29_999);
  assert.ok(frame.pageFor(key));
  t.mock.timers.tick(1);
  assert.equal(frame.pageFor(key), null);
});
