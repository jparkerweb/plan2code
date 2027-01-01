// Page tests for keeping a canvas board with the repository: the switch and its
// words, the marks and the filter, Delete on a kept board, a kept board whose
// file goes away or changes while it is open, and a move that fails.
// Run with:
// npm run test:page -- scripts/test-web-console-page-canvas-keep.mjs
//
// Each test has a project of its own in the file's console home, a git
// repository unless it says otherwise. Boards are made through the store.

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
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2048)]);
const NO_PRIVATE = "Private boards stay with this folder on this machine. Keep a board to take it with the repository.";
const LOST = "This board's file is gone from the project.";
const KEEP = "This moves the board into .plan2code/boards/ in this project, for you to commit.";

const rootOf = (s) => fs.realpathSync.native(s.project);
const keptDir = (s) => path.join(rootOf(s), ".plan2code", "boards");
const hex = (n) => n.toString(16).padStart(16, "0");
const seen = (s, id) => ({ fingerprint: store.readBoard(rootOf(s), id).fingerprint });
const listed = (s, id) => store.listBoards(rootOf(s)).find((b) => b.id === id);
const keepIt = (s, id) => moves.keepBoard(rootOf(s), id, seen(s, id));

function makeBoard(s, title, { pictures = 0, texts = ["Card 1"], kept = false } = {}) {
  const id = store.createBoard(rootOf(s), { title }).board.meta.id;
  const ops = texts.map((text, n) => ({ op: "add", kind: "text", id: hex(n + 1), text, place: { x: n * 400, y: 0 } }));
  for (let n = 0; n < pictures; n++) {
    const { file } = store.addPicture(rootOf(s), id, Buffer.concat([JPEG, Buffer.from(`${title} ${n}`)]));
    ops.push({ op: "add", kind: "image", file, place: { x: n * 400, y: 400 } });
  }
  store.saveOps(rootOf(s), id, { ...seen(s, id), ops, by: "page" });
  if (kept) keepIt(s, id);
  return id;
}

async function session(t, { repo = true, files = {} } = {}) {
  const project = tempProject(files);
  const git = repo ? gitInit(project) : null;
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: QUESTION, project });
  s.git = git;
  return s;
}

// Opens the canvas with this board in the only tab, its origin at 100, 100.
async function openCanvas(s, id) {
  if (id) store.saveUi(rootOf(s), { open: [id], last: id, views: { [id]: { x: 100, y: 100, z: 1 } } });
  await s.page.click("#btn-canvas");
  await s.page.locator("#canvas-modal[open]").waitFor();
  if (id) await s.page.locator(".cv-card").first().waitFor();
}

const panel = (s) => s.page.locator("#canvas-list");
const strip = (s) => s.page.locator("#canvas-lock");
const tabs = (s) => s.page.locator('#canvas-tabs [role="tab"]');
const card = (s, n) => s.page.locator(`.cv-card[data-id="${hex(n)}"]`);
const menu = (s) => panel(s).locator(".cv-row-menu");
const rowOf = (s, title) => panel(s).locator(".cv-row", { has: s.page.locator(".cv-row-title", { hasText: title }) }).last();
const marks = (s, title) => rowOf(s, title).locator(".cv-row-mark").allTextContents();
const titles = (s) => panel(s).locator(".cv-row-title").allTextContents();

async function openPanel(s) {
  if (!(await panel(s).isVisible())) await s.page.click("#canvas-boards");
  await panel(s).locator(".cv-row, .cv-line").first().waitFor();
}

async function rowAction(s, title, action) {
  await openPanel(s);
  await panel(s).getByRole("button", { name: `Rename, move or delete ${title}` }).last().click();
  await menu(s).getByRole("button", { name: action, exact: true }).click();
}

// The words of a row's step, once the server has said its part.
async function stepWords(s, button) {
  await menu(s).locator(`button:not([aria-disabled])`, { hasText: button }).waitFor();
  return menu(s).locator(".cv-line").allTextContents();
}

const waitFor = async (ok, what) => {
  await until(ok, 15000);
  assert.ok(ok(), what);
};

