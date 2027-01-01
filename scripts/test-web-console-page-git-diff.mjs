// Page tests for the Git page's diff window: the names that open it, both
// sides with their folds and word marks, its messages, Ignore whitespace,
// Reload, stepping, the view switches, the commit tick and the focus. Run with:
// npm run test:page -- scripts/test-web-console-page-git-diff.mjs
//
// Each test drives the real console in a real Chrome or Edge through
// scripts/page-test-helpers.mjs, on a real repository built under the scrubbed
// git config that skill-script-helpers.mjs sets for the whole process.

import { gitInit } from "./skill-script-helpers.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pageSuite, openSession, tempProject, textOf, scrollCard, scrollTopOf, styleOf, frameInFakeApp } from "./page-test-helpers.mjs";
import { AGENT_CLOSED_WHY } from "../src/web-console/public/labels.js";
import { HOME, cli, until } from "./web-console-test-helpers.mjs";

const suite = pageSuite(test);

// `n` numbered lines, those in `edits` ({ 30: "..." }, counted from 1) replaced.
const numbered = (n, edits = {}) => Array.from({ length: n }, (_, i) => `${edits[i + 1] ?? `line ${i + 1}`}\n`).join("");

const CODE = numbered(100, { 30: "const total = 1;", 80: "const last = 1;" });
const CODE_NOW = numbered(100, { 30: "const total = 2;", 80: "const last = 2;" });

/**
 * A repo with `before` committed and `after` on disk, on a branch of its own.
 * A null in `after` deletes the file; `renames` are [old, new] pairs git is told of.
 */
function project(before, after, renames = []) {
  const dir = tempProject({ "README.md": "# Sample\n", ...before });
  const g = gitInit(dir);
  g("add", "-A");
  g("commit", "-q", "-m", "First commit");
  g("checkout", "-q", "-b", "feature/x");
  for (const [from, to] of renames) g("mv", from, to);
  write(dir, after);
  return dir;
}

function write(dir, files) {
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(dir, rel);
    if (text === null) fs.rmSync(file);
    else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
  }
}

// The agent is waiting, so the board is the person's to use.
const READY = { reread: true, agent: { status: "waiting" } };
const LOOKS_FILE = path.join(HOME, "looks.json");
// The window's switches are remembered for every session: each test starts without them.
function forgetSwitches() {
  if (!fs.existsSync(LOOKS_FILE)) return;
  const saved = JSON.parse(fs.readFileSync(LOOKS_FILE, "utf8"));
  delete saved.looks?.gitDiffView;
  fs.writeFileSync(LOOKS_FILE, JSON.stringify(saved));
}
const savedSwitches = () => (fs.existsSync(LOOKS_FILE) ? JSON.parse(fs.readFileSync(LOOKS_FILE, "utf8")).looks?.gitDiffView : undefined);
const openBoard = async (t, dir, { remembered = false, ...more } = {}) => {
  if (!remembered) forgetSwitches();
  return openSession(await suite.browser(), { t, workflow: "git", project: dir, payload: READY, ...more });
};

const nameButton = (page, file) => page.locator("#main").getByRole("button", { name: `Show changes in ${file}`, exact: true });
const win = (page) => page.locator("#gdiff-modal");
const inWin = (page, name) => win(page).getByRole("button", { name, exact: true });
const ignoreSpace = (page) => win(page).getByLabel("Ignore whitespace");
const note = (page) => win(page).locator(".gdiff-note");
const says = (page, words) => note(page).getByText(words).waitFor();

// Opens a file's changes and waits for its lines.
async function openFile(page, file) {
  await nameButton(page, file).click();
  await win(page).locator(".gdiff-row").first().waitFor();
}

// The rows on show, each as [old number, old text, new number, new text]; "" for an empty side.
const rowsOf = (page) =>
  win(page)
    .locator(".gdiff-row")
    .evaluateAll((all) => all.map((tr) => [...tr.cells].map((c) => (c.className.includes("gdiff-text") ? c.querySelector(".gdiff-line")?.textContent ?? "" : c.textContent))));
const newNumbers = async (page) => (await rowsOf(page)).map((r) => Number(r[2])).filter(Boolean);
const foldTexts = (page) => win(page).locator(".gdiff-fold").evaluateAll((all) => all.map((f) => [...f.querySelectorAll("span, button")].map((x) => x.textContent)));
const focusIn = (page) => page.evaluate(() => document.activeElement.closest("dialog")?.id ?? null);
const focusedPath = (page) => page.evaluate(() => document.activeElement.dataset.path ?? (document.activeElement.id || null));
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

// Every URL the page asks for from now on.
function requests(page) {
  const urls = [];
  page.on("request", (r) => urls.push(new URL(r.url()).pathname + new URL(r.url()).search));
  return urls;
}

test("a changed file opens from the Save step, both sides beside each other; new and deleted names are plain text", async (t) => {
  const dir = project({ "src/app.js": CODE, "src/gone.js": "x\n" }, { "src/app.js": CODE_NOW, "src/gone.js": null, "notes.md": "Notes.\n" });
  const s = await openBoard(t, dir);
  const { page } = s;
  await nameButton(page, "src/app.js").waitFor();
  const table = page.locator(".git-step .git-files");
  for (const file of ["src/gone.js", "notes.md"]) await table.getByText(file, { exact: true }).waitFor();
  assert.equal(await table.locator(".git-open").count(), 1, "only the modified file's name is a button");

  await openFile(page, "src/app.js");
  assert.equal(await textOf(page.locator("#gdiff-title")), "src/app.js");
  assert.deepEqual(await win(page).locator("th").allInnerTexts(), ["Last commit", "On disk now"]);
  assert.match(await textOf(win(page).locator(".gdiff-counts")), /\+2[\s\S]*-2/);
  assert.equal(await win(page).locator(".gdiff-renamed").isVisible(), false);
  const rows = await rowsOf(page);
  assert.deepEqual(rows.map((r) => Number(r[2])), [...range(27, 33), ...range(77, 83)], "three unchanged lines around each change");
  assert.deepEqual(rows[2], ["29", "line 29", "29", "line 29"]);
  assert.deepEqual(rows[3], ["30", "const total = 1;", "30", "const total = 2;"]);

  // Signs, words for a screen reader, and the changed word marked on both sides.
  const changed = win(page).locator(".gdiff-row").nth(3);
  assert.deepEqual(await changed.locator(".gdiff-sign").allTextContents(), ["-", "+"]);
  assert.deepEqual(await changed.locator(".sr-only").allTextContents(), ["Removed: ", "Added: "]);
  assert.deepEqual(await changed.locator("mark").allTextContents(), ["1", "2"]);
  assert.equal(await win(page).locator("mark").count(), 4, "unchanged lines carry no marks");
  assert.match(await styleOf(changed.locator("mark").first(), "textDecorationLine"), /underline/);
});

