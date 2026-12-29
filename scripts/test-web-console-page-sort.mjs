// Page tests for the sort card: notes grouped by their suggested place, what
// starts picked, the bulk button, Show all, the spot picker, secret, flag and
// hard-line rows, and the Sorted: reply. Run with:
// node --test scripts/test-web-console-page-sort.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { pageSuite, openSession, textOf, itemCard, sendAndCollect, settled } from "./page-test-helpers.mjs";

const suite = pageSuite(test);

const GROUPS = [
  { id: "covered", title: "Already in AGENTS.md", bulk: "Use the suggestions here (covered)" },
  { id: "repo", title: "Move into the repo", bulk: "Use the suggestions here (repo)" },
  { id: "personal", title: "Personal", bulk: "Use the suggestions here (personal)" },
  { id: "hard", title: "Hard-worded rules", bulk: "Use the suggestions here (rules)" },
];
const note = (id, group, text, extra) => ({ id, group, text, agent: "Claude Code", file: "MEMORY.md", evidence: "Checked AGENTS.md.", ...extra });
const NOTE_CHOICES = ["repo", "personal", "leave", "delete"];
const ROWS = [
  note("n-del", "covered", "Run npm test before a commit.", { suggested: "delete", choices: NOTE_CHOICES }),
  note("n-keep", "covered", "The server listens on 127.0.0.1.", { suggested: "leave", choices: NOTE_CHOICES }),
  note("n-move", "repo", "Build skills with node install.js.\nThen check versions.", { more: "Third line only shown on request.", suggested: "repo", spot: "AGENTS.md", noCloseFit: true, choices: NOTE_CHOICES }),
  note("n-secret", "repo", "The staging key is sk-a… for now.", { suggested: "leave", secret: { kind: "sk-key", part: "sk-a…" }, choices: ["reword", "personal", "leave", "delete"] }),
  note("n-flag", "personal", "Ask the maintainer by email.", { suggested: "repo", spot: "AGENTS.md", flag: { kind: "email", reason: "Holds an email address." }, choices: NOTE_CHOICES }),
  { id: "h1", group: "hard", text: "Never edit the build output.", agent: "", file: "AGENTS.md, Code Style", evidence: "No reason is given.", suggested: "soften", proposal: "Edit the source, since the build output is overwritten.", choices: ["soften", "keep", "leave-for-now"] },
];
const CARD = (rows = ROWS) => ({ id: "sort", kind: "sort", title: "Sort your notes", body: "Choose for each one.", groups: GROUPS, spots: ["AGENTS.md", ".agents-docs/AGENTS-code-style.md", "Failure log"], rows });

async function sortCard(t, { rows, ...opts } = {}) {
  const s = await openSession(await suite.browser(), { ...opts, t, workflow: "review", payload: { items: [CARD(rows)], agent: { status: "waiting" } } });
  const card = itemCard(s.page, "sort");
  await card.locator(".sort-row").first().waitFor();
  await settled(s.page, "#main");
  return { s, card };
}

const rowOf = (card, id) => card.locator(`.sort-row[data-row="${id}"]`);
const pick = (card, id, choice) => rowOf(card, id).locator(`button[data-choice="${choice}"]`);
const pressed = (card, id) => rowOf(card, id).locator('.lessons-choices button[aria-pressed="true"]').evaluateAll((bs) => bs.map((b) => b.dataset.choice));

test("sort card: moves and leaves start selected, a delete and a rewrite are only outlined", async (t) => {
  const { card } = await sortCard(t);
  assert.deepEqual(await pressed(card, "n-keep"), ["leave"]);
  assert.deepEqual(await pressed(card, "n-move"), ["repo"]);
  assert.deepEqual(await pressed(card, "n-del"), [], "a suggested delete is not selected");
  assert.equal(await pick(card, "n-del", "delete").evaluate((b) => b.classList.contains("is-suggested")), true);
  assert.deepEqual(await pressed(card, "h1"), []);
  assert.deepEqual(await pressed(card, "n-flag"), ["personal"], "a flagged row starts on Personal");
  assert.match(await textOf(rowOf(card, "n-flag")), /Holds an email address\./);
});

test("sort card: a secret row that also holds an email starts on nothing", async (t) => {
  const both = note("n-both", "personal", "Login is jane@example.com with sk-a… here.", { suggested: "personal", secret: { kind: "sk-key", part: "sk-a…" }, flag: { kind: "email", reason: "Holds an email address." }, choices: ["reword", "personal", "leave", "delete"] });
  const { card } = await sortCard(t, { rows: [both] });
  assert.deepEqual(await pressed(card, "n-both"), []);
});

