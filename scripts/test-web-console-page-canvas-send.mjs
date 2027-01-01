// Page tests for Send to board: the Notebook's button, its picker, the wait
// while the agent holds the board, and the line, badge and Open board after.
// Run with:
// npm run test:page -- scripts/test-web-console-page-canvas-send.mjs
//
// No agent runs in any of these sessions. Notes and boards land in the file's
// throwaway folders; each test has a project of its own.

import fs from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { openSession, pageSuite, tempProject } from "./page-test-helpers.mjs";
import { JPEG, until } from "./web-console-test-helpers.mjs";

// Loaded after the helpers, which point them at the throwaway folder.
const store = await import("../src/web-console/board-store.mjs");
const moves = await import("../src/web-console/board-moves.mjs");
const { addImage, createTab, readNotepad, saveNote } = await import("../src/web-console/notepads.mjs");

const suite = pageSuite(test);
const QUESTION = { items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name." }], agent: { status: "waiting" } };

const rootOf = (s) => fs.realpathSync.native(s.project);
const boards = (s) => store.listBoards(rootOf(s));
const cards = (s, id) => store.readBoard(rootOf(s), id).board.nodes;
const tabOf = (s, id) => readNotepad(s.project).tabs.find((t) => t.id === id);

function makeBoard(s, title, { kept = false } = {}) {
  const made = store.createBoard(rootOf(s), { title });
  const id = made.board.meta.id;
  store.saveOps(rootOf(s), id, { fingerprint: made.fingerprint, ops: [{ op: "add", kind: "text", text: `${title} card` }], by: "page" });
  if (kept) moves.keepBoard(rootOf(s), id, { fingerprint: store.readBoard(rootOf(s), id).fingerprint });
  return id;
}

function makeTab(s, name, { words = "A thought worth keeping", pictures = 0 } = {}) {
  const { id } = createTab(s.project, name);
  saveNote(s.project, id, `## ${name}\n\n${words}`);
  for (let i = 0; i < pictures; i++) addImage(s.project, id, JPEG);
  return id;
}

async function session(t, more = {}) {
  return openSession(await suite.browser(), { t, workflow: "plan", payload: { ...QUESTION, ...more }, project: tempProject({}) });
}

const dialog = (s) => s.page.locator("#notepad-modal");
const button = (s) => s.page.locator("#notepad-send-open");
const picker = (s) => s.page.locator("#notepad-send");
const row = (s, title) => picker(s).locator(".notepad-send-row", { has: s.page.locator(".notepad-send-title", { hasText: title }) });
const chosen = (s) => picker(s).locator(".notepad-send-row:has(input:checked) .notepad-send-title").textContent();
const line = (s) => s.page.locator("#notepad-sent");
const status = (s) => picker(s).locator(".notepad-send-status");
const send = (s) => picker(s).getByRole("button", { name: "Send", exact: true }).click();

async function openNotepad(s) {
  await s.page.click("#btn-notepad");
  await dialog(s).waitFor();
  await s.page.waitForFunction(() => {
    const c = document.querySelector(".notepad-cm-host")?.shadowRoot?.querySelector(".cm-content");
    return Boolean(c) && c.getAttribute("aria-readonly") !== "true";
  });
}

async function openPicker(s) {
  await button(s).click();
  await picker(s).locator(".notepad-send-row").first().waitFor();
}

// Holds a board as the agent until the returned function is called.
function hold(s, id) {
  let done;
  const held = store.withBoardLock(rootOf(s), id, "agent", () => new Promise((resolve) => (done = resolve)));
  return async () => {
    done();
    await held;
  };
}

test("a tab with words and pictures lands on a new board, and Open board shows it", async (t) => {
  const s = await session(t);
  const tab = makeTab(s, "Ideas", { pictures: 2 });
  await openNotepad(s);
  await openPicker(s);
  assert.equal(await chosen(s), 'New board "Ideas"', "with no boards it starts on a new one");
  assert.equal(await picker(s).locator(".notepad-send-kept").isHidden(), true);
  await send(s);
  await picker(s).waitFor({ state: "hidden" });
  const [board] = boards(s);
  assert.equal(board.title, "Ideas");
  assert.equal(cards(s, board.id).length, 3);
  assert.equal(await s.page.locator("#canvas-modal[open]").count(), 0, "the send never opens the canvas");
  assert.match(await line(s).textContent(), /^Sent to Ideas · /);
  await s.page.locator(".notepad-sent-badge").waitFor();
  assert.equal(tabOf(s, tab).sent.board, board.id);
  await line(s).getByRole("button", { name: "Open board" }).click();
  await s.page.locator("#canvas-modal[open] .cv-card").first().waitFor();
  assert.equal(await dialog(s).isVisible(), false);
  assert.match(await s.page.locator('#canvas-tabs [role="tab"][aria-selected="true"]').textContent(), /Ideas/);
});

test("the picker starts on the board open last, says when a board is kept, and Escape closes only it", async (t) => {
  const s = await session(t);
  const last = makeBoard(s, "Last seen", { kept: true });
  for (let i = 1; i <= 9; i++) makeBoard(s, `Other ${i}`);
  store.saveUi(rootOf(s), { last });
  makeTab(s, "Ideas");
  await openNotepad(s);
  await openPicker(s);
  assert.equal(await chosen(s), "Last seen");
  assert.deepEqual(await row(s, "Last seen").locator(".notepad-send-mark").allTextContents(), ["Project", "kept"]);
  await picker(s).getByText("This board is saved with the project, so the note can end up in a commit.").waitFor();
  assert.equal(await picker(s).locator(".notepad-send-row").count(), 9, "New board and eight");
  await picker(s).getByRole("searchbox", { name: "Find a board" }).fill("Other 1");
  assert.deepEqual(await picker(s).locator(".notepad-send-title").allTextContents(), ['New board "Ideas"', "Last seen", "Other 1"], "the chosen board stays listed");
  await picker(s).getByRole("searchbox", { name: "Find a board" }).fill("no such board");
  await picker(s).getByText("No board matches.").waitFor();
  assert.equal(await chosen(s), "Last seen");
  await s.page.keyboard.press("Escape");
  await picker(s).waitFor({ state: "hidden" });
  assert.equal(await dialog(s).isVisible(), true);
});

test("while the agent holds the board the send waits, then lands once", async (t) => {
  const s = await session(t);
  const id = makeBoard(s, "Busy");
  store.saveUi(rootOf(s), { last: id });
  makeTab(s, "Ideas");
  await openNotepad(s);
  await openPicker(s);
  const release = hold(s, id);
  await send(s);
  await status(s).getByText("Waiting for the agent to finish with this board").waitFor();
  assert.equal(await picker(s).locator('input[type="radio"]:enabled').count(), 0, "the board is fixed while it waits");
  assert.equal(cards(s, id).length, 1);
  await release();
  await picker(s).waitFor({ state: "hidden", timeout: 15000 });
  assert.equal(cards(s, id).length, 2);
});

test("canceling the wait sends nothing", async (t) => {
  const s = await session(t);
  const id = makeBoard(s, "Busy");
  store.saveUi(rootOf(s), { last: id });
  makeTab(s, "Ideas");
  await openNotepad(s);
  await openPicker(s);
  const release = hold(s, id);
  await send(s);
  await status(s).getByText("Waiting for the agent").waitFor();
  await picker(s).getByRole("button", { name: "Cancel" }).click();
  await release();
  await s.page.waitForTimeout(2600);
  assert.equal(cards(s, id).length, 1);
  assert.equal(await line(s).isHidden(), true);
});

test("a tab can be sent again, and a deleted board keeps the words and loses the link", async (t) => {
  const s = await session(t);
  const first = makeBoard(s, "First");
  const second = makeBoard(s, "Second");
  store.saveUi(rootOf(s), { last: first });
  makeTab(s, "Ideas");
  await openNotepad(s);
  await openPicker(s);
  await send(s);
  await line(s).getByText("Sent to First").waitFor();
  await openPicker(s);
  await row(s, "Second").click();
  await send(s);
  await line(s).getByText("Sent to Second").waitFor();
  await line(s).getByRole("button", { name: "Open board" }).waitFor();
  await s.page.click("#notepad-close");
  store.deleteBoard(rootOf(s), second);
  // The line still holds the last open's words and link: wait for this open's
  // own board list, which is read after the tab is, before looking.
  const listed = s.page.waitForResponse((res) => /\/boards$/.test(res.url()));
  await openNotepad(s);
  await (await listed).finished();
  await line(s).getByText("Sent to Second").waitFor();
  // The link is added only after the page has parsed that list, so give it a
  // moment before saying it is not there.
  await s.page.waitForTimeout(500);
  assert.equal(await line(s).getByRole("button", { name: "Open board" }).count(), 0);
});

test("the button waits while the tab is empty, and a refusal says why", async (t) => {
  const s = await session(t);
  createTab(s.project, "Blank");
  await openNotepad(s);
  assert.equal(await button(s).getAttribute("aria-disabled"), "true");
  assert.equal(await button(s).getAttribute("title"), "This tab is empty.");
  await button(s).click({ force: true });
  assert.equal(await picker(s).isHidden(), true);
  await s.page.locator("#notepad-editor .cm-content").click();
  await s.page.keyboard.type("now it has words");
  await until(async () => (await button(s).getAttribute("aria-disabled")) === null, 5000);
  await s.page.route(/\/board\/send-tab$/, (route) => route.fulfill({ status: 409, contentType: "application/json", body: '{"ok":false,"refused":"full"}' }));
  await openPicker(s);
  assert.match(readNotepad(s.project).text, /now it has words/, "saved before the picker opens");
  await send(s);
  await status(s).getByText("This note could not be sent: the board would pass 200 pictures.").waitFor();
  assert.deepEqual(boards(s), []);
});

test("with nothing open last it starts on the running feature's newest board, and a new one lands there", async (t) => {
  const s = await session(t, { specDir: "specs/export" });
  for (const title of ["Older", "Newer"]) store.createBoard(rootOf(s), { title, feature: "export" });
  store.createBoard(rootOf(s), { title: "Elsewhere" });
  const at = (title, minutes) => {
    const time = new Date(Date.now() - minutes * 60000);
    fs.utimesSync(boards(s).find((b) => b.title === title).file, time, time);
  };
  at("Older", 20);
  at("Newer", 10);
  makeTab(s, "Ideas");
  await openNotepad(s);
  await openPicker(s);
  assert.equal(await chosen(s), "Newer");
  await row(s, 'New board "Ideas"').click();
  await send(s);
  await picker(s).waitFor({ state: "hidden" });
  assert.equal(boards(s).find((b) => b.title === "Ideas").feature, "export");
});
