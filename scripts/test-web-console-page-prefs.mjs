// Page tests for User Preferences: its five tabs, the saved looks (highlight
// and theme), the Agents & models tab (the launcher's model menus and the
// person's agents) and Cleanup. Run with:
// node --test scripts/test-web-console-page-prefs.mjs
//
// Each test drives the real console in a real Chrome or Edge through
// scripts/page-test-helpers.mjs: one browser for the file, a fresh console
// session per test.

import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { pageSuite, openSession, textOf, drawn, styleOf, stylesOf, skipWake, sendAndCollect, itemCard } from "./page-test-helpers.mjs";
import { HOME, MODELS_DIR, backdate, cli, until, CONSOLE_VERSION } from "./web-console-test-helpers.mjs";
import { formatBytes } from "../src/web-console/public/answers.js";
import { SUBAGENT_WORKFLOWS } from "../src/web-console/public/subagents.js";

const suite = pageSuite(test);

// A plan session on the person's turn: one text question and the agent listening.
const PLAN_QUESTION = {
  items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name for the export." }],
  agent: { status: "waiting" },
};

// The console home's saved looks are shared by every session of this file, so
// each test starts with none and leaves none.
const LOOKS_FILE = path.join(HOME, "looks.json");
function noSavedLooks(t) {
  fs.rmSync(LOOKS_FILE, { force: true });
  t.after(() => fs.rmSync(LOOKS_FILE, { force: true }));
}

const root = (s, attr) => s.page.evaluate((a) => document.documentElement.getAttribute(a), attr);
// The highlight the page paints with: an inline override while it is not the default.
const accentVar = (s) => s.page.evaluate(() => document.documentElement.style.getPropertyValue("--accent"));
// Waits until the looks saved on the server pass `check`. Polled from here:
// waitForFunction() takes an async check's promise as true at once, so it would
// wait for nothing.
async function looksSaved(s, check) {
  const read = () => s.page.evaluate(async () => (await (await fetch("/looks")).json()).looks || {});
  assert.ok(await until(async () => check(await read()), 30000), `the server never held looks that pass ${check}`);
}
const swatch = (s, id) => s.page.locator(`#looks-swatches [data-accent="${id}"]`);

// The page as the server first sends it, before any script has run: the saved
// theme and highlight are in the markup so a reload never flashes the defaults.
async function firstPaintAttrs(s) {
  const html = await (await s.context.request.get(s.url)).text();
  const tag = html.match(/<html\b[^>]*>/i)[0];
  return { theme: tag.match(/data-theme="([^"]*)"/)?.[1] ?? null, accent: tag.match(/data-looks-accent="([^"]*)"/)?.[1] ?? null };
}

test("the violet highlight and dark theme chosen in preferences stick across a reload, and Back to default clears them", async (t) => {
  noSavedLooks(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  assert.equal(await root(s, "data-theme"), null, "the theme starts on the system's");
  await s.page.click("#btn-looks");
  await s.page.locator("#looks-modal[open]").waitFor();
  await swatch(s, "violet").click();
  await s.page.locator('input[name="looks-theme"][value="dark"]').check();
  await s.page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "dark");
  assert.equal(await swatch(s, "violet").getAttribute("aria-pressed"), "true");
  assert.equal(await accentVar(s), "#a785e2", "the dark violet is painted");
  // Saved on the server (looks.json), not only in this tab.
  await looksSaved(s, (saved) => saved.accent === "violet" && saved.theme === "dark");
  await s.page.click("#looks-done");

  // What the server sends first, and what the page settles on, both keep the choice.
  assert.deepEqual(await firstPaintAttrs(s), { theme: "dark", accent: "violet" }, "the first paint carries the saved looks");
  await s.page.reload({ waitUntil: "domcontentloaded" });
  await drawn(s.page);
  assert.equal(await root(s, "data-theme"), "dark", "the theme did not stick");
  await s.page.waitForFunction(() => document.documentElement.style.getPropertyValue("--accent") === "#a785e2");
  await s.page.click("#btn-looks");
  assert.equal(await swatch(s, "violet").getAttribute("aria-pressed"), "true", "the violet swatch is not the chosen one after a reload");
  assert.equal(await s.page.locator('input[name="looks-theme"][value="dark"]').isChecked(), true);

  // Back to default returns both, here and for the next page.
  await s.page.click("#looks-reset");
  await s.page.waitForFunction(() => !document.documentElement.hasAttribute("data-theme"));
  assert.equal(await accentVar(s), "", "the chosen highlight is still painted");
  assert.equal(await swatch(s, "violet").getAttribute("aria-pressed"), "false");
  assert.equal(await s.page.locator('input[name="looks-theme"][value="system"]').isChecked(), true);
  await looksSaved(s, (saved) => saved.theme === "system" && saved.accent !== "violet");
  assert.deepEqual(await firstPaintAttrs(s), { theme: null, accent: null }, "the first paint still carries the old looks");
});

// The top bar's text size buttons: seven steps, saved with the looks, in the first paint.
const bodySize = (s) => s.page.evaluate(() => getComputedStyle(document.body).fontSize);
const sizeLabel = (s) => s.page.locator("#btn-text-size").innerText();
const savedTextSize = (s) => s.page.evaluate(async () => ((await (await fetch("/looks")).json()).looks || {}).textSize);

