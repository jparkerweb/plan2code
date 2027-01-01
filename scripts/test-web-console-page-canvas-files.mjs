// Page tests for a board's project files: adding a doc, a page and a picture by
// searching, a doc redrawn when its file changes, a missing file filling in, the
// marks for files git ignores, the reader, a relative picture inside a doc, and
// the check that stops with the canvas closed.
// Run with:
// npm run test:page -- scripts/test-web-console-page-canvas-files.mjs
//
// Each test has a project of its own in the file's console home. Boards are made
// through the store.

import { gitInit } from "./skill-script-helpers.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { openSession, pageSuite, scrollCard, tempProject } from "./page-test-helpers.mjs";
import { until } from "./web-console-test-helpers.mjs";

// Loaded after the helpers, which point them at the throwaway folder.
const store = await import("../src/web-console/board-store.mjs");
const moves = await import("../src/web-console/board-moves.mjs");

const suite = pageSuite(test);
const QUESTION = { items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name." }], agent: { status: "waiting" } };
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const LONG = ["# Design", "", "See [the notes](notes.md) and [the code](../src/app.js).", "", "![a dot](pic.png)", "", ...Array.from({ length: 60 }, (_, i) => `Line ${i + 1}.\n`)].join("\n");

const rootOf = (s) => fs.realpathSync.native(s.project);
const hex = (n) => n.toString(16).padStart(16, "0");
const write = (s, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(s.project, rel)), { recursive: true });
  fs.writeFileSync(path.join(s.project, rel), text);
};

function makeBoard(s, ops) {
  const id = store.createBoard(rootOf(s), { title: "Files" }).board.meta.id;
  if (ops.length) store.saveOps(rootOf(s), id, { fingerprint: store.readBoard(rootOf(s), id).fingerprint, ops, by: "page" });
  return id;
}
const add = (n, kind, file, x, y = 0) => ({ op: "add", kind, id: hex(n), file, place: { x, y } });
const boardText = (s, id) => fs.readFileSync(store.listBoards(rootOf(s)).find((b) => b.id === id).file, "utf8");

async function session(t, { repo = false, files = {} } = {}) {
  const project = tempProject(files);
  if (repo) gitInit(project);
  return openSession(await suite.browser(), { t, workflow: "plan", payload: QUESTION, project });
}

async function openCanvas(s, id, cards) {
  store.saveUi(rootOf(s), { open: [id], last: id, views: { [id]: { x: 100, y: 40, z: 1 } } });
  await s.page.click("#btn-canvas");
  await s.page.locator("#canvas-modal[open]").waitFor();
  await s.page.waitForFunction((n) => document.querySelectorAll(".cv-card").length === n, cards);
}

const card = (s, n) => s.page.locator(`.cv-card[data-id="${hex(n)}"]`);
const has = (locator, text) => locator.filter({ hasText: text }).waitFor({ timeout: 8000 });

test("Add, Project file finds a doc, a page and a picture and puts each on the board", async (t) => {
  const s = await session(t, { files: { "docs/design.md": "# Design\n\nThe plan.\n", "docs/mock.html": "<title>The &amp; mock</title><p>x</p>\n" } });
  fs.writeFileSync(path.join(s.project, "docs", "shot.png"), PNG);
  const id = makeBoard(s, []);
  await openCanvas(s, id, 0);
  const box = s.page.locator("#canvas-find-file");
  const addFile = async (words, label) => {
    const tools = s.page.locator("#canvas-tools");
    const direct = tools.getByRole("button", { name: "Project file", exact: true });
    if (!(await direct.count())) await tools.getByRole("button", { name: "More", exact: true }).click();
    await s.page.getByRole("button", { name: "Project file" }).first().click();
    await box.locator(".cv-find-input").fill(words);
    await has(box.locator('.cv-find-item[aria-selected="true"]'), label);
    await box.locator(".cv-find-input").press("Enter");
    await box.waitFor({ state: "hidden" });
  };
  await addFile("design", "docs/design.md");
  await has(s.page.locator(".cv-card.is-doc .cv-doc-text"), "The plan.");
  await addFile("mock", "docs/mock.html");
  await has(s.page.locator(".cv-card.is-page"), "The & mock");
  await addFile("shot", "docs/shot.png");
  await s.page.locator(".cv-card.is-picture img").waitFor();
  assert.deepEqual(await s.page.locator(".cv-card.is-page button").allTextContents(), ["Run", "Open in browser"]);
  assert.equal(await s.page.locator("iframe").count(), 0, "a page is not started yet");

  const nodes = JSON.parse(boardText(s, id)).nodes;
  assert.deepEqual(nodes.map((n) => [n.type, n.file, n.width, n.height]), [
    ["file", "docs/design.md", 420, 480],
    ["file", "docs/mock.html", 640, 480],
    ["file", "docs/shot.png", 320, 240],
  ]);
});

