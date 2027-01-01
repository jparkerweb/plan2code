// Page tests for the git board: the path, the task card and the Changes,
// Branches and Sync tabs inside the "All branches and tools" fold-out, drawn
// from a real repository. Run with:
// node --test scripts/test-web-console-page-git.mjs
//
// Each test drives the real console in a real Chrome or Edge through
// scripts/page-test-helpers.mjs: one browser for the file, a fresh console
// session per test. The fixture repo is built under the scrubbed git config
// that skill-script-helpers.mjs sets for the whole process, so the console's
// own snapshot reads it the way the fixture wrote it.

import { gitInit } from "./skill-script-helpers.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { frameInFakeApp, pageSuite, openSession, tempProject, textOf, itemCard, scrollCard , fillBox} from "./page-test-helpers.mjs";
import { cli, until } from "./web-console-test-helpers.mjs";

const suite = pageSuite(test);

// A repo with one commit on main, a second branch, and one file changed on
// the tree since that commit.
function gitProject() {
  const dir = tempProject({ "README.md": "# Sample\n", "src/app.js": "export const app = 1;\n" });
  const g = gitInit(dir);
  g("add", "-A");
  g("commit", "-q", "-m", "First commit");
  g("branch", "feature/export-csv");
  fs.appendFileSync(path.join(dir, "src", "app.js"), "export const more = 2;\n");
  return dir;
}

// What a real Git skill posts once the board is up (notes/git.md): a reread,
// so the console snapshots the repo, and the description of what changed.
const BOARD = { reread: true, board: { describe: "export-more" } };

// Opens the "All branches and tools" fold-out (closed on arrival) and waits for its tabs.
async function openTools(page) {
  const toggle = page.locator(".git-toolbox-toggle");
  await toggle.waitFor();
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  await page.getByRole("tablist").waitFor();
}

test("the git board leads with the path and one task card, and the tools hold Changes, Branches and Sync", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: gitProject(), payload: BOARD });
  const { page } = s;
  const tab = (label) => page.getByRole("tab", { name: new RegExp(`^${label}\\b`) });
  const panel = page.getByRole("tabpanel");

  // On main with a changed file: the path is on Save, and the card carries the file.
  const path = page.getByRole("list", { name: "Where you are" });
  await path.waitFor();
  assert.deepEqual((await path.locator(".git-stop-label").allInnerTexts()).map((x) => x.trim()), ["Save", "Share", "Review", "Tidy"]);
  assert.match(await textOf(path.locator('[aria-current="step"]')), /Save/);
  await page.locator(".git-step").getByText("src/app.js", { exact: true }).waitFor();
  assert.equal(await page.getByRole("tablist").count(), 0, "the tabs stay folded away on arrival");

  await openTools(page);
  assert.deepEqual(
    (await page.getByRole("tab").allInnerTexts()).map((x) => x.trim().split(/\s/)[0]),
    ["Changes", "Branches", "Sync"]
  );

  await tab("Changes").click();
  await page.waitForFunction(() => document.querySelector('[role="tab"][aria-selected="true"]')?.textContent.startsWith("Changes"));
  await panel.getByText(/in the Save step above/).waitFor();
  assert.doesNotMatch(await textOf(panel), /src\/app\.js/, "the Changes tab does not list the files a second time");

  await tab("Branches").click();
  await panel.getByText("feature/export-csv").first().waitFor();
  const branches = await textOf(panel);
  assert.match(branches, /feature\/export-csv/);
  assert.doesNotMatch(await textOf(panel), /in the Save step above/, "the Branches tab still shows the Changes tab");

  await tab("Sync").click();
  await panel.getByText(/nothing to sync/).waitFor();
  const sync = await textOf(panel);
  assert.match(sync, /No remote yet, so nothing to sync/);
  assert.doesNotMatch(sync, /feature\/export-csv/, "the Sync tab still lists the branches");
});

test("each git tab keeps its own scroll place, across a tab switch and an agent post", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: gitProject(), payload: BOARD });
  const { page } = s;
  await openTools(page);
  await page.setViewportSize({ width: 1280, height: 260 });
  const tab = (label) => page.getByRole("tab", { name: new RegExp(`^${label}\\b`) });
  const column = () => page.locator("#main").evaluate((el) => el.scrollTop);
  await tab("Changes").click();
  await page.getByRole("tabpanel").getByText(/in the Save step above/).waitFor();
  await scrollCard(page.locator("#main"), 120);
  // The tabs sit below this short window, so a click on one scrolls the column to it first:
  // a scroll like the person's own, which the board notes. Make it now and give the page a
  // moment to note it, so the place Changes is left at is known before the switch.
  // Done in the page in one step: a redraw may swap the tab for a new one at any moment.
  await page.evaluate(() => {
    document.getElementById("git-tab-branches").scrollIntoView({ block: "center" });
    return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  const changesAt = await column();
  assert.ok(changesAt > 0, "the board's column scrolls");
  // Another tab opens at its own place, not where Changes was left.
  await tab("Branches").click();
  await page.getByRole("tabpanel").getByText("feature/export-csv").first().waitFor();
  assert.equal(await column(), 0, "Branches opened at the place Changes was left");
  await tab("Changes").click();
  await page.getByRole("tabpanel").getByText(/in the Save step above/).waitFor();
  assert.equal(await column(), changesAt, "Changes lost its place across the switch");
  // An agent post redraws the board: still the same place.
  s.post({ title: "Git, take two" });
  await page.waitForFunction(() => document.getElementById("title").textContent.includes("Git, take two"));
  assert.equal(await column(), changesAt, "Changes lost its place across a redraw");
});

