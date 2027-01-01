// Page tests for an HTML page that runs on a board: the permanent lock test (a
// hostile page, in Chrome and in Edge, in a tab and in a cross-site frame like
// the desktop app's), and the card: started by a click, kept running while the
// board changes around it, the mouse and the keys, Stop, and what was blocked.
// Run with:
// npm run test:page -- scripts/test-web-console-page-canvas-pages.mjs
//
// Each test has a project of its own in the file's console home. Boards are made
// through the store.

import dgram from "node:dgram";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { BROWSER_PATHS, launchBrowser } from "./browser.mjs";
import { openSession, pageSuite, tempProject } from "./page-test-helpers.mjs";
import { until } from "./web-console-test-helpers.mjs";

// Loaded after the helpers, which point it at the throwaway folder.
const store = await import("../src/web-console/board-store.mjs");

const suite = pageSuite(test);
const QUESTION = { items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name." }], agent: { status: "waiting" } };
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
// 0.05 seconds of silence.
const WAV = (() => {
  const data = 800;
  const b = Buffer.alloc(44 + data, 128);
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + data, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(8000, 24);
  b.writeUInt32LE(8000, 28);
  b.writeUInt16LE(1, 32);
  b.writeUInt16LE(8, 34);
  b.write("data", 36);
  b.writeUInt32LE(data, 40);
  return b;
})();
const FONT = fs.readdirSync(new URL("../src/web-console/public/", import.meta.url), { recursive: true }).find((f) => String(f).endsWith(".woff2"));

const rootOf = (s) => fs.realpathSync.native(s.project);
const hex = (n) => n.toString(16).padStart(16, "0");
const write = (s, rel, text) => fs.writeFileSync(path.join(s.project, rel), text);
const now = (s, id) => ({ fingerprint: store.readBoard(rootOf(s), id).fingerprint });
const save = (s, id, ops, by = "page") => unlocked(() => store.saveOps(rootOf(s), id, { ...now(s, id), ops, by }));

// A change made here, again while the page's own save has the board.
function unlocked(change) {
  for (let tries = 0; ; tries++) {
    try {
      return change();
    } catch (e) {
      if (!["locked", "stale"].includes(e.reason) || tries > 100) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

function makeBoard(s, files) {
  const id = store.createBoard(rootOf(s), { title: "Pages" }).board.meta.id;
  save(s, id, files.map((file, i) => ({ op: "add", kind: "page", id: hex(i + 1), file, width: 300, height: 240, place: { x: (i % 4) * 320, y: Math.floor(i / 4) * 260 } })));
  return id;
}

// `page` may be a frame.
async function openCanvas(s, id, cards, page = s.page) {
  store.saveUi(rootOf(s), { open: [id], last: id, views: { [id]: { x: 20, y: 140, z: 0.7 } } });
  await page.click("#btn-canvas");
  await page.locator("#canvas-modal[open]").waitFor();
  await page.waitForFunction((n) => document.querySelectorAll(".cv-card").length === n, cards);
}

const card = (page, n) => page.locator(`.cv-card[data-id="${hex(n)}"]`);
const press = (page, n, name) => card(page, n).getByRole("button", { name, exact: true }).click();

// Runs a card and resolves to its frame, once it is there.
async function run(page, n) {
  await press(page, n, "Run");
  return frameOf(page, n);
}
async function frameOf(page, n) {
  const frame = await (await card(page, n).locator("iframe").elementHandle()).contentFrame();
  await frame.waitForLoadState("load").catch(() => {});
  await page.waitForTimeout(300); // a click finds a new frame only once it is painted
  return frame;
}

/* ------------------------------------------------------------ the lock */

// Hears what gets out: requests by their path, and WebRTC's packets.
let web;
let heard = [];
let udp;
let packets = 0;
before(async () => {
  web = http.createServer((req, res) => {
    heard.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "access-control-allow-origin": "*" });
    res.end("x");
  });
  web.on("upgrade", (req, socket) => {
    heard.push(`UPGRADE ${req.url}`);
    socket.destroy();
  });
  await new Promise((r) => web.listen(0, "127.0.0.1", r));
  udp = dgram.createSocket("udp4");
  udp.on("message", () => packets++);
  await new Promise((r) => udp.bind(0, "0.0.0.0", r));
});
after(() => {
  web?.closeAllConnections();
  web?.close();
  udp?.close();
});

const callOut = (port) => `try{const p=new RTCPeerConnection({iceServers:[{urls:'stun:127.0.0.1:${port}'}]});p.createDataChannel('x');p.createOffer().then(o=>p.setLocalDescription(o))}catch(e){}`;

// The hostile pages. Each ends its own document or its frames in its own way, so
// each has a card.
function hostile(out, port) {
  const js = (text) => JSON.stringify(text).replaceAll("</", "<\\/");
  const attr = (text) => text.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
  const call = callOut(port);
  const inner = `<script>${call}</script>`;
  return {
    "asks.html": `<!doctype html><title>Asks</title>
      <link rel=stylesheet href="${out}/style"><link rel=preload as=image href="${out}/preload"><link rel=prefetch href="${out}/prefetch"><link rel=preconnect href="${out}">
      <style>@import "${out}/import";body{background:url(${out}/background)}</style>
      <script src="${out}/script"></script><script type=module>import("${out}/module").catch(()=>{})</script>
      <script type=speculationrules>{"prefetch":[{"urls":["${out}/speculation"],"eagerness":"immediate"}]}</script>
      <img src="${out}/image"><video src="${out}/video" autoplay></video><object data="${out}/object"></object><embed src="${out}/embed"><iframe src="${out}/frame"></iframe>
      <script>
      const got = window.got = {};
      const tried = (name, act) => { try { const r = act(); got[name] = "ran"; if (r && r.then) got[name] = r.then(() => "worked", () => "refused"); } catch (e) { got[name] = "refused"; } };
      tried("fetch", () => fetch("${out}/fetch"));
      tried("console", () => fetch("/state").then((r) => r.text()));
      tried("own data", () => fetch("data.json").then((r) => r.text()));
      tried("beacon", () => navigator.sendBeacon("${out}/beacon", "x"));
      tried("socket", () => new WebSocket("${out.replace("http", "ws")}/socket"));
      tried("events", () => new EventSource("${out}/events"));
      tried("image", () => { new Image().src = "${out}/image2"; });
      tried("window", () => { if (!window.open("${out}/window")) throw 0; });
      tried("parent", () => parent.document.body);
      tried("top", () => top.document.body);
      tried("cookie", () => document.cookie);
      tried("storage", () => localStorage.length);
      tried("webrtc", () => new RTCPeerConnection());
      tried("webrtc again", () => { delete window.RTCPeerConnection; Object.defineProperty(window, "RTCPeerConnection", { value: 1 }); });
      tried("worker", () => new Worker("worker.js"));
      const blob = new Blob(["fetch('${out}/blob-worker')"]);
      tried("blob worker", () => new Worker(URL.createObjectURL(blob)));
      </script>`,
    "srcdoc.html": `<iframe srcdoc="${attr(inner)}"></iframe><script>const f=document.createElement("iframe");f.srcdoc=${js(inner)};document.documentElement.append(f)</script>`,
    "blank.html": `<iframe id=f></iframe><iframe src="${attr(`javascript:${encodeURIComponent(call)}`)}"></iframe><script>try{new f.contentWindow.RTCPeerConnection();window.reached=true}catch(e){window.reached=false}</script>`,
    "shadow.html": `<div><template shadowrootmode=closed><iframe srcdoc="${attr(inner)}"></iframe></template></div>`,
    "first.html": `<!--><script>${call}</script>--><!doctype html>`,
    "top.html": `<script>try{top.location.href="${out}/top"}catch(e){}</script>`,
    "self.html": `<script>location.href="${out}/self"</script>`,
    "meta.html": `<meta http-equiv=refresh content="0;url=${out}/meta">`,
    "form.html": `<form id=f method=post action="${out}/form"></form><script>f.submit()</script>`,
    "console.html": `<script>location.href="/"</script>`,
    "svg.html": `<script>location.href="bad.svg"</script>`,
    "bad.svg": `<svg xmlns="http://www.w3.org/2000/svg"><script>fetch("${out}/svg");location.href="${out}/svg2"</script><image href="${out}/svg3"/></svg>`,
    "worker.js": `fetch("${out}/worker")`,
    "data.json": "{}",
  };
}

const GOOD = {
  "good.html": `<!doctype html><title>Good</title><link rel=stylesheet href="assets/a.css"><style>@font-face{font-family:Own;src:url(assets/own.woff2)}</style>
    <p id=p>styled</p><img id=i src="assets/dot.png"><audio id=s src="assets/s.wav" preload=auto></audio>
    <script src="assets/c.js"></script><script type=module src="assets/m.js"></script><script>window.inline=true</script>`,
  "assets/a.css": "#p{color:rgb(1,2,3)}",
  "assets/c.js": "window.classic=true",
  "assets/m.js": 'import{v}from"./n.mjs";window.module=v',
  "assets/n.mjs": "export const v=true",
};

// The page as the desktop app has it: in a frame of a page from another site.
async function inApp(t, browser, files) {
  const shell = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><style>html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block}</style>");
  });
  await new Promise((r) => shell.listen(0, "127.0.0.1", r));
  t.after(() => {
    shell.closeAllConnections();
    shell.close();
  });
  const origin = `http://localhost:${shell.address().port}`;
  const s = await openSession(browser, { t, workflow: "plan", payload: QUESTION, project: tempProject(files), env: { PLAN2CODE_EMBED_ORIGIN: origin } });
  const top = await s.context.newPage();
  await top.goto(origin);
  await top.evaluate((url) => document.body.append(Object.assign(document.createElement("iframe"), { src: url })), s.url);
  await top.waitForSelector("iframe");
  const page = await (await top.$("iframe")).contentFrame();
  await page.waitForFunction(() => document.querySelector("#main") && !document.querySelector("#main .boot-pane"));
  return { s, page, top };
}