test("Appearance's Random rolls Light or Dark and another theme, keeps the dialog open to roll again, and Undo puts the last look back", async (t) => {
  noSavedLooks(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await s.page.click("#btn-looks");
  const prefs = s.page.locator("#looks-modal[open]");
  await prefs.waitFor();
  await s.page.locator('#theme-cards .theme-card[data-theme-id="builtin/default"]').waitFor();
  const saved = () => s.page.evaluate(async () => (await (await fetch("/looks")).json()).looks || {});
  const random = prefs.getByRole("button", { name: "Random" });
  const note = s.page.locator("#looks-random-note");
  let last = "builtin/default";
  for (let roll = 0; roll < 3; roll++) {
    await random.click();
    await note.filter({ hasText: /^Rolled / }).waitFor();
    assert.ok(await until(async () => (await saved()).themeId && (await saved()).themeId !== last), `roll ${roll + 1} saved another theme`);
    const looks = await saved();
    assert.ok(["light", "dark"].includes(looks.theme), `roll ${roll + 1} saved Light or Dark, not ${looks.theme}`);
    const checked = s.page.locator(`#theme-cards .theme-card[data-theme-id="${looks.themeId}"]`);
    assert.equal(await checked.getAttribute("aria-checked"), "true", "the rolled theme's card is the chosen one");
    assert.equal(await prefs.isVisible(), true, "the dialog stays open");
    assert.equal(await s.page.evaluate(() => document.activeElement && document.activeElement.id), "looks-random", "focus stays on Random");
    last = looks.themeId;
  }
  const beforeUndo = last;
  await note.getByRole("button", { name: "Undo" }).click();
  assert.ok(await until(async () => (await saved()).themeId !== beforeUndo), "Undo put the look before the last roll back");
  assert.equal(await note.isHidden(), true);
});

test("the text size buttons step the console's type up and down between the megaphone and the die, stop at the ends, and the label returns to 100%", async (t) => {
  noSavedLooks(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  const order = await s.page.evaluate(() => [...document.getElementById("btn-feedback").parentElement.children].map((n) => n.id));
  assert.deepEqual(order.slice(order.indexOf("btn-feedback"), order.indexOf("btn-feedback") + 3), ["btn-feedback", "text-size", "btn-activities"], "the control sits between the megaphone and the die");
  assert.equal(await sizeLabel(s), "100%");
  assert.equal(await root(s, "data-text-size"), null, "the default size leaves the page unmarked");
  assert.equal(await bodySize(s), "15px");

  await s.page.click("#btn-text-larger");
  assert.equal(await sizeLabel(s), "110%");
  assert.equal(await root(s, "data-text-size"), "110");
  assert.equal(await s.page.locator("#btn-text-size").getAttribute("aria-label"), "Text size 110%, back to 100%", "a screen reader hears the size");
  assert.equal(await bodySize(s), "16.5px");
  await looksSaved(s, (saved) => saved.textSize === 110);

  // The first paint carries it, and so does a reload.
  const html = await (await s.context.request.get(s.url)).text();
  assert.match(html.match(/<html\b[^>]*>/i)?.[0] ?? `no html tag in: ${html.slice(0, 200)}`, /data-text-size="110"/, "the first paint carries the saved size");
  await s.page.reload({ waitUntil: "domcontentloaded" });
  await drawn(s.page);
  assert.equal(await sizeLabel(s), "110%");
  assert.equal(await bodySize(s), "16.5px");

  // The label puts it back.
  await s.page.click("#btn-text-size");
  assert.equal(await sizeLabel(s), "100%");
  assert.equal(await root(s, "data-text-size"), null);
  assert.equal(await bodySize(s), "15px");

  // Largest and smallest: the button at the end is spent, not wrapped.
  for (let i = 0; i < 6; i++) if (await s.page.locator("#btn-text-larger").isEnabled()) await s.page.click("#btn-text-larger");
  assert.equal(await sizeLabel(s), "150%");
  assert.equal(await s.page.locator("#btn-text-larger").getAttribute("aria-disabled"), "true");
  await s.page.click("#btn-text-size");
  for (let i = 0; i < 6; i++) if ((await s.page.locator("#btn-text-smaller").getAttribute("aria-disabled")) !== "true") await s.page.click("#btn-text-smaller");
  assert.equal(await sizeLabel(s), "80%");
  assert.equal(await bodySize(s), "12px");
  await looksSaved(s, (saved) => saved.textSize === 80);

  // Back to default in Preferences returns it too.
  await s.page.click("#btn-looks");
  await s.page.click("#looks-reset");
  await s.page.waitForFunction(() => !document.documentElement.hasAttribute("data-text-size"));
  assert.equal(await sizeLabel(s), "100%");
  assert.equal(await savedTextSize(s) ?? 100, 100);
});

// The Agents & models tab: a roster of agent cards, the picked agent's form in
// a drawer over it (Models & strengths and Launch tabs), and the Add agent
// chooser, where the starter templates are an opt-in.
const AGENTS_FILE = path.join(MODELS_DIR, "agents.json");
const agentsTable = (s) => s.page.locator("#agents-table");
const agentCard = (s, key) => agentsTable(s).locator(`.agent-card[data-key="${key}"]`);
const agentForm = (s) => s.page.locator("#agents-form");
const chooser = (s) => s.page.locator("#agents-chooser");
const formField = (s, name) => agentForm(s).getByRole("textbox", { name, exact: true });
const formButton = (s, name) => agentForm(s).getByRole("button", { name, exact: true });
const formPane = (s) => agentForm(s).locator(".prefs-agents-fields");
const drawerTab = (s, name) => agentForm(s).getByRole("tab", { name, exact: true });
const unsavedPrompt = (s) => s.page.locator("#prefs-unsaved");

async function openAgentsTab(s) {
  // The dialog's DOM survives a close, so the card and a stale drawer can match
  // before load() resolves. Wait on the fetch itself first.
  const loaded = s.page.waitForResponse((r) => r.url().endsWith("/agents"));
  await s.page.click("#btn-looks");
  await s.page.click("#prefs-tab-agents");
  await loaded;
  await agentCard(s, "cli:claude").waitFor();
  await s.page.locator("#agents-drawer").waitFor({ state: "hidden" });
}

// Add agent, then a chooser tile: a template by name, or the Custom agent tile.
async function addAgent(s, template) {
  await s.page.click("#agents-add");
  await chooser(s).waitFor();
  await chooser(s).locator(template ? `.chooser-tile[data-template="${template}"]` : ".chooser-tile.wide").click();
  await formPane(s).waitFor();
}

// A saved or new agent's Launch tab, where its fields are.
async function openLaunch(s) {
  await drawerTab(s, "Launch").click();
  await formField(s, "Command").waitFor();
}

// The Models tab's add row: an id (and a name), then the button.
async function addModel(s, id, label) {
  await formField(s, "Model id").fill(id);
  if (label) await formField(s, "Name shown in the menu").fill(label);
  await formButton(s, "Add a model").click();
}

// agents.json as the test starts it: none, or the entries given. Removed after.
function seedAgents(t, agents) {
  fs.rmSync(AGENTS_FILE, { force: true });
  if (agents) {
    fs.mkdirSync(MODELS_DIR, { recursive: true });
    fs.writeFileSync(AGENTS_FILE, JSON.stringify({ schema: 1, agents }, null, 2));
  }
  t.after(() => fs.rmSync(AGENTS_FILE, { force: true }));
}

test("Agents & models: the roster lists Claude, Devin and Codex, and a model id typed in Codex's form is saved only on Save", async (t) => {
  noSavedLooks(t);
  seedAgents(t);
  // The file the launcher reads: put back as the suite had it (no file).
  t.after(() => fs.rmSync(path.join(MODELS_DIR, "models.json"), { force: true }));
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openAgentsTab(s);
  const keys = await agentsTable(s).locator(".agent-card[data-key]").evaluateAll((cards) => cards.map((c) => c.dataset.key));
  assert.deepEqual(keys, ["cli:claude", "cli:devin", "cli:codex"]);
  assert.equal(await textOf(agentCard(s, "cli:codex").locator(".row-name")), "Codex");

  await s.page.getByRole("button", { name: "Edit Codex" }).click();
  await formPane(s).waitFor();
  assert.equal(await agentCard(s, "cli:codex").getAttribute("aria-current"), "true", "the picked card is marked");
  await agentForm(s).locator(".prefs-agents-none").filter({ hasText: /^No models ship for Codex yet/ }).waitFor();
  assert.equal(await agentForm(s).locator(".models-row.locked").count(), 0, "nothing comes with Plan2Code for Codex");

  await addModel(s, "gpt-test-codex-1");
  await addModel(s, "gpt-test-codex-2");
  const mine = agentForm(s).locator(".models-row:not(.locked)");
  assert.equal(await mine.count(), 2);
  // Remove drops the row from the draft; it still reaches the file only on Save.
  await mine.first().getByRole("button", { name: /^Remove/ }).click();
  assert.equal(await mine.count(), 1, "the removed row is gone");
  await agentForm(s).locator(".prefs-unsaved-badge").waitFor();
  const before = await s.page.evaluate(async () => (await (await fetch("/models")).json()).user);
  assert.deepEqual(before.codex, [], "nothing is saved before Save");

  await formButton(s, "Save").click();
  await agentForm(s).locator(".prefs-saved").filter({ hasText: /^Saved\. Restart plan2code/ }).waitFor();
  const saved = await s.page.evaluate(async () => (await (await fetch("/models")).json()).user);
  assert.deepEqual(saved.codex.map((m) => m.id), ["gpt-test-codex-2"], "only the kept model was saved under Codex");
  assert.deepEqual([saved.claude, saved.devin], [[], []], "the id leaked into another agent's menu");
  assert.equal(await agentForm(s).locator(".prefs-unsaved-badge").isVisible(), false, "saved, nothing is unsaved");

  // Close the drawer: the card counts it, and so does a fresh page.
  await formButton(s, "Close").click();
  await s.page.locator("#agents-drawer").waitFor({ state: "hidden" });
  assert.match(await textOf(agentCard(s, "cli:codex").locator(".row-models")), /^1 model$/);
  await s.page.reload({ waitUntil: "domcontentloaded" });
  await drawn(s.page);
  await openAgentsTab(s);
  await s.page.getByRole("button", { name: "Edit Codex" }).click();
  assert.equal(await textOf(agentForm(s).locator(".models-row .model-name")), "gpt-test-codex-2");
});

// "In the loop": Thrifty, Balanced and Best mapped to the agent's own models,
// by tapping a word on a model. models.json under PLAN2CODE_MODELS_DIR is what Save writes.
const MODELS_FILE = path.join(MODELS_DIR, "models.json");
const loopRow = (s, word) => agentForm(s).locator(`.strength-row[data-word="${word}"]`);
const wordPill = (s, word, model) => agentForm(s).locator(`.strength-pill[data-word="${word}"][data-model="${model}"]`);
const savedStrengths = () => {
  try {
    return JSON.parse(fs.readFileSync(MODELS_FILE, "utf8")).strengths ?? null;
  } catch {
    return null; // not written yet
  }
};

// The shipped list the tests start with has no models at all; the panel needs some
// (and Claude and Devin's shipped strengths), so a test writes them and puts the file back.
const SHIPPED_FILE = path.join(MODELS_DIR, "bin", "models.json");
function seedShippedModels(t) {
  fs.mkdirSync(path.dirname(SHIPPED_FILE), { recursive: true });
  fs.writeFileSync(
    SHIPPED_FILE,
    JSON.stringify({
      // Labels as models.json ships them: the description only, the id printed beside it.
      claude: [{ id: "sonnet", label: "latest Sonnet" }, { id: "opus", label: "latest Opus" }],
      devin: [{ id: "swe-2-medium", label: "SWE 2 Medium" }, { id: "swe-2-high", label: "SWE 2 High" }, { id: "claude-opus-5-5-medium", label: "Opus 5.5 Medium" }],
      codex: [],
      strengths: {
        claude: { thrifty: { model: "sonnet", effort: "low" }, balanced: { model: "sonnet", effort: "medium" }, best: { model: "opus", effort: "medium" } },
        devin: { thrifty: { model: "swe-2-medium" }, balanced: { model: "swe-2-high" }, best: { model: "claude-opus-5-5-medium" } },
      },
    })
  );
  t.after(() => fs.rmSync(SHIPPED_FILE, { force: true }));
}

// Save lands asynchronously and an earlier Saved mark may still be on screen, so wait on the file.
async function savedStrengthsAre(expected) {
  for (let i = 0; i < 100; i++) {
    if (JSON.stringify(savedStrengths()) === JSON.stringify(expected)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.deepEqual(savedStrengths(), expected);
}

async function openAgent(s, name) {
  await s.page.getByRole("button", { name: `Edit ${name}` }).click();
  await formPane(s).waitFor();
}

test("Agents & models: Claude's panel shows the shipped rows as default, and only a changed row is saved, until Reset", async (t) => {
  noSavedLooks(t);
  seedAgents(t);
  t.after(() => fs.rmSync(MODELS_FILE, { force: true }));
  seedShippedModels(t);
  fs.rmSync(MODELS_FILE, { force: true });
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openAgentsTab(s);
  // The card already shows what each strength uses.
  // A card line names the model by its id; the description is its tooltip.
  assert.match(await textOf(agentCard(s, "cli:claude").locator(".card-tiers")), /Thrifty\s+sonnet · low[\s\S]*Best\s+opus · medium/);
  assert.equal(await agentCard(s, "cli:claude").locator(".card-tier span[title]").first().getAttribute("title"), "latest Sonnet");
  await openAgent(s, "Claude");
  // The picked model reads as the model rows do: its description with the id beside it.
  assert.match(await textOf(loopRow(s, "thrifty").locator(".strength-model")), /^latest Sonnet\s+sonnet$/);
  assert.equal(await textOf(loopRow(s, "thrifty").locator(".strength-model code")), "sonnet");
  assert.equal(await loopRow(s, "thrifty").locator('select[data-field="effort"]').inputValue(), "low");
  assert.equal(await wordPill(s, "best", "opus").getAttribute("aria-pressed"), "true");
  assert.equal(await wordPill(s, "best", "sonnet").getAttribute("aria-pressed"), "false");
  assert.equal(await agentForm(s).locator(".strength-default").count(), 3, "all three rows are untouched defaults");
  assert.equal(await textOf(loopRow(s, "balanced").locator(".strength-default")), "default");
  assert.equal(await agentForm(s).locator(".strength-reset").count(), 0, "nothing to reset yet");
  assert.equal(await textOf(agentForm(s).locator(".strength-offer")), "The loop will offer: Thrifty, Balanced, Best");

  await wordPill(s, "thrifty", "opus").click();
  await agentForm(s).locator(".prefs-unsaved-badge").waitFor();
  assert.equal(await wordPill(s, "thrifty", "opus").getAttribute("aria-pressed"), "true");
  assert.equal(await wordPill(s, "thrifty", "sonnet").getAttribute("aria-pressed"), "false", "one pick per strength");
  assert.equal(await loopRow(s, "thrifty").locator(".strength-reset").count(), 1, "a changed row has Reset");
  assert.equal(await loopRow(s, "thrifty").locator(".strength-default").count(), 0);
  assert.equal(await loopRow(s, "balanced").locator(".strength-reset").count(), 0, "the other rows stay default");
  assert.equal(fs.existsSync(MODELS_FILE), false, "nothing is saved before Save");

  await formButton(s, "Save").click();
  await agentForm(s).locator(".prefs-saved").filter({ hasText: /^Saved. Restart plan2code/ }).waitFor();
  assert.deepEqual(savedStrengths(), { claude: { thrifty: { model: "opus", effort: "low" } } }, "only the changed row is written");

  await loopRow(s, "thrifty").locator(".strength-reset").click();
  assert.match(await textOf(loopRow(s, "thrifty").locator(".strength-model")), /^latest Sonnet\s+sonnet$/, "Reset restores the shipped row");
  assert.equal(await textOf(loopRow(s, "thrifty").locator(".strength-default")), "default");
  await agentForm(s).locator(".prefs-unsaved-badge").waitFor();
  await formButton(s, "Save").click();
  await savedStrengthsAre(null); // with every row back at its default, no strengths are stored
});

test("Agents & models: Codex has an effort select on each row and Devin does not", async (t) => {
  noSavedLooks(t);
  seedAgents(t);
  t.after(() => fs.rmSync(MODELS_FILE, { force: true }));
  seedShippedModels(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openAgentsTab(s);
  await openAgent(s, "Codex");
  assert.equal(await textOf(agentForm(s).locator(".strength-empty")), "Add a model first, then choose which one the loop uses for each strength.", "no models ship for Codex");
  await addModel(s, "gpt-test-codex-1");
  assert.equal(await agentForm(s).locator('select[data-field="effort"]').count(), 3);
  assert.equal(await textOf(loopRow(s, "thrifty").locator(".strength-model")), "not mapped", "nothing ships for Codex, so the row is not mapped");
  assert.equal(await textOf(agentForm(s).locator(".strength-offer")), "The loop will not offer a strength for this agent until one is mapped.");
  await formButton(s, "Discard").click(); // the added model is unsaved: leaving would ask first
  await formButton(s, "Close").click();
  await s.page.locator("#agents-drawer").waitFor({ state: "hidden" });
  await openAgent(s, "Devin");
  assert.equal(await agentForm(s).locator(".strength-row").count(), 3);
  assert.equal(await agentForm(s).locator('select[data-field="effort"]').count(), 0, "Devin takes no separate effort");
});

test("Agents & models: a strength-only edit is unsaved until Save, Discard puts the shipped rows back, and Reset keeps focus on its row", async (t) => {
  noSavedLooks(t);
  seedAgents(t);
  t.after(() => fs.rmSync(MODELS_FILE, { force: true }));
  seedShippedModels(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openAgentsTab(s);
  await openAgent(s, "Claude");
  assert.equal(await agentForm(s).locator(".prefs-unsaved-badge").isVisible(), false);
  await wordPill(s, "best", "sonnet").click();
  await agentForm(s).locator(".prefs-unsaved-badge").waitFor();
  await formButton(s, "Discard").click();
  assert.equal(await agentForm(s).locator(".prefs-unsaved-badge").isVisible(), false, "Discard clears the strength-only change");
  assert.equal(await wordPill(s, "best", "opus").getAttribute("aria-pressed"), "true", "the shipped row is back");
  assert.equal(fs.existsSync(MODELS_FILE), false, "nothing was written");

  await wordPill(s, "best", "sonnet").click();
  await loopRow(s, "best").locator(".strength-reset").focus();
  await loopRow(s, "best").locator(".strength-reset").click();
  assert.equal(
    await s.page.evaluate(() => document.activeElement?.closest("[data-word]")?.dataset.word),
    "best",
    "focus stays in the row the Reset was in"
  );
});

test("Agents & models: a saved row whose model was removed reads not mapped while other models remain, and Save drops it", async (t) => {
  noSavedLooks(t);
  seedAgents(t);
  t.after(() => fs.rmSync(MODELS_FILE, { force: true }));
  seedShippedModels(t);
  fs.rmSync(MODELS_FILE, { force: true });
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openAgentsTab(s);
  await addAgent(s);
  await formField(s, "Name").fill("Gemini");
  await formField(s, "Command").fill("node");
  await drawerTab(s, "Models & strengths").click();
  await addModel(s, "model-a");
  await addModel(s, "model-b");
  await wordPill(s, "thrifty", "model-a").click();
  await wordPill(s, "best", "model-b").click();
  await formButton(s, "Save").click();
  await savedStrengthsAre({ gemini: { thrifty: { model: "model-a" }, best: { model: "model-b" } } });

  await agentForm(s).locator(".models-row").first().getByRole("button", { name: /^Remove/ }).click();
  assert.equal(await textOf(loopRow(s, "thrifty").locator(".strength-model")), "not mapped", "the removed model reads not mapped");
  assert.equal(await textOf(agentForm(s).locator(".strength-offer")), "The loop will offer: Best");
  await formButton(s, "Save").click();
  await savedStrengthsAre({ gemini: { best: { model: "model-b" } } });
});

test("Agents & models: an added agent maps strengths only from its own Models, and a removed model reads not mapped", async (t) => {
  noSavedLooks(t);
  seedAgents(t);
  t.after(() => fs.rmSync(MODELS_FILE, { force: true }));
  seedShippedModels(t);
  fs.rmSync(MODELS_FILE, { force: true });
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openAgentsTab(s);
  await addAgent(s);
  await formField(s, "Name").fill("Copilot");
  await formField(s, "Command").fill("node");
  await drawerTab(s, "Models & strengths").click();
  const empty = "Add a model first, then choose which one the loop uses for each strength.";
  assert.equal(await textOf(agentForm(s).locator(".strength-empty")), empty);
  assert.equal(await agentForm(s).locator(".strength-body select").count(), 0, "no selects without a model");

  await addModel(s, "gpt-test-1");
  assert.equal(await agentForm(s).locator(".strength-empty").count(), 0, "the panel follows the Models list as it changes");
  await wordPill(s, "thrifty", "gpt-test-1").click();
  assert.equal(await agentForm(s).locator('select[data-field="effort"]').count(), 0, "an added agent has no effort select");
  await formButton(s, "Save").click();
  await agentForm(s).locator(".prefs-saved").waitFor();
  assert.deepEqual(savedStrengths(), { copilot: { thrifty: { model: "gpt-test-1" } } }, "saved under the new agent's id");

  await agentForm(s).locator(".models-row").first().getByRole("button", { name: /^Remove/ }).click();
  assert.equal(await textOf(agentForm(s).locator(".strength-empty")), empty);
  await formButton(s, "Save").click();
  await savedStrengthsAre(null);
});

test("Agents & models: a person adds an agent, tests its command, sees it after a reload, and deletes it", async (t) => {
  noSavedLooks(t);
  seedAgents(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openAgentsTab(s);
  assert.equal(await agentsTable(s).locator('.agent-card[data-key^="agent:"]').count(), 0, "no agents before one is added");

  await addAgent(s);
  assert.equal(await drawerTab(s, "Launch").getAttribute("aria-selected"), "true", "a new agent opens on Launch, where its fields are");
  assert.equal(await agentForm(s).locator("details.prefs-agents-args").evaluate((d) => d.open), true, "the arguments are open on a new agent");
  await formField(s, "Name").fill("Test Agent");
  await formField(s, "Command").fill("node");
  await formButton(s, "Test").click();
  await agentForm(s).locator(".agent-test-result").filter({ hasText: /^Found at / }).waitFor();
  assert.equal(fs.existsSync(AGENTS_FILE), false, "Test never saves");

  await formButton(s, "Save").click();
  await agentForm(s).locator(".prefs-saved").filter({ hasText: /^Saved$/ }).waitFor();
  const saved = JSON.parse(fs.readFileSync(AGENTS_FILE, "utf8"));
  assert.equal(saved.schema, 1);
  assert.deepEqual(saved.agents.map((a) => [a.id, a.name, a.command, a.prompt]), [["test-agent", "Test Agent", "node", "/plan2code"]]);
  assert.equal(await agentForm(s).locator(".prefs-agents-delete").count(), 1, "once saved it has Delete agent");

  await s.page.reload({ waitUntil: "domcontentloaded" });
  await drawn(s.page);
  await openAgentsTab(s);
  const card = agentCard(s, "agent:test-agent");
  await card.locator(".prefs-badge.ok").waitFor();
  assert.equal(await textOf(card.locator(".prefs-badge")), "Found");
  assert.equal(await textOf(card.locator(".tag")), "Custom");
  await s.page.getByRole("button", { name: "Edit Test Agent" }).click();
  assert.equal(await drawerTab(s, "Models & strengths").getAttribute("aria-selected"), "true", "a saved agent opens on its models");
  await openLaunch(s);
  assert.equal(await formField(s, "Name").inputValue(), "Test Agent");
  assert.equal(await agentForm(s).locator("details.prefs-agents-args").evaluate((d) => d.open), false, "the arguments are folded on a saved agent");

  await formButton(s, "Delete agent").click();
  await formButton(s, "Yes, delete").click();
  await card.waitFor({ state: "detached" });
  assert.equal(await agentsTable(s).locator('.agent-card[data-key^="agent:"]').count(), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(AGENTS_FILE, "utf8")).agents, []);
  assert.equal(await s.page.evaluate(() => document.activeElement?.getAttribute("aria-label") || document.activeElement?.id), "agents-add", "with its card gone, focus goes to Add agent");
  assert.equal(await textOf(s.page.locator("#agents-status")), "Deleted.");
  await addAgent(s);
  assert.equal(await s.page.locator("#agents-status").innerText(), "", "opening a form clears Deleted.");
});

test("Agents & models: a new agent with only a name is not sent, its command is marked, and focus and text survive", async (t) => {
  noSavedLooks(t);
  seedAgents(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openAgentsTab(s);
  await addAgent(s);
  await formField(s, "Name").fill("Focus Agent");
  await formButton(s, "Save").click();
  await agentForm(s).locator(".agent-error").filter({ hasText: "Give it a name and a command first." }).waitFor();
  assert.equal(fs.existsSync(AGENTS_FILE), false, "nothing is written");
  assert.equal(await agentForm(s).locator('input.invalid[data-field="command"]').count(), 1, "the command field is marked");
  assert.equal(await formField(s, "Name").inputValue(), "Focus Agent", "the typed name survives the redraw");
  assert.equal(await s.page.evaluate(() => document.activeElement?.textContent), "Save", "focus stays on Save");

  // The first good save assigns an id; the drawer stays open on it.
  await formField(s, "Command").fill("node");
  await formButton(s, "Save").click();
  await agentForm(s).locator(".prefs-saved").filter({ hasText: /^Saved$/ }).waitFor();
  assert.equal(JSON.parse(fs.readFileSync(AGENTS_FILE, "utf8")).agents[0].id, "focus-agent");
  assert.equal(await textOf(agentForm(s).locator(".prefs-agents-title")), "Focus Agent");

  // A refused save marks the field the server names, and keeps what was typed.
  await formField(s, "Name").fill("");
  await formField(s, "Start prompt").fill("/plan2code hi");
  await formButton(s, "Save").click();
  await agentForm(s).locator(".agent-error").filter({ hasText: /name is missing/ }).waitFor();
  assert.equal(await agentForm(s).locator('input.invalid[data-field="name"]').count(), 1);
  assert.equal(await formField(s, "Start prompt").inputValue(), "/plan2code hi");
  assert.equal(JSON.parse(fs.readFileSync(AGENTS_FILE, "utf8")).agents[0].name, "Focus Agent", "a refused save writes nothing");
});

test("Agents & models: a file holding entries the page could not read is only replaced after Save anyway", async (t) => {
  noSavedLooks(t);
  const text = JSON.stringify({ schema: 2, agents: [{ id: "future", name: "Future", command: "future" }] });
  fs.mkdirSync(MODELS_DIR, { recursive: true });
  fs.writeFileSync(AGENTS_FILE, text);
  t.after(() => fs.rmSync(AGENTS_FILE, { force: true }));
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openAgentsTab(s);
  await s.page.locator("#agents-status").filter({ hasText: /schema 2/ }).waitFor();

  await addAgent(s);
  assert.equal(await formButton(s, "Save anyway").count(), 0, "no Save anyway before a save is tried");
  await formField(s, "Name").fill("Mine");
  await formField(s, "Command").fill("node");
  await formButton(s, "Save").click();
  await agentForm(s).locator(".agent-error").filter({ hasText: /could not read/ }).first().waitFor();
  assert.equal(fs.readFileSync(AGENTS_FILE, "utf8"), text, "the refused save writes nothing");

  await formButton(s, "Save anyway").click();
  await agentForm(s).locator(".prefs-saved").filter({ hasText: /^Saved$/ }).waitFor();
  assert.equal(await formButton(s, "Save anyway").count(), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(AGENTS_FILE, "utf8")).agents.map((a) => a.id), ["mine"]);
});

const TWO_AGENTS = [
  { id: "alpha", name: "Alpha", command: "alpha-cli" },
  { id: "beta", name: "Beta", command: "beta-cli" },
];

test("Agents & models: nothing reaches agents.json before Save", async (t) => {
  noSavedLooks(t);
  seedAgents(t, TWO_AGENTS);
  const before = fs.readFileSync(AGENTS_FILE, "utf8");
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openAgentsTab(s);
  await openAgent(s, "Alpha");
  await openLaunch(s);
  await formField(s, "Command").fill("alpha-cli --edited");
  await formField(s, "Command").press("Tab");
  await s.page.waitForTimeout(500);
  assert.equal(fs.readFileSync(AGENTS_FILE, "utf8"), before, "agents.json is byte for byte unchanged");
  await formButton(s, "Save").click();
  await agentForm(s).locator(".prefs-saved").filter({ hasText: /^Saved$/ }).waitFor();
  assert.equal(JSON.parse(fs.readFileSync(AGENTS_FILE, "utf8")).agents[0].command, "alpha-cli --edited");
});

test("Agents & models: a discarded edit never rides along with another agent's Save", async (t) => {
  noSavedLooks(t);
  seedAgents(t, TWO_AGENTS);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openAgentsTab(s);
  await openAgent(s, "Alpha");
  await openLaunch(s);
  await formField(s, "Command").fill("alpha-cli --dropped");
  // Closing the drawer is the way out of a form; a dirty draft asks first.
  await formButton(s, "Close").click();
  await unsavedPrompt(s).waitFor();
  assert.equal(await textOf(s.page.locator("#prefs-unsaved-name")), "Alpha");
  assert.equal(await s.page.locator("#looks-modal .prefs-body").evaluate((b) => b.inert), true, "the dialog behind the prompt is out of reach");
  await unsavedPrompt(s).getByRole("button", { name: "Discard", exact: true }).click();
  await unsavedPrompt(s).waitFor({ state: "hidden" });
  await s.page.locator("#agents-drawer").waitFor({ state: "hidden" });
  assert.equal(await s.page.locator("#looks-modal .prefs-body").evaluate((b) => b.inert), false);

  await openAgent(s, "Beta");
  assert.equal(await textOf(agentForm(s).locator(".prefs-agents-title")), "Beta");
  await openLaunch(s);
  await formField(s, "Command").fill("beta-cli --kept");
  await formButton(s, "Save").click();
  await agentForm(s).locator(".prefs-saved").filter({ hasText: /^Saved$/ }).waitFor();
  const agents = JSON.parse(fs.readFileSync(AGENTS_FILE, "utf8")).agents;
  assert.deepEqual(agents.map((a) => [a.id, a.command]), [["alpha", "alpha-cli"], ["beta", "beta-cli --kept"]]);
});

test("Agents & models: an unsaved edit asks first on Close, a scrim click, Esc, a backdrop click, a tab switch and Close dialog", async (t) => {
  noSavedLooks(t);
  seedAgents(t, TWO_AGENTS);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openAgentsTab(s);
  const modal = s.page.locator("#looks-modal");
  const edit = async (command) => {
    if (!(await agentForm(s).locator(".prefs-agents-title").filter({ hasText: "Alpha" }).isVisible())) {
      await openAgent(s, "Alpha");
      await openLaunch(s);
    }
    await formField(s, "Command").fill(command);
  };
  const triggers = {
    drawerClose: () => formButton(s, "Close").click(),
    scrim: () => s.page.locator(".drawer-scrim").click({ position: { x: 5, y: 5 } }),
    esc: () => formField(s, "Command").press("Escape"),
    backdrop: () => s.page.mouse.click(4, 4),
    tab: () => s.page.click("#prefs-tab-appearance"),
    dialog: () => s.page.click("#looks-done"),
  };
  for (const [name, leave] of Object.entries(triggers)) {
    // Keep editing: the form and the draft stay.
    await edit(`alpha-${name}-kept`);
    await leave();
    await unsavedPrompt(s).waitFor();
    assert.equal(await s.page.evaluate(() => document.activeElement?.id), "prefs-unsaved-keep", `${name}: Keep editing has focus`);
    assert.deepEqual(
      await unsavedPrompt(s).locator("button").allInnerTexts(),
      ["Keep editing", "Discard", "Save"],
      `${name}: the Lessons prompt's order`,
    );
    await unsavedPrompt(s).getByRole("button", { name: "Keep editing" }).click();
    await unsavedPrompt(s).waitFor({ state: "hidden" });
    assert.equal(await modal.evaluate((d) => d.open), true, `${name}: the dialog stays open`);
    assert.equal(await formField(s, "Command").inputValue(), `alpha-${name}-kept`, `${name}: the draft stays`);
    assert.equal(await s.page.locator("#prefs-tab-agents").getAttribute("aria-selected"), "true");
  }
  const before = fs.readFileSync(AGENTS_FILE, "utf8");

  // Discard drops the edit and goes on (here, closing the dialog).
  await triggers.dialog();
  await unsavedPrompt(s).getByRole("button", { name: "Discard", exact: true }).click();
  await modal.waitFor({ state: "hidden" });
  assert.equal(fs.readFileSync(AGENTS_FILE, "utf8"), before, "Discard writes nothing");

  // Save writes and goes on (here, a tab switch).
  await openAgentsTab(s);
  await edit("alpha-saved");
  await triggers.tab();
  await unsavedPrompt(s).getByRole("button", { name: "Save", exact: true }).click();
  await s.page.locator('#prefs-tab-appearance[aria-selected="true"]').waitFor();
  assert.equal(JSON.parse(fs.readFileSync(AGENTS_FILE, "utf8")).agents[0].command, "alpha-saved");
});

test("Agents & models: Esc closes the chooser, then a clean drawer, before it closes Preferences", async (t) => {
  noSavedLooks(t);
  seedAgents(t, TWO_AGENTS);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openAgentsTab(s);
  const modal = s.page.locator("#looks-modal");
  await s.page.click("#agents-add");
  await chooser(s).waitFor();
  await s.page.keyboard.press("Escape");
  await chooser(s).waitFor({ state: "hidden" });
  assert.equal(await modal.evaluate((d) => d.open), true, "Esc in the chooser leaves the dialog open");
  await openAgent(s, "Alpha");
  await s.page.keyboard.press("Escape");
  await s.page.locator("#agents-drawer").waitFor({ state: "hidden" });
  assert.equal(await modal.evaluate((d) => d.open), true, "Esc in a clean drawer leaves the dialog open");
  assert.equal(await s.page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Edit Alpha", "focus goes back to the card");
});

test("Agents & models: Esc in the unsaved prompt keeps editing, and a Save that fails there stays and marks the field", async (t) => {
  noSavedLooks(t);
  seedAgents(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openAgentsTab(s);
  await addAgent(s);
  await formField(s, "Name").fill("Half Agent");

  await s.page.click("#looks-done");
  await unsavedPrompt(s).waitFor();
  await s.page.keyboard.press("Escape");
  await unsavedPrompt(s).waitFor({ state: "hidden" });
  assert.equal(await s.page.locator("#looks-modal").evaluate((d) => d.open), true, "Esc in the prompt does not close the dialog");
  assert.equal(await formField(s, "Name").inputValue(), "Half Agent", "the draft stays");

  // Save from the prompt with no command: nothing is sent, the dialog stays, focus is on the marked field.
  await s.page.click("#looks-done");
  await unsavedPrompt(s).getByRole("button", { name: "Save", exact: true }).click();
  await unsavedPrompt(s).waitFor({ state: "hidden" });
  assert.equal(await s.page.locator("#looks-modal").evaluate((d) => d.open), true, "a failed Save keeps the dialog open");
  assert.equal(fs.existsSync(AGENTS_FILE), false, "nothing is written");
  assert.equal(await s.page.evaluate(() => document.activeElement?.matches('input.invalid[data-field="command"]')), true, "focus is on the marked field");
});

test("Agents & models: a command not on PATH is marked on its card", async (t) => {
  noSavedLooks(t);
  seedAgents(t, [{ id: "ghost", name: "Ghost", command: "plan2code-no-such-command-xyz" }]);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openAgentsTab(s);
  const badge = agentCard(s, "agent:ghost").locator(".prefs-badge");
  await badge.filter({ hasText: "Not found on PATH" }).waitFor();
  assert.equal(await badge.evaluate((b) => b.classList.contains("missing")), true);
  assert.equal(await agentsTable(s).getByText("v3 orchestrator").count(), 0, "no placeholder card");
});

test("Agents & models: at 600 px the drawer fits the dialog and its form is one column", async (t) => {
  noSavedLooks(t);
  seedAgents(t, TWO_AGENTS);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await s.page.setViewportSize({ width: 600, height: 800 });
  await openAgentsTab(s);
  await openAgent(s, "Alpha");
  await openLaunch(s);
  const box = await agentForm(s).boundingBox();
  assert.ok(box && box.x >= 0 && box.x + box.width <= 600, `the drawer sits inside the window: ${JSON.stringify(box)}`);
  const fields = await styleOf(agentForm(s).locator(".prefs-agents-fields"), "grid-template-columns");
  assert.equal(fields.trim().split(/\s+/).length, 1, `one column: ${fields}`);
});

// The shipped bin/agents.json beside the user file: where starter templates
// come from. Removed after so the next test's list has none.
const SHIPPED_AGENTS_FILE = path.join(MODELS_DIR, "bin", "agents.json");
function seedShipped(t, agents) {
  fs.mkdirSync(path.dirname(SHIPPED_AGENTS_FILE), { recursive: true });
  fs.writeFileSync(SHIPPED_AGENTS_FILE, JSON.stringify({ schema: 1, agents }));
  t.after(() => fs.rmSync(SHIPPED_AGENTS_FILE, { force: true }));
}

test("Agents & models: starter templates are an opt-in on Add agent, each with whether it is installed, and a pick opens a prefilled form", async (t) => {
  noSavedLooks(t);
  seedAgents(t);
  seedShipped(t, [
    { id: "templar", name: "Templar", kind: "template", command: "plan2code-no-such-command-xyz", prompt: "/plan2code", args: ["{prompt}"], note: "A starter agent." },
    { id: "nodey", name: "Nodey", kind: "template", command: "node", prompt: "/plan2code" },
  ]);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openAgentsTab(s);
  assert.equal(await agentsTable(s).getByText("Templar").count(), 0, "templates are not part of the roster");
  await s.page.click("#agents-add");
  await chooser(s).waitFor();
  const tile = chooser(s).locator('.chooser-tile[data-template="Templar"]');
  assert.match(await textOf(tile), /Templar\s+plan2code-no-such-command-xyz/);
  assert.match(await textOf(tile), /A starter agent\./);
  await tile.locator(".chooser-state").filter({ hasText: "Not installed yet" }).waitFor();
  await chooser(s).locator('.chooser-tile[data-template="Nodey"] .chooser-state').filter({ hasText: "Installed on this computer" }).waitFor();
  assert.equal(await chooser(s).locator(".chooser-tile.wide").count(), 1, "a custom agent is always on offer");

  await tile.click();
  await formPane(s).waitFor();
  assert.equal(await chooser(s).isHidden(), true, "a pick closes the chooser");
  assert.equal(await textOf(agentForm(s).locator(".prefs-agents-title .tag")), "From the Templar template");
  assert.equal(await formField(s, "Name").inputValue(), "Templar");
  assert.equal(await formField(s, "Command").inputValue(), "plan2code-no-such-command-xyz");
  assert.equal(await agentForm(s).locator('.agent-rows[data-field="args"] input').first().inputValue(), "{prompt}", "its arguments come along");
});

test("Cleanup scans the console home and lists an old session folder with its size", async (t) => {
  noSavedLooks(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  // Made after the session opens: opening sweeps old sessions away. A session
  // is old when nothing in it has been touched for 30 days.
  const sid = "20250801-101010-aaaaaa";
  const dir = path.join(HOME, "sessions", sid);
  fs.mkdirSync(dir, { recursive: true });
  const state = path.join(dir, "state.json");
  fs.writeFileSync(state, JSON.stringify({ title: "shop", workflow: "pathfinder", pad: "x".repeat(3000) }));
  backdate(state);
  backdate(dir);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  await s.page.click("#btn-looks");
  await s.page.click("#prefs-tab-system");
  const list = s.page.locator("#cleanup-list");
  assert.equal(await list.locator(".cleanup-row").count(), 0, "Cleanup lists things before a scan");
  assert.equal(await s.page.locator("#cleanup-delete").isHidden(), true, "Delete is offered before a scan");
  await s.page.click("#cleanup-scan");
  const row = list.locator(".cleanup-row").filter({ hasText: "Pathfinder · shop" });
  await row.waitFor();
  assert.match(await textOf(row), /^Pathfinder · shop · [0-9]+ (weeks|months) ago/, "a session is named by its skill, title and age, not its folder");
  assert.equal(await row.locator("input[type=checkbox]").isChecked(), true, "a session starts ticked");
  const size = await textOf(row.locator(".cleanup-size"));
  assert.match(size, /^\d/, "the row names a size");
  assert.ok(size === formatBytes(3040) || /^[\d.,]+\s*(kB|KB|MB|B)\b/.test(size), `the size reads as a size: ${size}`);
  assert.match(await textOf(s.page.locator("#cleanup-delete")), /^Delete 1 item · /, "the button says what it will do");
  // Unticking everything leaves nothing to send.
  await row.locator("input[type=checkbox]").uncheck();
  assert.equal(await s.page.locator("#cleanup-delete").isDisabled(), true, "nothing ticked, nothing to delete");
  assert.match(await textOf(s.page.locator("#cleanup-delete")), /^Nothing ticked/);
  await row.locator("input[type=checkbox]").check();
  assert.match(await textOf(list.locator(".cleanup-summary")), /1 old session/);
  assert.match(await textOf(s.page.locator("#cleanup-status")), /^Found \d+ items?\./);
  assert.equal(await s.page.locator("#cleanup-delete").isVisible(), true, "Delete these is offered once something is found");
  // The scan only looks.
  assert.equal(fs.existsSync(dir), true, "a scan deleted the folder");

  // While a delete is on its way, ticking a box never re-enables Delete.
  let release;
  const held = new Promise((r) => (release = r));
  await s.page.route("**/cleanup", async (route) => {
    if (!/"delete"/.test(route.request().postData() || "")) return route.continue();
    await held;
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, removed: [], failed: [], bytes: 0 }) });
  });
  await s.page.click("#cleanup-delete");
  await s.page.waitForFunction(() => /Deleting/.test(document.getElementById("cleanup-status").textContent));
  await row.locator("input[type=checkbox]").uncheck();
  await row.locator("input[type=checkbox]").check();
  assert.equal(await s.page.locator("#cleanup-delete").isDisabled(), true, "Delete stays off mid-request");
  release();
  await s.page.waitForFunction(() => /Nothing was deleted/.test(document.getElementById("cleanup-status").textContent));
  await s.page.unroute("**/cleanup");

  // Closing preferences forgets the scan: a reopened dialog starts clean.
  await s.page.click("#looks-done");
  await s.page.click("#btn-looks");
  await s.page.click("#prefs-tab-system");
  assert.equal(await list.locator(".cleanup-row").count(), 0, "the old scan is still listed");
  assert.equal(await s.page.locator("#cleanup-delete").isHidden(), true);
});

// The server refuses to delete a completed spec git does not track as it
// stands, so the list shows it apart as kept, never as something to delete.
test("Cleanup lists an untracked completed spec as kept, out of the total and out of Delete", async (t) => {
  noSavedLooks(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  const spec = path.join(s.project, "specs--completed", "old-spec");
  fs.mkdirSync(spec, { recursive: true });
  fs.writeFileSync(path.join(spec, "overview.md"), "x".repeat(2000));
  backdate(path.join(spec, "overview.md"));
  backdate(spec);

  await s.page.click("#btn-looks");
  await s.page.click("#prefs-tab-system");
  await s.page.click("#cleanup-scan");
  const list = s.page.locator("#cleanup-list");
  const kept = list.locator(".cleanup-kept").filter({ hasText: "old-spec" });
  await kept.waitFor();
  assert.match(await textOf(kept), /specs--completed\/old-spec\/\s*kept: git does not track it as it stands/);
  assert.equal(await list.locator(".cleanup-row:not(.cleanup-kept)").filter({ hasText: "old-spec" }).count(), 0, "not listed to delete");
  const summary = list.locator(".cleanup-summary");
  if (await summary.count()) assert.doesNotMatch(await textOf(summary), /completed spec/, "not counted in the summary");
  assert.match(await textOf(s.page.locator("#cleanup-status")), /1 old completed spec is kept: git does not track it as it stands\./);
  assert.equal(fs.existsSync(spec), true);
});

/* ------------------------------------------------------------- the tabs */

const tabNames = async (s) => (await s.page.locator("#prefs-tabs [role=tab] .prefs-tab-label").allInnerTexts()).map((x) => x.trim());
const selectedTab = (s) => s.page.evaluate(() => document.querySelector('#prefs-tabs [aria-selected="true"]')?.id);
const focusedId = (s) => s.page.evaluate(() => document.activeElement?.id);
const visiblePanels = (s) => s.page.evaluate(() => [...document.querySelectorAll("#prefs-panels [role=tabpanel]")].filter((p) => !p.hidden).map((p) => p.id));

test("the gear opens User Preferences on Appearance, with five tabs in order and one panel shown", async (t) => {
  noSavedLooks(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await s.page.setViewportSize({ width: 1000, height: 800 });
  await s.page.click("#btn-looks");
  await s.page.locator("#looks-modal[open]").waitFor();
  assert.deepEqual(await tabNames(s), ["Appearance", "Agents & models", "Subagents", "System", "Sounds & activities"]);
  assert.equal(await selectedTab(s), "prefs-tab-appearance");
  assert.equal(await focusedId(s), "prefs-tab-appearance", "focus is on the selected tab");
  assert.equal(await s.page.locator('#prefs-tabs [tabindex="0"]').count(), 1, "one tab in the tab order");
  assert.deepEqual(await visiblePanels(s), ["prefs-panel-appearance"]);
  assert.equal(await s.page.locator("#prefs-tab-appearance").getAttribute("aria-controls"), "prefs-panel-appearance");
  assert.equal(await s.page.locator("#prefs-panel-appearance").getAttribute("aria-labelledby"), "prefs-tab-appearance");
  assert.equal(await textOf(s.page.locator("#looks-done")), "Close", "the footer button no longer says Done");
});

test("Preferences' tabs move with the arrow, Home and End keys, wrapping at the ends", async (t) => {
  noSavedLooks(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await s.page.click("#btn-looks");
  await s.page.locator("#looks-modal[open]").waitFor();
  const press = async (key, want) => {
    await s.page.keyboard.press(key);
    assert.equal(await selectedTab(s), want, `${key} selects ${want}`);
    assert.equal(await focusedId(s), want, `${key} focuses ${want}`);
    assert.deepEqual(await visiblePanels(s), [want.replace("-tab-", "-panel-")]);
  };
  await press("ArrowDown", "prefs-tab-agents");
  await press("ArrowRight", "prefs-tab-subagents");
  await press("ArrowDown", "prefs-tab-system");
  await press("End", "prefs-tab-sounds");
  await press("ArrowDown", "prefs-tab-appearance");
  await press("ArrowUp", "prefs-tab-sounds");
  await press("Home", "prefs-tab-appearance");
  await press("ArrowLeft", "prefs-tab-sounds");
});

test("below 720 px the side list is a horizontal strip with no hints", async (t) => {
  noSavedLooks(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await s.page.setViewportSize({ width: 1000, height: 800 });
  await s.page.click("#btn-looks");
  const list = s.page.locator("#prefs-tabs");
  const hint = s.page.locator("#prefs-tab-appearance .prefs-tab-hint");
  assert.equal(await list.getAttribute("aria-orientation"), "vertical");
  assert.equal(await styleOf(hint, "display"), "block", "hints show in the side list");
  assert.equal(await styleOf(list, "flex-direction"), "column");
  await s.page.setViewportSize({ width: 600, height: 800 });
  await s.page.waitForFunction(() => document.getElementById("prefs-tabs").getAttribute("aria-orientation") === "horizontal");
  assert.equal(await styleOf(hint, "display"), "none", "no hints in the strip");
  assert.deepEqual(await stylesOf(list, ["flex-direction", "overflow-x"]), { "flex-direction": "row", "overflow-x": "auto" });
  await s.page.setViewportSize({ width: 1000, height: 800 });
  await s.page.waitForFunction(() => document.getElementById("prefs-tabs").getAttribute("aria-orientation") === "vertical");
});

// Every choice box in a looks row whose label overflows it, or that runs into the next box on its line.
async function crampedChoices(s) {
  return s.page.evaluate(() => {
    const bad = [];
    for (const row of document.querySelectorAll("#prefs-panel-appearance .looks-row")) {
      const boxes = [...row.querySelectorAll(":scope > label")];
      boxes.forEach((box, i) => {
        const name = box.textContent.trim();
        if (box.scrollWidth > box.clientWidth + 1) bad.push(`${name}: its label overflows the box`);
        const next = boxes[i + 1];
        if (!next) return;
        const a = box.getBoundingClientRect();
        const b = next.getBoundingClientRect();
        if (Math.abs(a.top - b.top) < 2 && a.right > b.left + 1) bad.push(`${name}: runs into ${next.textContent.trim()}`);
      });
    }
    return bad;
  });
}

test("with the Narrow card width in a wide window, no Appearance choice overflows or overlaps its neighbor", async (t) => {
  noSavedLooks(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  // Wide enough that no window-width rule applies: only the dialog is narrow.
  await s.page.setViewportSize({ width: 1400, height: 900 });
  await s.page.click("#btn-looks");
  await s.page.locator("#looks-modal[open]").waitFor();
  await s.page.locator('input[name="looks-width"][value="narrow"]').check();
  await s.page.waitForFunction(() => document.documentElement.getAttribute("data-width") === "narrow");
  assert.deepEqual(await crampedChoices(s), []);
  // The other widths stay clean too.
  for (const width of ["comfortable", "wide", "ultrawide"]) {
    await s.page.locator(`input[name="looks-width"][value="${width}"]`).check();
    // The default width (Ultra wide) leaves no attribute on the page.
    await s.page.waitForFunction((w) => (document.documentElement.getAttribute("data-width") ?? "ultrawide") === w, width);
    assert.deepEqual(await crampedChoices(s), [], width);
  }
  // A small window still stacks the choices in one column.
  await s.page.setViewportSize({ width: 600, height: 800 });
  await s.page.waitForFunction(() => getComputedStyle(document.querySelector("#prefs-panel-appearance .looks-row.four")).gridTemplateColumns.split(" ").length === 1);
});

test("Set your role on the dashboard opens on Appearance with agents and models loaded", async (t) => {
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(LOOKS_FILE, JSON.stringify({ looks: { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION, skillLaunched: true } }));
  t.after(() => fs.rmSync(LOOKS_FILE, { force: true }));
  const file = path.join(MODELS_DIR, "agents.json");
  fs.mkdirSync(MODELS_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ schema: 1, agents: [{ id: "goose", name: "Goose", command: "goose" }] }));
  t.after(() => fs.rmSync(file, { force: true }));
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "dashboard",
    payload: { menu: { note: "Nothing yet." }, agent: { status: "waiting" } },
  });
  await skipWake(s.page);
  await s.page.getByRole("button", { name: "set your role" }).click();
  await s.page.locator("#looks-modal[open]").waitFor();
  assert.equal(await selectedTab(s), "prefs-tab-appearance");
  await s.page.click("#prefs-tab-agents");
  const goose = s.page.locator('#agents-table .agent-card[data-key="agent:goose"]');
  await goose.waitFor();
  assert.match(await textOf(goose.locator(".row-name")), /^Goose/);
  assert.equal(await s.page.locator('#agents-table .agent-card[data-key="cli:claude"]').count(), 1, "the built-ins are listed");
  assert.doesNotMatch(await s.page.locator("#agents-status").innerText(), /could not be loaded/);
});

test("Reset this tab resets only the tab on screen, and is hidden on Agents & models, Subagents and System", async (t) => {
  noSavedLooks(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await s.page.click("#btn-looks");
  await s.page.locator('input[name="looks-theme"][value="dark"]').check();
  await swatch(s, "violet").click();
  await s.page.click("#prefs-tab-sounds");
  await s.page.locator("#looks-sound").uncheck();
  await s.page.locator("#looks-activities").check();

  await s.page.click("#prefs-tab-agents");
  assert.equal(await s.page.locator("#looks-reset").isHidden(), true, "hidden on Agents & models");
  await s.page.click("#prefs-tab-subagents");
  assert.equal(await s.page.locator("#looks-reset").isHidden(), true, "hidden on Subagents");
  await s.page.click("#prefs-tab-system");
  assert.equal(await s.page.locator("#looks-reset").isHidden(), true, "hidden on System");

  await s.page.click("#prefs-tab-appearance");
  await s.page.click("#looks-reset");
  await s.page.waitForFunction(() => !document.documentElement.hasAttribute("data-theme"));
  assert.equal(await swatch(s, "violet").getAttribute("aria-pressed"), "false");
  await s.page.click("#prefs-tab-sounds");
  assert.equal(await s.page.locator("#looks-sound").isChecked(), false, "Appearance's reset left sounds off");
  assert.equal(await s.page.locator("#looks-activities").isChecked(), true, "and Activities on");

  await s.page.click("#prefs-tab-appearance");
  await s.page.locator('input[name="looks-theme"][value="dark"]').check();
  await s.page.click("#prefs-tab-sounds");
  await s.page.click("#looks-reset");
  await s.page.locator("#looks-sound:checked").waitFor();
  assert.equal(await s.page.locator("#looks-activities").isChecked(), false, "the sounds reset puts Activities back off");
  assert.equal(await root(s, "data-theme"), "dark", "the sounds reset left the dark theme");
  await looksSaved(s, (saved) => saved.sound === true && saved.hideActivities === true && saved.theme === "dark");
});

test("a mode change shows Saved level with the Mode legend, outside the fieldset's grid", async (t) => {
  noSavedLooks(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await s.page.click("#btn-looks");
  await s.page.locator('input[name="looks-theme"][value="light"]').check();
  const mark = s.page.locator('fieldset[data-section="mode"] .prefs-saved');
  await mark.filter({ hasText: "Saved" }).waitFor();
  assert.equal(await mark.getAttribute("role"), "status");
  // Out of the fieldset's grid: the three choices still share one row.
  assert.equal(await styleOf(mark, "position"), "absolute");
  const tops = await s.page.locator('fieldset[data-section="mode"] label').evaluateAll((ls) => ls.map((l) => l.offsetTop));
  assert.equal(new Set(tops).size, 1, `the mode choices sit on one row: ${tops}`);
});

test("the random-theme box saves with its own Saved mark, and Reset this tab unticks it with the mark beside Mode", async (t) => {
  noSavedLooks(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await s.page.click("#btn-looks");
  const box = s.page.locator("#looks-random-each");
  assert.equal(await box.isChecked(), false, "off by default");
  const saved = s.page.waitForRequest((req) => req.method() === "POST" && new URL(req.url()).pathname.endsWith("/looks"));
  await box.check();
  // Nothing saved yet, so this first save sends the page's whole looks.
  const body = (await saved).postDataJSON();
  assert.equal((body.set || body.looks).randomTheme, true, "ticking saves the switch");
  await s.page.locator("#looks-random-each-row > .prefs-saved").filter({ hasText: "Saved" }).waitFor();
  await looksSaved(s, (saved) => saved.randomTheme === true);

  // Reset this tab: the box goes off, and its "Reset. Undo" sits on the panel's
  // first fieldset, Mode, never on the box's row.
  await s.page.click("#looks-reset");
  await s.page.waitForFunction(() => !document.getElementById("looks-random-each").checked);
  const reset = s.page.locator('fieldset[data-section="mode"] > .prefs-saved.is-reset');
  await reset.waitFor();
  assert.equal(await s.page.locator("#looks-random-each-row .prefs-saved.is-reset").count(), 0, "the reset mark is not on the box's row");
  await looksSaved(s, (saved) => saved.randomTheme === false);
  await reset.getByRole("button", { name: "Undo" }).click();
  await s.page.waitForFunction(() => document.getElementById("looks-random-each").checked);
  await looksSaved(s, (saved) => saved.randomTheme === true);
});

test("two quick changes are both saved when the first one's save is slow to arrive", async (t) => {
  noSavedLooks(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  // The first save ever carries every setting, so landing last it would put the
  // second change back. Hold it, and let the second go ahead if it was sent.
  const posts = [];
  await s.page.route("**/looks", (route) => {
    if (route.request().method() !== "POST") return route.continue();
    posts.push(route);
    if (posts.length > 1) return route.continue();
  });
  await s.page.click("#btn-looks");
  await swatch(s, "violet").click();
  assert.ok(await until(() => posts.length === 1), "the highlight's save is on its way");
  await s.page.locator('input[name="looks-theme"][value="dark"]').check();
  if (await until(() => posts.length > 1, 500)) await (await posts[1].request().response()).finished();
  await posts[0].continue();
  await looksSaved(s, (saved) => saved.accent === "violet" && saved.theme === "dark");
});

test("changes whose saves were refused, two in a row, are all sent with the next one that lands", async (t) => {
  noSavedLooks(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await s.page.click("#btn-looks");
  // One save lands first, so each one after it sends only what changed.
  await s.page.locator('input[name="looks-theme"][value="light"]').check();
  await looksSaved(s, (saved) => saved.theme === "light");
  // Hold the next save until the one after it is made, then refuse them both.
  const held = [];
  let refuse = true;
  let refused = 0;
  const full = (route) => {
    refused += 1;
    return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Disk is full." }) });
  };
  await s.page.route("**/looks", (route) => {
    if (route.request().method() !== "POST" || !refuse) return route.continue();
    if (held.length) return full(route);
    held.push(route);
  });
  await s.page.locator('input[name="looks-theme"][value="dark"]').check();
  assert.ok(await until(() => held.length === 1), "the mode's save is on its way");
  await swatch(s, "violet").click();
  await full(held[0]);
  assert.ok(await until(() => refused === 2), "both saves were refused");
  await s.page.locator("#looks-swatches").locator("xpath=ancestor::fieldset[1]").locator(".prefs-saved", { hasText: "Disk is full." }).waitFor();
  refuse = false;
  await s.page.click("#looks-done");
  await s.page.click("#btn-text-larger");
  await looksSaved(s, (saved) => saved.textSize === 110 && saved.theme === "dark" && saved.accent === "violet");
});

test("a save the server refuses shows its error in the Saved mark's place, until a save lands, and so does a refused reset", async (t) => {
  noSavedLooks(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  let refuse = true;
  await s.page.route("**/looks", (route) =>
    refuse && route.request().method() === "POST"
      ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Disk is full." }) })
      : route.continue()
  );
  await s.page.click("#btn-looks");
  await s.page.locator('input[name="looks-theme"][value="dark"]').check();
  const mark = s.page.locator('fieldset[data-section="mode"] .prefs-saved');
  await mark.filter({ hasText: "Disk is full." }).waitFor();
  assert.equal(await mark.evaluate((m) => m.classList.contains("error")), true);
  refuse = false;
  await s.page.locator('input[name="looks-theme"][value="light"]').check();
  await mark.filter({ hasText: "Saved" }).waitFor();
  assert.equal(await mark.evaluate((m) => m.classList.contains("error")), false, "the error clears once a save lands");

  // Reset this tab saves too, so a refusal shows there in place of its Undo.
  refuse = true;
  await s.page.click("#looks-reset");
  await mark.filter({ hasText: "Disk is full." }).waitFor();
  assert.equal(await mark.evaluate((m) => m.classList.contains("error") && !m.classList.contains("is-reset")), true, "as an error, not as a reset");
});

test("a Preferences tab is named by its label alone, with the hint as its description", async (t) => {
  noSavedLooks(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await s.page.click("#btn-looks");
  for (const name of ["Appearance", "Agents & models", "Subagents", "System", "Sounds & activities"]) {
    assert.equal(await s.page.getByRole("tab", { name, exact: true }).count(), 1, `a tab named ${name}`);
  }
  const tab = s.page.locator("#prefs-tab-system");
  assert.equal(await textOf(s.page.locator("#" + (await tab.getAttribute("aria-describedby")))), "Cleanup, suggestions, desktop app");
});

// What GET /subagents answers, read by the page itself.
const subagentRows = (s) => s.page.evaluate(async () => (await (await fetch("subagents")).json()).rows);
const lineOf = (s, workflow) => s.page.locator(`.subs-line[data-workflow="${workflow}"]`);

test("Subagents: every skill that offers them is a row, the current one first and marked, and Save changes one row", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "review", payload: { agent: { status: "working", activity: "Reading" } } });
  await s.page.click("#btn-looks");
  await s.page.click("#prefs-tab-subagents");
  await lineOf(s, "review").waitFor();
  assert.match(await textOf(s.page.locator("#subagents-project")), /^Project: ./);
  const order = await s.page.locator(".subs-line").evaluateAll((lines) => lines.map((l) => l.dataset.workflow));
  assert.deepEqual(order, ["review", ...Object.keys(SUBAGENT_WORKFLOWS).filter((w) => w !== "review")]);
  assert.equal(await s.page.locator(".subs-now").count(), 1);
  assert.match(await textOf(lineOf(s, "review")), /^Review \(now\)/);

  const before = await subagentRows(s);
  await lineOf(s, "plan").getByRole("button", { name: "Edit Plan", exact: true }).click();
  const form = s.page.locator(".subagents-form");
  await form.locator(".subagents-max").fill("99");
  await form.getByRole("button", { name: "Save", exact: true }).click();
  await form.locator(".prefs-saved.error").waitFor();
  assert.equal(await textOf(form.locator(".prefs-saved")), "Pick a number from 1 to 20.", "a refused save keeps the row open");
  await form.locator(".subagents-max").fill("6");
  await form.getByRole("button", { name: "Save", exact: true }).click();
  await lineOf(s, "plan").locator(".prefs-saved.is-saved").waitFor();
  assert.equal(await form.count(), 0, "the row closes");
  assert.equal(await lineOf(s, "plan").locator(".subs-edit").evaluate((b) => b === document.activeElement), true, "and focus is on its Edit");
  assert.deepEqual(await lineOf(s, "plan").locator(".subs-value").allTextContents(), ["On", "6", "Balanced"]);
  assert.deepEqual(await subagentRows(s), before.map((r) => (r.workflow === "plan" ? { ...r, max: 6 } : r)), "only Plan changed");

  // An instruction of their own is kept, and Reset to default gives the shipped one back.
  const planNow = async () => (await subagentRows(s)).find((r) => r.workflow === "plan");
  const box = form.getByRole("textbox", { name: "Instruction" });
  await lineOf(s, "plan").locator(".subs-edit").click();
  await box.fill("One subagent per module.");
  await form.getByRole("button", { name: "Save", exact: true }).click();
  await form.waitFor({ state: "detached" });
  assert.deepEqual(await planNow(), { workflow: "plan", on: true, max: 6, strength: "balanced", instruction: "One subagent per module.", usesDefault: false });
  await lineOf(s, "plan").locator(".subs-edit").click();
  assert.equal(await textOf(box), "One subagent per module.");
  await form.getByRole("button", { name: "Reset to default" }).click();
  await form.getByRole("button", { name: "Save", exact: true }).click();
  await form.waitFor({ state: "detached" });
  assert.deepEqual([(await planNow()).instruction, (await planNow()).usesDefault], [null, true]);

  // A bad count left behind does not refuse Work alone, which grays it.
  await lineOf(s, "plan").locator(".subs-edit").click();
  await form.locator(".subagents-max").fill("");
  await form.locator('input[name="subagents-on"][value="off"]').check();
  await form.getByRole("button", { name: "Save", exact: true }).click();
  await s.page.waitForFunction(() => document.querySelector('.subs-line[data-workflow="plan"] .subs-value').textContent === "Off");
  assert.deepEqual(await lineOf(s, "plan").locator(".subs-value").allTextContents(), ["Off", "-", "-"]);
  assert.equal((await planNow()).max, 6, "the saved count stands");
});

test("Subagents: Set all changes every row and leaves each instruction as it is", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "implement", payload: { agent: { status: "working", activity: "Task 1 of 2" } } });
  await s.page.evaluate(() =>
    fetch("subagents", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workflow: "deps", on: false, max: 2, strength: "best", instruction: "One per package." }) })
  );
  await s.page.click("#btn-looks");
  await s.page.click("#prefs-tab-subagents");
  const all = s.page.locator(".subs-all");
  await all.getByLabel("Subagents").selectOption("off");
  for (const label of ["At once", "Strength"]) assert.equal(await all.getByLabel(label).isEnabled(), true, `${label} is written under Off too, so it stays open`);
  await all.getByLabel("Subagents").selectOption("on");
  await all.getByLabel("At once").fill("5");
  await all.getByLabel("Strength").selectOption("thrifty");
  await all.getByRole("button", { name: "Apply to all skills" }).click();
  await all.locator(".prefs-saved.is-saved").waitFor();
  assert.equal(await s.page.locator(".prefs-saved.is-saved").count(), 1, "one Saved mark, on the Set all row");
  for (const values of await s.page.locator(".subs-line").evaluateAll((lines) => lines.map((l) => [...l.querySelectorAll(".subs-value")].map((c) => c.textContent)))) {
    assert.deepEqual(values, ["On", "5", "Thrifty"]);
  }
  const rows = await subagentRows(s);
  assert.deepEqual(rows.filter((r) => !r.usesDefault).map((r) => [r.workflow, r.instruction]), [["deps", "One per package."]]);
});

test("Subagents: with nothing to list the tab says why and draws no table", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await s.page.route(/\/subagents$/, (route) => route.fulfill({ status: 500, body: "" }));
  await s.page.click("#btn-looks");
  await s.page.click("#prefs-tab-subagents");
  await s.page.locator("#subagents-note:not([hidden])").waitFor();
  assert.equal(await textOf(s.page.locator("#subagents-note")), "Subagents are set per project. Open Plan2Code in a project to change them.");
  assert.equal(await s.page.locator(".subs-table, .subs-all").count(), 0);
});

test("Subagents: the settings are locked while the loop drives", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "implement", payload: { agent: { status: "working", activity: "Task 1 of 2" } } });
  await s.page.click("#btn-looks");
  // In one step with the press, so no frame from the server replaces it first.
  await s.page.evaluate(async () => {
    const { page } = await import("/state.js");
    page.S = { ...page.S, loop: { driving: true } };
    document.getElementById("prefs-tab-subagents").click();
  });
  await lineOf(s, "implement").waitFor();
  assert.match(await textOf(s.page.locator("#subagents-note")), /The loop is running/);
  assert.equal(await s.page.locator(".subs-edit:enabled").count(), 0);
  assert.equal(await s.page.getByRole("button", { name: "Apply to all skills" }).isDisabled(), true);
});