// The agent is sitting in `wait`, so the board is the person's to use. A fresh
// session has the agent working, which locks every button but the tabs.
const READY = { ...BOARD, agent: { status: "waiting" } };

// A repo with one commit, then two changes on the tree: src/app.js edited and
// notes.md new. `branch` checks out a branch of its own (or "detached" a bare
// commit); on main the Save form offers a new branch first. `remotes` names the remotes to add.
function changesProject({ branch = null, remotes = [] } = {}) {
  const dir = tempProject({ "README.md": "# Sample\n", "src/app.js": "export const app = 1;\n" });
  const g = gitInit(dir);
  g("add", "-A");
  g("commit", "-q", "-m", "First commit");
  g("branch", "feature/export-csv");
  for (const name of remotes) {
    const bare = tempProject();
    g("init", "-q", "--bare", bare);
    g("remote", "add", name, bare);
  }
  if (branch === "detached") g("checkout", "-q", "--detach");
  else if (branch) g("checkout", "-q", "-b", branch);
  fs.appendFileSync(path.join(dir, "src", "app.js"), "export const more = 2;\n");
  fs.writeFileSync(path.join(dir, "notes.md"), "Notes.\n");
  return dir;
}

const confirmCard = { id: "y1", kind: "confirm", title: "Save these changes", body: "Commit them?" };
const tabButton = (page, label) => page.getByRole("tab", { name: new RegExp(`^${label}\\b`) });
const tickBox = (page, file) => page.getByLabel(`Commit ${file}`, { exact: true });
const ignoreBox = (page, file) => page.getByLabel(`Add to .gitignore: ${file}`, { exact: true });
const subjectBox = (page) => page.locator("#git-subject");
const nameBox = (page) => page.locator("#git-save-name");
// What the git agent posts beside its reread: the commit it suggests.
const suggests = (more = {}) => ({ describe: "export-more", suggest: { subject: "Export more", files: ["src/app.js"], branch: "feature/export-more", ...more } });
// The one action a press sent.
const collected = (s) => {
  const got = s.wait(10);
  assert.equal(got.code, 0, "the agent collected the click");
  assert.equal(got.actions.length, 1, "one press, one action");
  return got.actions[0];
};
const result = (more) => ({ items: [{ id: "git-result", kind: "notice", ...more }], agent: { status: "waiting" } });
// The Branches tab's Switch button, for the one other branch.
const switchButton = (page) => page.getByRole("tabpanel").getByRole("button", { name: "Switch" });
// The task card's button, under the path.
const stepButton = (page, name) => page.locator(".git-step-actions").getByRole("button", { name });

// Whether the board's own controls (not its tabs, the tools toggle or Done
// with git, nor the agent's own cards in the card slot) are all off, or at least one is on. A locked board has every one
// of them disabled, in the card and in the tools alike.
const boardControls = (page) =>
  page.locator(".git-board > :not(.git-cards)").locator("button:not(.git-tab):not(.git-toolbox-toggle):not(.git-done):not(.git-open), input:not(.git-search), select");
const usable = async (page) => {
  const off = await boardControls(page).evaluateAll((all) => all.map((x) => x.disabled));
  return off.some((x) => !x);
};
// The board redraws a moment after its cause, so each check gets time to settle.
const settles = (control, enabled) => until(async () => (await control.isEnabled()) === enabled, 8000);
const settlesUsable = (page, want) => until(async () => (await usable(page)) === want, 8000);
const titled = (page, text) => page.waitForFunction((x) => document.getElementById("title").textContent.includes(x), text);

// A click there was saved and then read by nobody, while the board looked live.
test("with the agent closed the board's controls are off and Done with git says why, until a fresh agent is there", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: changesProject({ branch: "feature/x" }), payload: READY, env: { PLAN2CODE_IN_APP: "1" } });
  const tell = await frameInFakeApp(s);
  await tell({ plan2code: "agent-state", state: "running", generation: 1 });
  await stepButton(s.page, "Commit 2 files").waitFor();
  assert.ok(await settlesUsable(s.page, true));
  await tell({ plan2code: "agent-state", state: "ended", generation: 1, reason: "exited with code 0" });
  assert.ok(await settlesUsable(s.page, false), "nothing would run the click");
  const done = s.page.locator(".git-done");
  assert.equal(await done.isDisabled(), true);
  assert.match(await done.getAttribute("title"), /^The agent has closed/);
  await tell({ plan2code: "agent-state", state: "running", generation: 2 });
  assert.ok(await settlesUsable(s.page, true));
});