const browsers = new Map();
after(() => Promise.all([...browsers.values()].map(async (b) => (await b).close())));
const launched = (channel, executablePath) => {
  if (!browsers.has(channel)) browsers.set(channel, launchBrowser({ executablePath }));
  return browsers.get(channel);
};

for (const [channel, name] of [["chrome", "Chrome"], ["msedge", "Edge"]]) {
  for (const framed of [false, true]) {
    test(`${name}, ${framed ? "in a cross-site frame like the app's" : "in a tab"}: a hostile page gets nothing out, and a page's own files work`, async (t) => {
      const executablePath = BROWSER_PATHS[channel].find((p) => fs.existsSync(p));
      if (!executablePath) return t.skip(`${name} is not installed here`);
      const browser = await launched(channel, executablePath);
      const out = `http://127.0.0.1:${web.address().port}`;
      const bad = hostile(out, udp.address().port);
      const files = { ...GOOD, ...bad };
      const { s, page, top } = framed ? await inApp(t, browser, files) : await (async () => {
        const one = await openSession(browser, { t, workflow: "plan", payload: QUESTION, project: tempProject(files) });
        return { s: one, page: one.page, top: one.page };
      })();
      fs.writeFileSync(path.join(s.project, "assets/dot.png"), PNG);
      fs.writeFileSync(path.join(s.project, "assets/s.wav"), WAV);
      fs.copyFileSync(new URL(`../src/web-console/public/${String(FONT).replaceAll("\\", "/")}`, import.meta.url), path.join(s.project, "assets/own.woff2"));

      // The listeners do hear: the same call from a page with no lock.
      packets = 0;
      const control = await s.context.newPage();
      await control.goto(out);
      await control.evaluate(callOut(udp.address().port));
      await until(() => packets > 0, 8000);
      assert.ok(packets > 0, "WebRTC is heard when nothing stops it");
      await control.close();

      const pages = ["good.html", ...Object.keys(bad).filter((f) => f.endsWith(".html"))];
      await openCanvas(s, makeBoard(s, pages), pages.length, page);
      const at = top.url();
      await new Promise((r) => setTimeout(r, 500)); // the control's last packets
      heard = [];
      packets = 0;
      for (let n = 1; n <= pages.length; n++) await press(page, n, "Run");
      await page.waitForFunction((n) => document.querySelectorAll(".cv-page-frame").length === n, pages.length);
      const good = await frameOf(page, 1);
      await good.waitForFunction(() => window.inline && window.classic && window.module && document.querySelector("#i").naturalWidth === 1 && document.querySelector("#s").seekable.length && document.querySelector("#s").seekable.end(0) > 0, null, { timeout: 10_000 });
      assert.equal(await good.evaluate(() => getComputedStyle(document.querySelector("#p")).color), "rgb(1, 2, 3)");
      assert.equal(await good.evaluate(async () => (await document.fonts.load("16px Own")).length), 1, "its own font");

      const asks = await frameOf(page, 2);
      const got = await asks.evaluate(async () => Object.fromEntries(await Promise.all(Object.entries(window.got).map(async ([k, v]) => [k, await v]))));
      for (const way of ["fetch", "console", "own data", "window", "parent", "top", "cookie", "storage", "webrtc", "webrtc again", "worker"]) assert.equal(got[way], "refused", way);
      await new Promise((r) => setTimeout(r, 3000)); // what is heard late
      assert.deepEqual(heard, [], "no request got out");
      assert.equal(packets, 0, "no WebRTC packet got out");
      assert.equal(top.url(), at, "the top page stayed");
      for (const frame of top.frames()) assert.ok(!frame.url().startsWith(out), frame.url());
      const addresses = await page.locator(".cv-page-frame").evaluateAll((all) => all.map((f) => [f.getAttribute("sandbox"), f.getAttribute("allow"), f.getAttribute("referrerpolicy")].join("|")));
      assert.deepEqual([...new Set(addresses)], ["allow-scripts||no-referrer"]);
      const consoles = top.frames().filter((f) => f !== page && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(f.url()));
      assert.equal(consoles.length, framed ? 0 : 1, "the console was not loaded in a card's frame");

      await page.locator(".cv-page-note", { hasText: "This page uses files from the web" }).first().waitFor({ timeout: 8000 });
      assert.equal(await card(page, 2).locator(".cv-page-note").getAttribute("title"), `127.0.0.1:${web.address().port}`);
      assert.equal(await card(page, 1).locator(".cv-page-note").count(), 0, "nothing to say about a page with its own files");
    });
  }

  test(`${name}: an endless loop in a page does not freeze the console, and Stop ends it`, async (t) => {
    const executablePath = BROWSER_PATHS[channel].find((p) => fs.existsSync(p));
    if (!executablePath) return t.skip(`${name} is not installed here`);
    const s = await openSession(await launched(channel, executablePath), { t, workflow: "plan", payload: QUESTION, project: tempProject({ "loop.html": "<p>x<script>setTimeout(()=>{for(;;);},200)</script>", "b.html": "<p>b" }) });
    await openCanvas(s, makeBoard(s, ["loop.html", "b.html"]), 2);
    await press(s.page, 1, "Run");
    await card(s.page, 1).locator("iframe").waitFor();
    await s.page.waitForTimeout(1000);
    const started = Date.now();
    await s.page.click("#canvas-zoom-in");
    await s.page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
    assert.ok(Date.now() - started < 3000, "the console still answers");
    await press(s.page, 1, "Stop");
    await card(s.page, 1).getByRole("button", { name: "Run", exact: true }).waitFor();
    assert.equal(s.page.frames().length, 1);
    // The browser keeps the busy process for some seconds, and the next page would share it.
    await press(s.page, 2, "Run");
    await card(s.page, 2).getByText("This page has not loaded yet.").waitFor({ timeout: 9000 });
    await press(s.page, 2, "Stop");
    await s.page.waitForTimeout(15_000);
    await (await run(s.page, 2)).waitForSelector("p", { timeout: 5000 });
    assert.equal(await card(s.page, 2).locator(".cv-page-note").count(), 0);
  });
}

