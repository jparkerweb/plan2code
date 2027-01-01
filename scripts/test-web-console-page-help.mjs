// Page tests for Help, the first-run Welcome and the update notice's modal. Run
// with:
// node --test scripts/test-web-console-page-help.mjs
//
// Each test drives the real console in a real Chrome or Edge through
// scripts/page-test-helpers.mjs: one browser for the file, a fresh console
// session per test. Help's prose stays untested; these cover how the dialog
// behaves.

import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { pageSuite, openSession, tempProject, textOf, drawn, fillBox, itemCard, boxValue, skipWake } from "./page-test-helpers.mjs";
import { HOME, THEMES_DIR, cli, until, CONSOLE_VERSION } from "./web-console-test-helpers.mjs";
import { HELP_TABS } from "../src/web-console/public/help.js";
import { CATALOG_GROUPS, SKILL_CATALOG } from "../src/web-console/public/answers.js";
import { GONE_AFTER_MS } from "../src/web-console/public/screens/core.js";
import { WHATS_NEW, latestNotes } from "../src/web-console/public/whats-new.js";

// The agent's side of `stop`, leaving the browser context open (s.stop()
// closes it, which would hide what the page does next).
async function stopServer(s) {
  cli(["stop", "--session", s.sid, "--force"], { cwd: s.project });
  assert.ok(await until(async () => !(await s.answers()), 5000), "the server still answers after stop");
}

const suite = pageSuite(test);

// The console home's saved looks, shared by every session of this file. Each
// test that cares sets it first and the file is removed once the test is done.
const LOOKS_FILE = path.join(HOME, "looks.json");
function savedLooks(t, looks) {
  if (looks) fs.writeFileSync(LOOKS_FILE, JSON.stringify({ looks }));
  else fs.rmSync(LOOKS_FILE, { force: true });
  t.after(() => fs.rmSync(LOOKS_FILE, { force: true }));
}

// Themes of the person's own for one test, in Yours (THEMES_DIR), gone after it.
function stageYours(t, files) {
  fs.rmSync(THEMES_DIR, { recursive: true, force: true });
  fs.mkdirSync(THEMES_DIR, { recursive: true });
  for (const [name, theme] of Object.entries(files)) fs.writeFileSync(path.join(THEMES_DIR, name), JSON.stringify(theme));
  t.after(() => fs.rmSync(THEMES_DIR, { recursive: true, force: true }));
}
const DEFAULT_THEME_FILE = JSON.parse(fs.readFileSync(new URL("../src/web-console/themes/builtin/default.json", import.meta.url), "utf8"));
// A theme drawn for light only: no built-in is one any more.
const DAY_ONLY = { format: 1, name: "Day Only", light: { colors: DEFAULT_THEME_FILE.light.colors } };

const RELEASES_URL = "https://github.com/jparkerweb/plan2code/releases/";
const HIGHWATER_URL = "https://highwater.equilllabs.com";

// A plan session on the person's turn: one text question and the agent listening.
const PLAN_QUESTION = {
  items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name for the export." }],
  agent: { status: "waiting" },
};

// The dashboard, past Planny's wake-up. The Welcome may be on top of it. The
// wake-up plays once per tab, so a reloaded page has no intro to skip.
async function toTheDashboard(s) {
  const heading = s.page.locator("#main").getByRole("heading", { name: "What are we doing today?" });
  const wake = s.page.locator("#wake:not([hidden])");
  await wake.or(heading).first().waitFor();
  if (await wake.isVisible()) await skipWake(s.page);
  await heading.waitFor();
}

const helpModal = (s) => s.page.locator("#help-modal");
const tabButton = (s, id) => s.page.locator("#help-tab-" + id);
const selectedTab = (s) => s.page.locator('#help-tabs [role="tab"][aria-selected="true"]');
const focusedId = (s) => s.page.evaluate(() => document.activeElement && document.activeElement.id);

async function openHelp(s) {
  await s.page.click("#btn-about");
  await helpModal(s).waitFor();
}