test("the next step's Commit sends the files ticked in the table as one __git action, with its reply sentence", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: changesProject({ branch: "feature/x" }), payload: READY });
  const { page } = s;
  await stepButton(page, "Commit 2 files").waitFor();
  await tickBox(page, "notes.md").uncheck();
  await stepButton(page, "Commit 1 file").click();
  const got = s.wait(10);
  assert.equal(got.code, 0, "the agent collected the click");
  assert.deepEqual(got.actions, [{ i: "__git", type: "git", op: "commit", files: ["src/app.js"], ignore: [] }]);
  assert.equal(got.reply, "Commit this file: src/app.js.");
});

test("a board click is exactly one __git action", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: gitProject(), payload: READY });
  const { page } = s;
  await openTools(page);
  await tabButton(page, "Branches").click();
  await switchButton(page).click();
  const got = s.wait(10);
  assert.equal(got.code, 0);
  assert.equal(got.actions.length, 1, "one click, one action");
  assert.equal(got.actions[0].i, "__git");
  assert.equal(got.actions[0].type, "git");
  assert.equal(got.reply, "Switch to feature/export-csv.");
  assert.notEqual(s.wait(1).code, 0, "nothing else was sent beside it");
});

test("the board stays locked from a click until the agent's next post, not just until it is collected", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: gitProject(), payload: READY });
  const { page } = s;
  await openTools(page);
  await tabButton(page, "Branches").click();
  assert.ok(await settlesUsable(page, true), "the board is the person's before any click");
  await switchButton(page).click();
  assert.ok(await settlesUsable(page, false), "locked from the click");
  // The agent has the click now (it is running git), and the board still waits.
  assert.equal(s.wait(10).code, 0);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(await usable(page), false, "collected is not yet answered");
  // The agent's next post lets the board go.
  s.post({ title: "Switched", agent: { status: "waiting" } });
  await titled(page, "Switched");
  assert.ok(await settlesUsable(page, true), "the agent's post gave the board back");
});

test("an open card of the agent's holds the board, and a notice does not", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: gitProject(), payload: READY });
  const { page } = s;
  assert.ok(await settlesUsable(page, true));
  s.post({ items: [{ id: "n1", kind: "notice", title: "Heads up", body: "Nothing to act on." }], agent: { status: "waiting" } });
  await page.getByText("Heads up", { exact: true }).waitFor();
  assert.equal(await usable(page), true, "a notice leaves the board alone");
  s.post({ items: [confirmCard], agent: { status: "waiting" } });
  await itemCard(page, "y1").waitFor();
  assert.ok(await settlesUsable(page, false), "a question card holds the board");
});

test("the git board lets go of a working agent that went adrift", async (t) => {
  const working = { agent: { status: "working", activity: "Looking at the repo" } };
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: gitProject(), clock: true, payload: { ...BOARD, ...working } });
  const { page } = s;
  assert.equal(await usable(page), false, "a working agent holds the board");
  // Nobody has listened for longer than the adrift limit. The board only
  // redraws on a post, and the agent is still "working" in it: the lock must
  // not outlive the agent.
  await page.clock.fastForward(200_000);
  s.post({ title: "Still on it", ...working });
  await titled(page, "Still on it");
  assert.ok(await settlesUsable(page, true), "an agent gone quiet gave the board back");
});

test("a suggested commit is accepted in one press, on a new branch from main", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: changesProject(), payload: { ...READY, board: suggests() } });
  const { page } = s;
  await stepButton(page, "Commit 1 file").click();
  assert.deepEqual(collected(s), {
    i: "__git", type: "git", op: "create", name: "feature/export-more", from: "main", then: "commit", files: ["src/app.js"], ignore: [], subject: "Export more",
  });
});

test("the message, the branch and the files are changed, and a new file ignored, before the one press", async (t) => {
  const dir = changesProject();
  fs.writeFileSync(path.join(dir, "scratch.txt"), "Scratch.\n");
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: dir, payload: { ...READY, board: suggests() } });
  const { page } = s;
  assert.equal(await subjectBox(page).inputValue(), "Export more");
  await subjectBox(page).fill("Export two values");
  await nameBox(page).fill("feature/two-values");
  assert.equal(await ignoreBox(page, "src/app.js").count(), 0, "a file git tracks cannot be ignored");
  await tickBox(page, "notes.md").check();
  await ignoreBox(page, "scratch.txt").check();
  assert.equal(await subjectBox(page).inputValue(), "Export two values", "the ticks redraw, and the typing stays");
  await stepButton(page, "Commit 2 files").click();
  const sent = collected(s);
  assert.deepEqual([sent.op, sent.name, sent.subject, sent.ignore], ["create", "feature/two-values", "Export two values", ["scratch.txt"]]);
  assert.deepEqual([...sent.files].sort(), ["notes.md", "src/app.js"]);
});