test("sort card: Show all, the spot picker and a secret row", async (t) => {
  const { s, card } = await sortCard(t);
  const move = rowOf(card, "n-move");
  assert.doesNotMatch(await textOf(move), /Third line/);
  await move.getByRole("button", { name: "Show all" }).click();
  assert.match(await textOf(move), /Third line only shown on request\./);
  assert.match(await textOf(move), /No close fit/);
  assert.equal(await move.locator("select").inputValue(), "AGENTS.md");
  await move.locator("select").selectOption("Failure log");

  const secret = rowOf(card, "n-secret");
  assert.equal(await secret.locator('button[data-choice="repo"]').count(), 0, "no Move into the repo on a secret row");
  assert.match(await textOf(secret), /Looks like an API key/);
  await secret.locator('button[data-choice="reword"]').click();
  assert.equal(await secret.locator("textarea").inputValue(), "The staging key is sk-a… for now.");
  const body = await s.page.locator("body").innerText();
  assert.doesNotMatch(body, /sk-[A-Za-z0-9_]{8,}/, "no full value anywhere on the page");
});

test("sort card: the bulk button takes a group's suggestions, and Keep hard needs a reason", async (t) => {
  const { s, card } = await sortCard(t);
  await card.getByRole("button", { name: "Use the suggestions here (covered)" }).click();
  assert.deepEqual(await pressed(card, "n-del"), ["delete"]);
  await pick(card, "h1", "keep").click();
  await card.locator(".lessons-error", { hasText: "needs the reason to keep it hard" }).waitFor();
  assert.equal(await s.page.locator("#btn-send").isDisabled(), true, "held back while a reason is missing");
  await rowOf(card, "h1").getByLabel("Why it stays hard (required)").fill("It is overwritten on every build.");
  await rowOf(card, "n-move").locator("select").selectOption("Failure log");
  await pick(card, "n-secret", "reword").click();
  await rowOf(card, "n-secret").locator("textarea").fill("The staging key is in the vault.");
  await rowOf(card, "n-secret").locator("select").selectOption("AGENTS.md");
  await card.locator(".lessons-summary", { hasText: "All 6 chosen." }).waitFor();
  const got = await sendAndCollect(s);
  const sorted = got.actions.find((a) => a.i === "sort").sorted;
  assert.deepEqual(sorted, [
    { id: "n-del", choice: "delete" },
    { id: "n-keep", choice: "leave" },
    { id: "n-move", choice: "repo", spot: "Failure log" },
    { id: "n-secret", choice: "reword", spot: "AGENTS.md", text: "The staging key is in the vault." },
    { id: "n-flag", choice: "personal" },
    { id: "h1", choice: "keep", reason: "It is overwritten on every build." },
  ]);
  const line = got.reply.split("\n").map((l) => l.trim()).find((l) => l.startsWith("Sorted: "));
  assert.deepEqual(JSON.parse(line.slice("Sorted: ".length)), sorted);
  assert.match(got.reply, /Delete: Run npm test before a commit\./);
});

test("sort card: Take this back shows the picks that will be sent", async (t) => {
  const { s, card } = await sortCard(t, { clock: true });
  await pick(card, "n-del", "delete").click();
  await pick(card, "h1", "leave-for-now").click();
  // Offered once a collected send has had the agent working past its grace:
  // the fake clock gets there without the wait.
  await sendAndCollect(s);
  s.post({ agent: { status: "working" } });
  await card.getByText("Plan2Code is working on it.", { exact: false }).waitFor();
  await s.page.clock.fastForward("30:00");
  await card.getByRole("button", { name: "Take this back and answer again" }).click();
  await card.locator(".sort-row").first().waitFor();
  assert.deepEqual(await pressed(card, "n-del"), ["delete"]);
  assert.deepEqual(await pressed(card, "h1"), ["leave-for-now"]);
});

test("sort card: Clear's Undo brings the person's picks back", async (t) => {
  const { s, card } = await sortCard(t);
  await pick(card, "n-del", "delete").click();
  await pick(card, "h1", "leave-for-now").click();
  await s.page.getByRole("button", { name: /^Clear/ }).first().click();
  await s.page.getByRole("button", { name: "Undo" }).click();
  await settled(s.page, "#main");
  assert.deepEqual(await pressed(card, "n-del"), ["delete"]);
  assert.deepEqual(await pressed(card, "h1"), ["leave-for-now"]);
  await card.locator(".lessons-summary", { hasText: "All 6 chosen." }).waitFor();
});