test("a renamed file shows its old name, and lines on one side only leave the other empty", async (t) => {
  const before = numbered(20);
  const s = await openBoard(t, project({ "src/old name.js": before }, { "src/new name.js": `${before}added at the end\n` }, [["src/old name.js", "src/new name.js"]]));
  const { page } = s;
  await openFile(page, "src/new name.js");
  assert.equal(await textOf(page.locator("#gdiff-title")), "src/new name.js");
  assert.equal(await textOf(win(page).locator(".gdiff-renamed")), "src/old name.js → src/new name.js");
  assert.deepEqual((await rowsOf(page)).at(-1), ["", "", "21", "added at the end"]);
  assert.equal(await win(page).locator(".is-none").count(), 2, "the empty side is its two muted cells");
});

test("with only held-back files left, a name opens from the Changes tab, and a secret's lines stay hidden", async (t) => {
  const s = await openBoard(t, project({ ".env": "TOKEN=old-secret-value\n" }, { ".env": "TOKEN=new-secret-value\nMORE=other-secret\n" }));
  const { page } = s;
  await page.locator(".git-toolbox-toggle").click();
  await page.getByRole("tab", { name: /^Changes\b/ }).click();
  await page.getByRole("tabpanel").getByRole("button", { name: "Show changes in .env", exact: true }).click();
  await says(page, /may hold a secret/);
  assert.match(await textOf(win(page).locator(".gdiff-counts")), /\+2[\s\S]*-1/, "its counts are shown");
  assert.equal(await win(page).locator("table").count(), 0);
  assert.doesNotMatch(await page.content(), /secret-value|other-secret/, "the value is nowhere in the page");
});

test("nothing about diffs is asked for before the first click, and the window script loads once", async (t) => {
  const urls = [];
  const browser = await suite.browser();
  const s = await openSession(browser, { t, workflow: "git", project: project({ "a.js": CODE }, { "a.js": CODE_NOW }), payload: READY });
  const { page } = s;
  page.on("request", (r) => urls.push(new URL(r.url()).pathname));
  await page.reload();
  await nameButton(page, "a.js").waitFor();
  const about = () => urls.filter((u) => /\/(git-diff|git-diff-window\.js|diff-rows\.js)$/.test(u)).map((u) => u.split("/").pop());
  assert.deepEqual(about(), []);
  await openFile(page, "a.js");
  assert.deepEqual(about().sort(), ["diff-rows.js", "git-diff", "git-diff-window.js"]);
  await page.keyboard.press("Escape");
  await openFile(page, "a.js");
  assert.deepEqual(about().filter((u) => u.endsWith(".js")).length, 2, "the scripts are loaded once");
});

test("a window script that did not load says so, and the next click tries again", async (t) => {
  const s = await openBoard(t, project({ "a.js": CODE }, { "a.js": CODE_NOW }));
  const { page } = s;
  await page.route(/\/git-diff-window\.js/, (route) => route.abort());
  await nameButton(page, "a.js").click();
  await page.getByText("The changes could not be opened.").waitFor();
  assert.equal(await win(page).isVisible(), false);
  await page.unroute(/\/git-diff-window\.js/);
  await openFile(page, "a.js");
});

test("each fold button opens its part, and the focus moves on when the pressed button goes", async (t) => {
  const s = await openBoard(t, project({ "a.js": CODE }, { "a.js": CODE_NOW }));
  const { page } = s;
  await openFile(page, "a.js");
  const all = (n) => [`${n} lines unchanged`, "20 more above", "20 more below", `Show all ${n}`];
  assert.deepEqual(await foldTexts(page), [all(26), all(43), ["17 lines unchanged", "Show all 17"]]);
  const fold = (i) => win(page).locator(".gdiff-fold").nth(i);

  await fold(1).getByRole("button", { name: "20 more above" }).click();
  assert.deepEqual(await newNumbers(page), [...range(27, 53), ...range(77, 83)], "the lines join the part over the fold");
  assert.deepEqual((await foldTexts(page))[1], all(23));
  assert.equal(await page.evaluate(() => document.activeElement.textContent), "20 more above", "the same button on what is left");

  await fold(1).getByRole("button", { name: "20 more below" }).click();
  assert.deepEqual(await newNumbers(page), [...range(27, 53), ...range(57, 83)]);
  assert.deepEqual((await foldTexts(page))[1], ["3 lines unchanged", "Show all 3"]);
  assert.equal(await page.evaluate(() => document.activeElement.textContent), "Show all 3");

  await fold(1).getByRole("button", { name: "Show all 3" }).click();
  assert.deepEqual(await newNumbers(page), range(27, 83));
  assert.equal(await page.evaluate(() => document.activeElement.textContent), "Show all 17", "on to the next fold");

  await fold(1).getByRole("button", { name: "Show all 17" }).click();
  await fold(0).getByRole("button", { name: "Show all 26" }).click();
  assert.deepEqual(await newNumbers(page), range(1, 100));
  assert.equal(await focusIn(page), "gdiff-modal", "with no fold left the focus is still in the window");
});

test("lines that open above what is being read do not move it", async (t) => {
  const s = await openBoard(t, project({ "a.js": numbered(400, { 200: "old" }) }, { "a.js": numbered(400, { 200: "new" }) }));
  const { page } = s;
  await page.setViewportSize({ width: 1280, height: 400 });
  await openFile(page, "a.js");
  const topOf = (no) => win(page).locator(".gdiff-row", { has: page.locator(`.gdiff-no:text-is("${no}")`) }).first().evaluate((tr) => Math.round(tr.getBoundingClientRect().top));
  const before = await topOf(200);
  await win(page).locator(".gdiff-fold").first().getByRole("button", { name: "20 more below" }).click();
  assert.equal((await newNumbers(page))[0], 177);
  assert.equal(await topOf(200), before);
  assert.ok((await scrollTopOf(page, ".gdiff-scroll")) > 0, "the view scrolled by the lines that came in above");
});