// The sound picker: a select of the 19 files and a play button for each of the
// seven pickable cues, Planny's snoring and waking keeping plain boxes.
const PICK_EVENTS = ["startSkill", "sessionStart", "skillReady", "sessionEnd", "question", "chatReply", "newTab"];
const PICK_DEFAULTS = {
  startSkill: "sound-14",
  sessionStart: "sound-07",
  skillReady: "sound-16",
  sessionEnd: "sound-15",
  question: "sound-14",
  chatReply: "sound-06",
  newTab: "sound-05",
};
const pickSelect = (s, event) => s.page.locator(`select[data-sound-file="${event}"]`);

async function openSoundsTab(s) {
  await s.page.click("#btn-looks");
  await s.page.click("#prefs-tab-sounds");
  // Wait for the dialog to hold every row before acting on one.
  await s.page.waitForFunction((n) => document.querySelectorAll("select[data-sound-file]").length === n, PICK_EVENTS.length);
}

// Counts the files the page asks to play, without making a sound. Installed
// before the page loads (then reloaded), so a cue the session itself plays
// never really plays: a preview is dropped while a higher-ranked cue is
// audible, and an audible one would hide the click under test.
async function stubPlay(s) {
  await s.page.addInitScript(() => {
    window.__played = [];
    HTMLMediaElement.prototype.play = function () {
      window.__played.push(this.src);
      return Promise.resolve();
    };
  });
  await s.page.reload({ waitUntil: "domcontentloaded" });
  await drawn(s.page);
}
const played = (s) => s.page.evaluate(() => window.__played);