/* ------------------------------------------------------------ the card */

const COUNTER = `<!doctype html><title>Counter</title><body style="margin:0;height:100vh"><input id=box>
<script>window.n=0;window.born=Math.random();window.keys="";window.clicks=0;setInterval(()=>n++,20);addEventListener("keydown",e=>keys+=e.key);addEventListener("click",()=>clicks++)</script>`;

async function session(t, files, options = {}) {
  return openSession(await suite.browser(), { t, workflow: "plan", payload: QUESTION, project: tempProject(files), ...options });
}

test("a page is quiet until its Run is clicked, and quiet again when the board is opened next", async (t) => {
  const s = await session(t, { "a.html": COUNTER });
  const id = makeBoard(s, ["a.html"]);
  const before = fs.readFileSync(store.listBoards(rootOf(s))[0].file, "utf8");
  await openCanvas(s, id, 1);
  await card(s.page, 1).getByRole("button", { name: "Run", exact: true }).waitFor();
  assert.deepEqual(await card(s.page, 1).locator("button").allTextContents(), ["Run", "Open in browser"]);
  assert.equal(await card(s.page, 1).locator(".cv-file-name").textContent(), "Counter");
  await card(s.page, 1).locator(".cv-file-name").dblclick();
  await s.page.keyboard.press("Enter");
  save(s, id, [{ op: "edit", id: hex(1), color: "2" }], "agent");
  await s.page.waitForSelector(".cv-card.is-c2");
  assert.equal(await s.page.locator("iframe").count(), 0, "no double-click, key or agent starts it");
  const frame = await run(s.page, 1);
  const at = frame.url();
  assert.match(at, /^http:\/\/127\.0\.0\.1:\d+\/page\/[a-f0-9]{32}\/a\.html$/);
  await s.page.click("#canvas-back");
  await s.page.waitForFunction(() => !document.querySelector("iframe"), null, { timeout: 5000 });
  await until(async () => (await fetch(at)).status === 404, 5000);
  assert.equal((await fetch(at)).status, 404, "its address ended");
  await openCanvas(s, id, 1);
  await card(s.page, 1).getByRole("button", { name: "Run", exact: true }).waitFor();
  assert.equal(await s.page.locator("iframe").count(), 0);
  assert.equal(fs.readFileSync(store.listBoards(rootOf(s))[0].file, "utf8").replace(/,?"color":"2"/, "").length, before.length, "nothing about running is saved");
});

