// Page tests for the Canvas screen: the top bar's button, the full-screen
// dialog and its way back, tabs, the Boards panel (groups, search, new, rename,
// move, delete), Escape, changes made on disk, and the fit at 960 by 600.
// Run with:
// npm run test:page -- scripts/test-web-console-page-canvas.mjs
//
// Each test drives the real console in a real Chrome or Edge through
// scripts/page-test-helpers.mjs. Boards land in the file's throwaway BOARDS_DIR.

import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { drawn, openSession, pageSuite, skipWake, stylesOf, tempProject, textOf } from "./page-test-helpers.mjs";
import { HOME, ROOT, until } from "./web-console-test-helpers.mjs";

// Loaded after the helpers, which point it at the throwaway folder.
const store = await import("../src/web-console/board-store.mjs");

const suite = pageSuite(test);

const QUESTION = {
  items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name for the export." }],
  agent: { status: "waiting" },
};

const dialog = (s) => s.page.locator("#canvas-modal");
const panel = (s) => s.page.locator("#canvas-list");
const tabs = (s) => s.page.locator('#canvas-tabs [role="tab"]');
const activeTab = (s) => s.page.locator('#canvas-tabs [role="tab"][aria-selected="true"]');
const nameBox = (s) => s.page.locator("#canvas-modal .cv-name");
const note = (s) => s.page.locator("#canvas-note");
const group = (s, name) => s.page.locator(".cv-group", { has: s.page.locator(".cv-group-name", { hasText: name }) });
const rowTitles = (where) => where.locator(".cv-row-title").allTextContents();

// Sessions run in the real path of their folder, which a temp folder's own spelling may not be.
const rootOf = (s) => fs.realpathSync.native(s.project);
const make = (s, title, more = {}) => store.createBoard(rootOf(s), { title, ...more }).board.meta.id;
const titlesOnDisk = (s) => store.listBoards(rootOf(s)).map((b) => b.title).sort();
const byTitle = (s, title) => store.listBoards(rootOf(s)).find((b) => b.title === title);
const change = (s, id, ops) => store.saveOps(rootOf(s), id, { fingerprint: store.readBoard(rootOf(s), id).fingerprint, ops, by: "page" });

async function session(t, { workflow = "plan", ...more } = {}) {
  return openSession(await suite.browser(), { t, workflow, payload: workflow === "dashboard" ? undefined : QUESTION, ...more });
}

async function openCanvas(s) {
  await s.page.click("#btn-canvas");
  await s.page.locator("#canvas-modal[open]").waitFor();
}

async function openPanel(s) {
  if (!(await panel(s).isVisible())) await s.page.click("#canvas-boards");
  await panel(s).waitFor();
}

const openRow = async (s, title) => {
  await openPanel(s);
  await panel(s).locator(".cv-row-open", { hasText: title }).last().click();
  await s.page.waitForFunction((t) => document.querySelector('#canvas-tabs [aria-selected="true"]')?.textContent === t, title);
};

// A row's menu, one button in it.
async function rowAction(s, title, action) {
  await openPanel(s);
  await panel(s).getByRole("button", { name: `Rename, move or delete ${title}` }).last().click();
  await panel(s).locator(".cv-row-menu").getByRole("button", { name: action, exact: true }).click();
}

// Where the keyboard goes when the row it was on is gone.
const focusOnSearch = (s) => s.page.waitForFunction(() => document.activeElement?.id === "canvas-search");