test("Keep moves a board and its picture into the project, and Stop keeping brings them back", async (t) => {
  const s = await session(t);
  const id = makeBoard(s, "Ideas", { pictures: 1 });
  await openCanvas(s, id);
  await card(s, 1).click();
  await rowAction(s, "Ideas", "Keep with the project");
  assert.deepEqual(await stepWords(s, "Keep with the project"), [KEEP, "1 picture goes along (2 KB)."]);
  assert.equal(await s.page.evaluate(() => document.activeElement.textContent), "Cancel", "the safe button comes first");
  await menu(s).getByRole("button", { name: "Keep with the project" }).click();
  await waitFor(() => listed(s, id)?.kept === true, "the board was kept");
  assert.deepEqual(fs.readdirSync(keptDir(s)).sort(), [`${id}.pictures`, "ideas.canvas"]);
  await panel(s).locator(".cv-row-mark").first().waitFor();
  assert.deepEqual(await marks(s, "Ideas"), ["kept", "changes to commit"]);
  assert.equal(await tabs(s).first().getAttribute("title"), "Ideas (kept, changes to commit)");
  await s.page.click("#canvas-boards");
  assert.equal(await card(s, 1).evaluate((c) => c.classList.contains("is-selected")), true, "it stays open, with its selection");

  await rowAction(s, "Ideas", "Stop keeping");
  assert.deepEqual(await stepWords(s, "Stop keeping"), ["This moves the board back to this machine only. Others still have it until you commit and push the removal."]);
  await menu(s).getByRole("button", { name: "Stop keeping" }).click();
  await waitFor(() => listed(s, id)?.kept === false, "the board went back");
  await panel(s).locator(".cv-row-mark").first().waitFor({ state: "detached" });
  assert.equal(await tabs(s).count(), 1);
  assert.equal(await strip(s).isHidden(), true);
});

test("a card being typed in is saved before the board is kept", async (t) => {
  const s = await session(t);
  const id = makeBoard(s, "Typed");
  await openCanvas(s, id);
  await card(s, 1).dblclick();
  await card(s, 1).locator(".cm-content").waitFor();
  // The save is held on its way, and Keep waits for it.
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let asked = 0;
  await s.page.route(/\/board\/ops$/, async (route) => {
    await held;
    await route.continue();
  });
  s.page.on("request", (r) => r.method() === "POST" && /\/board\/keep$/.test(r.url()) && asked++);
  await s.page.keyboard.type(" and more");
  await rowAction(s, "Typed", "Keep with the project");
  await stepWords(s, "Keep with the project");
  await menu(s).getByRole("button", { name: "Keep with the project" }).click();
  await s.page.waitForTimeout(500);
  assert.equal(asked, 0, "no move is asked for while a change is on its way");
  assert.equal(listed(s, id).kept, false);
  release();
  await waitFor(() => listed(s, id)?.kept === true, "the board was kept");
  assert.match(fs.readFileSync(listed(s, id).file, "utf8"), /Card 1 and more/);
});

test("Keep warns first when git takes no file from the folder, or there is no git, and still works", async (t) => {
  const ignoring = await session(t, { files: { ".gitignore": ".plan2code/\n" } });
  const id = makeBoard(ignoring, "Ignored");
  await openCanvas(ignoring, id);
  await rowAction(ignoring, "Ignored", "Keep with the project");
  assert.deepEqual(await stepWords(ignoring, "Keep with the project"), ["Git does not take files from this folder here, so the board will not reach anyone else.", KEEP]);
  await menu(ignoring).getByRole("button", { name: "Keep with the project" }).click();
  await waitFor(() => listed(ignoring, id)?.kept === true, "the board was kept");
  await panel(ignoring).locator(".cv-row-mark").first().waitFor();
  assert.deepEqual(await marks(ignoring, "Ignored"), ["kept", "only on this machine"]);

  const bare = await session(t, { repo: false });
  const other = makeBoard(bare, "No git");
  await openCanvas(bare, other);
  await rowAction(bare, "No git", "Keep with the project");
  assert.deepEqual(await stepWords(bare, "Keep with the project"), ["This project is not a git repository, so the board will not reach anyone else.", KEEP]);
});