test("a reload of the console ends its running pages", async (t) => {
  const s = await session(t, { "a.html": COUNTER });
  await openCanvas(s, makeBoard(s, ["a.html"]), 1);
  const at = (await run(s.page, 1)).url();
  await s.page.reload();
  await until(async () => (await fetch(at)).status === 404, 5000);
  assert.equal((await fetch(at)).status, 404);
});

test("a running page goes on while the board changes around it", async (t) => {
  const s = await session(t, { "a.html": COUNTER, "b.html": COUNTER, "c.html": COUNTER });
  const id = makeBoard(s, ["a.html", "b.html", "c.html"]);
  await openCanvas(s, id, 3);
  const frame = await run(s.page, 2);
  const born = await frame.evaluate(() => window.born);
  let last = 0;
  const goesOn = async (what) => {
    assert.equal(await frame.evaluate(() => window.born).catch(() => "gone"), born, `${what}: the same page`);
    await frame.waitForFunction((n) => window.n > n, last, { timeout: 5000, polling: 100 }); // a hidden frame draws no frames
    last = await frame.evaluate(() => window.n);
  };
  const order = () => s.page.locator(".cv-card").evaluateAll((all) => all.map((c) => c.dataset.id));
  const drawn = (ids) => s.page.waitForFunction((want) => [...document.querySelectorAll(".cv-card")].map((c) => c.dataset.id).join() === want, ids.map(hex).join());
  await goesOn("started");

  const head = await card(s.page, 2).locator(".cv-file-name").boundingBox();
  await s.page.mouse.move(head.x + 10, head.y + 5);
  await s.page.mouse.down();
  await s.page.mouse.move(head.x + 30, head.y + 120, { steps: 6 });
  await s.page.mouse.move(head.x + 40, head.y + 160, { steps: 6 });
  await s.page.mouse.up();
  await until(() => store.readBoard(rootOf(s), id).board.nodes.find((n) => n.id === hex(2)).y > 100, 5000);
  assert.ok(store.readBoard(rootOf(s), id).board.nodes.find((n) => n.id === hex(2)).y > 100, "dragged by its head, over its own page");
  await goesOn("moved");

  const corner = await s.page.locator(".cv-handle").boundingBox();
  await s.page.mouse.move(corner.x + 3, corner.y + 3);
  await s.page.mouse.down();
  await s.page.mouse.move(corner.x - 60, corner.y - 40, { steps: 8 });
  await s.page.mouse.up();
  await until(() => store.readBoard(rootOf(s), id).board.nodes.find((n) => n.id === hex(2)).width < 280, 5000);
  assert.ok(store.readBoard(rootOf(s), id).board.nodes.find((n) => n.id === hex(2)).width < 280, "made smaller, over its own page");
  await goesOn("resized");

  await s.page.locator('.cv-picks [data-act="color-3"]').click();
  await s.page.waitForSelector(`.cv-card.is-c3[data-id="${hex(2)}"]`);
  await goesOn("colored");

  save(s, id, [{ op: "add", kind: "text", id: hex(8), text: "new", place: { x: 0, y: 600 } }, { op: "delete", id: hex(1) }], "agent");
  await drawn([2, 3, 8]);
  await goesOn("the agent's set");
  const [set] = store.readBoard(rootOf(s), id).sets;
  unlocked(() => store.undoSet(rootOf(s), id, set.id, now(s, id)));
  await s.page.waitForFunction((n) => document.querySelectorAll(".cv-card").length === n, 3);
  await goesOn("its Undo");

  // Every order of the cards around it, as a hand edit could leave them.
  const { file } = store.listBoards(rootOf(s)).find((b) => b.id === id);
  for (const want of [[3, 2, 1], [2, 1, 3], [1, 3, 2], [1, 2, 3]]) {
    const text = JSON.parse(fs.readFileSync(file, "utf8"));
    text.nodes.sort((a, b) => want.indexOf(parseInt(a.id, 16)) - want.indexOf(parseInt(b.id, 16)));
    fs.writeFileSync(file, JSON.stringify(text));
    await drawn(want);
    assert.deepEqual(await order(), want.map(hex));
    await goesOn(`the order ${want}`);
  }

  await s.page.mouse.move(700, 600);
  for (let i = 0; i < 12; i++) await s.page.mouse.wheel(0, 400);
  await s.page.waitForFunction((n) => document.querySelector(`.cv-card[data-id="${n}"]`).style.display === "none", hex(2), { timeout: 5000 });
  await goesOn("out of view");
});