test("Commit and push goes out as one action, and is not offered with no remote", async (t) => {
  const browser = await suite.browser();
  const s = await openSession(browser, { t, workflow: "git", project: changesProject({ branch: "feature/x", remotes: ["origin"] }), payload: { ...READY, board: suggests() } });
  await stepButton(s.page, "Commit and push").click();
  const got = s.wait(10);
  assert.deepEqual(got.actions, [{ i: "__git", type: "git", op: "commit", files: ["src/app.js"], ignore: [], subject: "Export more", push: true }]);
  assert.equal(got.reply, 'Commit this file: src/app.js. Message: "Export more". Then push.');
  const bare = await openSession(browser, { t, workflow: "git", project: changesProject({ branch: "feature/x" }), payload: READY });
  await stepButton(bare.page, "Commit 2 files").waitFor();
  assert.equal(await stepButton(bare.page, "Commit and push").count(), 0);
});

test("a commit goes to another branch from the list", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: changesProject({ branch: "feature/x" }), payload: { ...READY, board: suggests() } });
  const { page } = s;
  await page.locator("#git-where-other").check();
  await page.locator("#git-save-other").selectOption("feature/export-csv");
  await stepButton(page, "Commit 1 file").click();
  const sent = collected(s);
  assert.deepEqual([sent.op, sent.branch, sent.then, sent.subject], ["switch", "feature/export-csv", "commit", "Export more"]);
});

test("Git from the dashboard: an empty message sends no subject, so the agent drafts it", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: changesProject(), payload: READY });
  const { page } = s;
  assert.equal(await subjectBox(page).inputValue(), "");
  assert.equal(await nameBox(page).inputValue(), "feature/export-more", "named from the agent's description");
  await stepButton(page, "Commit 2 files").click();
  const sent = collected(s);
  assert.equal(sent.op, "create");
  assert.equal(Object.hasOwn(sent, "subject"), false);
});

test("a commit with no branch to land on makes one from the commit they are at", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: changesProject({ branch: "detached" }), payload: READY });
  const { page } = s;
  await tickBox(page, "notes.md").uncheck();
  assert.equal(await page.locator("#git-where-here").count(), 0);
  await stepButton(page, "Commit 1 file").click();
  const sent = collected(s);
  assert.deepEqual([sent.op, sent.then, sent.files], ["create", "commit", ["src/app.js"]]);
  assert.match(sent.from, /^[0-9a-f]{7,}$/);
});

test("typing in the message or the branch name keeps the focus and the caret across an agent post", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: changesProject(), payload: { ...READY, board: suggests() } });
  const { page } = s;
  let n = 0;
  for (const box of [subjectBox(page), nameBox(page)]) {
    await box.fill("abcdef");
    await box.press("Home");
    await box.press("ArrowRight");
    await box.press("ArrowRight");
    s.post({ title: `Redraw ${++n}`, agent: { status: "waiting" } });
    await titled(page, `Redraw ${n}`);
    await page.keyboard.type("X");
    assert.equal(await box.inputValue(), "abXcdef");
  }
});

test("a changed Save form outlives an agent post, a second suggestion and a reload; an untouched field follows", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: changesProject(), payload: { ...READY, board: suggests() } });
  const { page } = s;
  await subjectBox(page).fill("My words");
  s.post({ title: "Again", board: suggests({ subject: "Their words", branch: "fix/second", files: ["notes.md"] }), agent: { status: "waiting" } });
  await titled(page, "Again");
  assert.equal(await subjectBox(page).inputValue(), "My words");
  assert.equal(await nameBox(page).inputValue(), "fix/second", "the name was left alone, so it follows");
  assert.equal(await tickBox(page, "notes.md").isChecked(), true, "and so do the ticks");
  assert.equal(await tickBox(page, "src/app.js").isChecked(), false);

  await nameBox(page).fill("feature/mine");
  await tickBox(page, "src/app.js").check();
  await page.locator("#git-where-other").check();
  s.post({ title: "Third", board: suggests({ subject: "Third words", branch: "fix/third" }), agent: { status: "waiting" } });
  await titled(page, "Third");
  const holds = async (when) => {
    assert.equal(await subjectBox(page).inputValue(), "My words", when);
    assert.equal(await page.locator("#git-where-other").isChecked(), true, when);
    assert.equal(await tickBox(page, "src/app.js").isChecked(), true, when);
    assert.equal(await tickBox(page, "notes.md").isChecked(), true, when);
  };
  await holds("after a second suggestion");
  await page.reload();
  await subjectBox(page).waitFor();
  await holds("after a reload");
  await page.locator("#git-where-new").check();
  assert.equal(await nameBox(page).inputValue(), "feature/mine");
});