test("Help opens on a tab, moves between tabs with the arrow, Home and End keys, and closes with Escape", async (t) => {
  savedLooks(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  // Built on first open: the tab buttons are not in the page before it.
  assert.equal(await s.page.locator("#help-tabs [role=tab]").count(), 0, "Help is built before it is opened");
  await openHelp(s);
  assert.equal(await s.page.locator("#help-tabs [role=tab]").count(), HELP_TABS.length, "one tab button per Help topic");

  // A plain workflow page opens on the first topic, with focus on its tab.
  const ids = HELP_TABS.map((x) => x.id);
  assert.equal(await selectedTab(s).count(), 1, "exactly one tab is selected");
  assert.equal(await selectedTab(s).getAttribute("id"), "help-tab-" + ids[0]);
  assert.equal(await focusedId(s), "help-tab-" + ids[0], "focus starts on the selected tab");

  // Roving focus: only the selected tab is in the tab order, and its panel is the one shown.
  const onlySelected = async (id) => {
    assert.equal(await selectedTab(s).getAttribute("id"), "help-tab-" + id);
    assert.equal(await focusedId(s), "help-tab-" + id, `focus is on ${id}`);
    assert.equal(await tabButton(s, id).getAttribute("tabindex"), "0");
    assert.equal(await s.page.locator('#help-tabs [role=tab][tabindex="0"]').count(), 1, "one tab stop");
    assert.equal(await s.page.locator("#help-panel-" + id).isVisible(), true, `${id}'s panel is shown`);
    assert.equal(await s.page.locator('#help-panels [role=tabpanel]:not([hidden])').count(), 1, "one panel is shown");
  };
  await onlySelected(ids[0]);
  await s.page.keyboard.press("ArrowDown");
  await onlySelected(ids[1]);
  await s.page.keyboard.press("ArrowRight");
  await onlySelected(ids[2]);
  await s.page.keyboard.press("ArrowUp");
  await onlySelected(ids[1]);
  await s.page.keyboard.press("End");
  await onlySelected(ids[ids.length - 1]);
  await s.page.keyboard.press("ArrowDown");
  await onlySelected(ids[0]);
  await s.page.keyboard.press("ArrowUp");
  await onlySelected(ids[ids.length - 1]);
  await s.page.keyboard.press("Home");
  await onlySelected(ids[0]);
  // A click picks a tab too.
  await tabButton(s, ids[3]).click();
  await onlySelected(ids[3]);

  await s.page.keyboard.press("Escape");
  await helpModal(s).waitFor({ state: "hidden" });
  assert.equal(await focusedId(s), "btn-about", "focus goes back to the Help button");
  // Reopened, the built dialog is reused: no second set of tabs.
  await openHelp(s);
  assert.equal(await s.page.locator("#help-tabs [role=tab]").count(), HELP_TABS.length);
});

test("Help shows the live connection line and the version as a safe link to the Releases page", async (t) => {
  savedLooks(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openHelp(s);
  const live = s.page.locator("#about-live");
  assert.match(await textOf(live), /^Right now: both halves are talking to each other\./);
  assert.equal(await live.evaluate((n) => n.classList.contains("is-good")), true);

  const link = s.page.locator("#help-version a");
  await link.waitFor();
  assert.match(await textOf(link), /^Plan2Code v\d+\.\d+\.\d+/, "the link names the installed version");
  assert.equal(await link.getAttribute("href"), RELEASES_URL);
  assert.equal(await link.getAttribute("rel"), "noopener noreferrer");
  assert.equal(await link.getAttribute("target"), "_blank");

  // The line is written on open: a finished session says so the next time.
  await s.page.keyboard.press("Escape");
  await helpModal(s).waitFor({ state: "hidden" });
  s.post({ finish: { headline: "The plan is written", command: "/plan2code-2-document" } });
  await s.page.locator("#main").getByRole("heading", { name: "The plan is written" }).waitFor();
  await openHelp(s);
  assert.match(await textOf(live), /^Right now: the session is finished/);
});

test("Help's footer holds the Highwater card, beside Close and on its own line when narrow", async (t) => {
  savedLooks(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openHelp(s);
  const card = s.page.locator("#help-highwater");
  assert.equal(await card.count(), 1, "the footer has no Highwater card");
  assert.equal(await card.getAttribute("href"), HIGHWATER_URL);
  assert.equal(await card.getAttribute("rel"), "noopener noreferrer");
  assert.equal(await card.getAttribute("target"), "_blank");
  assert.match(await textOf(card), /^Highwater\s+Will your AI allowance last the week\?$/);

  // Boxes are read once the dialog has stopped easing in.
  const boxes = () => helpModal(s).evaluate(async (modal) => {
    await Promise.all(modal.getAnimations().map((a) => a.finished));
    const foot = modal.querySelector(".modal-actions");
    const box = (id) => { const { left, right, top, bottom } = document.getElementById(id).getBoundingClientRect(); return { left, right, top, bottom }; };
    return { version: box("help-version"), card: box("help-highwater"), close: box("help-done"), spill: foot.scrollWidth - foot.clientWidth };
  });
  await s.page.locator("#help-version a").waitFor();
  const wide = await boxes();
  assert.ok(wide.version.right < wide.card.left && wide.card.right < wide.close.left, "the card sits between the version and Close");
  assert.ok(wide.close.left - wide.card.right < wide.card.left - wide.version.right, "the card sits beside Close");

  await s.page.setViewportSize({ width: 390, height: 700 });
  const narrow = await boxes();
  assert.ok(narrow.card.bottom <= narrow.close.top && narrow.card.bottom <= narrow.version.top, "the card has its own line above the version and Close");
  assert.ok(narrow.spill <= 0, "the footer spills sideways on a narrow window");
});

test("Help fits a narrow window: its row of topics scrolls instead of stretching the dialog", async (t) => {
  savedLooks(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openHelp(s);
  await s.page.setViewportSize({ width: 390, height: 700 });
  const spill = (selector) => s.page.locator(selector).evaluate((n) => n.scrollWidth - n.clientWidth);
  assert.ok((await spill("#help-modal")) <= 0, "Help is stretched sideways");
  assert.ok((await spill("#help-tabs")) > 0, "the row of topics does not scroll");

  // Every table can be read whole at any text size: its words stay in one
  // piece, and one wider than the panel can be scrolled to its right edge.
  for (const [width, textSize] of [[390, "100"], [320, "150"]]) {
    await s.page.setViewportSize({ width, height: 700 });
    const bad = await s.page.evaluate((size) => {
      document.documentElement.dataset.textSize = size;
      const panels = document.getElementById("help-panels");
      const found = [];
      for (const panel of panels.children) {
        const was = panel.hidden;
        panel.hidden = false;
        const scrolls = getComputedStyle(panels).overflowX === "auto";
        for (const table of panel.querySelectorAll("table")) {
          const over = table.getBoundingClientRect().right > panels.getBoundingClientRect().right + 1;
          if (over && !scrolls) found.push(panel.dataset.tab + ": cut off");
          for (const key of table.querySelectorAll("kbd")) {
            if (!/\s/.test(key.textContent.trim()) && key.getClientRects().length > 1) found.push(panel.dataset.tab + ": split " + key.textContent);
          }
        }
        panel.hidden = was;
      }
      return found;
    }, textSize);
    assert.deepEqual(bad, [], `tables at ${width}px and ${textSize}% text`);
  }

  // A sideways scroll in one topic does not carry over to the next.
  const scrolled = () => s.page.locator("#help-panels").evaluate((n) => n.scrollLeft);
  await tabButton(s, "learning").click();
  await s.page.locator("#help-panels").evaluate((n) => { n.scrollLeft = 999; });
  assert.ok((await scrolled()) > 0, "the wide table does not scroll");
  await tabButton(s, "prefs").click();
  assert.equal(await scrolled(), 0, "the next topic opens scrolled sideways");
});

test("a short, narrow window keeps the Highwater card on Close's row, so Help's text keeps its room", async (t) => {
  savedLooks(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openHelp(s);
  await s.page.locator("#help-version a").waitFor();
  for (const [width, height, textSize] of [[683, 330, "100"], [700, 390, "150"], [480, 390, "150"], [479, 390, "150"], [360, 330, "100"]]) {
    await s.page.setViewportSize({ width, height });
    const { room, without, spill, shown, nameOver } = await s.page.evaluate((size) => {
      document.documentElement.dataset.textSize = size;
      const panels = document.getElementById("help-panels");
      const card = document.getElementById("help-highwater");
      const foot = card.parentElement;
      const spill = foot.scrollWidth - foot.clientWidth;
      const room = panels.clientHeight;
      // The name's own ink: text that runs out of the card would sit under Close.
      const name = document.createRange();
      name.selectNodeContents(card.querySelector("strong"));
      const shown = card.getClientRects().length > 0;
      const nameOver = name.getBoundingClientRect().right - card.getBoundingClientRect().right;
      card.style.display = "none";
      const without = panels.clientHeight;
      card.style.display = "";
      return { room, without, spill, shown, nameOver };
    }, textSize);
    const at = `${width}x${height} at ${textSize}% text`;
    // A few px may go to the version wrapping beside the card; a row of its own takes 55 or more.
    assert.ok(room >= without - 8, `the card takes ${without - room}px from the text at ${at}`);
    assert.ok(spill <= 0, `the footer spills at ${at}`);
    // Too narrow for the version, the card and Close on one row: the card goes.
    assert.equal(shown, width >= 480, `whether the card shows at ${at}`);
    assert.ok(nameOver <= 0, `the name runs out of the card at ${at}`);
  }
});

test("a click on Help's backdrop closes it, and a click inside it does not", async (t) => {
  savedLooks(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openHelp(s);
  await s.page.locator("#help-title").click();
  assert.equal(await helpModal(s).isVisible(), true, "a click inside closed Help");
  // The top-left corner of the page is the backdrop, well outside the dialog.
  await s.page.mouse.click(4, 4);
  await helpModal(s).waitFor({ state: "hidden" });
});

test("Ctrl+Enter does not send while Help is open, and sends once it is closed", async (t) => {
  savedLooks(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await fillBox(s.page.locator('[data-item="q1"]').first().locator(".md-host, input[type=text]").first(), "audit-export");
  await openHelp(s);
  await s.page.keyboard.press("Control+Enter");
  await s.page.keyboard.press("Meta+Enter");
  assert.equal(s.wait(1).code === 0, false, "something was sent from behind Help");
  assert.equal(await helpModal(s).isVisible(), true, "the key closed Help");

  await s.page.keyboard.press("Escape");
  await helpModal(s).waitFor({ state: "hidden" });
  await s.page.keyboard.press("Control+Enter");
  const got = s.wait(10);
  assert.equal(got.code, 0, "Ctrl+Enter sends nothing with Help closed");
  assert.deepEqual(
    got.actions.map(({ i, type }) => ({ i, type })),
    [{ i: "q1", type: "answer" }]
  );
});

test("the Welcome shows on a first dashboard, saves that it was seen, and Help's Show the welcome again brings it back", async (t) => {
  savedLooks(t, null);
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: { agent: { status: "waiting" } }, project: tempProject() });
  await toTheDashboard(s);
  const welcome = s.page.locator("#welcome-modal");
  await welcome.waitFor();
  assert.equal(await s.page.locator("#welcome-title").isVisible(), true);
  await s.page.getByRole("button", { name: "Start building" }).click();
  await welcome.waitFor({ state: "hidden" });
  // Saved with the other looks, so it holds for the next page too.
  // Polled from here: waitForFunction does not wait on an async predicate, so it passed before the POST landed.
  assert.ok(await until(() => s.page.evaluate(async () => ((await (await fetch("/looks")).json()).looks || {}).welcomeSeen === true)), "the Welcome being seen was saved");

  await s.page.reload({ waitUntil: "domcontentloaded" });
  await drawn(s.page);
  await toTheDashboard(s);
  await s.page.waitForTimeout(800);
  assert.equal(await welcome.isVisible(), false, "the Welcome came back on a later page");

  // Help's first topic offers it again, and Help steps aside for it.
  // (On the dashboard Help opens on the dashboard topic, so go to the first.)
  await openHelp(s);
  await tabButton(s, HELP_TABS[0].id).click();
  await s.page.getByRole("button", { name: "Show the welcome again" }).click();
  await welcome.waitFor();
  assert.equal(await helpModal(s).isVisible(), false, "Help stayed open under the Welcome");
  await s.page.keyboard.press("Escape");
  await welcome.waitFor({ state: "hidden" });
});

test("the Welcome walks a person who never picked a theme through Light or dark, a theme and a last step, saving each choice at once", async (t) => {
  savedLooks(t, null);
  stageYours(t, { "day-only.json": DAY_ONLY });
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: { agent: { status: "waiting" } }, project: tempProject() });
  await toTheDashboard(s);
  const welcome = s.page.locator("#welcome-modal");
  await welcome.waitFor();
  const saved = () => s.page.evaluate(async () => ((await (await fetch("/looks")).json()).looks || {}));

  // The hello offers the setup, with a way to skip it.
  assert.equal(await welcome.getByRole("button", { name: "Skip and start building" }).isVisible(), true);
  assert.equal(await focusedId(s), "welcome-next", "the setup's first button has focus");
  await welcome.getByRole("button", { name: "Choose my look" }).click();

  // Step 1: Light or dark, saved as it is picked.
  await s.page.locator("#welcome-progress").filter({ hasText: "Step 1 of 4" }).waitFor();
  assert.equal(await welcome.getAttribute("aria-labelledby"), "welcome-mode-title");
  await welcome.getByRole("radio", { name: /^Dark/ }).click();
  assert.equal(await welcome.getByRole("radio", { name: /^Dark/ }).getAttribute("aria-checked"), "true");
  assert.ok(await until(async () => (await saved()).theme === "dark"), "Dark was saved");
  assert.equal(await s.page.evaluate(() => document.documentElement.dataset.theme), "dark", "the page went dark");
  await welcome.getByRole("button", { name: "Next", exact: true }).click();

  // Step 2: every built-in as a card; a click tries it on and saves it.
  await s.page.locator("#welcome-progress").filter({ hasText: "Step 2 of 4" }).waitFor();
  const cards = s.page.locator("#welcome-theme-list .theme-card");
  await cards.first().waitFor();
  const names = await s.page.locator("#welcome-theme-list .theme-card-name").allInnerTexts();
  assert.deepEqual(names.slice(0, 4), ["Default", "Outrun", "Evergreen", "Fjord"]);
  assert.equal(names.includes("Phosphor") || names.includes("High Contrast"), false, "the removed themes are gone");
  assert.equal(await s.page.locator('#welcome-theme-list .theme-card[aria-checked="true"]').getAttribute("data-theme-id"), "builtin/default");
  await s.page.locator('#welcome-theme-list .theme-card[data-theme-id="builtin/campfire"]').click();
  assert.ok(await until(async () => (await saved()).themeId === "builtin/campfire"), "Campfire was saved");
  await s.page.locator("#welcome-theme-detail").filter({ hasText: "Campfire: Warm and soft" }).waitFor();
  // A one-half theme says so, and the page wears its half.
  await s.page.locator('#welcome-theme-list .theme-card[data-theme-id="yours/day-only.json"]').click();
  await s.page.locator("#welcome-theme-detail").filter({ hasText: "drawn for light only" }).waitFor();
  assert.ok(await until(() => s.page.evaluate(() => document.documentElement.dataset.theme === "light")), "Day Only forced the light half");
  // Pixel Garden has both halves, so the page goes back to the Dark picked in step 1.
  await s.page.locator('#welcome-theme-list .theme-card[data-theme-id="builtin/pixel-garden"]').click();
  assert.ok(await until(async () => (await saved()).themeId === "builtin/pixel-garden"), "Pixel Garden was saved");
  assert.ok(await until(() => s.page.evaluate(() => document.documentElement.dataset.theme === "dark")), "Pixel Garden follows the Dark picked");
  assert.ok(await until(async () => !(await textOf(s.page.locator("#welcome-theme-detail"))).includes("drawn for")), "no one-half note");
  // The arrows move between the cards.
  await s.page.keyboard.press("ArrowLeft");
  assert.equal(await s.page.evaluate(() => document.activeElement.dataset.themeId), "builtin/blueprint");
  await welcome.getByRole("button", { name: "Next", exact: true }).click();

  // Step 3: the card width, Ultra wide (the default) marked, saved as picked.
  await s.page.locator("#welcome-progress").filter({ hasText: "Step 3 of 4" }).waitFor();
  const widths = s.page.locator("#welcome-widths");
  assert.deepEqual(await widths.locator(".welcome-mode-name").allInnerTexts(), ["Narrow", "Comfortable", "Wide", "Ultra wide"]);
  assert.equal(await widths.getByRole("radio", { name: /^Ultra wide/ }).getAttribute("aria-checked"), "true", "Ultra wide is the default");
  assert.equal(await s.page.evaluate(() => document.documentElement.hasAttribute("data-width")), false, "the default writes no data-width");
  assert.equal(await s.page.evaluate(() => document.activeElement.dataset.width), "ultrawide", "the chosen width has focus");
  await s.page.keyboard.press("ArrowLeft");
  assert.equal(await s.page.evaluate(() => document.activeElement.dataset.width), "wide", "an arrow picks the next width");
  assert.ok(await until(async () => (await saved()).width === "wide"), "Wide was saved");
  assert.equal(await s.page.evaluate(() => document.documentElement.dataset.width), "wide", "the page went Wide");
  await welcome.getByRole("button", { name: "Next", exact: true }).click();

  // Step 4: the summary, the Moving art switch, and Start building.
  await s.page.locator("#welcome-progress").filter({ hasText: "Step 4 of 4" }).waitFor();
  assert.match(await textOf(s.page.locator("#welcome-ready-summary")), /^Pixel Garden, dark, Wide cards\./);
  assert.equal(await welcome.getByRole("button", { name: "Skip and start building" }).isVisible(), false);
  await welcome.getByRole("checkbox", { name: "Let the theme's art move" }).uncheck();
  assert.ok(await until(async () => (await saved()).movingArt === false), "Moving art off was saved");
  // Back goes a step back at a time, with each choice still marked.
  await s.page.locator("#welcome-modal").getByRole("button", { name: "Back", exact: true }).click();
  assert.equal(await widths.getByRole("radio", { name: /^Wide/ }).getAttribute("aria-checked"), "true");
  await s.page.locator("#welcome-modal").getByRole("button", { name: "Back", exact: true }).click();
  assert.equal(await s.page.locator('#welcome-theme-list .theme-card[aria-checked="true"]').getAttribute("data-theme-id"), "builtin/pixel-garden");
  await welcome.getByRole("button", { name: "Next", exact: true }).click();
  await welcome.getByRole("button", { name: "Next", exact: true }).click();
  await welcome.getByRole("button", { name: "Start building" }).click();
  await welcome.waitFor({ state: "hidden" });
  assert.ok(await until(async () => (await saved()).welcomeSeen === true), "the Welcome being seen was saved");
  assert.equal((await saved()).themeId, "builtin/pixel-garden", "the theme picked stays");
});

test("the Welcome offers no setup to a person who already picked a theme, and Skip keeps Default", async (t) => {
  const browser = await suite.browser();
  savedLooks(t, { themeId: "builtin/arcade" });
  const picked = await openSession(browser, { t, workflow: "dashboard", payload: { agent: { status: "waiting" } }, project: tempProject() });
  await toTheDashboard(picked);
  await picked.page.locator("#welcome-modal").waitFor();
  assert.equal(await picked.page.locator("#welcome-modal").getByRole("button", { name: "Choose my look" }).isVisible(), false, "no setup for a chosen theme");
  assert.equal(await focusedId(picked), "welcome-done");
  await picked.page.locator("#welcome-modal").getByRole("button", { name: "Start building", exact: true }).click();
  await picked.page.locator("#welcome-modal").waitFor({ state: "hidden" });
  // Its saves land before the next session's looks are cleared: closing the
  // Welcome also marks this version seen for What's New, a second, later save
  // that would bring welcomeSeen back after the file is removed.
  assert.ok(await until(() => picked.page.evaluate(async () => {
    const looks = (await (await fetch("/looks")).json()).looks || {};
    return looks.welcomeSeen === true && typeof looks.whatsNewSeen === "string";
  })));

  savedLooks(t, null);
  const fresh = await openSession(browser, { t, workflow: "dashboard", payload: { agent: { status: "waiting" } }, project: tempProject() });
  await toTheDashboard(fresh);
  await fresh.page.locator("#welcome-modal").waitFor();
  await fresh.page.locator("#welcome-modal").getByRole("button", { name: "Skip and start building" }).click();
  await fresh.page.locator("#welcome-modal").waitFor({ state: "hidden" });
  const looksNow = async () => (await fresh.page.evaluate(async () => (await (await fetch("/looks")).json()).looks)) || {};
  assert.ok(await until(async () => (await looksNow()).welcomeSeen === true), "skipping saves the Welcome as seen");
  const { themeId } = await looksNow();
  assert.equal(themeId === undefined || themeId === "builtin/default", true, "Default stays");
});

test("the setup's last step offers the highlight colors under a theme that uses yours, hides them under one with its own, and saves sounds", async (t) => {
  savedLooks(t, null);
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: { agent: { status: "waiting" } }, project: tempProject() });
  await toTheDashboard(s);
  const welcome = s.page.locator("#welcome-modal");
  await welcome.waitFor();
  const saved = () => s.page.evaluate(async () => ((await (await fetch("/looks")).json()).looks || {}));
  await welcome.getByRole("button", { name: "Choose my look" }).click();
  await welcome.getByRole("button", { name: "Next", exact: true }).click();

  // The cards sit under Built-in alone (no theme of the person's own yet),
  // as in User Preferences, Appearance, and Surprise me picks another.
  await s.page.locator("#welcome-theme-list .theme-card").first().waitFor();
  assert.deepEqual(await s.page.locator("#welcome-theme-list .theme-group-label").allInnerTexts(), ["Built-in"]);
  await welcome.getByRole("button", { name: "Surprise me" }).click();
  assert.ok(await until(async () => (await saved()).themeId && (await saved()).themeId !== "builtin/default"), "Surprise me picked and saved another theme");

  // Campfire uses your highlight: the colors show, and a click saves one.
  await s.page.locator('#welcome-theme-list .theme-card[data-theme-id="builtin/campfire"]').click();
  assert.ok(await until(async () => (await saved()).themeId === "builtin/campfire"));
  await welcome.getByRole("button", { name: "Next", exact: true }).click();
  await welcome.getByRole("button", { name: "Next", exact: true }).click();
  const row = s.page.locator("#welcome-accent-row");
  await row.waitFor();
  await row.getByRole("button", { name: "Teal", exact: true }).click();
  assert.equal(await row.getByRole("button", { name: "Teal", exact: true }).getAttribute("aria-pressed"), "true");
  assert.ok(await until(async () => (await saved()).accent === "teal"), "the highlight was saved");
  const sound = welcome.getByRole("checkbox", { name: /^Play sounds/ });
  assert.equal(await sound.isChecked(), true, "sounds start on, as in Preferences");
  await sound.uncheck();
  assert.ok(await until(async () => (await saved()).sound === false), "sounds off was saved");
  const skipIntro = welcome.getByRole("checkbox", { name: "Skip the wake-up intro from now on" });
  assert.equal(await skipIntro.isChecked(), false, "the intro stays on unless skipped");
  await skipIntro.check();
  assert.ok(await until(async () => (await saved()).skipIntro === true), "skipping the intro was saved");

  // Pixel Garden brings its own highlight: the row goes away.
  await welcome.getByRole("button", { name: "Back", exact: true }).click();
  await welcome.getByRole("button", { name: "Back", exact: true }).click();
  await s.page.locator('#welcome-theme-list .theme-card[data-theme-id="builtin/pixel-garden"]').click();
  assert.ok(await until(async () => (await saved()).themeId === "builtin/pixel-garden"));
  // Its own gold highlight (light or dark half) is on the page once the server has answered.
  assert.ok(await until(() => s.page.evaluate(() => ["#7a4f00", "#f2c94c"].includes(getComputedStyle(document.documentElement).getPropertyValue("--accent").trim()))), "the server has answered for Pixel Garden");
  await welcome.getByRole("button", { name: "Next", exact: true }).click();
  await welcome.getByRole("button", { name: "Next", exact: true }).click();
  await row.waitFor({ state: "hidden" });
});

test("the setup's last step turns automatic suggestions on for a new person, and leaves anyone who has seen the Welcome as they were", async (t) => {
  const browser = await suite.browser();
  const walk = async (looks) => {
    savedLooks(t, looks);
    const s = await openSession(browser, { t, workflow: "dashboard", payload: { agent: { status: "waiting" } }, project: tempProject() });
    await toTheDashboard(s);
    const welcome = s.page.locator("#welcome-modal");
    if (looks) {
      await openHelp(s);
      await tabButton(s, HELP_TABS[0].id).click();
      await s.page.getByRole("button", { name: "Show the welcome again" }).click();
    }
    await welcome.waitFor();
    await welcome.getByRole("button", { name: "Choose my look" }).click();
    for (let i = 0; i < 3; i++) await welcome.getByRole("button", { name: "Next", exact: true }).click();
    const saved = () => s.page.evaluate(async () => ((await (await fetch("/looks")).json()).looks || {}));
    return { welcome, saved, box: welcome.getByRole("checkbox", { name: "Ask for suggestions automatically" }) };
  };

  const fresh = await walk(null);
  assert.equal(await fresh.box.isChecked(), true, "a new person starts with it checked");
  const lefts = await fresh.welcome.locator(".welcome-ready-toggle input").evaluateAll((boxes) => boxes.map((b) => Math.round(b.getBoundingClientRect().left)));
  assert.equal(new Set(lefts).size, 1, `the boxes do not share a left edge: ${lefts}`);
  assert.ok(await until(async () => (await fresh.saved()).autoSuggest === true), "the checked box was saved");
  assert.equal(await fresh.welcome.getByRole("checkbox", { name: "Skip the wake-up intro from now on" }).isChecked(), false);
  await fresh.box.uncheck();
  assert.ok(await until(async () => (await fresh.saved()).autoSuggest === false), "unticking was saved");
  await fresh.welcome.getByRole("button", { name: "Back", exact: true }).click();
  await fresh.welcome.getByRole("button", { name: "Next", exact: true }).click();
  assert.equal(await fresh.box.isChecked(), false, "coming back to the step turned it on again");

  const seen = await walk({ welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  assert.equal(await seen.box.isChecked(), false, "someone who has seen the Welcome keeps it off");
  assert.notEqual((await seen.saved()).autoSuggest, true);

  const kept = await walk({ welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION, autoSuggest: true });
  assert.equal(await kept.box.isChecked(), true, "someone who has seen the Welcome keeps it on");
  assert.equal((await kept.saved()).autoSuggest, true);
});

test("What's New shows once after an update, saves the version on close, and stays away after a reload", async (t) => {
  savedLooks(t, { welcomeSeen: true, whatsNewSeen: "0.0.1" });
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: { agent: { status: "waiting" } }, project: tempProject() });
  await toTheDashboard(s);
  const dlg = s.page.locator("#whats-new-modal");
  await dlg.waitFor();
  const notes = WHATS_NEW.filter((e) => e.version !== "0.0.1");
  const expectTitle = notes.length === 1 ? notes[0].title : "Since you last looked";
  assert.equal(await textOf(s.page.locator("#whats-new-title")), expectTitle);
  assert.equal(await dlg.locator(".whats-new-item").count(), notes.reduce((n, e) => n + e.items.length, 0), "every item of every release since");
  assert.equal(await dlg.getByRole("link", { name: "All release notes" }).getAttribute("href"), "https://github.com/jparkerweb/plan2code/releases/");
  assert.equal(await focusedId(s), "whats-new-done");
  await dlg.getByRole("button", { name: "Got it" }).click();
  await dlg.waitFor({ state: "hidden" });
  assert.ok(
    await until(() => s.page.evaluate(async (v) => ((await (await fetch("/looks")).json()).looks || {}).whatsNewSeen === v, CONSOLE_VERSION)),
    "the version was saved as seen"
  );

  await s.page.reload({ waitUntil: "domcontentloaded" });
  await drawn(s.page);
  await toTheDashboard(s);
  await s.page.waitForTimeout(800);
  assert.equal(await dlg.isVisible(), false, "What's New came back after it was seen");

  // Help's first topic brings the latest note back.
  await openHelp(s);
  await tabButton(s, HELP_TABS[0].id).click();
  await s.page.getByRole("button", { name: "See what's new" }).click();
  await dlg.waitFor();
  assert.equal(await helpModal(s).isVisible(), false, "Help stepped aside");
  const latest = latestNotes(CONSOLE_VERSION);
  assert.equal(await textOf(s.page.locator("#whats-new-title")), latest.length === 1 ? latest[0].title : "Since you last looked");
  assert.equal(await dlg.locator(".whats-new-item").count(), latest.reduce((n, e) => n + e.items.length, 0), "the whole release line");
  await s.page.keyboard.press("Escape");
  await dlg.waitFor({ state: "hidden" });
});

test("What's New's Pick a theme opens the setup on Light or dark", async (t) => {
  // Seen the release just before the note that carries the button, so the
  // dialog lists that note whichever release is the latest.
  const withSetup = WHATS_NEW.find((e) => e.items.some((i) => i.action === "setup"));
  const [major, minor] = withSetup.version.split(".").map(Number);
  savedLooks(t, { welcomeSeen: true, whatsNewSeen: `${major}.${minor - 1}.0` });
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: { agent: { status: "waiting" } }, project: tempProject() });
  await toTheDashboard(s);
  const dlg = s.page.locator("#whats-new-modal");
  await dlg.waitFor();
  await dlg.getByRole("button", { name: "Pick a theme" }).click();
  await dlg.waitFor({ state: "hidden" });
  const welcome = s.page.locator("#welcome-modal");
  await welcome.waitFor();
  await s.page.locator("#welcome-progress").filter({ hasText: "Step 1 of 4" }).waitFor();
  assert.ok(
    await until(() => s.page.evaluate(async (v) => ((await (await fetch("/looks")).json()).looks || {}).whatsNewSeen === v, CONSOLE_VERSION)),
    "closing What's New saved the version"
  );
  await s.page.keyboard.press("Escape");
  await welcome.waitFor({ state: "hidden" });
});