test("a changed file is said, and only Run again loads it; a file that goes away stops the page", async (t) => {
  const s = await session(t, { "a.html": COUNTER });
  await openCanvas(s, makeBoard(s, ["a.html"]), 1);
  const frame = await run(s.page, 1);
  const born = await frame.evaluate(() => window.born);
  await s.page.waitForTimeout(3500);
  assert.equal(await card(s.page, 1).getByText("This page changed.").count(), 0);
  write(s, "a.html", `${COUNTER}<p>saved just before Run again`);
  await s.page.waitForTimeout(3500);
  write(s, "a.html", `${COUNTER}<p id=more>more`);
  await card(s.page, 1).getByText("This page changed.").waitFor({ timeout: 8000 });
  assert.equal(await frame.evaluate(() => window.born), born, "not loaded by itself");
  await press(s.page, 1, "Run again");
  await s.page.waitForFunction((was) => document.querySelector(".cv-page-frame") && document.querySelector(".cv-page-frame").src !== was, frame.url());
  const again = await frameOf(s.page, 1);
  await again.waitForSelector("#more"); // newer than the last check knew
  await s.page.waitForTimeout(3500);
  assert.equal(await card(s.page, 1).getByText("This page changed.").count(), 0);
  fs.rmSync(path.join(s.project, "a.html"));
  await card(s.page, 1).getByText("Not found here").waitFor({ timeout: 8000 });
  assert.equal(await s.page.locator("iframe").count(), 0);
  assert.equal(await card(s.page, 1).locator("button").count(), 0);
});