test("sort card: a half-sorted card is not sent, and picks survive a reload", async (t) => {
  const { s, card } = await sortCard(t);
  await card.locator(".lessons-summary", { hasText: "2 of 6 still to choose." }).waitFor();
  // The draft is saved a moment after the pick: wait for it before reloading.
  const saved = s.page.waitForResponse((r) => r.url().endsWith("/draft"));
  assert.equal(await s.page.locator("#btn-send").isDisabled(), true, "nothing to send while a row has no choice");
  await pick(card, "h1", "soften").click();
  assert.equal(await rowOf(card, "h1").locator("textarea").inputValue(), "Edit the source, since the build output is overwritten.");
  await saved;
  await s.page.reload({ waitUntil: "domcontentloaded" });
  const again = itemCard(s.page, "sort");
  await again.locator(".sort-row").first().waitFor();
  await settled(s.page, "#main");
  assert.deepEqual(await pressed(again, "h1"), ["soften"]);
});

// Every row here starts picked, so the card is ready as it opens.
const READY_ROWS = ROWS.filter((r) => ["n-keep", "n-move", "n-flag"].includes(r.id));

test("sort card: a card ready as it opens says so, and Clear's Undo still brings a changed pick back", async (t) => {
  const { s, card } = await sortCard(t, { rows: READY_ROWS });
  assert.equal(await card.locator(".card-kicker .pill.staged").textContent(), "Ready to send");
  assert.equal(await card.evaluate((c) => c.classList.contains("is-staged")), true);
  await pick(card, "n-keep", "personal").click();
  await s.page.getByRole("button", { name: /^Clear/ }).first().click();
  await s.page.getByRole("button", { name: "Undo" }).click();
  await settled(s.page, "#main");
  assert.deepEqual(await pressed(card, "n-keep"), ["personal"]);
  const got = await sendAndCollect(s);
  assert.deepEqual(got.actions.find((a) => a.i === "sort").sorted, [
    { id: "n-keep", choice: "personal" },
    { id: "n-move", choice: "repo", spot: "AGENTS.md" },
    { id: "n-flag", choice: "personal" },
  ]);
});

test("sort card: a re-post that drops the picked spot falls back to the card's own", async (t) => {
  const { s, card } = await sortCard(t);
  await rowOf(card, "n-move").locator("select").selectOption("Failure log");
  s.post({ items: [{ id: "sort", spots: ["AGENTS.md", ".agents-docs/AGENTS-code-style.md"] }] });
  await card.locator('option[value="Failure log"]').first().waitFor({ state: "detached" });
  await settled(s.page, "#main");
  assert.equal(await rowOf(card, "n-move").locator("select").inputValue(), "AGENTS.md");
});

test("sort card: a card asked again keeps the picks that were sent", async (t) => {
  const { s, card } = await sortCard(t);
  await pick(card, "n-del", "delete").click();
  await pick(card, "h1", "leave-for-now").click();
  await sendAndCollect(s);
  s.post({ items: [{ id: "sort", thread: [{ who: "agent", text: "Delete that one for good?" }] }], agent: { status: "waiting" } });
  await card.locator(".sort-row").first().waitFor();
  await settled(s.page, "#main");
  assert.deepEqual(await pressed(card, "n-del"), ["delete"]);
  assert.deepEqual(await pressed(card, "h1"), ["leave-for-now"]);
});

test("sort card: a card left open keeps the sent picks through the agent's next turn", async (t) => {
  const { s, card } = await sortCard(t);
  await pick(card, "n-del", "delete").click();
  await pick(card, "h1", "leave-for-now").click();
  await sendAndCollect(s);
  // Left open with no reply: the picks come back, and stay back.
  s.post({ agent: { status: "waiting" } });
  await card.locator(".card-kicker .pill.staged", { hasText: "Ready to send" }).waitFor();
  s.post({ agent: { status: "working", activity: "Looking at the notes again" } });
  await s.page.getByText("Looking at the notes again").first().waitFor();
  await settled(s.page, "#main");
  s.post({ agent: { status: "waiting" } });
  await card.locator(".sort-row").first().waitFor();
  await settled(s.page, "#main");
  assert.deepEqual(await pressed(card, "n-del"), ["delete"]);
  assert.deepEqual(await pressed(card, "h1"), ["leave-for-now"]);
});

test("sort card: a second tab does not stage a card the first one sent", async (t) => {
  const { s } = await sortCard(t, { rows: READY_ROWS });
  const other = await s.page.context().newPage();
  await other.goto(s.url, { waitUntil: "domcontentloaded" });
  const card = itemCard(other, "sort");
  await card.locator(".sort-row").first().waitFor();
  await settled(other, "#main");
  await sendAndCollect(s);
  await card.locator(".sort-row").first().waitFor({ state: "detached" });
  await settled(other, "#main");
  assert.equal(await card.locator(".card-kicker .pill.staged").textContent(), "Sent");
  assert.equal(await other.locator("#btn-send").isDisabled(), true, "nothing left to send");
});