test("Appearance's Run the guided setup closes User Preferences and opens the setup on Light or dark", async (t) => {
  savedLooks(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: { agent: { status: "waiting" } }, project: tempProject() });
  await toTheDashboard(s);
  await s.page.click("#btn-looks");
  const prefs = s.page.locator("#looks-modal[open]");
  await prefs.waitFor();
  await prefs.getByRole("button", { name: "Run the guided setup" }).click();
  await prefs.waitFor({ state: "detached" });
  const welcome = s.page.locator("#welcome-modal");
  await welcome.waitFor();
  await s.page.locator("#welcome-progress").filter({ hasText: "Step 1 of 4" }).waitFor();
  assert.equal(await welcome.getAttribute("aria-labelledby"), "welcome-mode-title");
  await s.page.keyboard.press("Escape");
  await welcome.waitFor({ state: "hidden" });
});

test("What's New never follows a first Welcome, and never shows off the dashboard", async (t) => {
  const browser = await suite.browser();
  savedLooks(t, null);
  const fresh = await openSession(browser, { t, workflow: "dashboard", payload: { agent: { status: "waiting" } }, project: tempProject() });
  await toTheDashboard(fresh);
  await fresh.page.locator("#welcome-modal").waitFor();
  await fresh.page.locator("#welcome-modal").getByRole("button", { name: "Skip and start building" }).click();
  await fresh.page.locator("#welcome-modal").waitFor({ state: "hidden" });
  assert.ok(
    await until(() => fresh.page.evaluate(async (v) => ((await (await fetch("/looks")).json()).looks || {}).whatsNewSeen === v, CONSOLE_VERSION)),
    "the first Welcome marks this version seen"
  );
  await fresh.page.reload({ waitUntil: "domcontentloaded" });
  await drawn(fresh.page);
  await toTheDashboard(fresh);
  await fresh.page.waitForTimeout(800);
  assert.equal(await fresh.page.locator("#whats-new-modal").isVisible(), false, "What's New followed a first Welcome");

  savedLooks(t, { welcomeSeen: true, whatsNewSeen: "0.0.1" });
  const plan = await openSession(browser, { t, workflow: "plan", payload: PLAN_QUESTION });
  await plan.page.waitForTimeout(800);
  assert.equal(await plan.page.locator("#whats-new-modal").isVisible(), false, "What's New showed on a workflow page");
});