for (const workflow of ["dashboard", "plan"]) {
  test(`${workflow}: Canvas sits directly left of Notebook, and < Console goes back to the page as it was`, async (t) => {
    // Past the first-run dialogs, which would cover the button.
    const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, "version.json"), "utf8"));
    fs.writeFileSync(path.join(HOME, "looks.json"), JSON.stringify({ looks: { welcomeSeen: true, whatsNewSeen: version } }));
    const s = await session(t, { workflow });
    if (workflow === "dashboard") await skipWake(s.page);
    assert.equal(await s.page.evaluate(() => document.getElementById("btn-canvas").nextElementSibling.id), "btn-notepad");
    const [canvas, notebook] = [await s.page.locator("#btn-canvas").boundingBox(), await s.page.locator("#btn-notepad").boundingBox()];
    assert.ok(canvas.x + canvas.width <= notebook.x && Math.abs(canvas.y - notebook.y) < 1, "side by side on one line");
    const before = await s.page.locator("#main").innerHTML();
    await openCanvas(s);
    const box = await dialog(s).boundingBox();
    assert.deepEqual(box, { x: 0, y: 0, width: 1280, height: 800 }, "it fills the window");
    await s.page.getByRole("button", { name: "< Console" }).click();
    await dialog(s).waitFor({ state: "hidden" });
    assert.equal(await s.page.locator("#main").innerHTML(), before, "the page behind is as it was");
    assert.equal(await s.page.evaluate(() => document.activeElement.id), "btn-canvas");
  });
}

test("with no boards the panel opens by itself; New board makes one, opens its tab and starts its name", async (t) => {
  const project = tempProject({ "specs/audit/overview.md": "# Audit\n" });
  const s = await session(t, { project, open: ["--spec", "specs/audit"] });
  await openCanvas(s);
  await panel(s).getByText("Private boards stay with this folder on this machine.").waitFor();
  assert.equal(await s.page.evaluate(() => document.activeElement.id), "canvas-search");
  await panel(s).getByRole("button", { name: "+ New board" }).click();
  await panel(s).getByRole("button", { name: "Blank" }).click();
  await nameBox(s).waitFor();
  assert.equal(await panel(s).isVisible(), false);
  assert.equal(byTitle(s, "Untitled board").feature, "audit", "it lands under the spec being worked on");
  await s.page.getByText("Nothing on this board yet.").waitFor();
  await s.page.getByText("Add a card from the strip on the left, or ask the agent to lay something out.").waitFor();
  // The name is selected, so typing replaces it.
  await s.page.keyboard.type("First ideas");
  await s.page.keyboard.press("Enter");
  await activeTab(s).getByText("First ideas").waitFor();
  assert.deepEqual(titlesOnDisk(s), ["First ideas"]);

  // The + in the bar makes one directly; clicking elsewhere keeps a typed name.
  await s.page.click("#canvas-new");
  await nameBox(s).waitFor();
  await s.page.keyboard.type("Second ideas");
  await tabs(s).getByText("First ideas").click();
  // A listing taken while the file is being renamed can miss it, so the whole list is waited for.
  let listed;
  await until(() => (listed = titlesOnDisk(s)).join() === "First ideas,Second ideas", 5000);
  assert.deepEqual(listed, ["First ideas", "Second ideas"]);
  assert.equal(await textOf(activeTab(s)), "First ideas", "the click still picked the tab");
});

test("an agent post leaves the open canvas, its tabs and its board alone", async (t) => {
  const s = await session(t);
  make(s, "Kept open");
  make(s, "Beside it");
  await openCanvas(s);
  await openRow(s, "Kept open");
  await openRow(s, "Beside it");
  await s.page.evaluate(() => (document.querySelector("#canvas-tabs .cv-tab").dataset.mark = "same"));
  s.post({ items: [{ id: "q2", kind: "choice", title: "Which format", body: "Which one?", options: [{ text: "CSV" }, { text: "JSON" }] }] });
  await s.page.waitForFunction(() => document.querySelector(".sidebar, #sidebar")?.textContent.includes("Which format"));
  assert.equal(await dialog(s).evaluate((d) => d.open), true);
  assert.deepEqual(await tabs(s).allTextContents(), ["Kept open", "Beside it"]);
  assert.equal(await textOf(activeTab(s)), "Beside it");
  assert.equal(await s.page.evaluate(() => document.querySelector("#canvas-tabs .cv-tab").dataset.mark), "same", "not even redrawn");
});