test("a change of over 2,000 lines is drawn in steps, each adding to the rows already there", async (t) => {
  const s = await openBoard(t, project({ "long.txt": numbered(4500) }, { "long.txt": numbered(4500).replaceAll("line", "row") }));
  const { page } = s;
  await openFile(page, "long.txt");
  const rows = win(page).locator(".gdiff-row");
  assert.equal(await rows.count(), 2000);
  assert.match(await textOf(win(page).locator(".gdiff-more")), /2,500 lines not shown yet/);
  await page.evaluate(() => (window.__first = document.querySelector(".gdiff-row")));
  await inWin(page, "Show more").click();
  assert.equal(await rows.count(), 4000);
  assert.equal(await page.evaluate(() => window.__first === document.querySelector(".gdiff-row")), true, "the rows already drawn were kept");
  await inWin(page, "Show more").click();
  assert.equal(await rows.count(), 4500);
  assert.equal(await win(page).locator(".gdiff-more").count(), 0);
  assert.equal(await focusIn(page), "gdiff-modal");
});

test("a file's text is shown as text, never as markup", async (t) => {
  const evil = "<img src=x onerror=\"window.__ran = true\"><b>bold</b>";
  const s = await openBoard(t, project({ "page.html": "<p>one</p>\n" }, { "page.html": `${evil}\n` }));
  const { page } = s;
  await openFile(page, "page.html");
  assert.equal((await rowsOf(page))[0][3], evil);
  assert.equal(await win(page).locator("img, b, p:not(.gdiff-renamed)").count(), 0);
  assert.equal(await page.evaluate(() => window.__ran), undefined);
});

test("a 20,000 line file with a few edits opens folded and soon, and the page still answers", async (t) => {
  const edits = { 5000: "old a", 15000: "old b" };
  const s = await openBoard(t, project({ "big.txt": numbered(20000, edits) }, { "big.txt": numbered(20000, { 5000: "new a", 15000: "new b" }) }));
  const { page } = s;
  await nameButton(page, "big.txt").waitFor();
  const start = Date.now();
  await openFile(page, "big.txt");
  await inWin(page, "Reload").click();
  const took = Date.now() - start;
  assert.ok(took < 10000, `opened and answered a click in ${took} ms`);
  assert.equal(await win(page).locator(".gdiff-row").count(), 14);
  assert.deepEqual((await foldTexts(page)).map((f) => f[0]), ["4,996 lines unchanged", "9,993 lines unchanged", "4,997 lines unchanged"]);
});

test("Ignore whitespace asks again and keeps the reading place; a whitespace-only file offers to show its changes", async (t) => {
  const spaced = (n, edits) => numbered(n, edits).replace("line 150\n", "  line 150\n");
  const dir = project(
    { "a.js": numbered(300, { 200: "old" }), "space.js": "a\nb\n" },
    { "a.js": spaced(300, { 200: "new" }), "space.js": "a\n  b\n" }
  );
  const s = await openBoard(t, dir);
  const { page } = s;
  await page.setViewportSize({ width: 1280, height: 400 });
  await openFile(page, "a.js");
  const urls = requests(page);
  assert.ok((await newNumbers(page)).includes(150));
  // Read the second change, with all lines drawn so that there is a way to scroll.
  await win(page).locator(".gdiff-fold").nth(1).getByRole("button", { name: /^Show all/ }).click();
  await scrollCard(page.locator(".gdiff-scroll"), 300);
  const atTop = () =>
    page.evaluate(() => {
      const edge = document.querySelector(".gdiff-scroll").getBoundingClientRect().top + document.querySelector(".gdiff-table thead").offsetHeight;
      const row = [...document.querySelectorAll(".gdiff-row")].find((r) => r.getBoundingClientRect().bottom > edge + 1);
      return Number(row.cells[2].textContent);
    });
  const was = await atTop();
  await ignoreSpace(page).check();
  await page.waitForFunction(() => document.querySelectorAll(".gdiff-text.is-added").length === 1);
  assert.deepEqual(urls.filter((u) => u.includes("git-diff")).map((u) => u.split("/").pop()), ["git-diff?path=a.js&ws=1"], "one request");
  assert.equal(await atTop(), was, "the same line is at the top");
  await page.keyboard.press("Escape");

  // The switch is remembered, so the next file opens already ignoring it.
  await nameButton(page, "space.js").click();
  await says(page, "Only whitespace changed in this file.");
  assert.equal(await ignoreSpace(page).isChecked(), true);
  assert.equal(await win(page).locator("table").count(), 0);
  await inWin(page, "Show whitespace changes").click();
  await win(page).locator(".gdiff-row").first().waitFor();
  assert.equal(await ignoreSpace(page).isChecked(), false);
  assert.equal(await textOf(note(page)), "");
  assert.equal(await focusIn(page), "gdiff-modal", "the pressed button is gone, the focus is still in the window");
});

test("line endings only, binary, and a rename alone each have their own message", async (t) => {
  const dir = project(
    { "eol.txt": "a\nb\n", "logo.bin": Buffer.from([0, 1, 2, 3]), "old.txt": "same\nlines\n" },
    { "eol.txt": "a\r\nb\r\n", "logo.bin": Buffer.from([0, 9, 2, 3]) },
    [["old.txt", "moved.txt"]]
  );
  const s = await openBoard(t, dir);
  const { page } = s;
  await openFile(page, "eol.txt");
  await says(page, /Only the line endings changed/);
  assert.equal(await win(page).locator("mark").count(), 0);
  assert.equal(await ignoreSpace(page).isChecked(), false);
  await page.keyboard.press("Escape");

  await nameButton(page, "logo.bin").click();
  await says(page, /binary file/);
  await page.keyboard.press("Escape");

  await nameButton(page, "moved.txt").click();
  await says(page, "No line in this file changed, only its name or permissions. It was old.txt, and is now moved.txt.");
});

test("Reload reads the file again: a new edit shows, and a file put back says it has no changes", async (t) => {
  const dir = project({ "a.js": CODE }, { "a.js": CODE_NOW });
  const s = await openBoard(t, dir);
  const { page } = s;
  await openFile(page, "a.js");
  write(dir, { "a.js": CODE_NOW.replace("total = 2", "total = 3") });
  await inWin(page, "Reload").click();
  await win(page).getByText("const total = 3;").waitFor();
  write(dir, { "a.js": CODE });
  await inWin(page, "Reload").click();
  await says(page, "This file has no changes to show now.");
  assert.equal(await win(page).locator("table").count(), 0);
  assert.equal(await win(page).locator(".gdiff-counts").textContent(), "", "the old counts are gone too");
});

test("Reload keeps the reading place inside a long removed part at the end of the file", async (t) => {
  const s = await openBoard(t, project({ "a.txt": numbered(300) }, { "a.txt": numbered(100) }));
  const { page } = s;
  await page.setViewportSize({ width: 1280, height: 400 });
  await openFile(page, "a.txt");
  const at = await scrollCard(page.locator(".gdiff-scroll"), 2000);
  await page.evaluate(() => (window.__table = document.querySelector(".gdiff-table")));
  await inWin(page, "Reload").click();
  await page.waitForFunction(() => !window.__table.isConnected && document.querySelector(".gdiff-row"));
  assert.ok(Math.abs((await scrollTopOf(page, ".gdiff-scroll")) - at) <= 1, "the view stayed where it was");
});