test("the Welcome stays away when the person has seen it, and off the dashboard", async (t) => {
  const browser = await suite.browser();
  savedLooks(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  const seen = await openSession(browser, { t, workflow: "dashboard", payload: { agent: { status: "waiting" } }, project: tempProject() });
  await toTheDashboard(seen);
  await seen.page.waitForTimeout(800);
  assert.equal(await seen.page.locator("#welcome-modal").isVisible(), false, "a seen Welcome showed again");

  // Unseen, but a workflow page is not a first dashboard.
  savedLooks(t, null);
  const plan = await openSession(browser, { t, workflow: "plan", payload: PLAN_QUESTION });
  await plan.page.waitForTimeout(800);
  assert.equal(await plan.page.locator("#welcome-modal").isVisible(), false, "the Welcome showed on a workflow page");
});

test("Help's dashboard topic lists every card once, grouped and in the dashboard's order, by its Help line or blurb", async (t) => {
  savedLooks(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: { agent: { status: "waiting" } }, project: tempProject() });
  await toTheDashboard(s);
  await openHelp(s);
  await tabButton(s, "dashboard").click();
  const panel = s.page.locator("#help-panel-dashboard");
  await panel.waitFor();

  // Read back as drawn: each group's heading, then its list's title and line.
  const drawnGroups = await panel.locator(".help-cards").evaluate((box) => {
    const out = [];
    for (const node of box.children) {
      if (node.tagName === "P") out.push({ title: node.textContent, cards: [] });
      else
        out.at(-1).cards.push(
          ...[...node.children].map((li) => ({
            title: li.firstElementChild.textContent,
            line: li.textContent.slice(li.firstElementChild.textContent.length),
          }))
        );
    }
    return out;
  });
  const expected = CATALOG_GROUPS.map((g) => ({
    title: g.title,
    cards: SKILL_CATALOG.filter((e) => e.group === g.id).map((e) => ({ title: e.title + ".", line: " " + (e.help || e.blurb) })),
  }));
  assert.deepEqual(drawnGroups, expected);

  // Each card's title and line appear exactly once in the whole topic.
  const text = await panel.evaluate((n) => n.textContent);
  const titles = await panel.locator(".help-cards li > strong").allTextContents();
  for (const e of SKILL_CATALOG) {
    assert.equal(titles.filter((x) => x === e.title + ".").length, 1, `${e.title} is listed once`);
    assert.equal(text.split(e.help || e.blurb).length - 1, 1, `${e.title}'s line appears once`);
  }
  // Built once: a second open adds no second list.
  await s.page.keyboard.press("Escape");
  await helpModal(s).waitFor({ state: "hidden" });
  await openHelp(s);
  assert.equal(await panel.locator(".help-cards li").count(), SKILL_CATALOG.length);
});