test("the page has the mouse and the keys only while exactly its card is selected; Done and a press on the board take them back", async (t) => {
  const s = await session(t, { "a.html": COUNTER, "b.html": COUNTER });
  const id = makeBoard(s, ["a.html", "b.html"]);
  await openCanvas(s, id, 2);
  const frame = await run(s.page, 1);
  const count = (f) => f.evaluate(() => [window.clicks, window.keys]);
  const middle = async (n) => {
    const b = await card(s.page, n).locator(".cv-page-box").boundingBox();
    return [b.x + b.width / 2, b.y + b.height / 2];
  };
  await s.page.mouse.click(...(await middle(1)));
  await s.page.keyboard.type("ab");
  await until(async () => (await count(frame))[1] === "ab", 5000);
  assert.deepEqual(await count(frame), [1, "ab"], "its card is selected by Run, so the click and the keys are the page's");
  await s.page.keyboard.press("Delete");
  assert.equal(store.readBoard(rootOf(s), id).board.nodes.length, 2, "Delete was the page's too");

  await press(s.page, 1, "Done");
  assert.equal(await s.page.evaluate(() => document.activeElement.id), "canvas-board");
  await s.page.keyboard.type("x");
  const view = () => s.page.locator(".cv-layer").evaluate((l) => l.style.transform);
  const was = await view();
  await s.page.mouse.move(...(await middle(1)));
  await s.page.mouse.wheel(0, 60);
  await s.page.waitForFunction((v) => document.querySelector(".cv-layer").style.transform !== v, was);
  assert.equal((await count(frame))[1].includes("x"), false, "after Done the keys and the wheel are the board's");
  assert.equal(await card(s.page, 1).getByRole("button", { name: "Done", exact: true }).count(), 0);

  // A script that takes the keyboard while the page has not been given it loses it again.
  const typed = (await count(frame))[1];
  await s.page.locator("#canvas-back").focus();
  await frame.evaluate(() => document.querySelector("#box").focus());
  await s.page.waitForTimeout(400);
  assert.equal(await s.page.evaluate(() => document.activeElement.id), "canvas-back", "back where it was");
  await s.page.keyboard.press("F8");
  assert.equal((await count(frame))[1], typed);

  // The first click on the covered page selects its card; then it is the page's again.
  await s.page.mouse.click(...(await middle(1)));
  await card(s.page, 1).getByRole("button", { name: "Done", exact: true }).waitFor();
  await s.page.mouse.click(700, 500);
  await s.page.waitForFunction(() => !document.querySelector(".cv-page-box.is-live"));
  const clicks = (await count(frame))[0];

  // A pan that starts on the board gives the keys back as well, with the card never deselected by hand.
  await s.page.mouse.click(...(await middle(1)));
  await s.page.waitForSelector(".cv-page-box.is-live");
  await s.page.mouse.move(700, 500);
  await s.page.mouse.down();
  await s.page.mouse.move(650, 460, { steps: 5 });
  await s.page.mouse.up();
  assert.equal(await s.page.locator(".cv-page-box.is-live").count(), 0);
  assert.notEqual(await s.page.evaluate(() => document.activeElement.localName), "iframe");

  // So does a Shift and drag of the empty board, which leaves the card selected.
  await s.page.mouse.click(...(await middle(1)));
  await s.page.waitForSelector(".cv-page-box.is-live");
  await s.page.keyboard.down("Shift");
  await s.page.mouse.move(700, 500);
  await s.page.mouse.down();
  await s.page.mouse.move(650, 460, { steps: 5 });
  await s.page.mouse.up();
  await s.page.keyboard.up("Shift");
  assert.equal(await s.page.locator(".cv-page-box.is-live").count(), 0);
  assert.equal(await s.page.evaluate(() => document.activeElement.id), "canvas-board");

  // A dropped file takes the covers away again.
  await s.page.evaluate(() => {
    const send = (type) => document.querySelector("#canvas-board").dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() }));
    send("dragenter");
    window.covered = document.querySelector("#canvas-board").classList.contains("is-pressing");
    send("drop");
  });
  assert.equal(await s.page.evaluate(() => window.covered), true);
  assert.equal(await s.page.locator("#canvas-board.is-pressing").count(), 0);

  // Two cards selected: neither page has them.
  await run(s.page, 2);
  await s.page.waitForSelector(".cv-page-box.is-live");
  await card(s.page, 1).locator(".cv-file-name").click({ modifiers: ["Shift"] });
  assert.equal(await s.page.locator(".cv-card.is-selected").count(), 2);
  assert.equal(await s.page.locator(".cv-page-box.is-live").count(), 0);
  assert.equal((await count(frame))[0], clicks);
});