test("a last line that lost its newline says so, beside a real edit", async (t) => {
  const s = await openBoard(t, project({ "a.txt": "one\ntwo\nlast\n" }, { "a.txt": "ONE\ntwo\nlast" }));
  const { page } = s;
  await openFile(page, "a.txt");
  assert.deepEqual((await rowsOf(page)).at(-1), ["3", "last", "3", "last"]);
  assert.deepEqual(await win(page).locator(".gdiff-eof").allTextContents(), ["No newline at the end of the file"]);
  assert.equal(await win(page).locator(".is-added .gdiff-eof").count(), 1, "on the side that has none");
});

test("a failed read says what went wrong, and Try again reads it", async (t) => {
  const s = await openBoard(t, project({ "a.js": CODE }, { "a.js": CODE_NOW }));
  const { page } = s;
  const stub = (answer) => page.route(/\/git-diff\?/, answer);
  const failing = [
    [(r) => r.abort(), "This file's changes could not be read."],
    [(r) => r.fulfill({ status: 504, json: { error: "timeout", message: "x" } }), "Git took too long to read this file."],
    [(r) => r.fulfill({ status: 500, json: { error: "git-failed", message: "fatal: bad object HEAD" } }), "Git could not read this file. It said: fatal: bad object HEAD"],
    [(r) => r.fulfill({ json: { ok: true, kind: "text", path: "a.js", oldPath: null, added: 1, removed: 1, diff: "not a diff" } }), "Git's answer for this file could not be read."],
  ];
  await stub(failing[0][0]);
  await nameButton(page, "a.js").click();
  for (const [i, [, words]] of failing.entries()) {
    await says(page, words);
    await page.unroute(/\/git-diff\?/);
    if (failing[i + 1]) await stub(failing[i + 1][0]);
    await inWin(page, "Try again").click();
  }
  await win(page).locator(".gdiff-row").first().waitFor();
  assert.equal(await textOf(note(page)), "");

  await stub((r) => r.fulfill({ status: 400, json: { error: "not-git", message: "x" } }));
  await inWin(page, "Reload").click();
  await says(page, /The Git page is no longer open/);
});

test("too large and a linked repository each have their own message", async (t) => {
  const s = await openBoard(t, project({ "a.js": CODE }, { "a.js": CODE_NOW }));
  const { page } = s;
  let kind = "too-large";
  await page.route(/\/git-diff\?/, (r) => r.fulfill({ json: { ok: true, kind, path: "a.js", oldPath: null, added: null, removed: null, diff: null } }));
  await nameButton(page, "a.js").click();
  await says(page, /over 2 MB/);
  assert.equal(await win(page).locator(".gdiff-counts").textContent(), "", "counts that are not known are left out");
  kind = "submodule";
  await inWin(page, "Reload").click();
  await says(page, /linked repository/);
});

test("a slow first answer never replaces a later one, and one that lands after closing draws nothing", async (t) => {
  const s = await openBoard(t, project({ "a.js": CODE, "b.js": "one\n" }, { "a.js": CODE_NOW, "b.js": "two\n" }));
  const { page } = s;
  // Hold every read of a.js back until told to go on.
  const held = [];
  await page.route(/\/git-diff\?path=a\.js/, (route) => held.push(route));
  const release = async () => {
    for (const route of held.splice(0)) await route.continue().catch(() => {});
  };
  await nameButton(page, "a.js").click();
  await says(page, /Reading this file's changes/);
  await until(() => held.length === 1, 5000);
  await inWin(page, "Close").click();
  await win(page).waitFor({ state: "hidden" });
  await openFile(page, "b.js");
  await release();
  await page.waitForTimeout(500);
  assert.equal(await textOf(page.locator("#gdiff-title")), "b.js");
  assert.deepEqual(await rowsOf(page), [["1", "one", "1", "two"]]);

  await page.keyboard.press("Escape");
  await nameButton(page, "a.js").click();
  await until(() => held.length === 1, 5000);
  await page.keyboard.press("Escape");
  await release();
  await page.waitForTimeout(500);
  assert.equal(await win(page).isVisible(), false);
  assert.equal(await win(page).locator("*").count(), 1, "the closed window holds only its empty title");
});

test("asked twice in one window, only the later answer draws", async (t) => {
  const dir = project({ "a.js": CODE }, { "a.js": CODE_NOW });
  const s = await openBoard(t, dir);
  const { page } = s;
  await openFile(page, "a.js");
  const held = [];
  await page.route(/\/git-diff\?/, (route) => held.push(route));
  await inWin(page, "Reload").click();
  await until(() => held.length === 1, 5000);
  await ignoreSpace(page).check();
  await until(() => held.length === 2, 5000);
  await page.waitForTimeout(300);
  assert.equal(await textOf(note(page)), "", "the request given up says nothing");
  assert.equal(await win(page).locator(".gdiff-row").count(), 14, "the old diff stays up");
  assert.equal(await textOf(win(page).locator(".gdiff-busy")), "Loading…", "still waiting for the second");

  write(dir, { "a.js": CODE_NOW.replace("total = 2", "total = 3") });
  await held[1].continue();
  await win(page).getByText("const total = 3;").waitFor();
  await held[0].fulfill({ status: 504, json: { error: "timeout", message: "x" } }).catch(() => {});
  await page.waitForTimeout(300);
  assert.equal(await textOf(note(page)), "");
  assert.equal(await win(page).locator(".gdiff-row").count(), 14);
  assert.equal(await textOf(win(page).locator(".gdiff-busy")), "");
});

test("it opens and reads while the agent works, and Esc gives the focus back after the board was redrawn", async (t) => {
  const s = await openBoard(t, project({ "a.js": CODE }, { "a.js": CODE_NOW }), { payload: { ...READY, agent: { status: "working", activity: "Reading" } } });
  const { page } = s;
  await until(() => page.getByLabel("Commit a.js", { exact: true }).isDisabled(), 8000);
  await openFile(page, "a.js");
  assert.equal(await focusIn(page), "gdiff-modal", "opening moves the focus into the window");
  await page.evaluate(() => (window.__board = document.querySelector(".git-board")));
  s.post({ title: "Git, take two" });
  await page.waitForFunction(() => document.getElementById("title").textContent.includes("Git, take two") && !window.__board.isConnected);
  assert.equal(await focusIn(page), "gdiff-modal", "a redraw behind the window leaves the focus in it");
  assert.ok((await win(page).locator(".gdiff-row").count()) > 0, "and the diff as it was");
  await page.keyboard.press("Escape");
  await win(page).waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.activeElement.dataset.path === "a.js");
});