// A newer release on record, so a console that boots now has an update to
// announce (the check reads this file for an hour instead of asking the
// network). The file is put back as the suite had it.
function aNewerReleaseExists(t) {
  const file = path.join(HOME, "update-check.json");
  const before = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, JSON.stringify({ checkedAt: Date.now(), latest: "99.0.0" }));
  t.after(() => fs.writeFileSync(file, before));
}

test("the update banner opens a modal with the exact update commands, and its dismissal is remembered for the session", async (t) => {
  savedLooks(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  aNewerReleaseExists(t);
  const s = await openSession(await suite.browser(), { t, workflow: "dashboard", payload: { agent: { status: "waiting" } }, project: tempProject() });
  await toTheDashboard(s);
  const main = s.page.locator("#main");
  await main.getByRole("button", { name: /Update available · v99\.0\.0/ }).click();

  const modal = s.page.locator("#update-modal");
  await modal.waitFor();
  assert.match(await textOf(s.page.locator("#update-versions")), /^Version v99\.0\.0 is out/);
  const releases = s.page.locator("#update-versions a");
  assert.equal(await releases.getAttribute("href"), RELEASES_URL);
  assert.equal(await releases.getAttribute("rel"), "noopener noreferrer");
  assert.equal(await textOf(s.page.locator("#update-command code")), "plan2code update");
  // Step 1 is one sentence and the command; the rest waits in a closed disclosure.
  const more = s.page.locator("#update-more");
  assert.equal(await more.evaluate((node) => node.open), false, "the extra help starts closed");
  assert.equal(await textOf(more.locator("summary")), "Command not found, or nothing happened?");
  await more.locator("summary").click();
  assert.equal(
    await textOf(s.page.locator("#update-fallback code")),
    "npx --allow-git=all git+https://github.com/jparkerweb/plan2code.git#release"
  );
  assert.match(await textOf(more), /git ls-remote https:\/\/github\.com\/jparkerweb\/plan2code\.git/);
  await s.page.locator("#update-done").click();
  await modal.waitFor({ state: "hidden" });

  // The ×: gone now, remembered under this session's key, and still gone after a reload.
  await main.getByRole("button", { name: "Dismiss until next time" }).click();
  await main.getByRole("button", { name: /Update available/ }).waitFor({ state: "hidden" });
  assert.equal(await s.page.evaluate((k) => sessionStorage.getItem(k), "p2c-update-dismissed:" + s.sid), "99.0.0");
  await s.page.reload({ waitUntil: "domcontentloaded" });
  await drawn(s.page);
  await toTheDashboard(s);
  assert.equal(await main.getByRole("button", { name: /Update available/ }).count(), 0, "the banner came back after a reload");
});

// Under the app Help's update line names both notices, says the command runs
// outside the app with a reopen after, and keeps Update skills for a mismatch.
test("under the app, Help's update line says to run the command outside the app and keeps Update skills for a mismatch", async (t) => {
  savedLooks(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "dashboard",
    payload: { agent: { status: "waiting" } },
    project: tempProject(),
    env: { PLAN2CODE_IN_APP: "1" },
  });
  await toTheDashboard(s);
  await openHelp(s);
  await tabButton(s, "dashboard").click();
  const text = s.page.locator("#help-update-text");
  await text.getByText("Update skills", { exact: false }).waitFor();
  assert.equal(await text.locator("code").textContent(), "plan2code update");
  await text.getByText("outside the app", { exact: false }).waitFor();
  assert.equal(await text.getByText("/plan2code", { exact: false }).count(), 0, "no restart through /plan2code under the app");
});