test("the sound picker: seven cues have a select of 19 sounds on their default, snoring and waking have none", async (t) => {
  noSavedLooks(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openSoundsTab(s);
  for (const event of PICK_EVENTS) {
    assert.equal(await pickSelect(s, event).locator("option").count(), 19, `${event} lists 19 sounds`);
    assert.equal(await pickSelect(s, event).inputValue(), PICK_DEFAULTS[event], `${event} starts on its default`);
    assert.equal(await s.page.locator(`[data-sound-play="${event}"]`).count(), 1, `${event} has a play button`);
  }
  for (const event of ["snore", "bootup"]) {
    assert.equal(await s.page.locator(`[data-sound="${event}"]`).count(), 1, `${event} keeps its box`);
    assert.equal(await s.page.locator(`[data-sound-file="${event}"], [data-sound-play="${event}"]`).count(), 0, `${event} has no picker`);
  }
});

test("the sound picker: a pick plays once and persists across a reload, and Play replays it even with the cue unticked", async (t) => {
  noSavedLooks(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await stubPlay(s);
  await openSoundsTab(s);
  await s.page.evaluate(() => (window.__played.length = 0));
  await pickSelect(s, "question").selectOption("sound-07");
  await s.page.waitForFunction(() => window.__played.length === 1);
  assert.match((await played(s))[0], /\/sounds\/sound-07\.mp3$/, "the pick played");
  await looksSaved(s, (saved) => saved.soundFileQuestion === "sound-07");

  await s.page.locator('[data-sound="question"]').uncheck();
  await s.page.locator('[data-sound-play="question"]').click();
  await s.page.waitForFunction(() => window.__played.length === 2);
  assert.match((await played(s))[1], /\/sounds\/sound-07\.mp3$/, "Play replays the pick with the cue unticked");

  await s.page.click("#looks-done");
  await s.page.reload({ waitUntil: "domcontentloaded" });
  await drawn(s.page);
  await openSoundsTab(s);
  assert.equal(await pickSelect(s, "question").inputValue(), "sound-07", "the pick did not survive a reload");
  assert.equal(await pickSelect(s, "newTab").inputValue(), "sound-05", "an untouched cue kept its default");
});

test("the sound picker: Play sounds off disables the selects and play buttons, and Back to default restores the defaults", async (t) => {
  noSavedLooks(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openSoundsTab(s);
  await pickSelect(s, "newTab").selectOption("sound-15");
  await looksSaved(s, (saved) => saved.soundFileNewTab === "sound-15");

  await s.page.locator("#looks-sound").uncheck();
  for (const event of PICK_EVENTS) {
    assert.equal(await pickSelect(s, event).isDisabled(), true, `${event}'s select is disabled`);
    assert.equal(await s.page.locator(`[data-sound-play="${event}"]`).isDisabled(), true, `${event}'s play button is disabled`);
  }
  assert.equal(await pickSelect(s, "newTab").inputValue(), "sound-15", "the pick is kept while sounds are off");
  assert.equal(Number(await styleOf(s.page.locator("#looks-sound-events"), "opacity")) < 1, true, "the rows are dimmed");

  await s.page.locator("#looks-sound").check();
  assert.equal(await pickSelect(s, "newTab").isDisabled(), false, "switching sounds on enables the select again");

  await s.page.click("#looks-reset");
  await s.page.waitForFunction(() => document.querySelector('select[data-sound-file="newTab"]').value === "sound-05");
  for (const event of PICK_EVENTS) {
    assert.equal(await pickSelect(s, event).inputValue(), PICK_DEFAULTS[event], `${event} is back on its default`);
  }
  await looksSaved(s, (saved) => saved.soundFileNewTab !== "sound-15");
});

test("the sound picker: a preview is dropped behind a ranked cue that is still playing, and plays once it has stopped", async (t) => {
  noSavedLooks(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  // A stub whose Audio reports itself playing until the test says otherwise.
  await s.page.addInitScript(() => {
    window.__played = [];
    window.__audible = true;
    HTMLMediaElement.prototype.play = function () {
      window.__played.push(this.src);
      Object.defineProperty(this, "paused", { configurable: true, get: () => !window.__audible });
      return Promise.resolve();
    };
  });
  await s.page.reload({ waitUntil: "domcontentloaded" });
  await drawn(s.page);
  await openSoundsTab(s);
  // Let the cues the session itself played settle, then start a ranked one.
  await s.page.evaluate(async () => {
    window.__audible = false;
    const { sound } = await import("/sound.js");
    window.__played.length = 0;
    sound("question");
    await new Promise((r) => setTimeout(r, 0));
    window.__audible = true;
  });
  await s.page.waitForFunction(() => window.__played.length === 1);
  await s.page.locator('[data-sound-play="newTab"]').click();
  assert.equal((await played(s)).length, 1, "the preview was dropped behind the audible cue");

  await s.page.evaluate(() => (window.__audible = false));
  await s.page.locator('[data-sound-play="newTab"]').click();
  await s.page.waitForFunction(() => window.__played.length === 2);
  assert.match((await played(s))[1], /\/sounds\/sound-05\.mp3$/, "the preview played once the cue had stopped");
});

test("the sound picker: Tab reaches Play from the select, and a row stacks inside the dialog at a narrow width", async (t) => {
  noSavedLooks(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await s.page.setViewportSize({ width: 600, height: 900 });
  await openSoundsTab(s);
  await pickSelect(s, "question").focus();
  await s.page.keyboard.press("Tab");
  assert.equal(await s.page.evaluate(() => document.activeElement?.dataset.soundPlay), "question", "Tab from the select lands on its Play button");

  const fits = await s.page.evaluate(() => {
    const box = document.getElementById("looks-modal").getBoundingClientRect();
    return [...document.querySelectorAll(".sound-row")].map((row) =>
      [...row.querySelectorAll("label, select, button")].every((n) => {
        const r = n.getBoundingClientRect();
        return r.left >= box.left - 1 && r.right <= box.right + 1;
      })
    );
  });
  assert.equal(fits.length, PICK_EVENTS.length, "every row is drawn");
  assert.equal(fits.every(Boolean), true, "no control spills out of the dialog at 600px");
});

test("Cleanup's Delete sends only the ticked ids", async (t) => {
  noSavedLooks(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  const made = ["20250801-101010-aaaaaa", "20250801-101010-bbbbbb"].map((sid) => {
    const dir = path.join(HOME, "sessions", sid);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ title: sid.endsWith("aaaaaa") ? "first" : "second", workflow: "plan" }));
    backdate(path.join(dir, "state.json"));
    backdate(dir);
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return sid;
  });
  const sent = [];
  await s.page.route("**/cleanup", async (route) => {
    const body = JSON.parse(route.request().postData() || "{}");
    if (body.delete) {
      sent.push(body.delete);
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, removed: body.delete, failed: [], refused: [], bytes: 10 }) });
    }
    return route.fallback();
  });
  await s.page.click("#btn-looks");
  await s.page.click("#prefs-tab-system");
  await s.page.click("#cleanup-scan");
  const first = s.page.locator("#cleanup-list .cleanup-row").filter({ hasText: "Plan · first" });
  await first.waitFor();
  await first.locator("input[type=checkbox]").uncheck();
  await s.page.click("#cleanup-delete");
  await until(() => sent.length === 1);
  assert.deepEqual(sent[0], ["session:" + made[1]], "only the ticked session is sent");
});