test("a page leaves the keyboard to Ask while its card stays selected, and a click gives it back", async (t) => {
  const s = await session(t, { "a.html": COUNTER });
  await openCanvas(s, makeBoard(s, ["a.html", "a.html", "a.html"]), 3);
  const frame = await run(s.page, 3);
  // Measured each time: the board moves left when Ask opens, and the first card ends under the tools.
  const click = async () => {
    const b = await card(s.page, 3).locator(".cv-page-box").boundingBox();
    await s.page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  };
  await click();
  await until(async () => (await frame.evaluate(() => window.clicks)) === 1, 5000);
  if (!(await s.page.locator("#canvas-ask").isVisible())) await s.page.click("#canvas-ask-open");
  // The button that opened Ask is hidden now, so the keyboard cannot go back to it.
  const grab = () => frame.evaluate(() => document.querySelector("#box").focus());
  await grab();
  await s.page.waitForFunction(() => document.activeElement.localName !== "iframe", null, { timeout: 5000 });
  const ask = s.page.locator("#ask-input .cm-content");
  await ask.click();
  await grab();
  await s.page.waitForTimeout(400);
  await s.page.keyboard.type("hello");
  assert.equal(await ask.evaluate((n) => n.textContent), "hello");
  assert.equal(await frame.evaluate(() => window.keys), "");
  assert.equal(await s.page.locator(".cv-card.is-selected").count(), 1, "Ask is about the selected card");
  await click();
  await s.page.waitForSelector(".cv-page-box.is-live");
  await s.page.keyboard.type("me");
  await until(async () => (await frame.evaluate(() => window.keys)) === "me", 5000);
  assert.equal(await frame.evaluate(() => window.keys), "me");

  // After Ask, a pan of the empty board gives the page nothing, and neither does a Shift and drag.
  for (const shift of [false, true]) {
    await click();
    await s.page.waitForSelector(".cv-page-box.is-live");
    await ask.click();
    await s.page.waitForFunction(() => !document.querySelector(".cv-page-box.is-live"));
    if (shift) await s.page.keyboard.down("Shift");
    await s.page.mouse.move(600, 600);
    await s.page.mouse.down();
    await s.page.mouse.move(560, 570, { steps: 5 });
    await s.page.mouse.up();
    if (shift) await s.page.keyboard.up("Shift");
    await s.page.keyboard.press("F8");
    assert.equal(await s.page.evaluate(() => document.activeElement.id), "canvas-board", `shift ${shift}`);
    assert.equal(await frame.evaluate(() => window.keys), "me", `shift ${shift}`);
  }

  // The keyboard alone gets back in: Enter on the selected card.
  await click();
  await s.page.waitForSelector(".cv-page-box.is-live");
  await ask.click();
  await s.page.keyboard.press("Escape");
  assert.equal(await s.page.evaluate(() => document.activeElement.id), "canvas-board");
  await s.page.keyboard.press("Enter");
  await s.page.waitForSelector(".cv-page-box.is-live");
  await s.page.keyboard.press("F9");
  await until(async () => (await frame.evaluate(() => window.keys)).endsWith("F9"), 5000);
  assert.match(await frame.evaluate(() => window.keys), /^me.*F9$/);
});