test("the filter narrows Recent, the groups and the search, and goes back to All", async (t) => {
  const s = await session(t);
  const shared = makeBoard(s, "Shared plan", { kept: true });
  const own = makeBoard(s, "Own plan");
  store.saveUi(rootOf(s), { recent: [shared, own] });
  await openCanvas(s, own);
  await openPanel(s);
  const filter = s.page.locator("#canvas-filter");
  const pick = (name) => filter.getByRole("button", { name, exact: true }).click();
  await pick("Kept");
  assert.deepEqual([...new Set(await titles(s))], ["Shared plan"]);
  await pick("Private");
  assert.deepEqual([...new Set(await titles(s))], ["Own plan"]);
  assert.equal(await panel(s).getByText(NO_PRIVATE).count(), 0);
  await s.page.locator("#canvas-search").fill("Shared");
  await panel(s).getByText("No private boards.").waitFor();
  await pick("Kept");
  assert.deepEqual(await titles(s), ["Shared plan"]);
  await s.page.locator("#canvas-search").fill("Own");
  await panel(s).getByText("No kept boards.").waitFor();
  await s.page.click("#canvas-boards");
  await openPanel(s);
  assert.equal(await filter.getByRole("button", { name: "All", exact: true }).getAttribute("aria-pressed"), "true");
  assert.equal([...new Set(await titles(s))].length, 2);
});

test("with kept boards only there is no filter, and a line says where private boards stay", async (t) => {
  const s = await session(t);
  const id = makeBoard(s, "Only kept", { kept: true });
  await openCanvas(s, id);
  await openPanel(s);
  await panel(s).getByText(NO_PRIVATE).waitFor();
  assert.equal(await s.page.locator("#canvas-filter").isHidden(), true);
  assert.equal(await s.page.locator("#canvas-groups > :first-child").textContent(), NO_PRIVATE, "above the groups");
});

test("Delete says what it means for a private board, a committed one and one git never had", async (t) => {
  const s = await session(t);
  const committed = makeBoard(s, "Committed", { kept: true });
  s.git("add", ".plan2code");
  s.git("commit", "-q", "-m", "board");
  makeBoard(s, "Never", { kept: true });
  const own = makeBoard(s, "Mine");
  await openCanvas(s, own);
  const asked = async (title) => {
    await rowAction(s, title, "Delete");
    const words = await stepWords(s, "Delete");
    await menu(s).getByRole("button", { name: "Keep", exact: true }).click();
    return words;
  };
  assert.deepEqual(await asked("Mine"), ["Delete this board and its pictures? This cannot be undone."]);
  const ask = "Delete this board and its pictures from the project?";
  assert.deepEqual(await asked("Committed"), [ask, "Others still have it until you commit and push the removal."]);
  assert.deepEqual(await asked("Never"), [ask, "Git never had this board, so nothing can bring it back."]);

  // One that is open goes, tab and all: the person asked, so nothing is held.
  await openRow(s, "Committed");
  await rowAction(s, "Committed", "Delete");
  await stepWords(s, "Delete");
  await menu(s).getByRole("button", { name: "Delete", exact: true }).click();
  await waitFor(() => !listed(s, committed), "the board is deleted");
  await until(async () => (await tabs(s).count()) === 1, 10000);
  assert.equal(await tabs(s).count(), 1);
  assert.equal(await strip(s).isHidden(), true);
});

async function openRow(s, title) {
  await openPanel(s);
  await panel(s).locator(".cv-row-open", { hasText: title }).last().click();
  await s.page.waitForFunction((t) => document.querySelector('#canvas-tabs [aria-selected="true"]')?.textContent === t, title);
}

test("a kept board whose file goes away keeps its tab, and Save a private copy brings its pictures and the typed words", async (t) => {
  const s = await session(t);
  const id = makeBoard(s, "Lost", { pictures: 1, kept: true });
  await openCanvas(s, id);
  await card(s, 1).dblclick();
  await card(s, 1).locator(".cm-content").waitFor();
  await s.page.keyboard.type(" typed");
  fs.rmSync(keptDir(s), { recursive: true, force: true }); // a branch switch
  await strip(s).getByText(LOST).waitFor();
  assert.equal(await tabs(s).count(), 1);
  await card(s, 1).getByText("Card 1 typed").waitFor();
  assert.equal(await s.page.locator("#canvas-tools").getByRole("button", { name: "Text card" }).getAttribute("aria-disabled"), "true", "it is read only");

  await strip(s).getByRole("button", { name: "Save a private copy" }).click();
  await strip(s).waitFor({ state: "hidden" });
  const made = store.listBoards(rootOf(s));
  assert.deepEqual(made.map((b) => [b.title, b.kept, b.id === id]), [["Lost", false, false]]);
  const copy = store.readBoard(rootOf(s), made[0].id).board;
  assert.equal(copy.nodes[0].text, "Card 1 typed");
  const picture = copy.nodes.find((n) => n.type === "file").file;
  assert.ok(picture.startsWith(`${made[0].id}.pictures/`));
  assert.ok(fs.existsSync(path.join(store.boardsDir(rootOf(s)), picture)), "the picture is there");
  assert.equal(await tabs(s).count(), 1);
  assert.equal(await s.page.locator(".cv-kept").count(), 0);
});