test("Hide the Rate this run question sits between Role and Intro, starts off, saves for Finalize, and Reset this tab unticks it", async (t) => {
  noSavedLooks(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await s.page.click("#btn-looks");
  const order = await s.page.locator("#prefs-panel-appearance fieldset[data-section]").evaluateAll((els) => els.map((el) => el.dataset.section));
  assert.deepEqual(order.slice(-3), ["role", "feedback", "intro"]);
  const box = s.page.getByRole("checkbox", { name: 'Hide the "Rate this run" question' });
  assert.equal(await box.isChecked(), false, "off by default");
  const prefs = () => cli(["prefs"]).json.hideRating;
  assert.equal(prefs(), false);
  await box.check();
  await s.page.locator('fieldset[data-section="feedback"] .prefs-saved').filter({ hasText: "Saved" }).waitFor();
  assert.ok(await until(() => prefs() === true), "Finalize's lookup reads the tick");
  await s.page.reload();
  await s.page.click("#btn-looks");
  assert.equal(await box.isChecked(), true, "kept across a reload");
  await s.page.click("#looks-reset");
  await s.page.locator("#looks-hide-rating:not(:checked)").waitFor();
  assert.ok(await until(() => prefs() === false), "and the reset is saved too");
});

test("Don't ask again on the Rate this run card saves the hide setting and answers no, and another pick undoes it", async (t) => {
  noSavedLooks(t);
  const card = { id: "rate", kind: "confirm", title: "Rate this run", body: "Would you like to rate this run?", yesLabel: "Rate it", noLabel: "No thank you", dontAsk: "hideRating" };
  const s = await openSession(await suite.browser(), { t, workflow: "finalize", payload: { items: [card], agent: { status: "waiting" } } });
  const prefs = () => cli(["prefs"]).json.hideRating;
  const button = (name) => itemCard(s.page, "rate").getByRole("button", { name, exact: true });
  const labels = await itemCard(s.page, "rate").locator(".btn-row button").allTextContents();
  assert.deepEqual(labels, ["Rate it", "No thank you", "Don't ask again"]);

  await button("Don't ask again").click();
  assert.ok(await until(() => prefs() === true), "saved on the click");
  await button("Rate it").click();
  assert.ok(await until(() => prefs() === false), "and undone by picking Rate it");

  // Only the button picked is lit, and a second click or the other no undoes it.
  const lit = () => itemCard(s.page, "rate").locator(".btn-row button.primary").allTextContents();
  await button("Don't ask again").click();
  assert.ok(await until(() => prefs() === true));
  assert.deepEqual(await lit(), ["Don't ask again"]);
  await button("Don't ask again").click();
  assert.ok(await until(() => prefs() === false), "undone by a second click");
  await button("Don't ask again").click();
  assert.ok(await until(() => prefs() === true));
  await button("No thank you").click();
  assert.ok(await until(() => prefs() === false), "undone by No thank you");
  assert.deepEqual(await lit(), ["No thank you"]);

  await button("Don't ask again").click();
  assert.ok(await until(() => prefs() === true));
  await s.page.click("#btn-clear");
  assert.ok(await until(() => prefs() === false), "undone by Clear");
  await s.page.getByRole("button", { name: "Undo", exact: true }).click();
  assert.ok(await until(() => prefs() === true), "and Clear's Undo puts it back");
  await s.page.click("#btn-clear");
  assert.ok(await until(() => prefs() === false));

  await button("Don't ask again").click();
  assert.ok(await until(() => prefs() === true));
  assert.match((await sendAndCollect(s)).reply, /Rate this run: no/);
  assert.equal(prefs(), true, "still hidden after the send");
  await itemCard(s.page, "rate").getByText("Don't ask again").first().waitFor();
  assert.deepEqual(await itemCard(s.page, "rate").locator(".answered-values li").allTextContents(), ["Don't ask again"], "the record names the button pressed");
});

test("A confirm card that does not ask for it has no Don't ask again", async (t) => {
  noSavedLooks(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: { items: [{ id: "c1", kind: "confirm", title: "Keep going", body: "Continue?" }], agent: { status: "waiting" } } });
  assert.deepEqual(await itemCard(s.page, "c1").locator(".btn-row button").allTextContents(), ["Yes", "No"]);
});