test("the search says when nothing matches, and Escape closes it alone", async (t) => {
  const s = await session(t, { files: { "a.md": "a\n" } });
  await openCanvas(s, makeBoard(s, []), 0);
  const box = s.page.locator("#canvas-find-file");
  const more = s.page.locator("#canvas-tools").getByRole("button", { name: "More", exact: true });
  if (await more.count()) await more.click();
  await s.page.getByRole("button", { name: "Project file" }).first().click();
  await box.locator(".cv-find-input").fill("zzz");
  await has(box.locator(".cv-find-none"), "No files match.");
  await s.page.keyboard.press("Escape");
  await box.waitFor({ state: "hidden" });
  assert.equal(await s.page.locator("#canvas-modal[open]").count(), 1, "the canvas stays open");
});

test("a doc changed on disk is redrawn within 5 seconds, at the same scroll place, and the board file never changes", async (t) => {
  const s = await session(t, { files: { "docs/design.md": LONG } });
  const id = makeBoard(s, [add(1, "doc", "docs/design.md", 0)]);
  const before = boardText(s, id);
  await openCanvas(s, id, 1);
  const text = card(s, 1).locator(".cv-doc-text");
  await has(text, "Line 60.");
  const at = await scrollCard(text, 300);
  write(s, "docs/design.md", LONG.replace("Line 1.", "Line one, changed."));
  const started = Date.now();
  await has(text, "Line one, changed.");
  assert.ok(Date.now() - started < 5000, "within 5 seconds");
  assert.ok(Math.abs((await text.evaluate((el) => el.scrollTop)) - at) < 2, "at the same place");
  assert.equal(boardText(s, id), before);
});

test("a doc whose read failed once is read again at the next check, its file unchanged", async (t) => {
  const s = await session(t, { files: { "docs/design.md": "# Design\n\nThe plan.\n" } });
  const id = makeBoard(s, [add(1, "doc", "docs/design.md", 0)]);
  await s.page.route(/\/board\/doc\?/, (route) => route.fulfill({ status: 500, contentType: "application/json", body: "{}" }), { times: 1 });
  await openCanvas(s, id, 1);
  await has(card(s, 1), "This doc could not be read.");
  await has(card(s, 1), "The plan.");
});

test("a doc with a tall picture keeps its place when it changes, on the card and in the reader, at the end too", async (t) => {
  const tall = '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="500"><rect width="200" height="500" fill="#888"/></svg>';
  const s = await session(t, { files: { "docs/design.md": LONG.replace("pic.png", "tall.svg"), "docs/tall.svg": tall } });
  await openCanvas(s, makeBoard(s, [add(1, "doc", "docs/design.md", 0)]), 1);
  const text = card(s, 1).locator(".cv-doc-text");
  const drawn = (selector) => s.page.waitForFunction((q) => [...document.querySelectorAll(q)].every((i) => i.complete && i.naturalHeight === 500), selector);
  const change = async (box, n, top) => {
    const at = await scrollCard(box, top);
    write(s, "docs/design.md", LONG.replace("pic.png", "tall.svg").replace(`Line ${n}.`, `Line ${n}, changed.`));
    await has(box, `Line ${n}, changed.`);
    await s.page.waitForTimeout(500);
    assert.ok(Math.abs((await box.evaluate((el) => el.scrollTop)) - at) < 2, `at the same place, ${top}`);
  };
  await has(text, "Line 60.");
  await text.locator("img").scrollIntoViewIfNeeded();
  await drawn(".cv-doc-text img");
  await change(text, 1, 900);
  await change(text, 2, "end");

  await card(s, 1).getByRole("button", { name: "Open" }).click();
  const body = s.page.locator("#canvas-reader .cv-reader-text");
  await has(body, "Line 60.");
  await body.locator("img").scrollIntoViewIfNeeded();
  await drawn(".cv-reader-text img");
  await change(body, 3, 900);
  await change(body, 4, "end");
});

