// Page tests for the Workspace dialog and @mentions: adding a folder from the
// footer label, what the next send tells the agent, and picking a folder from
// the list an @ opens in a note. Run with:
// node --test scripts/test-web-console-page-workspace.mjs
//
// Each test drives the real console in a real Chrome or Edge through
// scripts/page-test-helpers.mjs: one browser for the file, a fresh console
// session per test.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pageSuite, openSession, itemCard, textOf , fillBox, boxValue} from "./page-test-helpers.mjs";
import { tempFolder } from "./web-console-test-helpers.mjs";

const suite = pageSuite(test);

// A plan session on the person's turn: one text question, the agent listening.
const PLAN_QUESTION = {
  items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name for the export." }],
  agent: { status: "waiting" },
};

// A folder named `datasets` in its own temp parent, so its @name is known.
function datasetsFolder() {
  const dir = path.join(tempFolder(), "datasets");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Opens Workspace from the footer label and adds `dir` by typing its path.
async function addFolderFromDialog(s, dir) {
  await s.page.locator("#footer-where").click();
  await s.page.locator("#workspace-modal[open]").waitFor();
  await fillBox(s.page.locator("#workspace-path"), dir);
  await s.page.locator("#workspace-add").click();
  await s.page.locator("#workspace-add-msg.is-good").waitFor();
}

// What a person sees break: a folder that does not show in the dialog, or
// that the agent is never told about.
test("a folder added in Workspace is listed with its @name, and the next send tells the agent in its reply", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  const dir = datasetsFolder();
  await addFolderFromDialog(s, dir);

  assert.equal(await textOf(s.page.locator("#workspace-add-msg")), "Added as @datasets.");
  const rows = s.page.locator("#workspace-list .ws-entry");
  assert.equal(await rows.count(), 2, "the project's own folder and the new one");
  const added = rows.filter({ hasText: "@datasets" });
  assert.equal(await added.count(), 1);
  assert.equal(await textOf(added.locator(".ws-path")), dir);
  assert.equal(await added.locator(".ws-original").count(), 0, "only the first folder is the original");
  assert.equal(await rows.first().locator(".ws-original").count(), 1);
  assert.equal(await boxValue(s.page.locator("#workspace-path")), "", "the path box empties after an add");

  await s.page.locator("#workspace-done").click();
  await s.page.locator("#workspace-modal[open]").waitFor({ state: "detached" });
  await fillBox(itemCard(s.page, "q1").locator(".md-host, input[type=text]").first(), "audit-export");
  await s.page.click("#btn-send");
  const got = s.wait(10);
  assert.equal(got.code, 0, `nothing was sent (wait exit ${got.code})`);
  assert.ok(got.reply.includes("audit-export"), `the answer is in the reply: ${got.reply}`);
  assert.ok(got.reply.includes("Workspace: added @datasets"), `the Workspace line: ${got.reply}`);
  assert.ok(got.reply.includes(dir), `the Workspace line names the path: ${got.reply}`);
});

// What a person sees break: an @ that offers nothing, or a pick that leaves
// the box as it was.
test("an @ in a one-line answer box offers the workspace's folders too", async (t) => {
  const question = { ...PLAN_QUESTION, items: [{ ...PLAN_QUESTION.items[0], id: "n1", kind: "text", options: undefined, pattern: "^.{1,100}$", patternHint: "At most 100 characters." }] };
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: question });
  await addFolderFromDialog(s, datasetsFolder());
  await s.page.locator("#workspace-done").click();
  await s.page.locator("#workspace-modal[open]").waitFor({ state: "detached" });
  await s.page.waitForFunction(() => (document.getElementById("footer-where").dataset.key || "").includes("+ 1 folder"));
  await s.page.locator('input[type="text"][aria-controls="mention-pop"]').pressSequentially("Look in @da");
  await s.page.locator("#mention-pop .mention-opt", { hasText: "@datasets" }).waitFor();
});

