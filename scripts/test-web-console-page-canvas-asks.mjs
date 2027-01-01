// Page tests for the ready-made asks about canvas boards: in the console's Ask,
// in the canvas's Ask and behind Ideas, on an empty board and in New board's
// menu. A press fills the box and never sends.
// Run with:
// npm run test:page -- scripts/test-web-console-page-canvas-asks.mjs

import fs from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { boxValue, fillBox, openSession, pageSuite, sendAsk } from "./page-test-helpers.mjs";
import { until } from "./web-console-test-helpers.mjs";

// Loaded after the helpers, which point it at the throwaway folder.
const store = await import("../src/web-console/board-store.mjs");

const suite = pageSuite(test);
const QUESTION = { items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name." }], agent: { status: "waiting" } };
const KEY_DOCS = "Look through the docs, plans and designs we have already built in this project, and lay out the most important ones on a new board for me.";

const rootOf = (s) => fs.realpathSync.native(s.project);
const box = (s) => s.page.locator("#ask-input");
const asks = (where) => where.locator("[data-ask]");
const emptyStarters = (s) => s.page.locator(".cv-empty-starters button");
const beside = (s) => s.page.locator("#canvas-ask-body");
const typed = (s, value) => until(async () => (await boxValue(box(s))) === value);

// Every message the page sends, which is none for a press.
function watchSends(s) {
  const sent = [];
  s.page.on("request", (r) => r.method() === "POST" && /\/chat$/.test(new URL(r.url()).pathname) && sent.push(r.url()));
  return sent;
}

async function session(t, { workflow = "quick-task" } = {}) {
  const s = await openSession(await suite.browser(), { t, workflow, payload: workflow === "setup" ? undefined : QUESTION });
  return Object.assign(s, { sent: watchSends(s) });
}

const openAskTab = (s) => s.page.locator("nav").getByRole("button", { name: "Ask", exact: true }).click();

async function openCanvas(s) {
  await s.page.click("#btn-canvas");
  await s.page.locator("#canvas-modal[open]").waitFor();
}

// A board opened in its tab, through the Boards panel.
async function openBoard(s, title, ops = []) {
  const { id } = store.createBoard(rootOf(s), { title }).board.meta;
  if (ops.length) store.saveOps(rootOf(s), id, { fingerprint: store.readBoard(rootOf(s), id).fingerprint, ops, by: "page" });
  await openCanvas(s);
  if (!(await s.page.locator("#canvas-list").isVisible())) await s.page.click("#canvas-boards");
  await s.page.locator("#canvas-list .cv-row-open", { hasText: title }).last().click();
  await s.page.waitForFunction((t) => document.querySelector('#canvas-tabs [aria-selected="true"]')?.textContent === t, title);
  return id;
}

const openBeside = async (s) => {
  if (!(await s.page.locator("#canvas-ask").isVisible())) await s.page.click("#canvas-ask-open");
  await box(s).waitFor();
};

test("the console's Ask offers the board asks after two questions, and a starter opens the canvas with the words", async (t) => {
  const s = await session(t);
  await openAskTab(s);
  const chips = s.page.locator(".ask-starters button");
  assert.deepEqual((await chips.evaluateAll((all) => all.map((b) => b.dataset.ask ?? ""))).slice(0, 5), ["", "", "step", "key-docs", ""]);

  await asks(s.page).first().click();
  await typed(s, "Sketch this change on a board before building it.");
  assert.equal(await s.page.locator("#canvas-modal[open]").count(), 0, "the step's own ask stays here");

  await asks(s.page).nth(1).click();
  await s.page.locator("#canvas-modal[open]").waitFor();
  await beside(s).locator("#ask-input").waitFor();
  await typed(s, `Sketch this change on a board before building it.\n${KEY_DOCS}`);
  await s.page.keyboard.type("!");
  await typed(s, `Sketch this change on a board before building it.\n${KEY_DOCS}!`);
  assert.deepEqual(s.sent, []);
});

test("an empty board offers the starters, which fill Ask beside it, and they leave with the first card", async (t) => {
  const s = await session(t);
  const id = await openBoard(s, "Empty one");
  await until(async () => (await emptyStarters(s).count()) === 2);
  assert.deepEqual(await emptyStarters(s).allTextContents(), ["The project's key docs", "How the project fits together"]);

  await emptyStarters(s).first().click();
  await beside(s).locator("#ask-input").waitFor();
  await typed(s, KEY_DOCS.replace("on a new board", "on this board"));
  assert.deepEqual(await asks(beside(s)).evaluateAll((all) => all.map((b) => b.dataset.ask)), ["key-docs", "project-map"]);
  assert.ok(await s.page.locator("#canvas-ask").evaluate((n) => n.scrollWidth <= n.clientWidth), "the asks fit the panel");

  await fillBox(box(s), "Keep this");
  await asks(beside(s)).first().click();
  await typed(s, `Keep this\n${KEY_DOCS.replace("on a new board", "on this board")}`);

  store.saveOps(rootOf(s), id, { fingerprint: store.readBoard(rootOf(s), id).fingerprint, ops: [{ op: "add", kind: "text", text: "First" }], by: "page" });
  await until(async () => (await emptyStarters(s).count()) === 0);
  await until(async () => (await asks(beside(s)).first().getAttribute("data-ask")) === "group");
  assert.deepEqual(s.sent, []);
});

test("New board's menu offers the starters, which fill the box and make no board", async (t) => {
  const s = await session(t);
  await openCanvas(s);
  if (!(await s.page.locator("#canvas-list").isVisible())) await s.page.click("#canvas-boards");
  await s.page.locator('[data-focus="new-board"]').click();
  assert.deepEqual(await s.page.locator("#canvas-list-new .cv-menu-item").allTextContents(), ["Blank", "The project's key docs", "How the project fits together"]);
  await s.page.locator('[data-focus="new-key-docs"]').click();
  await beside(s).locator("#ask-input").waitFor();
  await typed(s, KEY_DOCS);
  assert.equal(store.listBoards(rootOf(s)).length, 0);
  assert.deepEqual(s.sent, []);
});

test("once the conversation starts the asks fold behind Ideas, which Escape and a press close", async (t) => {
  const s = await session(t);
  await openBoard(s, "With cards", [{ op: "add", kind: "text", text: "First" }]);
  await openBeside(s);
  assert.equal(await s.page.locator("#ask-ideas").count(), 0);
  await sendAsk(s.page, "What is this?");
  const ideas = s.page.locator("#ask-ideas");
  await ideas.waitFor();
  assert.equal(await asks(beside(s)).count(), 0);

  await ideas.click();
  await until(async () => (await asks(beside(s)).count()) === 2);
  await s.page.keyboard.press("Escape");
  await until(async () => (await asks(beside(s)).count()) === 0);
  assert.equal(await s.page.locator("#canvas-modal[open]").count(), 1, "Escape closed the list, not the canvas");

  await ideas.click();
  await asks(beside(s)).first().click();
  await until(async () => (await asks(beside(s)).count()) === 0);
  assert.match(await boxValue(box(s)), /Group these cards into regions\./);
  assert.equal(s.sent.length, 1, "only the typed message was sent");
});

test("with no agent, neither the empty board nor New board's menu shows a starter", async (t) => {
  const s = await session(t, { workflow: "setup" });
  await openBoard(s, "Empty one");
  assert.equal(await emptyStarters(s).count(), 0);
  await s.page.click("#canvas-boards");
  await s.page.locator('[data-focus="new-board"]').click();
  assert.deepEqual(await s.page.locator("#canvas-list-new .cv-menu-item").allTextContents(), ["Blank"]);
});