test("Enter pressed before the search has caught up picks from what was typed", async (t) => {
  const s = await session(t, { files: { "a.md": "a\n", "docs/readme.md": "r\n" } });
  const id = makeBoard(s, []);
  await openCanvas(s, id, 0);
  const more = s.page.locator("#canvas-tools").getByRole("button", { name: "More", exact: true });
  if (await more.count()) await more.click();
  await s.page.getByRole("button", { name: "Project file" }).first().click();
  const box = s.page.locator("#canvas-find-file");
  await has(box.locator('.cv-find-item[aria-selected="true"]'), "a.md");
  await box.locator(".cv-find-input").fill("readme");
  await box.locator(".cv-find-input").press("Enter");
  await box.waitFor({ state: "hidden" });
  await until(() => JSON.parse(boardText(s, id)).nodes.length === 1, 8000);
  assert.deepEqual(JSON.parse(boardText(s, id)).nodes.map((n) => n.file), ["docs/readme.md"]);
});

test("a missing file says so and fills in by itself; its card keeps its place", async (t) => {
  const s = await session(t);
  const id = makeBoard(s, [add(1, "doc", "later.md", 0), add(2, "image", "later.png", 500), add(3, "page", "later.html", 900)]);
  const before = boardText(s, id);
  await openCanvas(s, id, 3);
  for (const n of [1, 2, 3]) await has(card(s, n), "Not found here");
  assert.equal(await card(s, 1).locator("button").count(), 0);
  assert.equal(await card(s, 1).filter({ hasText: "not saved with the repository" }).count(), 0, "nothing ignores it");
  write(s, "later.md", "Here now.\n");
  fs.writeFileSync(path.join(s.project, "later.png"), PNG);
  write(s, "later.html", "<title>Arrived</title>");
  await has(card(s, 1).locator(".cv-doc-text"), "Here now.");
  await card(s, 2).locator("img").waitFor();
  await has(card(s, 3), "Arrived");
  assert.equal(boardText(s, id), before);
});

test("files git ignores are marked on a kept board only, pasted pictures included", async (t) => {
  const s = await session(t, { repo: true, files: { ".gitignore": "secret/\n*.jpg\n", "secret/plan.md": "Secret.\n", "open.md": "Open.\n" } });
  const id = makeBoard(s, [add(1, "doc", "secret/plan.md", 0), add(2, "doc", "open.md", 500), add(3, "doc", "secret/gone.md", 1000)]);
  const { file } = store.addPicture(rootOf(s), id, Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2048)]));
  store.saveOps(rootOf(s), id, { fingerprint: store.readBoard(rootOf(s), id).fingerprint, ops: [{ op: "add", kind: "image", id: hex(4), file, place: { x: 0, y: 520 } }], by: "page" });
  await openCanvas(s, id, 4);
  await has(card(s, 3), "This file is not saved with the repository.");
  await has(card(s, 1).locator(".cv-doc-text"), "Secret.");
  assert.equal(await s.page.locator(".cv-onlyhere").count(), 0, "no mark on a private board");
  await s.page.click("#canvas-back");
  moves.keepBoard(rootOf(s), id, { fingerprint: store.readBoard(rootOf(s), id).fingerprint });
  const before = boardText(s, id);
  await openCanvas(s, id, 4);
  await has(card(s, 1).locator(".cv-onlyhere"), "only on this machine");
  await has(card(s, 4).locator(".cv-onlyhere"), "only on this machine");
  await has(card(s, 2).locator(".cv-doc-text"), "Open.");
  assert.equal(await card(s, 2).locator(".cv-onlyhere").count(), 0);
  assert.equal(await card(s, 3).locator(".cv-onlyhere").count(), 0, "a missing file says so in its own words");
  assert.equal(boardText(s, id), before, "never stored");
});