test("Escape closes the innermost open thing, and never the canvas", async (t) => {
  const s = await session(t);
  make(s, "Stays");
  await openCanvas(s);
  await openRow(s, "Stays");
  await openPanel(s);
  await panel(s).getByRole("button", { name: "Rename, move or delete Stays" }).last().click();
  await panel(s).locator(".cv-row-menu").waitFor();
  await s.page.keyboard.press("Escape");
  await panel(s).locator(".cv-row-menu").waitFor({ state: "detached" });
  assert.equal(await panel(s).isVisible(), true, "the menu first");
  await s.page.keyboard.press("Escape");
  await panel(s).waitFor({ state: "hidden" });
  for (let i = 0; i < 3; i++) await s.page.keyboard.press("Escape");
  await activeTab(s).dblclick();
  await nameBox(s).fill("Not this");
  await s.page.keyboard.press("Escape");
  await nameBox(s).waitFor({ state: "detached" });
  assert.equal(await dialog(s).evaluate((d) => d.open), true);
  assert.deepEqual(titlesOnDisk(s), ["Stays"], "Escape drops a typed name");

  // A refused title still says why when the click that ends it closes the panel.
  await rowAction(s, "Stays", "Rename");
  await nameBox(s).fill(" ");
  await s.page.mouse.click(900, 400);
  await panel(s).waitFor({ state: "hidden" });
  await note(s).getByText("Give the board a title.").waitFor();
  // And when it opens the panel.
  await activeTab(s).dblclick();
  await nameBox(s).fill(" ");
  await s.page.click("#canvas-boards");
  await panel(s).getByText("Give the board a title.").waitFor();

  // A click outside the panel closes it too.
  await openPanel(s);
  await s.page.mouse.click(900, 400);
  await panel(s).waitFor({ state: "hidden" });
});

test("rename, move and delete from the panel each change the list", async (t) => {
  const project = tempProject({ "specs/audit/overview.md": "# Audit\n" });
  const s = await session(t, { project });
  make(s, "Plain");
  make(s, "Other");
  await openCanvas(s);
  await openPanel(s);
  await group(s, "Project (2)").waitFor();

  await rowAction(s, "Plain", "Rename");
  for (const [bad, line] of [["  ", "Give the board a title."], ["x".repeat(81), "Use 80 characters or fewer."]]) {
    await nameBox(s).fill(bad);
    await s.page.keyboard.press("Enter");
    await panel(s).locator(".cv-name-error", { hasText: line }).waitFor();
  }
  await nameBox(s).fill("Renamed");
  await s.page.keyboard.press("Enter");
  await panel(s).locator(".cv-row-title", { hasText: "Renamed" }).waitFor();
  assert.deepEqual(titlesOnDisk(s), ["Other", "Renamed"]);

  await rowAction(s, "Renamed", "Move to");
  assert.equal(await s.page.evaluate(() => { const g = document.getElementById("canvas-groups"); return g.scrollWidth - g.clientWidth; }), 0, "the menu fits its row");
  await panel(s).locator(".cv-row-menu").getByRole("button", { name: "audit", exact: true }).click();
  await group(s, "audit (1)").waitFor();
  await focusOnSearch(s);
  assert.deepEqual(await rowTitles(group(s, "audit (1)")), ["Renamed"]);
  assert.match(await textOf(group(s, "audit (1)").locator(".cv-group-state")), /\S/, "the spec's state");
  assert.equal(byTitle(s, "Renamed").feature, "audit");
  await rowAction(s, "Renamed", "Move to");
  await panel(s).locator(".cv-row-menu").getByRole("button", { name: "Project", exact: true }).click();
  await group(s, "Project (2)").waitFor();
  assert.equal(byTitle(s, "Renamed").feature, null);

  await openRow(s, "Renamed");
  await rowAction(s, "Renamed", "Delete");
  await panel(s).getByText("Delete this board and its pictures? This cannot be undone.").waitFor();
  await panel(s).getByRole("button", { name: "Keep", exact: true }).click();
  assert.deepEqual(titlesOnDisk(s), ["Other", "Renamed"], "Keep keeps it");
  await rowAction(s, "Renamed", "Delete");
  await panel(s).locator(".cv-row-sure").getByRole("button", { name: "Delete", exact: true }).click();
  await group(s, "Project (1)").waitFor();
  await focusOnSearch(s);
  assert.deepEqual(titlesOnDisk(s), ["Other"]);
  assert.equal(await tabs(s).count(), 0, "its tab goes with it");
});