test("Reset this tab shows Reset with an Undo that puts the tab back, and the dialog says what saves itself", async (t) => {
  noSavedLooks(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await s.page.click("#btn-looks");
  assert.match(await textOf(s.page.locator("#prefs-lead")), /^Changes save as you make them\. Agents and subagents have their own Save\.$/);
  assert.equal(await textOf(s.page.locator("#looks-reset")), "Reset this tab");
  assert.match(await textOf(s.page.locator("#looks-skip-intro + span")), /^Skip the wake-up intro$/);
  await s.page.locator('input[name="looks-theme"][value="dark"]').check();
  await swatch(s, "violet").click();
  await s.page.click("#looks-reset");
  await s.page.waitForFunction(() => !document.documentElement.hasAttribute("data-theme"));
  const mark = s.page.locator("#prefs-panel-appearance .prefs-saved.is-reset");
  await mark.waitFor();
  assert.match(await textOf(mark), /^Reset\. Undo$/);
  await mark.getByRole("button", { name: "Undo" }).click();
  await s.page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "dark");
  assert.equal(await swatch(s, "violet").getAttribute("aria-pressed"), "true", "the highlight is back too");
  assert.equal(await mark.count(), 0, "the Undo note is gone once used");
  await looksSaved(s, (saved) => saved.theme === "dark" && saved.accent === "violet");
});