test("an @ in a note offers the workspace's folders, and picking one writes its @name into the note", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await addFolderFromDialog(s, datasetsFolder());
  await s.page.locator("#workspace-done").click();
  await s.page.locator("#workspace-modal[open]").waitFor({ state: "detached" });
  // The @ list is the page's workspace frame, which can land after the
  // dialog closes; typed before then, the @ has nothing to offer. The footer
  // reads the same frame.
  await s.page.waitForFunction(() => (document.getElementById("footer-where").dataset.key || "").includes("+ 1 folder"));

  const note = s.page.locator("#aside #thread-q1");
  const ed = note.locator(".cm-content");
  await ed.click();
  await ed.pressSequentially("Look in @da");
  const pop = s.page.locator("#mention-pop");
  await pop.waitFor();
  const options = pop.locator(".mention-opt");
  assert.deepEqual(await options.allTextContents(), ["@datasets"], "only the folder that matches what was typed");
  // The list repaints on every key release, so Playwright's click can lose
  // its option to a repaint on a slow machine and retry for a minute: click
  // the option in one step from the page instead.
  await s.page.evaluate(() => document.querySelector("#mention-pop .mention-opt").click());
  await pop.waitFor({ state: "detached" });
  assert.equal(await boxValue(note), "Look in @datasets ");

  // A bare @ lists every folder, the project's own first.
  await ed.pressSequentially("and @");
  await pop.waitFor();
  assert.equal(await pop.locator(".mention-opt").count(), 2);
  await s.page.keyboard.press("Escape");
  await pop.waitFor({ state: "detached" });
});

// What a person sees break: an Open folder button in the wrong place, a press
// that says nothing, or a failure that names the wrong thing.
test("Open folder sits before Copy path, says why nothing opened, flashes Opened on success, and is disabled for a folder gone from disk", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  const dir = datasetsFolder();
  await addFolderFromDialog(s, dir);
  const row = s.page.locator("#workspace-list .ws-entry").filter({ hasText: "@datasets" });
  assert.deepEqual(await row.locator(".ws-path-row button").allTextContents(), ["Open folder", "Copy path", "Remove"]);

  // The test console runs with PLAN2CODE_NO_BROWSER: the real route answers
  // the honest refusal, worded for a folder.
  const open = row.locator(".ws-open");
  await open.click();
  const mark = row.locator(".ws-open-failed");
  await mark.waitFor();
  assert.equal(
    await textOf(mark),
    "This folder could not open: opening apps from the console is turned off here (NO_BROWSER is set). Copy the path and open it yourself."
  );

  await s.page.route(/\/workspace\/open$/, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) }));
  await open.click();
  await s.page.waitForFunction(() => {
    const b = [...document.querySelectorAll("#workspace-list .ws-open")].find((x) => x.closest(".ws-entry").textContent.includes("@datasets"));
    return b && b.textContent === "Opened" && b.disabled;
  });
  assert.equal(await mark.count(), 0, "a press that worked clears the old failure");
  await s.page.waitForFunction(
    () => [...document.querySelectorAll("#workspace-list .ws-open")].every((b) => b.textContent === "Open folder"),
    null,
    { timeout: 5000 }
  );
  await s.page.unroute(/\/workspace\/open$/);

  fs.rmSync(dir, { recursive: true, force: true });
  await s.page.locator("#workspace-done").click();
  await s.page.locator("#workspace-modal[open]").waitFor({ state: "detached" });
  await s.page.locator("#footer-where").click();
  await row.locator(".ws-mark.is-missing").waitFor();
  assert.equal(await open.isDisabled(), true, "a folder gone from disk cannot be opened");
});

test("Open folder is hidden when the session looks remote, as Browse… is", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION, env: { SSH_CONNECTION: "1 2 3 4" } });
  await s.page.locator("#footer-where").click();
  await s.page.locator("#workspace-modal[open]").waitFor();
  await s.page.locator("#workspace-list .ws-entry").first().waitFor();
  assert.equal(await s.page.locator("#workspace-browse").isHidden(), true);
  assert.equal(await s.page.locator("#workspace-list .ws-open").first().isHidden(), true);
});