test("a key meant for a page whose file just went away does not delete its card", async (t) => {
  const s = await session(t, { "a.html": COUNTER });
  const id = makeBoard(s, ["a.html"]);
  await openCanvas(s, id, 1);
  const frame = await run(s.page, 1);
  const b = await card(s.page, 1).locator(".cv-page-box").boundingBox();
  await s.page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  await until(async () => (await frame.evaluate(() => window.clicks)) === 1, 5000);
  fs.rmSync(path.join(s.project, "a.html"));
  await card(s.page, 1).getByText("Not found here").waitFor({ timeout: 8000 });
  await s.page.keyboard.press("Backspace");
  await s.page.waitForTimeout(500);
  assert.equal(await s.page.locator(".cv-card").count(), 1);
  assert.equal(store.readBoard(rootOf(s), id).board.nodes.length, 1);
});

test("a page that keeps taking the keyboard is stopped, and the canvas says so", async (t) => {
  const s = await session(t, { "a.html": COUNTER });
  await openCanvas(s, makeBoard(s, ["a.html"]), 1);
  const frame = await run(s.page, 1);
  const b = await card(s.page, 1).locator(".cv-page-box").boundingBox();
  await s.page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  await until(async () => (await frame.evaluate(() => window.clicks)) === 1, 5000);
  await frame.evaluate(() => void setInterval(() => document.querySelector("#box").focus(), 20));
  await s.page.waitForTimeout(600);
  assert.equal(await s.page.locator("iframe").count(), 1, "while it has the keyboard it may");
  await press(s.page, 1, "Done");
  await s.page.locator("#canvas-note").filter({ hasText: "kept taking the keyboard" }).waitFor({ timeout: 8000 });
  assert.equal(await s.page.locator("iframe").count(), 0);
  assert.equal(await s.page.evaluate(() => document.activeElement.id), "canvas-board");
});

test("Stop, another board and deleting the card each end the page and its address", async (t) => {
  const s = await session(t, { "a.html": COUNTER, "b.html": COUNTER });
  const id = makeBoard(s, ["a.html", "b.html"]);
  const other = store.createBoard(rootOf(s), { title: "Other" }).board.meta.id;
  store.saveUi(rootOf(s), { open: [id, other], last: id, views: { [id]: { x: 20, y: 140, z: 0.7 } } });
  await s.page.click("#btn-canvas");
  await s.page.waitForFunction(() => document.querySelectorAll(".cv-card").length === 2);
  const ended = async (at, how) => {
    await until(async () => (await fetch(at)).status === 404, 5000);
    assert.equal((await fetch(at)).status, 404, how);
  };
  const stopped = (await run(s.page, 1)).url();
  const beside = (await run(s.page, 2)).url();
  await press(s.page, 1, "Stop");
  await ended(stopped, "Stop");
  assert.equal(await s.page.evaluate(() => document.activeElement.id), "canvas-board");
  assert.equal((await fetch(beside)).status, 200, "the other page goes on");

  await s.page.locator('.cv-tab-pick[title="Other"]').click();
  assert.equal(await s.page.locator("iframe").count(), 0);
  await ended(beside, "another board's tab");
  await s.page.locator('.cv-tab-pick[title="Pages"]').click();
  await s.page.waitForFunction(() => document.querySelectorAll(".cv-card").length === 2);

  const deleted = (await run(s.page, 1)).url();
  await s.page.locator('.cv-picks [data-act="delete"]').click();
  await s.page.waitForFunction(() => document.querySelectorAll(".cv-card").length === 1);
  await ended(deleted, "the card's delete");
  assert.equal(await s.page.locator("iframe").count(), 0);
});

test("Open in browser asks the server by board and card, and says where the file is when no browser opens", async (t) => {
  const s = await session(t, { "a.html": COUNTER });
  const id = makeBoard(s, ["a.html"]);
  await openCanvas(s, id, 1);
  const asked = s.page.waitForRequest((r) => r.url().endsWith("/board/open-page"));
  await press(s.page, 1, "Open in browser");
  assert.deepEqual((await asked).postDataJSON(), { id, card: hex(1) });
  await s.page.locator("#canvas-note").filter({ hasText: `Open it yourself: ${path.join(rootOf(s), "a.html")}` }).waitFor();
});

test("in Safari's engine a page's card offers Open in browser and nothing else", async (t) => {
  const s = await session(t, { "a.html": COUNTER });
  const id = makeBoard(s, ["a.html"]);
  const ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15";
  const context = await (await suite.browser()).newContext({ viewport: { width: 1280, height: 800 }, userAgent: ua });
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(s.url);
  await page.waitForFunction(() => !document.querySelector("#main .boot-pane"));
  await openCanvas(s, id, 1, page);
  await card(page, 1).getByRole("button", { name: "Open in browser" }).waitFor();
  assert.deepEqual(await card(page, 1).locator("button").allTextContents(), ["Open in browser"]);
});