test("a save that lands after Reset this tab leaves its Undo up, and the next change's Saved takes its place", async (t) => {
  noSavedLooks(t);
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  // Hold the first save back, as a busy server does, until the reset is on screen.
  let held = null;
  await s.page.route("**/looks", (route) => {
    if (held || route.request().method() !== "POST") return route.continue();
    held = route;
  });
  await s.page.click("#btn-looks");
  await s.page.locator('input[name="looks-theme"][value="dark"]').check();
  assert.ok(await until(() => held), "the mode's save is on its way");
  await s.page.click("#looks-reset");
  const mark = s.page.locator('fieldset[data-section="mode"] > .prefs-saved');
  await mark.filter({ hasText: "Reset. Undo" }).waitFor();
  await held.continue();
  await (await held.request().response()).finished();
  // Two frames: the page has read the answer and drawn whatever it was going to.
  await s.page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.equal(await textOf(mark), "Reset. Undo", "the late save does not write over the Undo");
  await mark.getByRole("button", { name: "Undo" }).click();
  await s.page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "dark");

  // A change made while the Undo is still offered shows as a plain Saved.
  await s.page.click("#looks-reset");
  await mark.filter({ hasText: "Reset. Undo" }).waitFor();
  await s.page.locator('input[name="looks-theme"][value="light"]').check();
  await mark.filter({ hasText: /^Saved$/ }).waitFor();
  assert.equal(await mark.evaluate((m) => m.classList.contains("is-reset")), false, "and drops the reset's look");
});