test("Close and a click outside close it too, and a file that left the list gives the focus to the column", async (t) => {
  const dir = project({ "a.js": CODE, "b.js": "one\n" }, { "a.js": CODE_NOW, "b.js": "two\n" });
  const s = await openBoard(t, dir);
  const { page } = s;
  await openFile(page, "a.js");
  await inWin(page, "Close").click();
  await page.waitForFunction(() => document.activeElement.dataset.path === "a.js");

  await openFile(page, "a.js");
  await win(page).evaluate((d) => Promise.all(d.getAnimations().map((a) => a.finished)));
  await page.mouse.click(5, 5);
  await win(page).waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.activeElement.dataset.path === "a.js");

  await openFile(page, "a.js");
  write(dir, { "a.js": CODE });
  s.post(READY);
  await nameButton(page, "a.js").waitFor({ state: "detached" });
  await page.keyboard.press("Escape");
  await win(page).waitFor({ state: "hidden" });
  await until(async () => (await focusedPath(page)) === "main", 5000);
  assert.equal(await focusedPath(page), "main");
});

const position = (page) => win(page).locator(".gdiff-position");
const at = (page, words) => page.waitForFunction((w) => document.querySelector(".gdiff-position").textContent === w, words);
const toggle = (page, name) => win(page).getByLabel(name, { exact: true });
const tick = (page) => toggle(page, "Include in the commit");
const why = (page) => win(page).locator(".gdiff-why");
const listTick = (page, file) => page.getByLabel(`Commit ${file}`, { exact: true });
const titleOf = (page) => textOf(page.locator("#gdiff-title"));
const currentNumbers = (page) => win(page).locator(".gdiff-row.is-current").evaluateAll((all) => all.map((tr) => tr.querySelector("td.is-new").textContent));
// The current change's first row is under the headings and inside the view.
const inView = (page) =>
  page.evaluate(() => {
    const scroll = document.querySelector(".gdiff-scroll").getBoundingClientRect();
    const row = document.querySelector(".gdiff-row.is-current").getBoundingClientRect();
    return row.top >= scroll.top + document.querySelector(".gdiff-table thead").offsetHeight - 1 && row.bottom <= scroll.bottom + 1;
  });

test("next and previous change, by button and key, with the count and the ends", async (t) => {
  const edits = { 100: "A", 200: "B", 300: "C" };
  const s = await openBoard(t, project({ "a.txt": numbered(400) }, { "a.txt": numbered(400, edits) }));
  const { page } = s;
  await page.setViewportSize({ width: 1280, height: 420 });
  await openFile(page, "a.txt");
  // All lines on show, so that each change is a screen away from the next.
  await toggle(page, "Show whole file").check();
  await at(page, "3 changes");
  assert.equal(await inWin(page, "Previous change").isDisabled(), true);
  assert.equal(await inWin(page, "Next change").getAttribute("aria-keyshortcuts"), "n");
  assert.equal(await inWin(page, "Next change").getAttribute("title"), "Next change (n)");

  await inWin(page, "Next change").click();
  await at(page, "1 of 3");
  assert.deepEqual(await currentNumbers(page), ["100"]);
  assert.equal(await inView(page), true);
  await page.keyboard.press("n");
  await at(page, "2 of 3");
  await page.keyboard.press("n");
  await at(page, "3 of 3");
  assert.deepEqual(await currentNumbers(page), ["300"]);
  assert.equal(await inView(page), true);
  assert.equal(await inWin(page, "Next change").isDisabled(), true);
  assert.equal(await focusIn(page), "gdiff-modal", "the disabled button did not drop the focus out");
  await page.keyboard.press("n");
  await at(page, "3 of 3");
  await page.keyboard.press("p");
  await at(page, "2 of 3");
  await inWin(page, "Previous change").click();
  await at(page, "1 of 3");

  // The person's own scrolling moves the count.
  await scrollCard(page.locator(".gdiff-scroll"), 100000);
  await at(page, "3 of 3");
  await scrollCard(page.locator(".gdiff-scroll"), 0);
  await at(page, "3 changes");
});

test("a step draws the rows a change past the first 2,000 needs, and with nothing to step through the count is gone", async (t) => {
  const after = numbered(5000).split("\n").map((l, i) => (i < 2500 ? l.replace("line", "row") : i === 4000 ? "far" : l)).join("\n");
  const s = await openBoard(t, project({ "long.txt": numbered(5000), "old.txt": "same\n" }, { "long.txt": after }, [["old.txt", "moved.txt"]]));
  const { page } = s;
  await openFile(page, "long.txt");
  await inWin(page, "Next change").click();
  await at(page, "2 of 2");
  assert.deepEqual(await currentNumbers(page), ["4001"]);
  assert.equal(await inView(page), true);

  await page.keyboard.press("Escape");
  await nameButton(page, "moved.txt").click();
  await says(page, /only its name or permissions/);
  assert.equal(await position(page).isVisible(), false);
  assert.equal(await inWin(page, "Previous change").isDisabled(), true);
  assert.equal(await inWin(page, "Next change").isDisabled(), true);
});

test("next and previous file, by button and key, stopping at the ends; the focus follows the file", async (t) => {
  const s = await openBoard(t, project({ "a.js": CODE, "b.js": "one\n", "c.js": "x\n" }, { "a.js": CODE_NOW, "b.js": "two\n", "c.js": "y\n" }));
  const { page } = s;
  await openFile(page, "a.js");
  await toggle(page, "Show whole file").check();
  assert.equal(await inWin(page, "Previous file").isDisabled(), true);
  await inWin(page, "Next file").click();
  await win(page).getByText("two", { exact: true }).waitFor();
  assert.equal(await titleOf(page), "b.js");
  assert.equal(await toggle(page, "Show whole file").isChecked(), true, "the switches stay");
  assert.equal(await page.evaluate(() => document.activeElement.textContent), "Next file");
  await page.keyboard.press("]");
  await win(page).getByText("y", { exact: true }).waitFor();
  assert.equal(await titleOf(page), "c.js");
  assert.equal(await inWin(page, "Next file").isDisabled(), true);
  await page.keyboard.press("]");
  assert.equal(await titleOf(page), "c.js");
  await page.keyboard.press("Control+[");
  assert.equal(await titleOf(page), "c.js", "with Ctrl held the key does nothing");
  await page.keyboard.press("[");
  assert.equal(await titleOf(page), "b.js");
  await inWin(page, "Previous file").click();
  assert.equal(await titleOf(page), "a.js");
  await page.keyboard.press("]");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.activeElement.dataset.path === "b.js");
});