test("the reader shows the whole doc, follows its links and its file, and Escape closes it alone", async (t) => {
  const s = await session(t, { files: { "docs/design.md": LONG, "docs/notes.md": "# Notes\n\nSmall notes.\n", "src/app.js": "1\n" } });
  fs.writeFileSync(path.join(s.project, "docs", "pic.png"), PNG);
  await openCanvas(s, makeBoard(s, [add(1, "doc", "docs/design.md", 0)]), 1);
  const reader = s.page.locator("#canvas-reader");
  await has(card(s, 1).locator(".cv-doc-text"), "Line 60.");

  const img = card(s, 1).locator(".cv-doc-text img");
  assert.match(await img.getAttribute("src"), /^board\/image\?path=docs%2Fpic\.png&stamp=/);
  await img.scrollIntoViewIfNeeded();
  await s.page.waitForFunction(() => document.querySelector(".cv-doc-text img").naturalWidth === 1);
  assert.equal(await card(s, 1).getByRole("link", { name: "the code" }).count(), 0, "a link to no doc is text");
  await has(card(s, 1).locator(".cv-doc-text"), "../src/app.js");

  await card(s, 1).getByRole("button", { name: "Open" }).click();
  await reader.locator(".cv-reader-text").filter({ hasText: "Line 60." }).waitFor();
  assert.equal(await reader.locator(".cv-reader-path").textContent(), "docs/design.md");
  assert.ok(await reader.locator(".cv-reader-cut").isHidden());
  await s.page.keyboard.press("Escape");
  await reader.waitFor({ state: "hidden" });
  assert.equal(await s.page.locator("#canvas-modal[open]").count(), 1);
  // The dialog's close event comes a moment after it is hidden, and the keyboard goes back to the card.
  await s.page.waitForFunction(() => document.activeElement.id === "canvas-board");
  assert.equal(await card(s, 1).evaluate((c) => c.classList.contains("is-selected")), true);

  await s.page.keyboard.press("Enter");
  await reader.waitFor();
  const body = reader.locator(".cv-reader-text");
  await body.filter({ hasText: "Line 60." }).waitFor();
  const at = await scrollCard(body, 200);
  write(s, "docs/design.md", LONG.replace("Line 2.", "Line two, changed."));
  await has(body, "Line two, changed.");
  assert.ok(Math.abs((await body.evaluate((el) => el.scrollTop)) - at) < 2, "at the same place");

  await reader.getByRole("link", { name: "the notes" }).click();
  await has(body, "Small notes.");
  write(s, "docs/notes.md", "# Notes\n\nNotes, changed.\n");
  await has(body, "Notes, changed.");
  await reader.getByRole("button", { name: "Close" }).click();
  await reader.waitFor({ state: "hidden" });

  await card(s, 1).locator(".cv-file-path").dblclick();
  await reader.waitFor();
});

test("a doc over 512 KB says the reader shows only the start", async (t) => {
  const s = await session(t, { files: { "big.md": `${"A line of the doc.\n\n".repeat(30_000)}THE END\n` } });
  await openCanvas(s, makeBoard(s, [add(1, "doc", "big.md", 0)]), 1);
  await has(card(s, 1).locator(".cv-doc-text"), "A line of the doc.");
  await card(s, 1).getByRole("button", { name: "Open" }).click();
  await has(s.page.locator("#canvas-reader .cv-reader-cut"), "Only the first 512 KB is shown.");
});

test("the files are asked about once every 3 seconds, and not at all with the canvas closed or the window hidden", async (t) => {
  const s = await session(t, { files: { "a.md": "a\n" } });
  const asked = [];
  s.page.on("request", (r) => r.url().includes("board/files?") && asked.push(Date.now()));
  const id = makeBoard(s, [add(1, "doc", "a.md", 0), add(2, "doc", "b.md", 500)]);
  await openCanvas(s, id, 2);
  await until(() => asked.length >= 3, 12_000);
  assert.ok(asked.length >= 3, "it goes on asking");
  assert.ok(asked[2] - asked[1] > 2000, "about every 3 seconds, one request for the board");

  await s.page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  let count = asked.length;
  await s.page.waitForTimeout(4000);
  assert.equal(asked.length, count, "none while hidden");
  await s.page.evaluate(() => {
    delete document.hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await until(() => asked.length > count, 3000);
  assert.ok(asked.length > count, "at once when shown again");

  await s.page.click("#canvas-back");
  await s.page.waitForTimeout(500);
  count = asked.length;
  await s.page.waitForTimeout(4000);
  assert.equal(asked.length, count, "none with the canvas closed");
});