test("words typed as the file goes away stay on a lost board, and are saved when it comes back", async (t) => {
  const s = await session(t);
  const id = makeBoard(s, "Words", { kept: true });
  await openCanvas(s, id);
  await card(s, 1).dblclick();
  await card(s, 1).locator(".cm-content").waitFor();
  await s.page.keyboard.type(" typed");
  const file = listed(s, id).file;
  const aside = `${file}.aside`;
  fs.renameSync(file, aside);
  await strip(s).getByText(LOST).waitFor();
  await card(s, 1).getByText("Card 1 typed").waitFor();
  await s.page.waitForTimeout(2500); // past the page's own check
  assert.equal(await strip(s).isVisible(), true);
  assert.equal(await s.page.locator("#canvas-tools").getByRole("button", { name: "Text card" }).getAttribute("aria-disabled"), "true");

  // Closing the canvas is not closing the tab: the copy is still there.
  await s.page.click("#canvas-back");
  await s.page.click("#btn-canvas");
  await strip(s).getByText(LOST).waitFor();
  await card(s, 1).getByText("Card 1 typed").waitFor();

  fs.renameSync(aside, file);
  await strip(s).waitFor({ state: "hidden" });
  await waitFor(() => /Card 1 typed/.test(fs.readFileSync(file, "utf8")), "the words reached the file");
});

test("a kept board in a tab not looked at keeps its tab too, and a missing picture is counted", async (t) => {
  const s = await session(t);
  const id = makeBoard(s, "Behind", { pictures: 1, kept: true });
  const front = makeBoard(s, "Front");
  store.saveUi(rootOf(s), { open: [id, front], last: front });
  // The safety copy is made when the page reads the board.
  const read = s.page.waitForResponse((r) => r.url().includes(`board?id=${id}`));
  await openCanvas(s);
  await read;
  fs.rmSync(keptDir(s), { recursive: true, force: true });
  fs.rmSync(path.join(store.localDir(rootOf(s)), `${id}.held`), { recursive: true, force: true });
  await tabs(s).filter({ hasText: "Behind" }).click();
  await strip(s).getByText(LOST).waitFor();
  assert.equal(await tabs(s).count(), 2);
  await strip(s).getByRole("button", { name: "Save a private copy" }).click();
  await s.page.getByText("1 picture could not be brought along.").waitFor();
});

test("a kept board whose file comes back is live again, and Close lets a lost one go", async (t) => {
  const s = await session(t);
  const id = makeBoard(s, "Back", { kept: true });
  await openCanvas(s, id);
  const file = listed(s, id).file;
  const aside = `${file}.aside`;
  fs.renameSync(file, aside);
  await strip(s).getByText(LOST).waitFor();
  fs.renameSync(aside, file);
  await strip(s).waitFor({ state: "hidden" });
  assert.equal(await s.page.locator("#canvas-tools").getByRole("button", { name: "Text card" }).getAttribute("aria-disabled"), null);

  fs.rmSync(file);
  await strip(s).getByText(LOST).waitFor();
  await strip(s).getByRole("button", { name: "Close" }).click();
  await until(async () => (await tabs(s).count()) === 0, 10000);
  assert.equal(await tabs(s).count(), 0);
  assert.equal(store.listBoards(rootOf(s)).length, 0);
});

test("a private board deleted elsewhere still closes its tab", async (t) => {
  const s = await session(t);
  const id = makeBoard(s, "Private one");
  await openCanvas(s, id);
  store.deleteBoard(rootOf(s), id);
  await until(async () => (await tabs(s).count()) === 0, 15000);
  assert.equal(await tabs(s).count(), 0);
  assert.equal(await strip(s).isHidden(), true);
});