test("a change the agent's lock refuses says why, and keeps the typed title", async (t) => {
  const s = await session(t);
  const id = make(s, "Held");
  await openCanvas(s);
  await openRow(s, "Held");
  await activeTab(s).dblclick(); // before the lock: no title can be started while the page knows of one
  await nameBox(s).fill("Mine");
  let done;
  const held = store.withBoardLock(rootOf(s), id, "agent", () => new Promise((resolve) => (done = resolve)));
  await s.page.keyboard.press("Enter");
  await dialog(s).locator(".cv-name-error", { hasText: "The agent is changing this board right now" }).waitFor();
  assert.equal(await nameBox(s).inputValue(), "Mine");
  done();
  await held;
  await s.page.keyboard.press("Enter");
  await activeTab(s).getByText("Mine").waitFor();
  assert.deepEqual(titlesOnDisk(s), ["Mine"]);
});

test("search finds a board by its title, and by a card's words with the card's title under it", async (t) => {
  const s = await session(t);
  make(s, "Release plan");
  const id = make(s, "Scratch");
  change(s, id, [{ op: "add", kind: "text", text: "# Pricing\n\nThree tiers" }]);
  await openCanvas(s);
  await openPanel(s);
  await s.page.fill("#canvas-search", "release");
  await s.page.waitForFunction(() => document.querySelectorAll("#canvas-groups .cv-row").length === 1 && !document.querySelector("#canvas-groups .cv-group"));
  assert.deepEqual(await rowTitles(panel(s)), ["Release plan"]);
  await s.page.fill("#canvas-search", "tiers");
  await panel(s).locator(".cv-row-match", { hasText: "Pricing" }).waitFor();
  assert.deepEqual(await rowTitles(panel(s)), ["Scratch"]);
  await s.page.fill("#canvas-search", "nothing like it");
  await panel(s).getByText('No boards match "nothing like it".').waitFor();
  await s.page.fill("#canvas-search", "");
  await group(s, "Project (2)").waitFor();
});

test("the tabs and the last board come back, also after a reload; a closed tab's board stays", async (t) => {
  const s = await session(t);
  for (const title of ["One", "Two", "Three"]) make(s, title);
  await openCanvas(s);
  for (const title of ["One", "Two", "Three"]) await openRow(s, title);
  await tabs(s).getByText("Two").click();
  await dialog(s).getByRole("button", { name: "Close Three" }).click();
  await s.page.click("#canvas-back");
  const same = async (when) => {
    await openCanvas(s);
    await tabs(s).nth(1).waitFor();
    assert.deepEqual(await tabs(s).allTextContents(), ["One", "Two"], when);
    assert.equal(await textOf(activeTab(s)), "Two", when);
  };
  await same("reopened");
  await s.page.reload({ waitUntil: "domcontentloaded" });
  await drawn(s.page);
  await same("after a reload");
  assert.deepEqual(titlesOnDisk(s), ["One", "Three", "Two"]);
  await openPanel(s);
  assert.deepEqual(await rowTitles(group(s, "Recent")), ["Two", "Three", "One"]);
});