// Under the app, when the console server itself is gone, the live "About"
// line must not send the reader hunting for a link in a terminal: the app's
// own bar already notices and offers to reconnect it.
test("under the app, Help's live line about a gone console names the app's bar, not a terminal link", async (t) => {
  savedLooks(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "plan",
    payload: { items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name." }], agent: { status: "waiting" } },
    env: { PLAN2CODE_IN_APP: "1" },
    clock: true,
  });
  await stopServer(s);
  for (let i = 0; i < 20 && !(await s.page.locator("#planny.is-gone").count()); i++) {
    await s.page.clock.fastForward(GONE_AFTER_MS);
    await new Promise((r) => setTimeout(r, 250));
  }
  await openHelp(s);
  // Help opens on "stuck" while gone (helpTabFor); the live line itself lives
  // on "about", built the same regardless of which tab is first shown.
  await tabButton(s, "about").click();
  const live = s.page.locator("#about-live");
  await live.getByText("The app's own bar notices and offers to reconnect it", { exact: false }).waitFor();
  assert.equal(await live.getByText("link from the terminal", { exact: false }).count(), 0, "no terminal-link wording under the app");
});

// Help's own "Running the next command" explainer (the Finishing topic) said
// "paste into the terminal... in a new conversation": wrong under the app,
// where it's the one terminal panel, not a separate conversation.
test("under the app, Help's Finishing topic says to paste into the terminal panel, not a new conversation", async (t) => {
  savedLooks(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "plan",
    payload: { items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name." }], agent: { status: "waiting" } },
    project: tempProject(),
    env: { PLAN2CODE_IN_APP: "1" },
  });
  await openHelp(s);
  await tabButton(s, "finishing").click();
  const text = s.page.locator("#help-finishing-command-text");
  await text.getByText("terminal panel below", { exact: false }).waitFor();
  assert.equal(await text.getByText("new conversation", { exact: false }).count(), 0, "no classic-mode wording under the app");
});