test("a change pulled into an open kept board is redrawn in place, with the view, the selection and the scroll kept", async (t) => {
  const s = await session(t);
  const long = Array(40).fill("A long card.").join("\n\n");
  const id = makeBoard(s, "Pulled", { texts: ["Card 1", long], kept: true });
  await openCanvas(s, id);
  await card(s, 1).click();
  const body = card(s, 2).locator(".cv-card-body");
  await scrollCard(body, 90);
  const view = () => s.page.evaluate(() => document.querySelector(".cv-layer").style.transform);
  const before = await view();
  const file = listed(s, id).file;
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("Card 1", "Card pulled").replace("A long card.", "A pulled line."));
  await card(s, 1).getByText("Card pulled").waitFor();
  await card(s, 2).getByText("A pulled line.").waitFor();
  assert.equal(await view(), before);
  assert.equal(await card(s, 1).evaluate((c) => c.classList.contains("is-selected")), true);
  assert.equal(await body.evaluate((b) => b.scrollTop), 90);
});

test("a move that fails says so in one line, with the server's reason", async (t) => {
  const s = await session(t);
  const id = makeBoard(s, "Stuck");
  await openCanvas(s, id);
  await s.page.route(/\/board\/keep$/, (route) =>
    route.request().method() === "POST" ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ ok: false, error: "The disk is full." }) }) : route.continue()
  );
  await rowAction(s, "Stuck", "Keep with the project");
  await stepWords(s, "Keep with the project");
  await menu(s).getByRole("button", { name: "Keep with the project" }).click();
  await s.page.getByText("This board could not be kept. The disk is full.").waitFor();
  assert.equal(listed(s, id).kept, false);
});

test("words the agent's lock caught before the file went away are shown with the private copy", async (t) => {
  const s = await session(t);
  const id = makeBoard(s, "Caught", { kept: true });
  await openCanvas(s, id);
  await card(s, 1).dblclick();
  await card(s, 1).locator(".cm-content").waitFor();
  let release;
  const held = store.withBoardLock(rootOf(s), id, "agent", () => new Promise((resolve) => (release = resolve)));
  t.after(() => {
    release();
    return held;
  });
  await s.page.keyboard.type(" mine");
  await card(s, 1).locator(".cm-content").waitFor({ state: "detached" });
  fs.rmSync(keptDir(s), { recursive: true, force: true });
  await strip(s).getByText(LOST).waitFor();
  await strip(s).getByRole("button", { name: "Save a private copy" }).click();
  await strip(s).waitFor({ state: "hidden" });
  assert.equal(await s.page.locator(".cv-kept").getByRole("textbox").inputValue(), "Card 1 mine");
});

test("a lost board whose file comes back and goes again with the canvas closed is still held", async (t) => {
  const s = await session(t);
  const id = makeBoard(s, "Twice", { kept: true });
  await openCanvas(s, id);
  const file = listed(s, id).file;
  const aside = `${file}.aside`;
  fs.renameSync(file, aside);
  await strip(s).getByText(LOST).waitFor();
  await s.page.click("#canvas-back");
  const read = s.page.waitForResponse((r) => r.url().includes(`board?id=${id}`) && r.status() === 200);
  fs.renameSync(aside, file);
  await read;
  await s.page.waitForTimeout(500); // for the answer to be taken
  fs.rmSync(file);
  await s.page.waitForTimeout(2500); // no request follows with the canvas closed: this is for the event
  await s.page.click("#btn-canvas");
  await strip(s).getByText(LOST).waitFor();
  await card(s, 1).getByText("Card 1").waitFor();
});

test("opening a thirteenth tab never pushes out a lost board's tab", async (t) => {
  const s = await session(t);
  const id = makeBoard(s, "Held", { kept: true });
  const others = Array.from({ length: 11 }, (_, n) => makeBoard(s, `Other ${n}`));
  makeBoard(s, "Thirteenth");
  store.saveUi(rootOf(s), { open: [id, ...others], last: id });
  await openCanvas(s);
  await card(s, 1).waitFor();
  fs.rmSync(keptDir(s), { recursive: true, force: true });
  await strip(s).getByText(LOST).waitFor();
  await openRow(s, "Thirteenth");
  const more = s.page.locator('#canvas-more [data-focus="more"]');
  if (await more.count()) await more.click();
  assert.equal(await s.page.locator(`[data-focus="tab:${id}"], [data-focus="more:${id}"]`).count(), 1);
});