test("the view switches change the page without asking again, and keep the reading place", async (t) => {
  const long = `${"word ".repeat(120)}end`;
  const s = await openBoard(t, project({ "a.js": numbered(100, { 50: "old" }) }, { "a.js": numbered(100, { 50: long, 51: "added" }) }));
  const { page } = s;
  await openFile(page, "a.js");
  const urls = requests(page);
  assert.equal(await toggle(page, "Wrap long lines").isChecked(), true);
  const height = () => win(page).locator(".gdiff-row", { hasText: "word word" }).evaluate((tr) => tr.getBoundingClientRect().height);
  const wrapped = await height();

  await toggle(page, "Wrap long lines").uncheck();
  assert.ok((await height()) < wrapped / 2);
  const sideways = await page.evaluate(() => {
    const scroll = document.querySelector(".gdiff-scroll");
    scroll.scrollLeft = 600;
    const number = document.querySelector(".gdiff-row td.gdiff-no");
    return { wider: scroll.scrollWidth > scroll.clientWidth, offset: Math.abs(number.getBoundingClientRect().left - scroll.getBoundingClientRect().left) };
  });
  assert.equal(sideways.wider, true, "the lines scroll sideways");
  assert.ok(sideways.offset <= 2, `the line numbers stay in view (${sideways.offset})`);
  await toggle(page, "Wrap long lines").check();

  await toggle(page, "One column").check();
  assert.deepEqual(await win(page).locator("th").allInnerTexts(), ["Last commit and on disk now"]);
  const rows = await rowsOf(page);
  const changed = rows.filter((r) => r[0] !== r[1]).map((r) => [r[0], r[1]]);
  assert.deepEqual(changed, [["50", ""], ["51", ""], ["", "50"], ["", "51"]], "removed lines above added ones");
  assert.deepEqual(await win(page).locator(".gdiff-sign").allTextContents(), ["-", "-", "+", "+"]);
  await toggle(page, "One column").uncheck();

  await toggle(page, "Show whole file").check();
  assert.equal(await win(page).locator(".gdiff-fold").count(), 0);
  assert.equal((await newNumbers(page)).length, 100);
  await toggle(page, "Show whole file").uncheck();
  assert.equal(await win(page).locator(".gdiff-fold").count(), 2);
  assert.deepEqual(urls.filter((u) => u.includes("git-diff")), [], "no switch here asks the server");
});

test("the three remembered switches come back after a reload and in a new session; whole file does not", async (t) => {
  const dir = project({ "a.js": CODE }, { "a.js": CODE_NOW });
  const first = await openBoard(t, dir);
  await openFile(first.page, "a.js");
  await toggle(first.page, "Wrap long lines").uncheck();
  await toggle(first.page, "One column").check();
  await ignoreSpace(first.page).check();
  await toggle(first.page, "Show whole file").check();
  await until(() => savedSwitches() === "one ignore-space", 5000);

  const same = async (page) => {
    await openFile(page, "a.js");
    assert.equal(await toggle(page, "Wrap long lines").isChecked(), false);
    assert.equal(await toggle(page, "One column").isChecked(), true);
    assert.equal(await ignoreSpace(page).isChecked(), true);
    assert.equal(await toggle(page, "Show whole file").isChecked(), false);
    assert.equal(await win(page).locator("table.is-one.is-nowrap").count(), 1);
  };
  await first.page.reload();
  await same(first.page);
  const second = await openBoard(t, dir, { remembered: true });
  await same(second.page);
});

test("a narrow window shows one column, and the saved choice comes back when it widens", async (t) => {
  const s = await openBoard(t, project({ "a.js": CODE }, { "a.js": CODE_NOW }));
  const { page } = s;
  await openFile(page, "a.js");
  const one = toggle(page, "One column");
  await page.setViewportSize({ width: 800, height: 700 });
  await win(page).locator("table.is-one").waitFor();
  assert.equal(await one.isDisabled(), true);
  assert.equal(await one.isChecked(), true);
  assert.match(await win(page).locator("label", { hasText: "One column" }).getAttribute("title"), /narrower than 900 pixels/);
  await page.setViewportSize({ width: 1280, height: 700 });
  await win(page).locator("table:not(.is-one)").waitFor();
  assert.equal(await one.isDisabled(), false);
  assert.equal(await one.isChecked(), false);
  assert.ok(!/\bone\b/.test(savedSwitches() ?? ""), "a narrow window saves nothing");
});

test("the tick in the window is the tick in the list, both ways", async (t) => {
  const s = await openBoard(t, project({ "a.js": CODE, "b.js": "one\n" }, { "a.js": CODE_NOW, "b.js": "two\n" }));
  const { page } = s;
  const commit = page.getByRole("button", { name: /^Commit \d+ files?$/ });
  await openFile(page, "a.js");
  assert.equal(await tick(page).isChecked(), true);
  assert.equal(await textOf(why(page)), "");
  await tick(page).uncheck();
  assert.equal(await listTick(page, "a.js").isChecked(), false);
  assert.match(await textOf(commit), /Commit 1 file$/);
  assert.equal(await focusIn(page), "gdiff-modal");
  await tick(page).check();
  assert.match(await textOf(commit), /Commit 2 files/);

  await page.keyboard.press("Escape");
  await listTick(page, "a.js").uncheck();
  await openFile(page, "a.js");
  assert.equal(await tick(page).isChecked(), false);
});

test("the tick waits while the agent works, and a file that leaves the list says so with its diff still up", async (t) => {
  const dir = project({ "a.js": CODE, "b.js": "one\n" }, { "a.js": CODE_NOW, "b.js": "two\n" });
  const s = await openBoard(t, dir);
  const { page } = s;
  await openFile(page, "a.js");
  s.post({ agent: { status: "working", activity: "Reading" } });
  await until(() => tick(page).isDisabled(), 8000);
  assert.equal(await textOf(why(page)), "Plan2Code is working; the tick waits.");
  s.post(READY);
  await until(() => tick(page).isEnabled(), 8000);
  assert.equal(await textOf(why(page)), "");

  write(dir, { "a.js": CODE });
  s.post(READY);
  await until(() => tick(page).isDisabled(), 8000);
  assert.equal(await textOf(why(page)), "This file is no longer in the list.");
  assert.equal(await win(page).locator(".gdiff-row").count(), 14, "the diff stays");
  assert.equal(await focusIn(page), "gdiff-modal");
  assert.equal(await inWin(page, "Previous file").isDisabled(), true);
  await inWin(page, "Next file").click();
  await win(page).getByText("two", { exact: true }).waitFor();
  assert.equal(await titleOf(page), "b.js");
});