// The same topic's "Back to the dashboard" and "Continue here" explainers
// also described classic-only behavior the screens themselves no longer show
// under the app: a command to copy, and a new conversation to start fresh in.
test("under the app, Help's dashboard and Continue here explainers point at the app's own controls", async (t) => {
  savedLooks(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "plan",
    payload: { items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name." }], agent: { status: "waiting" } },
    project: tempProject(),
    env: { PLAN2CODE_IN_APP: "1" },
  });
  await openHelp(s);
  await tabButton(s, "finishing").click();
  const dash = s.page.locator("#help-finishing-dashboard-text");
  await dash.getByText("the app's own bar notices and offers to reconnect it", { exact: false }).waitFor();
  assert.equal(await dash.locator("code").count(), 0, "no /plan2code command under the app");
  const cont = s.page.locator("#help-finishing-continue-text");
  await cont.getByText("press New Session at the top of the window", { exact: false }).waitFor();
  assert.equal(await cont.getByText("new conversation", { exact: false }).count(), 0, "no classic-mode wording under the app");
});

// The Welcome dialog's own onboarding tip gave the same classic-only advice.
test("under the app, the Welcome dialog's terminal tip names the terminal panel and teaches Send", async (t) => {
  savedLooks(t, null);
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "dashboard",
    payload: { agent: { status: "waiting" } },
    project: tempProject(),
    env: { PLAN2CODE_IN_APP: "1" },
  });
  await toTheDashboard(s);
  const welcome = s.page.locator("#welcome-modal");
  await welcome.waitFor();
  const text = s.page.locator("#welcome-terminal-text");
  await text.getByText("asking permission in the terminal panel", { exact: false }).waitFor();
  assert.match(await textOf(welcome), /Nothing leaves this page until you press Send to Plan2Code/, "the Welcome teaches Send");
});

// The Troubleshooting tab's own "getting a new link" recovery flow is
// classic-only (it ends in a command that prints a fresh browser link);
// under the app, Reconnect the console in the bar already does this.
test("under the app, Help's Troubleshooting topic names Reconnect the console, not a new link to print", async (t) => {
  savedLooks(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "plan",
    payload: { items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name." }], agent: { status: "waiting" } },
    project: tempProject(),
    env: { PLAN2CODE_IN_APP: "1" },
  });
  await openHelp(s);
  await tabButton(s, "stuck").click();
  const ref = s.page.locator("#help-stuck-not-connected-ref");
  await ref.getByText("the app's own bar notices and offers to reconnect it", { exact: false }).waitFor();
  await s.page.locator("#help-stuck-reconnect-title").getByText("Reconnecting").waitFor();
  const text = s.page.locator("#help-stuck-reconnect-text");
  await text.getByText("Reconnect the console", { exact: false }).waitFor();
  assert.equal(await text.getByText("in the terminal", { exact: false }).count(), 0, "no classic-mode wording under the app");
  assert.equal(await s.page.locator("#help-stuck-reconnect-command").isVisible(), false, "no command to copy under the app");
  // The "What you might see" symptom table has its own, separate "Not
  // connected" row making the same classic-only claim.
  const tableRow = s.page.locator("#help-stuck-table-reconnect-text");
  await tableRow.getByText("Reconnect the console", { exact: false }).waitFor();
  assert.equal(await tableRow.getByText("new link", { exact: false }).count(), 0, "no classic-mode wording under the app");
});

// The Ask tab's "carry away" prompt is meant to start a genuinely fresh task:
// under the app that means New Session first, then the terminal panel, not
// "a new conversation" that does not exist there.
test("under the app, Help's Ask topic says to press New Session and paste into the terminal panel, not a new conversation", async (t) => {
  savedLooks(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "plan",
    payload: { items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name." }], agent: { status: "waiting" } },
    project: tempProject(),
    env: { PLAN2CODE_IN_APP: "1" },
  });
  await openHelp(s);
  await tabButton(s, "ask").click();
  const text = s.page.locator("#help-ask-prompt-text");
  await text.getByText("Press New Session for a clean context, then paste it into the terminal panel", { exact: false }).waitFor();
  assert.equal(await text.getByText("new conversation", { exact: false }).count(), 0, "no classic-mode wording under the app");
});

// "Stopping early" also pointed to a terminal command "in a new conversation":
// matches ending.js's own renderStopping, which already says the terminal panel.
test("under the app, Help's Stopping early topic says to paste into the terminal panel, not a new conversation", async (t) => {
  savedLooks(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "plan",
    payload: { items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name." }], agent: { status: "waiting" } },
    project: tempProject(),
    env: { PLAN2CODE_IN_APP: "1" },
  });
  await openHelp(s);
  await tabButton(s, "finishing").click();
  const text = s.page.locator("#help-finishing-stop-text");
  await text.getByText("to paste into the terminal panel", { exact: false }).waitFor();
  assert.equal(await text.getByText("new conversation", { exact: false }).count(), 0, "no classic-mode wording under the app");
});