test("Recent follows a switch between boards that ends on the same one", async (t) => {
  const s = await session(t);
  for (const title of ["One", "Two"]) make(s, title);
  // No event and no later answer reads the list again, so only the switch can redraw it.
  await s.page.route(/\/events(\?|$)/, (route) => route.abort());
  await s.page.reload({ waitUntil: "domcontentloaded" });
  await drawn(s.page);
  await openCanvas(s);
  await openRow(s, "One");
  await s.page.route(/\/boards(\?|$)/, () => {});
  await openRow(s, "Two");
  await tabs(s).getByText("One").click();
  await openPanel(s);
  assert.deepEqual(await rowTitles(group(s, "Recent")), ["One", "Two"]);
  await panel(s).locator(".cv-row-open", { hasText: "Two" }).last().click();
  await s.page.click("#canvas-boards");
  await panel(s).waitFor();
  assert.deepEqual(await rowTitles(group(s, "Recent")), ["Two", "One"]);
});

test("a new board that answers after the canvas was opened again leaves the saved tabs alone", async (t) => {
  const s = await session(t);
  make(s, "Old");
  await openCanvas(s);
  await openRow(s, "Old");
  const gate = () => {
    let open;
    const passed = new Promise((resolve) => (open = resolve));
    return { open, passed };
  };
  const [made, listed] = [gate(), gate()];
  await s.page.route(/\/board\/new$/, async (route) => (await made.passed, route.continue()));
  await s.page.click("#canvas-new");
  await s.page.click("#canvas-back");
  await s.page.route(/\/boards(\?|$)/, async (route) => (await listed.passed, route.continue()));
  await openCanvas(s);
  await s.page.click("#canvas-boards");
  assert.equal(await panel(s).locator(".cv-row").count(), 0, "no board can be picked before the tabs are back");
  const answer = s.page.waitForResponse(/\/board\/new$/);
  made.open();
  await answer;
  await until(() => titlesOnDisk(s).length === 2, 5000);
  await s.page.click("#canvas-new");
  await note(s).getByText("The boards are still loading.").waitFor();
  listed.open();
  await tabs(s).first().waitFor();
  assert.deepEqual(await tabs(s).allTextContents(), ["Old"]);
  assert.equal(await note(s).textContent(), "");
  assert.equal(titlesOnDisk(s).length, 2);
});

test("a board changed or deleted on disk shows without a reload", async (t) => {
  const s = await session(t);
  const id = make(s, "Before");
  await openCanvas(s);
  await openRow(s, "Before");
  // With the 2 second check answered "same", only the board event can tell.
  await s.page.route(/\/board\?id=\w+&have=/, (route) => route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true,"same":true}' }));
  change(s, id, [{ op: "board", title: "By the event" }]);
  await activeTab(s).getByText("By the event").waitFor();
  store.deleteBoard(rootOf(s), id);
  await s.page.waitForFunction(() => !document.querySelector("#canvas-tabs .cv-tab"));
});

test("with the event stream cut, the 2 second check still sees a change and a deletion", async (t) => {
  const s = await session(t);
  const id = make(s, "Before");
  await s.page.route(/\/events(\?|$)/, (route) => route.abort());
  await s.page.reload({ waitUntil: "domcontentloaded" });
  await drawn(s.page);
  await openCanvas(s);
  await openRow(s, "Before");
  change(s, id, [{ op: "board", title: "By the check" }]);
  await activeTab(s).getByText("By the check").waitFor();
  // Only the open board is checked; the rest of the list is read when the panel opens.
  make(s, "Made meanwhile");
  await s.page.click("#canvas-boards");
  await panel(s).locator(".cv-row-title", { hasText: "Made meanwhile" }).waitFor();
  store.deleteBoard(rootOf(s), id);
  await s.page.waitForFunction(() => !document.querySelector("#canvas-tabs .cv-tab"));
});