test("with the agent closed the open window's tick is off and says the agent has closed, until a fresh agent is there", async (t) => {
  const s = await openBoard(t, project({ "a.js": CODE, "b.js": "one\n" }, { "a.js": CODE_NOW, "b.js": "two\n" }), { env: { PLAN2CODE_IN_APP: "1" } });
  const { page } = s;
  const tell = await frameInFakeApp(s);
  await tell({ plan2code: "agent-state", state: "running", generation: 1 });
  await openFile(page, "a.js");
  await until(() => tick(page).isEnabled(), 8000);
  await tell({ plan2code: "agent-state", state: "ended", generation: 1, reason: "exited with code 0" });
  await until(() => tick(page).isDisabled(), 8000);
  assert.equal(await textOf(why(page)), AGENT_CLOSED_WHY);
  await tell({ plan2code: "agent-state", state: "running", generation: 2 });
  await until(() => tick(page).isEnabled(), 8000);
  assert.equal(await textOf(why(page)), "");
});

test("once the Git page has gone, the open window says so and its tick and file buttons are off", async (t) => {
  for (const gone of [{ finish: { headline: "Done with git", body: "All saved." } }, { workflow: "changelog" }]) {
    const s = await openBoard(t, project({ "a.js": CODE, "b.js": "one\n" }, { "a.js": CODE_NOW, "b.js": "two\n" }));
    const { page } = s;
    await openFile(page, "a.js");
    assert.equal(await inWin(page, "Next file").isEnabled(), true);
    if (gone.workflow) cli(["open", "--resume", s.sid, "--no-open", "--workflow", gone.workflow], { cwd: s.project });
    else s.post(gone);
    await until(() => tick(page).isDisabled(), 8000);
    assert.equal(await textOf(why(page)), "The Git page is no longer open.");
    assert.equal(await inWin(page, "Next file").isDisabled(), true);
    assert.equal(await win(page).locator(".gdiff-row").count(), 14, "the diff stays");
  }
});

test("a far change is reached by folding what lies between, whole file or not, in either view", async (t) => {
  // Unchanged lines between two edits, and a very long change before an edit.
  const flat = { before: numbered(60000, { 5: "a", 50000: "b" }), after: numbered(60000, { 5: "c", 50000: "d" }) };
  const added = numbered(100) + Array.from({ length: 30000 }, (_, i) => `new ${i}\n`).join("");
  const dense = { before: numbered(100) + "x\n".repeat(10) + "tail old\n", after: added + "x\n".repeat(10) + "tail new\n" };
  const s = await openBoard(t, project({ "dense.txt": dense.before, "flat.txt": flat.before }, { "dense.txt": dense.after, "flat.txt": flat.after }));
  const { page } = s;
  await openFile(page, "flat.txt");
  await win(page).getByLabel("Show whole file").check();
  await inWin(page, "Next change").click();
  await at(page, "2 of 2");
  assert.deepEqual(await currentNumbers(page), ["50000"]);
  assert.equal(await inView(page), true);
  assert.ok((await win(page).locator(".gdiff-row").count()) <= 6000, "the rows between are not drawn");
  assert.match((await foldTexts(page))[0][0], /^[\d,]+ lines unchanged$/);
  await inWin(page, "Previous change").click();
  await at(page, "1 of 2");
  assert.equal(await inView(page), true);
  await win(page).getByLabel("Show whole file").uncheck();
  await page.keyboard.press("Escape");

  await openFile(page, "dense.txt");
  for (const one of [false, true]) {
    await win(page).getByLabel("One column").setChecked(one);
    await inWin(page, "Next change").click();
    await at(page, "2 of 2");
    assert.equal(await inView(page), true, one ? "one column" : "two sides");
    assert.ok((await win(page).locator(".gdiff-row").count()) <= 8000, "the long change is not drawn whole");
    assert.ok((await foldTexts(page)).some((f) => /not shown, with changes among them$/.test(f[0])), "and the fold says what it holds");
    await inWin(page, "Previous change").click();
    await at(page, "1 of 2");
  }
});

// Presses Reload and waits for the new table.
async function reload(page) {
  await page.evaluate(() => (window.__table = document.querySelector(".gdiff-table")));
  await inWin(page, "Reload").click();
  await page.waitForFunction(() => !window.__table.isConnected && document.querySelector(".gdiff-row"));
}

test("after a Reload at a far place, going back shows the change hidden in the fold", async (t) => {
  const lines = (x) => numbered(60000, { 5: `a${x}`, 30000: `b${x}`, 50000: `c${x}` });
  const { page } = await openBoard(t, project({ "flat.txt": lines(1) }, { "flat.txt": lines(2) }));
  await openFile(page, "flat.txt");
  await win(page).getByLabel("Show whole file").check();
  for (const n of [2, 3]) {
    await inWin(page, "Next change").click();
    await at(page, `${n} of 3`);
  }
  await reload(page);
  await page.evaluate(() => document.querySelector(".gdiff-fold").scrollIntoView({ block: "center" }));
  await page.evaluate(() => (document.querySelector(".gdiff-scroll").scrollTop += 40));
  await at(page, "2 of 3");
  await inWin(page, "Previous change").click();
  await page.waitForFunction(() => document.querySelector(".gdiff-row.is-current"));
  assert.deepEqual(await currentNumbers(page), ["30000"]);
  assert.equal(await inView(page), true);
});

test("one column keeps removed lines above added ones when a fold inside a change opens", async (t) => {
  const lines = (x) => numbered(12500) + Array.from({ length: 3000 }, (_, i) => `${x} ${i}\n`).join("");
  const { page } = await openBoard(t, project({ "a.txt": lines("old") }, { "a.txt": lines("new") }));
  await openFile(page, "a.txt");
  await win(page).getByLabel("Show whole file").check();
  await win(page).getByLabel("One column").check();
  await inWin(page, "Next change").click();
  await at(page, "1 of 1");
  await page.evaluate(() => [...document.querySelectorAll(".gdiff-line")].find((x) => x.textContent === "old 2700").scrollIntoView({ block: "center" }));
  await reload(page);
  await inWin(page, "Previous change").click();
  const inside = win(page).locator(".gdiff-fold", { hasText: "with changes among them" });
  await inside.getByRole("button", { name: /^Show all/ }).click();
  await inside.waitFor({ state: "detached" });
  const kinds = await win(page).locator(".gdiff-row").evaluateAll((all) => all.map((tr) => tr.querySelector(".gdiff-sign")?.textContent ?? ""));
  const signs = kinds.filter(Boolean).join("");
  assert.match(signs, /^-+\++$/, "every removed line, then every added one");
  assert.ok(signs.length >= 5000);
});