test("a failed commit leaves the form as sent, a Refresh does too, and a landed one clears it", async (t) => {
  const dir = changesProject({ branch: "feature/x" });
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: dir, payload: READY });
  const { page } = s;
  await subjectBox(page).fill("Mine");
  await tickBox(page, "notes.md").uncheck();
  const holds = async (when) => {
    assert.ok(await settles(subjectBox(page), true), `${when}: the board came back`);
    assert.equal(await subjectBox(page).inputValue(), "Mine", when);
    assert.equal(await tickBox(page, "notes.md").isChecked(), false, when);
  };

  await stepButton(page, "Commit 1 file").click();
  assert.equal(collected(s).subject, "Mine");
  s.post({ reread: true, title: "Failed", ...result({ title: "The commit did not go through", body: "A hook stopped it." }) });
  await titled(page, "Failed");
  await holds("after a failed commit");

  // A branch git refuses to switch to: the same, with the pick kept.
  await page.locator("#git-where-other").check();
  await stepButton(page, "Commit 1 file").click();
  assert.equal(collected(s).op, "switch");
  s.post({ reread: true, title: "Refused", ...result({ title: "Could not switch", body: "Your changes would be lost." }) });
  await titled(page, "Refused");
  await holds("after a refused switch");
  assert.equal(await page.locator("#git-where-other").isChecked(), true);
  await page.locator("#git-where-here").check();

  await page.locator(".git-toolbox-toggle").click();
  await tabButton(page, "Sync").click();
  await page.locator(".git-sync-actions").getByRole("button", { name: "Refresh" }).click();
  assert.equal(collected(s).op, "refresh");
  s.post({ reread: true, title: "Refreshed", ...result({ op: "refresh", title: "Refreshed", body: "Nothing new." }) });
  await titled(page, "Refreshed");
  await holds("after a Refresh");

  await stepButton(page, "Commit 1 file").click();
  collected(s);
  const g = gitInit(dir, "feature/x");
  g("add", "src/app.js");
  g("commit", "-q", "-m", "Mine");
  fs.writeFileSync(path.join(dir, "later.md"), "Later.\n");
  s.post({ reread: true, title: "Committed", ...result({ op: "commit", title: "Committed 1 file", body: "Mine" }) });
  await titled(page, "Committed");
  await tickBox(page, "later.md").waitFor();
  assert.ok(await settles(subjectBox(page), true));
  assert.equal(await subjectBox(page).inputValue(), "", "the message went with its commit");
  assert.equal(await tickBox(page, "notes.md").isChecked(), true, "the ticks start afresh");
});

test("a failed commit keeps what was accepted untouched, when the agent's post drops the suggestion", async (t) => {
  const dir = changesProject();
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: dir, payload: { ...READY, board: suggests() } });
  const { page } = s;
  await stepButton(page, "Commit 1 file").click();
  assert.equal(collected(s).op, "create");
  // The branch was made, then the commit failed.
  gitInit(dir)("checkout", "-q", "-b", "feature/export-more");
  s.post({ reread: true, title: "Failed", board: { describe: "other-words" }, ...result({ title: "The commit did not go through", body: "A hook stopped it." }) });
  await titled(page, "Failed");
  assert.ok(await settles(subjectBox(page), true));
  assert.equal(await subjectBox(page).inputValue(), "Export more");
  assert.equal(await tickBox(page, "notes.md").isChecked(), false, "the file left out stays out");
  assert.equal(await page.locator("#git-where-here").isChecked(), true, "they are on the new branch now");
  await stepButton(page, "Commit 1 file").click();
  assert.deepEqual(collected(s), { i: "__git", type: "git", op: "commit", files: ["src/app.js"], ignore: [], subject: "Export more" });
});

test("a failed commit keeps a ticked new folder, and an accepted message stays out of a .gitignore-only commit", async (t) => {
  const dir = changesProject({ branch: "feature/x" });
  fs.mkdirSync(path.join(dir, "extra"));
  fs.writeFileSync(path.join(dir, "extra", "one.md"), "One.\n");
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: dir, payload: { ...READY, board: suggests() } });
  const { page } = s;
  await tickBox(page, "extra/").check();
  await stepButton(page, "Commit 2 files").click();
  assert.deepEqual([...collected(s).files].sort(), ["extra/", "src/app.js"]);
  // The files were added, then a hook stopped the commit.
  gitInit(dir, "feature/x")("add", "src/app.js", "extra");
  s.post({ reread: true, title: "Failed", ...result({ title: "The commit did not go through", body: "A hook stopped it." }) });
  await titled(page, "Failed");
  assert.ok(await settles(subjectBox(page), true));
  assert.equal(await tickBox(page, "extra/one.md").isChecked(), true, "the folder's file is still going");

  await tickBox(page, "extra/one.md").uncheck();
  await tickBox(page, "src/app.js").uncheck();
  await ignoreBox(page, "notes.md").check();
  await stepButton(page, "Add 1 to .gitignore").click();
  assert.deepEqual(collected(s), { i: "__git", type: "git", op: "commit", files: [], ignore: ["notes.md"] });
});