// A new session opens a page of its own, so no topic may promise that it reads old answers.
for (const env of [undefined, { PLAN2CODE_IN_APP: "1" }]) {
  test(`${env ? "under the app" : "in a browser"}, Help says a new session does not read answers sent to the old one`, async (t) => {
    savedLooks(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
    const s = await openSession(await suite.browser(), {
      t,
      workflow: "plan",
      payload: { items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name." }], agent: { status: "waiting" } },
      project: tempProject(),
      env,
    });
    await openHelp(s);
    for (const [tab, text] of [["about", "#help-about-stops"], ["stuck", "#help-stuck-answering"]]) {
      await tabButton(s, tab).click();
      const words = (await s.page.locator(text).innerText()).replace(/\s+/g, " ");
      assert.match(words, /A new session .*does not read (them|it)\b/, tab);
      assert.equal(/Once the agent has closed/.test(words), Boolean(env), `${tab}: only the app can see its agent close`);
    }
    assert.doesNotMatch(await helpModal(s).evaluate((n) => n.textContent), /starting Plan2Code again\s+picks/);
  });
}

// The Planny-poses catalog's own "Done" entry also said "close the tab":
// there is no tab under the app, only the one window.
test("under the app, Planny's Done pose says to close the window, not the tab", async (t) => {
  savedLooks(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "plan",
    payload: { items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name." }], agent: { status: "waiting" } },
    project: tempProject(),
    env: { PLAN2CODE_IN_APP: "1" },
  });
  await openHelp(s);
  await tabButton(s, "planny").click();
  const text = s.page.locator("#help-planny-done-text");
  await text.getByText("close the window", { exact: false }).waitFor();
  assert.equal(await text.getByText("close the tab", { exact: false }).count(), 0, "no classic-mode wording under the app");
});

// Help's own description of the handoff Copy button named "a new conversation",
// the console's own wording for what New Session does under the app.
test("under the app, Help's dashboard topic calls the handoff copy button Copy for another session", async (t) => {
  savedLooks(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "dashboard",
    payload: { agent: { status: "waiting" } },
    project: tempProject(),
    env: { PLAN2CODE_IN_APP: "1" },
  });
  await toTheDashboard(s);
  await openHelp(s);
  await tabButton(s, "dashboard").click();
  const text = s.page.locator("#help-handoff-copy-text");
  await text.getByText("Copy for another session", { exact: false }).waitFor();
  assert.equal(await text.getByText("Copy for a new conversation", { exact: false }).count(), 0, "no classic-mode wording under the app");
});

// Every Help topic, as the reader sees it in each mode: the visible text of
// each panel in turn. A browser tab's wording never shows under the app, and
// the app's never shows in a browser, wherever in Help it sits.
async function visibleHelpText(s) {
  await openHelp(s);
  const texts = {};
  for (const t of HELP_TABS) {
    await tabButton(s, t.id).click();
    texts[t.id] = await s.page.locator("#help-panel-" + t.id).innerText();
  }
  return texts;
}

const BROWSER_ONLY = [/browser tab/i, /this tab\b/i, /close the tab/i, /closed tab/i, /in your browser/i, /your terminal/i, /in a new conversation/i, /new link/i, /same link/i, /address bar/i, /terminal you started/i];
const APP_ONLY = [/terminal panel/i, /app's window/i, /app's own bar/i, /New Session/];

for (const inApp of [true, false]) {
  test(`every Help topic reads right ${inApp ? "under the app" : "in a browser"}`, async (t) => {
    savedLooks(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
    const s = await openSession(await suite.browser(), {
      t,
      workflow: "plan",
      payload: { items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name." }], agent: { status: "waiting" } },
      project: tempProject(),
      ...(inApp ? { env: { PLAN2CODE_IN_APP: "1" } } : {}),
    });
    const texts = await visibleHelpText(s);
    const hits = [];
    for (const [tab, rawText] of Object.entries(texts)) {
      // "Reset this tab" is a button's name, not a mode's wording.
      const text = rawText.replace(/Reset this tab/g, "Reset");
      for (const re of inApp ? BROWSER_ONLY : APP_ONLY) {
        const hit = text.match(re);
        if (hit) hits.push(`${tab}: ...${text.slice(Math.max(0, hit.index - 50), hit.index + 50).replace(/\s+/g, " ")}...`);
      }
    }
    assert.deepEqual(hits, [], "wording from the other mode");
    // And each mode's own wording is really there, so the sweep is reading the panels.
    const all = Object.values(texts).join(" ");
    assert.match(all, inApp ? /terminal panel/ : /your terminal/);
  });
}

test("? opens Help from the page, but not from a text box or behind a dialog", async (t) => {
  savedLooks(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  const box = itemCard(s.page, "q1").locator(".md-host, input[type=text], textarea").first();
  await box.waitFor();
  // From a text box the ? is a typed character, and Help stays shut.
  await fillBox(box, "why");
  await s.page.evaluate(() => document.querySelector("#main .md-host").field.focus());
  await s.page.keyboard.type("?");
  assert.equal(await helpModal(s).isVisible(), false, "typing ? in a box does not open Help");
  // Where in the text depends on the caret, which a redraw puts back at the start.
  assert.match(await boxValue(box), /^(why\?|\?why)$/, "the ? was typed");
  // Behind a dialog it does nothing either.
  await s.page.click("#btn-looks");
  await s.page.locator("#looks-modal[open]").waitFor();
  await s.page.keyboard.press("?");
  assert.equal(await helpModal(s).isVisible(), false, "no Help behind another dialog");
  await s.page.keyboard.press("Escape");
  await s.page.locator("#looks-modal[open]").waitFor({ state: "detached" });
  // From the page itself it opens Help on the same topic the ? button would.
  await s.page.locator("#title").click();
  await s.page.keyboard.press("?");
  await helpModal(s).waitFor();
  const viaKey = await selectedTab(s).getAttribute("id");
  await s.page.keyboard.press("Escape");
  await helpModal(s).waitFor({ state: "hidden" });
  await s.page.click("#btn-about");
  await helpModal(s).waitFor();
  assert.equal(viaKey, await selectedTab(s).getAttribute("id"), "the key opens the topic the button opens");
});

test("Help's topics sit under four group headings that the arrow keys skip, and the filter hides what does not match", async (t) => {
  savedLooks(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openHelp(s);
  const heads = s.page.locator("#help-tabs .help-tab-group");
  assert.deepEqual(await heads.allTextContents(), ["Start here", "Working in a session", "Tools", "Reference"]);
  assert.equal(await s.page.locator("#help-tabs .help-tab-group[tabindex]").count(), 0, "a heading is no tab stop");
  assert.equal(await s.page.locator("#help-tabs [role=tab]").count(), HELP_TABS.length, "only topics are tabs");
  // The arrow keys walk topics, never the headings: from "stuck" the next is "around".
  await tabButton(s, "stuck").click();
  await s.page.keyboard.press("ArrowDown");
  assert.equal(await focusedId(s), "help-tab-around");

  // The filter: by label, and by words inside a panel; a heading with nothing left goes too.
  const filter = s.page.locator("#help-filter");
  await filter.fill("git board");
  const visible = async () => s.page.locator("#help-tabs [role=tab]:not([hidden])").evaluateAll((n) => n.map((b) => b.id.replace("help-tab-", "")));
  assert.ok((await visible()).includes("git"), "the git board topic stays");
  assert.ok(!(await visible()).includes("planny"), "an unrelated topic goes");
  // Arrow keys now walk only what is shown.
  const first = (await visible())[0];
  await tabButton(s, first).click();
  await s.page.keyboard.press("ArrowDown");
  assert.ok((await visible()).includes((await focusedId(s)).replace("help-tab-", "")), "focus stays on a shown topic");
  await filter.fill("zzzz-nothing");
  assert.equal(await s.page.locator("#help-filter-empty").isVisible(), true, "says nothing matches");
  assert.equal(await s.page.locator("#help-tabs .help-tab-group:not([hidden])").count(), 0, "a heading with no topic left goes too");
  await filter.fill("");
  assert.equal((await visible()).length, HELP_TABS.length, "cleared, every topic is back");
  assert.equal(await s.page.locator("#help-tabs .help-tab-group:not([hidden])").count(), 4);
});

test("with a filter typed the topic list stays reachable by keyboard, and a closed Help forgets the filter", async (t) => {
  savedLooks(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openHelp(s);
  const filter = s.page.locator("#help-filter");
  // The selected topic (the first) is filtered away: some shown topic must still be a tab stop.
  await filter.fill("git board");
  assert.equal(await s.page.locator("#help-tabs [role=tab][tabindex='0']:not([hidden])").count(), 1, "one shown tab stop");
  await filter.press("ArrowDown");
  const focused = await focusedId(s);
  assert.match(focused, /^help-tab-/, "the down arrow steps into the topics");
  assert.equal(await s.page.locator("#" + focused).isHidden(), false, "a shown one");
  // Close with the filter still typed: the next open starts clean, on a shown topic.
  await s.page.keyboard.press("Escape");
  await helpModal(s).waitFor({ state: "hidden" });
  await openHelp(s);
  assert.equal(await filter.inputValue(), "", "the filter is cleared");
  assert.equal(await s.page.locator("#help-tabs [role=tab]:not([hidden])").count(), HELP_TABS.length, "every topic is back");
  assert.equal(await focusedId(s), "help-tab-" + HELP_TABS[0].id, "focus lands on the topic Help opened on");
});

test("the loop topic explains pushing and checks with both Loop examples, and the Review Loop still never pushes", async (t) => {
  savedLooks(t, { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION });
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openHelp(s);
  // textContent, so the check reads a panel whether or not its tab is showing.
  const text = async (id) => (await s.page.locator(`#help-panels [data-tab="${id}"]`).textContent()).replace(/\s+/g, " ");
  const loop = await text("loop");
  assert.match(loop, /Pushing and checks/);
  assert.match(loop, /It pushes only with Push and wait for checks on\./);
  assert.match(loop, /for 5 minutes/);
  // Each bullet's own code: the first example is also the start of the second.
  const codes = await s.page.locator('#help-panels [data-tab="loop"] code').allTextContents();
  for (const line of ["- Loop: push and check", "- Loop: push and check, start app.yml, jobs: app"]) assert.ok(codes.includes(line), line);
  assert.match(loop, /indented by two spaces/);
  assert.match(await text("review-loop"), /It never pushes\./);
});