test("lines that share only commas and digits open and switch without a long wait", async (t) => {
  let seed = 7;
  const digits = () => Array.from({ length: 450 }, () => (seed = (seed * 48271) % 2147483647) % 10).join(",");
  const data = () => Array.from({ length: 2000 }, () => `${digits()}\n`).join("");
  const s = await openBoard(t, project({ "data.csv": `say one word\n${data()}` }, { "data.csv": `say two word\n${data()}` }));
  const { page } = s;
  await openFile(page, "data.csv");
  assert.deepEqual(await win(page).locator("mark").allTextContents(), ["one", "two"], "the first rows still get their marks");
  // The time the switch holds the page, layout left out.
  const took = await win(page).getByLabel("One column").evaluate((input) => {
    const start = performance.now();
    input.click();
    return performance.now() - start;
  });
  assert.ok(took < 2000, `switched in ${Math.round(took)} ms`);
  assert.deepEqual(await win(page).locator("mark").allTextContents(), ["one", "two"], "and keep them after a switch");
});

test("a file that became a link has its own message", async (t) => {
  const dir = project({ "a.txt": "one\n", "b.txt": "target\n" }, {});
  const g = gitInit(dir);
  g("config", "core.symlinks", "false");
  g("update-index", "--cacheinfo", `120000,${g("rev-parse", "HEAD:b.txt").trim()},a.txt`);
  const { page } = await openBoard(t, dir);
  await nameButton(page, "a.txt").click();
  await says(page, /between a regular file and a link/);
});

test("brackets typed with AltGr step through the files", async (t) => {
  const s = await openBoard(t, project({ "a.js": "one\n", "b.js": "x\n" }, { "a.js": "two\n", "b.js": "y\n" }));
  const { page } = s;
  await openFile(page, "a.js");
  await win(page).evaluate((dlg) => dlg.dispatchEvent(new KeyboardEvent("keydown", { key: "]", ctrlKey: true, altKey: true, modifierAltGraph: true, bubbles: true })));
  await win(page).getByText("y", { exact: true }).waitFor();
  assert.equal(await titleOf(page), "b.js");
  assert.equal(await win(page).locator(".gdiff-scroll").getAttribute("aria-label"), "Changes in b.js");
});

test("the tick is off while an operation is stopped part-way", async (t) => {
  const dir = project({ "a.js": CODE, "c.txt": "base\n" }, { "c.txt": "mine\n" });
  const g = gitInit(dir);
  g("commit", "-q", "-am", "Mine");
  g("checkout", "-q", "-b", "other", "main");
  write(dir, { "c.txt": "theirs\n" });
  g("commit", "-q", "-am", "Theirs");
  g("checkout", "-q", "feature/x");
  assert.throws(() => g("merge", "other"));
  write(dir, { "a.js": CODE_NOW });
  const s = await openBoard(t, dir);
  const { page } = s;
  await page.locator(".git-toolbox-toggle").click();
  await page.getByRole("tab", { name: /^Changes\b/ }).click();
  await openFile(page, "a.js");
  assert.equal(await tick(page).isDisabled(), true);
  assert.equal(await textOf(why(page)), "An operation is stopped part-way, so the tick is off.");
});

test("one column keeps the reading place inside removed lines, and through Show more", async (t) => {
  const before = numbered(5000);
  const s = await openBoard(t, project({ "a.txt": before }, { "a.txt": before.replaceAll("line", "row") }));
  const { page } = s;
  await page.setViewportSize({ width: 1280, height: 420 });
  await openFile(page, "a.txt");
  await toggle(page, "One column").check();
  // The last line on show before the button stays put when more come in above it.
  const more = inWin(page, "Show more");
  await more.scrollIntoViewIfNeeded();
  const lastTop = () => page.evaluate(() => Math.round(window.__last.getBoundingClientRect().top));
  await page.evaluate(() => (window.__last = document.querySelector(".gdiff-more").previousElementSibling));
  const was = await lastTop();
  await more.click();
  assert.ok(Math.abs((await lastTop()) - was) <= 1, "Show more did not move the lines");
  // Halfway down the removed lines, two columns show the same old line.
  await scrollCard(page.locator(".gdiff-scroll"), 3000);
  const topLine = (cell) =>
    page.evaluate((c) => {
      const edge = document.querySelector(".gdiff-scroll").getBoundingClientRect().top + document.querySelector(".gdiff-table thead").offsetHeight;
      const row = [...document.querySelectorAll(".gdiff-row")].find((r) => r.getBoundingClientRect().bottom > edge + 1);
      return Number(row.cells[c].textContent);
    }, cell);
  const old = await topLine(0);
  assert.ok(old > 50, `a removed line is at the top (${old})`);
  await toggle(page, "One column").uncheck();
  assert.equal(await topLine(0), old);
});

test("stepping draws a whole change across the row limit, keeps the keys alive, and works when several files left", async (t) => {
  const edit = (l, i) => (i < 5 || (i >= 1990 && i < 2030) ? l.replace("line", "row") : l);
  const after = numbered(2500).split("\n").map(edit).join("\n");
  const names = ["b.js", "c.js", "d.js"];
  const dir = project(
    { "0.txt": numbered(2500), "a.js": "one\n", ...Object.fromEntries(names.map((n) => [n, "one\n"])) },
    { "0.txt": after, "a.js": "two\n", ...Object.fromEntries(names.map((n) => [n, "two\n"])) }
  );
  const s = await openBoard(t, dir);
  const { page } = s;
  await openFile(page, "0.txt");
  await toggle(page, "Show whole file").check();
  await inWin(page, "Show more").focus();
  await page.keyboard.press("n");
  await at(page, "2 of 2");
  assert.equal((await currentNumbers(page)).length, 40, "all of the change is drawn");
  assert.equal(await focusIn(page), "gdiff-modal");
  await page.keyboard.press("p");
  await at(page, "1 of 2");

  await page.keyboard.press("Escape");
  await nameButton(page, "d.js").click();
  await win(page).locator(".gdiff-row").first().waitFor();
  write(dir, { "b.js": "one\n", "c.js": "one\n", "d.js": "one\n" });
  s.post(READY);
  await nameButton(page, "d.js").waitFor({ state: "detached" });
  await until(() => inWin(page, "Previous file").isEnabled(), 8000);
  await inWin(page, "Previous file").click();
  assert.equal(await titleOf(page), "a.js");
});