test("a .gitignore written before a failed commit is still ticked for the second press", async (t) => {
  const dir = changesProject({ branch: "feature/x" });
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: dir, payload: { ...READY, board: suggests() } });
  const { page } = s;
  await ignoreBox(page, "notes.md").check();
  await stepButton(page, "Commit 1 file").click();
  assert.deepEqual(collected(s).ignore, ["notes.md"]);
  fs.writeFileSync(path.join(dir, ".gitignore"), "/notes.md\n");
  s.post({ reread: true, title: "Failed", ...result({ title: "The commit did not go through", body: "A hook stopped it." }) });
  await titled(page, "Failed");
  await tickBox(page, ".gitignore").waitFor();
  assert.ok(await settles(subjectBox(page), true));
  assert.equal(await tickBox(page, ".gitignore").isChecked(), true);
  await stepButton(page, "Commit 2 files").click();
  const again = collected(s);
  assert.deepEqual([[...again.files].sort(), again.ignore, again.subject], [[".gitignore", "src/app.js"], [], "Export more"]);
});

test("a press stopped before .gitignore is written leaves the person's unticked .gitignore unticked", async (t) => {
  const dir = changesProject({ branch: "feature/x" });
  fs.writeFileSync(path.join(dir, ".gitignore"), "mine\n");
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: dir, payload: { ...READY, board: suggests() } });
  const { page } = s;
  assert.equal(await tickBox(page, ".gitignore").isChecked(), false);
  await ignoreBox(page, "notes.md").check();
  await stepButton(page, "Commit 1 file").click();
  collected(s);
  s.post({ reread: true, title: "Refused", ...result({ title: "Could not switch", body: "Nothing ran." }) });
  await titled(page, "Refused");
  assert.ok(await settles(subjectBox(page), true));
  assert.equal(await tickBox(page, ".gitignore").isChecked(), false);
  assert.equal(await ignoreBox(page, "notes.md").isChecked(), true, "the ignore pick is kept");
});

test("a suggested message emptied for a fresh draft takes that draft on Back to the files", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: changesProject({ branch: "feature/x" }), payload: { ...READY, board: suggests() } });
  const { page } = s;
  await subjectBox(page).fill("");
  await stepButton(page, "Commit 1 file").click();
  const sent = collected(s);
  assert.equal(Object.hasOwn(sent, "subject"), false);
  s.post({ reread: true, title: "Failed", ...result({ title: "Nothing ran", body: "Stopped." }) });
  await titled(page, "Failed");
  assert.ok(await settles(subjectBox(page), true));
  assert.equal(await subjectBox(page).inputValue(), "", "the emptied one does not come back");
  s.post({ reread: true, title: "Back", board: { describe: "export-more", suggest: { subject: "Export a second value", files: sent.files } }, agent: { status: "waiting" } });
  await titled(page, "Back");
  assert.ok(await until(async () => (await subjectBox(page).inputValue()) === "Export a second value", 8000), "the fresh draft is in the box");
  await page.getByText("Suggested for these files.").waitFor();
});

test("a form whose files were committed through a card gives way to the next suggestion", async (t) => {
  const dir = changesProject({ branch: "feature/x" });
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: dir, payload: READY });
  const { page } = s;
  await subjectBox(page).fill("Mine");
  await tickBox(page, "notes.md").uncheck();
  await openTools(page);
  await tabButton(page, "Branches").click();
  await switchButton(page).first().click();
  assert.equal(collected(s).op, "switch");
  // Commit first took src/app.js; notes.md is still there.
  const g = gitInit(dir, "feature/x");
  g("add", "src/app.js");
  g("commit", "-q", "-m", "Drafted on the card");
  s.post({ reread: true, title: "Switched", board: { describe: "notes", suggest: { subject: "Write the notes down", files: ["notes.md"] } }, ...result({ op: "switch", title: "Switched", body: "Done." }) });
  await titled(page, "Switched");
  assert.ok(await until(async () => (await subjectBox(page).inputValue()) === "Write the notes down", 8000), "the old message is gone");
  assert.equal(await tickBox(page, "notes.md").isChecked(), true);
});

test("a commit that lands after the agent went quiet still clears the form", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: changesProject({ branch: "feature/x" }), clock: true, payload: READY });
  const { page } = s;
  await subjectBox(page).fill("Mine");
  await stepButton(page, "Commit 2 files").click();
  assert.equal(collected(s).subject, "Mine");
  // A slow hook: silent past the limit, the board lets go, and a look at the tools redraws it.
  await page.clock.fastForward(200_000);
  s.post({ title: "Still on it", agent: { status: "working" } });
  await titled(page, "Still on it");
  assert.ok(await settlesUsable(page, true), "an agent gone quiet gave the board back");
  await page.locator(".git-toolbox-toggle").click();
  assert.equal(await subjectBox(page).inputValue(), "Mine", "nothing is decided yet");
  s.post({ reread: true, title: "Committed", ...result({ op: "commit", title: "Committed 2 files", body: "Mine" }) });
  await titled(page, "Committed");
  assert.ok(await until(async () => (await subjectBox(page).inputValue()) === "", 8000), "the message went with its commit");
});