for (const tabbed of [false, true]) test(`a board deleted while its title is typed in the panel closes the box and says so${tabbed ? ", also with its tab open" : ""}`, async (t) => {
  const s = await session(t);
  const id = make(s, "Going");
  make(s, "Staying");
  await openCanvas(s);
  if (tabbed) await openRow(s, "Going");
  await rowAction(s, "Going", "Rename");
  await nameBox(s).fill("Half a ti");
  store.deleteBoard(rootOf(s), id);
  await panel(s).getByText("That board is no longer in this list, so its title was not changed.").waitFor();
  await s.page.keyboard.type("tle");
  assert.equal(await s.page.inputValue("#canvas-search"), "", "the rest of the title is not searched for");
  assert.equal(await nameBox(s).count(), 0);
  await group(s, "Project (1)").waitFor();
});

test("a board file halfway through a hand edit keeps its tab", async (t) => {
  const s = await session(t);
  const id = make(s, "By hand");
  await openCanvas(s);
  await openRow(s, "By hand");
  const { file } = byTitle(s, "By hand");
  const text = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, text.slice(0, 20));
  await openPanel(s);
  await panel(s).locator(".cv-row-open:disabled", { hasText: "cannot be read" }).waitFor();
  await s.page.waitForResponse((r) => /\/board\?id=/.test(r.url()) && r.status() === 404);
  await s.page.waitForResponse((r) => /\/board\?id=/.test(r.url()) && r.status() === 404);
  assert.equal(await tabs(s).count(), 1);
  fs.writeFileSync(file, text);
  await panel(s).locator(".cv-row-open:enabled", { hasText: "By hand" }).first().waitFor();
  assert.equal(byTitle(s, "By hand").id, id);
});

test("at 960 by 600 nothing overflows, the columns have their widths, and tabs that do not fit go under more", async (t) => {
  const s = await session(t);
  await s.page.setViewportSize({ width: 960, height: 600 });
  const titles = ["One", "Two", "Three", "Four", "A much longer title than the others have, to be cut"];
  for (const title of titles) make(s, title);
  await openCanvas(s);
  for (const title of titles) await openRow(s, title);
  await dialog(s).evaluate((d) => Promise.all(d.getAnimations({ subtree: true }).map((a) => a.finished)));
  const fit = await s.page.evaluate(() => {
    const w = (id) => document.getElementById(id).getBoundingClientRect().width;
    const over = (n) => n.scrollWidth > n.clientWidth || n.scrollHeight > n.clientHeight;
    const dlg = document.getElementById("canvas-modal");
    return { page: [document.body.scrollWidth, document.body.clientWidth], dialog: over(dlg), bar: over(dlg.querySelector(".cv-bar")), strip: over(document.getElementById("canvas-strip")), tools: w("canvas-tools"), board: w("canvas-board") };
  });
  assert.equal(fit.page[0], fit.page[1]);
  assert.deepEqual({ ...fit, page: null }, { page: null, dialog: false, bar: false, strip: false, tools: 48, board: 912 });
  assert.deepEqual(await tabs(s).allTextContents(), titles.slice(2));

  await dialog(s).getByRole("button", { name: "2 more" }).click();
  await s.page.locator(".cv-menu-item", { hasText: "One" }).click();
  assert.equal(await textOf(activeTab(s)), "One");
  assert.equal(await tabs(s).count(), 3);

  await s.page.click("#canvas-ask-open");
  const { width } = await stylesOf(s.page.locator("#canvas-ask"), ["width"]);
  assert.equal(width, "280px");
  assert.equal((await s.page.locator("#canvas-board").boundingBox()).width, 632);
});

test("with the console not answering, the canvas says so and comes back by itself", async (t) => {
  const s = await session(t);
  make(s, "Still here");
  await s.page.route(/\/boards(\?|$)/, (route) => route.abort());
  await openCanvas(s);
  await s.page.getByText("The boards could not be loaded.").waitFor();
  await s.page.click("#canvas-new");
  await note(s).getByText("The console is not answering").waitFor();
  assert.deepEqual(titlesOnDisk(s), ["Still here"]);
  await s.page.unroute(/\/boards(\?|$)/);
  await s.page.getByText("No board is open.").waitFor();
  await openRow(s, "Still here");
});
