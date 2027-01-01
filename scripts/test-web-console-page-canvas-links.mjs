// Page tests for links between canvas boards and for finished features: a link
// card added, opened and kept up to date, a board that is gone or unreadable,
// a private board linked from a kept one, the Finished section, and a group
// whose spec folder is gone.
// Run with:
// npm run test:page -- scripts/test-web-console-page-canvas-links.mjs
//
// Each test has a project of its own in the file's console home. Boards are
// made through the store.

import { gitInit } from "./skill-script-helpers.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { openSession, pageSuite, tempProject } from "./page-test-helpers.mjs";
import { until } from "./web-console-test-helpers.mjs";

// Loaded after the helpers, which point them at the throwaway folder.
const store = await import("../src/web-console/board-store.mjs");
const moves = await import("../src/web-console/board-moves.mjs");

const suite = pageSuite(test);
const QUESTION = { items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name." }], agent: { status: "waiting" } };

const rootOf = (s) => fs.realpathSync.native(s.project);
const hex = (n) => n.toString(16).padStart(16, "0");
const seen = (s, id) => ({ fingerprint: store.readBoard(rootOf(s), id).fingerprint });
const change = (s, id, ops) => store.saveOps(rootOf(s), id, { ...seen(s, id), ops, by: "page" });
const featureOf = (s, id) => store.readBoard(rootOf(s), id).board.meta.feature ?? "";

function makeBoard(s, title, { feature, ops = [] } = {}) {
  const id = store.createBoard(rootOf(s), { title, feature }).board.meta.id;
  change(s, id, [{ op: "add", kind: "text", id: hex(1), text: title, place: { x: 0, y: 0 } }, ...ops]);
  return id;
}
const linkTo = (n, target, title) => ({ op: "add", kind: "board", id: hex(n), board: target, text: title, place: { x: 0, y: 300 + (n - 2) * 120 } });

async function session(t, { files = {} } = {}) {
  const project = tempProject(files);
  gitInit(project);
  return openSession(await suite.browser(), { t, workflow: "plan", payload: QUESTION, project });
}

// Opens the canvas with this board in the only tab, its origin at 100, 100.
async function openCanvas(s, id) {
  store.saveUi(rootOf(s), { open: [id], last: id, views: { [id]: { x: 100, y: 100, z: 1 } } });
  await s.page.click("#btn-canvas");
  await s.page.locator("#canvas-modal[open]").waitFor();
  await s.page.locator(".cv-card").first().waitFor();
}

const card = (s, n) => s.page.locator(`.cv-card[data-id="${hex(n)}"]`);
const tabOn = (s) => s.page.locator('#canvas-tabs [role="tab"][aria-selected="true"]');
const panel = (s) => s.page.locator("#canvas-list");
const groups = (s) => panel(s).locator(".cv-group-name").allTextContents();
const rowsOf = (s) => panel(s).locator(".cv-row-title").allTextContents();
const has = (locator, text) => locator.filter({ hasText: text }).first().waitFor({ timeout: 8000 });
const waitFor = async (ok, what) => {
  await until(ok, 15000);
  assert.ok(ok(), what);
};

async function openPanel(s) {
  if (!(await panel(s).isVisible())) await s.page.click("#canvas-boards");
  await panel(s).locator(".cv-row, .cv-line").first().waitFor();
}

test("Add, Link to a board puts a card on the board that opens it, and the title follows a rename", async (t) => {
  const s = await session(t);
  const target = makeBoard(s, "File format", { feature: "xsi" });
  const home = makeBoard(s, "Home");
  await openCanvas(s, home);
  const more = s.page.locator("#canvas-tools").getByRole("button", { name: "More", exact: true });
  if (await more.count()) await more.click();
  await s.page.getByRole("button", { name: "Link to a board" }).first().click();
  const box = s.page.locator("#canvas-find-file");
  await has(box.locator("h2"), "Link to a board");
  assert.deepEqual(await box.locator(".cv-find-path").allTextContents(), ["File format (xsi)"], "the open board is left out");
  await box.locator(".cv-find-input").press("Enter");
  await box.waitFor({ state: "hidden" });
  const link = s.page.locator(".cv-card.is-board");
  await has(link, "File format");
  await waitFor(() => store.readBoard(rootOf(s), home).board.nodes.some((n) => n.p2cBoard === target && n.text === "File format" && n.width === 320), "the link was saved");

  change(s, target, [{ op: "board", title: "Data shapes" }]);
  await has(link, "Data shapes");
  await link.getByRole("button", { name: "Open" }).click();
  await has(tabOn(s), "Data shapes");

  await s.page.locator("#canvas-tabs [role=tab]", { hasText: "Home" }).click();
  await has(link, "Data shapes");
  await link.click();
  await s.page.keyboard.press("Enter");
  await has(tabOn(s), "Data shapes");

  // The picker's Recent order is the one on screen, not the last list read.
  const newer = makeBoard(s, "Never opened");
  await s.page.click("#canvas-boards");
  await panel(s).locator(".cv-row-title", { hasText: newer && "Never opened" }).waitFor();
  await panel(s).locator(".cv-row-open", { hasText: "Home" }).first().click();
  await panel(s).waitFor({ state: "hidden" });
  if (await more.count()) await more.click();
  await s.page.getByRole("button", { name: "Link to a board" }).first().click();
  assert.deepEqual(await box.locator(".cv-find-path").allTextContents(), ["Data shapes (xsi)", "Never opened"]);
  await s.page.keyboard.press("Escape");
});

test("a link says when its board is gone or cannot be read, and one to itself does nothing", async (t) => {
  const s = await session(t);
  const torn = makeBoard(s, "Torn");
  const home = makeBoard(s, "Home");
  change(s, home, [linkTo(2, hex(999), "Old name"), linkTo(3, torn, "Torn"), linkTo(4, home, "Home")]);
  fs.appendFileSync(store.readBoard(rootOf(s), torn).file, "<<<<<<< theirs\n");
  await openCanvas(s, home);
  await has(card(s, 2), "This board is gone.");
  await has(card(s, 2), "Old name");
  assert.equal(await card(s, 2).getByRole("button").count(), 0);
  await has(card(s, 3), "This board cannot be read.");
  await card(s, 4).dblclick();
  await card(s, 4).getByRole("button", { name: "Open" }).click();
  await has(tabOn(s), "Home");
  assert.equal(await s.page.locator("#canvas-tabs [role=tab]").count(), 1);
});

test("a private board linked from a kept one is marked only on this machine", async (t) => {
  const s = await session(t);
  const target = makeBoard(s, "Mine");
  const home = makeBoard(s, "Shared", { ops: [linkTo(2, target, "Mine")] });
  moves.keepBoard(rootOf(s), home, seen(s, home));
  await openCanvas(s, home);
  await has(card(s, 2), "only on this machine");
  moves.keepBoard(rootOf(s), target, seen(s, target));
  await card(s, 2).locator(".cv-link-url", { hasText: /^Project$/ }).waitFor({ timeout: 8000 });
});

test("finished boards fold under Finished, closed until opened, and are still found by search and links", async (t) => {
  const s = await session(t, { files: { "specs--completed/old/overview.md": "# Old\n" } });
  const old = makeBoard(s, "Shipped ideas", { feature: "old" });
  const before = fs.readFileSync(store.readBoard(rootOf(s), old).file, "utf8");
  const home = makeBoard(s, "Home", { ops: [linkTo(2, old, "Shipped ideas")] });
  await openCanvas(s, home);
  await has(card(s, 2), "old, finished");
  await openPanel(s);
  const toggle = panel(s).getByRole("button", { name: "Finished (1)" });
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.ok(!(await rowsOf(s)).includes("Shipped ideas"));
  await toggle.click();
  assert.deepEqual((await groups(s)).slice(-2), ["Project (1)", "old (1)"]);
  assert.ok((await rowsOf(s)).includes("Shipped ideas"));
  await s.page.click("#canvas-boards");
  await openPanel(s);
  assert.equal(await toggle.getAttribute("aria-expanded"), "true", "remembered for this visit");

  await panel(s).locator("#canvas-search").fill("shipped");
  await has(panel(s).locator(".cv-row-mark"), "finished");
  await panel(s).locator("#canvas-search").fill("");
  await s.page.click("#canvas-boards");
  // Opened again from its tab, Home is picked and a link to the finished board says so.
  const more = s.page.locator("#canvas-tools").getByRole("button", { name: "More", exact: true });
  if (await more.count()) await more.click();
  await s.page.getByRole("button", { name: "Link to a board" }).first().click();
  assert.deepEqual(await s.page.locator("#canvas-find-file .cv-find-path").allTextContents(), ["Shipped ideas (old, finished)"]);
  await s.page.keyboard.press("Escape");
  await card(s, 2).getByRole("button", { name: "Open" }).click();
  await has(tabOn(s), "Shipped ideas");
  assert.equal(fs.readFileSync(store.readBoard(rootOf(s), old).file, "utf8"), before, "the feature ending writes nothing");

  // A finished group has the same control, in its own menu.
  await openPanel(s);
  await panel(s).getByRole("button", { name: "More for old" }).click();
  await panel(s).locator(".cv-row-menu").getByRole("button", { name: "Project", exact: true }).click();
  await waitFor(() => featureOf(s, old) === "", "the finished board moved to Project");
});

test("a group with no spec folder says so, and Move all to leaves a board the agent holds", async (t) => {
  const s = await session(t, { files: { "specs/next/overview.md": "# Next\n" } });
  const one = makeBoard(s, "One", { feature: "lost" });
  const held = makeBoard(s, "Held", { feature: "lost" });
  const home = makeBoard(s, "Home");
  await openCanvas(s, home);
  let release;
  const holding = store.withBoardLock(rootOf(s), held, "agent", () => new Promise((resolve) => (release = resolve)));
  await openPanel(s);
  await has(panel(s).locator(".cv-group-state"), "no spec folder here");
  const lost = panel(s).locator(".cv-group", { has: s.page.locator(".cv-group-name", { hasText: "lost" }) });
  assert.equal((await lost.textContent()).includes("null"), false, "nothing stray beside the folded control");
  await panel(s).getByRole("button", { name: "Move all to" }).click();
  const menu = panel(s).locator(".cv-row-menu");
  assert.deepEqual(await menu.getByRole("button").allTextContents(), ["Project", "next"]);
  await menu.getByRole("button", { name: "next", exact: true }).click();
  await has(s.page.locator("#canvas-list-note"), "Moved 1 board. 1 stayed: the agent is changing it (Held).");
  assert.deepEqual([featureOf(s, one), featureOf(s, held)], ["next", "lost"]);
  release();
  await holding;
});