// Every control of the Save form, on or off.
const formControls = (page) => page.locator(".git-save").locator("input, select, button").evaluateAll((all) => all.map((x) => !x.disabled));
const formLive = (page) => until(async () => { const on = await formControls(page); return on.length > 5 && on.every(Boolean); }, 8000);

test("Commit it now opens Git with the commit suggested and nothing locked, and the next one follows once it landed", async (t) => {
  const dir = changesProject();
  const s = await openSession(await suite.browser(), { t, workflow: "quick-task", project: dir, payload: { agent: { status: "working", activity: "Task 1 of 1" } } });
  const { page } = s;
  s.post({ finish: { headline: "Quick task done", command: "git add -- src/app.js && git commit -m x -m y", commit: true, dashboard: true } });
  await page.locator("#main").getByRole("button", { name: "Commit it now" }).click();
  assert.equal(collected(s).i, "__commit");
  cli(["open", "--resume", s.sid, "--no-open", "--workflow", "git"], { cwd: dir });
  s.post({ reread: true, board: suggests({ part: 1, of: 2 }), agent: { status: "waiting" } });

  await subjectBox(page).waitFor();
  assert.ok(await formLive(page), "every control of the form is theirs");
  assert.equal(await page.locator(".git-cards [data-item]").count(), 0, "no question card");
  assert.equal(await page.locator(".git-locked").count(), 0);
  assert.equal(await subjectBox(page).inputValue(), "Export more");
  await page.getByText("Commit 1 of 2, suggested for these files.").waitFor();
  await stepButton(page, "Commit 1 file").click();
  const sent = collected(s);
  assert.deepEqual([sent.op, sent.name, sent.then, sent.files, sent.subject], ["create", "feature/export-more", "commit", ["src/app.js"], "Export more"]);

  const g = gitInit(dir);
  g("checkout", "-q", "-b", "feature/export-more");
  g("add", "src/app.js");
  g("commit", "-q", "-m", "Export more");
  s.post({ reread: true, title: "Committed", board: { describe: "notes", suggest: { subject: "Write the notes down", files: ["notes.md"], part: 2, of: 2 } }, ...result({ op: "commit", title: "Committed 1 file", body: "Export more" }) });
  await titled(page, "Committed");
  assert.ok(await until(async () => (await subjectBox(page).inputValue()) === "Write the notes down", 8000), "the form holds the next suggestion");
  assert.ok(await formLive(page));
  await page.getByText("Commit 2 of 2, suggested for these files.").waitFor();
  assert.equal(await tickBox(page, "notes.md").isChecked(), true);
  assert.equal(await page.locator("#git-where-here").isChecked(), true, "on the branch the first commit made");
});

test("Back to the files on a drafted message commits nothing and gives the board back with the draft in it", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: changesProject({ branch: "feature/x" }), payload: READY });
  const { page } = s;
  await tickBox(page, "notes.md").uncheck();
  await stepButton(page, "Commit 1 file").click();
  const sent = collected(s);
  assert.equal(Object.hasOwn(sent, "subject"), false);
  // The two cards of notes/git.md, "A drafted message".
  s.post({
    items: [
      { id: "subject-1", kind: "text", title: "Commit subject", body: "`src/app.js`", placeholder: "Export a second value", pattern: "^.{1,100}$", patternHint: "At most 100 characters." },
      { id: "push-1", kind: "choice", title: "Commit or push?", body: "This stays on your machine until it is pushed.", allowOther: false, options: [{ text: "Commit only", recommended: true }, { text: "Commit and push" }, { text: "Back to the files" }] },
    ],
  });
  await itemCard(page, "subject-1").waitFor();
  await page.locator(".git-locked").waitFor();
  await page.getByRole("button", { name: /Commit or push\?/ }).last().click();
  await itemCard(page, "push-1").getByText("Back to the files").click();
  await page.click("#btn-send");
  const back = s.wait(10);
  assert.equal(back.code, 0, "the choice goes alone, with the message card left empty");
  assert.match(back.reply, /Back to the files|push\?: c/i);

  s.post({ reread: true, title: "Back", settle: true, items: [{ id: "subject-1", _delete: true }], board: { describe: "export-more", suggest: { subject: "Export a second value", files: sent.files } }, agent: { status: "waiting" } });
  await titled(page, "Back");
  assert.ok(await formLive(page), "every control of the form is theirs again");
  assert.equal(await page.locator(".git-locked").count(), 0);
  assert.equal(await subjectBox(page).inputValue(), "Export a second value", "the draft is in the box");
  assert.equal(await tickBox(page, "src/app.js").isChecked(), true);
  assert.equal(await tickBox(page, "notes.md").isChecked(), false, "the ticks are as sent");
  assert.equal(gitInit(s.project, "feature/x")("rev-list", "--count", "HEAD").toString().trim(), "1", "nothing was committed");
});

test("an open card locks the whole Save form and says why, until it is settled", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: changesProject({ remotes: ["origin"] }), payload: { ...READY, board: suggests() } });
  const { page } = s;
  // A file's name opens its changes, which only reads: it stays live.
  const live = () => page.locator(".git-save").locator("input, select, button:not(.git-open)").evaluateAll((all) => all.filter((x) => !x.disabled).length);
  const lock = page.locator(".git-locked");
  assert.ok((await live()) > 5, "the form is theirs");
  assert.equal(await lock.count(), 0);
  s.post({ items: [confirmCard], agent: { status: "waiting" } });
  await itemCard(page, "y1").waitFor();
  await lock.waitFor();
  assert.equal(await textOf(lock), "Answer the question above to use this.");
  assert.equal(await live(), 0, "every control of the form is off");
  s.post({ items: [{ id: "y1", status: "answered", answer: { yes: true } }], agent: { status: "waiting" } });
  await lock.waitFor({ state: "detached" });
  assert.ok(await until(async () => (await live()) > 5, 8000), "and back once it is settled");
});

test("Publish names a remote only when there is exactly one", async (t) => {
  const browser = await suite.browser();
  const published = async (remotes) => {
    const s = await openSession(browser, { t, workflow: "git", project: changesProject({ branch: "feature/x", remotes }), payload: READY });
    await openTools(s.page);
    await tabButton(s.page, "Sync").click();
    await s.page.locator(".git-sync-actions").getByRole("button", { name: "Publish" }).click();
    const got = s.wait(10);
    assert.equal(got.code, 0);
    await s.stop();
    return got;
  };
  const one = await published(["origin"]);
  assert.equal(one.actions[0].remote, "origin");
  assert.equal(one.reply, "Publish to origin.");
  const two = await published(["origin", "backup"]);
  assert.equal(Object.hasOwn(two.actions[0], "remote"), false, "with two remotes the agent is the one to ask which");
  assert.equal(two.reply, "Publish.");
});

test("over the git board a note box grows with its text, and the no-repo note only points above when a card is there", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: gitProject(), payload: READY });
  s.post({ items: [confirmCard], agent: { status: "waiting" } });
  const note = itemCard(s.page, "y1").locator(".md-host").first();
  await note.waitFor();
  const before = await note.evaluate((el) => el.offsetHeight);
  await fillBox(note, Array.from({ length: 8 }, (_, n) => `Line ${n + 1} of a longer note.`).join("\n"));
  const after = await note.evaluate((el) => el.offsetHeight);
  assert.ok(after > before + 40, `the note box grew with its text: ${before} to ${after}`);

  // A folder that is no repository: the note points up only once there is a card up there.
  const bare = await openSession(await suite.browser(), { t, workflow: "git", payload: { reread: true, agent: { status: "waiting" } } });
  const aside = bare.page.locator(".git-note");
  await aside.waitFor();
  assert.match(await textOf(aside), /will ask what to do here in a moment/);
  bare.post({ items: [confirmCard], agent: { status: "waiting" } });
  await itemCard(bare.page, "y1").waitFor();
  assert.match(await textOf(aside), /asks above what to do/);
});

// The three W25 leftovers, checked against the current build.
test("the board offers one Commit N files, Send is gone with nothing to send, and Done with git sits in the header", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: changesProject({ branch: "feature/x" }), payload: READY });
  const { page } = s;
  await stepButton(page, "Commit 2 files").waitFor();
  await openTools(page);
  // One Commit N files across the whole board, tools open.
  assert.equal(await page.getByRole("button", { name: /^Commit \d+ files?$/ }).count(), 1, "one commit button on the board");
  // Unticking a file moves the one button's count.
  await tickBox(page, "notes.md").uncheck();
  await stepButton(page, "Commit 1 file").waitFor();

  // No open card and nothing staged: the footer keeps its words, the Send button is not drawn.
  assert.equal(await page.locator("#btn-send").isHidden(), true, "no Send button on a board with nothing to send");
  assert.match((await page.locator("#footer-summary").innerText()).trim(), /Nothing to send yet/, "the status words stay");

  // Done with git is in the header, at the right end of the branch row, never inside the tools.
  const done = page.getByRole("button", { name: "Done with git" });
  assert.equal(await page.locator(".git-head").getByRole("button", { name: "Done with git" }).count(), 1, "in the header");
  assert.equal(await page.locator(".git-toolbox").getByRole("button", { name: "Done with git" }).count(), 0, "not inside the tools");
  const [row, btn] = await Promise.all([page.locator(".git-head-row").boundingBox(), done.boundingBox()]);
  assert.ok(btn.x + btn.width >= row.x + row.width - 2, "at the right end of the row");
});

test("a card open on the board brings the Send button back", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "git", project: changesProject({ branch: "feature/x" }), payload: { ...READY, items: [confirmCard] } });
  await s.page.locator("#btn-send").waitFor({ state: "visible" });
});
