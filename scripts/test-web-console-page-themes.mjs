// Page tests for the Theme section and the way back to Default: a broken theme
// is never applied, Use Default, the key and the console's `theme default`
// each land on Default under a theme that reads badly, and a card click applies
// with Undo. Run with:
// node --test scripts/test-web-console-page-themes.mjs
//
// Each test drives the real console in a real Chrome or Edge through
// scripts/page-test-helpers.mjs: one browser for the file, a fresh console
// session per test. Yours lives in PLAN2CODE_THEMES_DIR (THEMES_DIR), written
// here by each test.

import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { pageSuite, openSession, drawn, styleOf, stylesOf, waitInPage } from "./page-test-helpers.mjs";
import { HOME, THEMES_DIR, cli } from "./web-console-test-helpers.mjs";

const suite = pageSuite(test);

const PLAN_QUESTION = {
  items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name for the export." }],
  agent: { status: "waiting" },
};

const LOOKS_FILE = path.join(HOME, "looks.json");

const half = (page, panel, ink, line) => ({ colors: { page, panel, ink, line, ok: "#2f6b45", warn: "#9c3327", working: "#7a5a0a" } });

// A good theme of Yours, two halves.
const FOREST = {
  format: 1,
  name: "Forest",
  light: half("#e3eedc", "#f7fbf4", "#13261a", "#bfd3b5"),
  dark: { colors: { page: "#0f1d14", panel: "#16281c", ink: "#e4efe2", line: "#2c4434", ok: "#7fc79a", warn: "#f08a7c", working: "#e3b85c" } },
};
// Body text the color of its page: unreadable, so broken.
const NEON = { format: 1, name: "Neon Night", light: half("#336633", "#336633", "#336633", "#447744") };
// Readable by the checker (body text over 3:1) but faint ink close to its page:
// warnings in every pair, the theme a person needs the way back from.
const FAINT = {
  format: 1,
  name: "Faint Ink",
  light: half("#ffffff", "#ffffff", "#8a8a8a", "#dddddd"),
  dark: { colors: { page: "#000000", panel: "#000000", ink: "#6b6b6b", line: "#222222", ok: "#7fc79a", warn: "#f08a7c", working: "#e3b85c" } },
};

// Yours holds exactly these, and no looks are saved; both are cleared after.
function stageThemes(t, files) {
  fs.rmSync(THEMES_DIR, { recursive: true, force: true });
  fs.rmSync(LOOKS_FILE, { force: true });
  fs.mkdirSync(THEMES_DIR, { recursive: true });
  for (const [name, theme] of Object.entries(files)) fs.writeFileSync(path.join(THEMES_DIR, name), JSON.stringify(theme));
  t.after(() => {
    fs.rmSync(THEMES_DIR, { recursive: true, force: true });
    fs.rmSync(LOOKS_FILE, { force: true });
  });
}

const savedThemeId = () => {
  try {
    return JSON.parse(fs.readFileSync(LOOKS_FILE, "utf8")).looks.themeId;
  } catch {
    return undefined;
  }
};

// Light mode, so each theme's light half is the one on screen.
async function lightPage(s) {
  await s.page.emulateMedia({ colorScheme: "light" });
}

const pageBg = (s) => styleOf(s.page.locator("body"), "background-color");
const card = (s, id) => s.page.locator(`.theme-card[data-theme-id="${id}"]`);

async function openAppearance(s) {
  await s.page.click("#btn-looks");
  await s.page.locator("#looks-modal[open]").waitFor();
  await card(s, "builtin/default").waitFor();
}

// The page background once it has settled on `want` (the theme link swaps
// once the server answered).
async function bgBecomes(s, want) {
  await s.page.waitForFunction((w) => getComputedStyle(document.body).backgroundColor === w, want);
  return pageBg(s);
}

test("a broken theme is never applied", async (t) => {
  stageThemes(t, { "forest.json": FOREST, "neon-night.json": NEON });
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await lightPage(s);
  const before = await pageBg(s);
  await openAppearance(s);

  // Built-in first, then Yours A to Z.
  const builtins = await s.page.locator("#theme-list-builtin .theme-card .theme-card-name").allInnerTexts();
  assert.deepEqual(builtins, [
    "Default", "Outrun", "Evergreen", "Fjord",
    "Harbor Day", "Moonlit Apothecary", "South Beach", "Sunset Limited",
    "Blueprint", "Pixel Garden", "Graphite", "Mirage",
    "Skyline", "Elvenwood", "Honeybee", "Canopy", "Paper", "Solstice", "Arcade", "Tidepool",
    "Groove", "Meadow", "Campfire", "Boba", "Slate", "Toadstool", "Winter Wonderland", "Maplewood",
    "Bamboo Grove", "Book Nook", "Sweater Weather", "Rubber Duck", "Lo-Fi", "Up and Away", "Lanterns", "Rosewood",
    "Warcamp", "Dragon Hoard", "Orbit", "Deep Forge", "Wizard Tower", "Alchemist", "Tavern", "Crypt",
    "Old Map", "Macaron", "Sakura", "Nightshade", "Deep Sea", "Aurora", "Faerie Ring", "Ink Wave",
  ]);
  const yours = await s.page.locator("#theme-list-yours .theme-card .theme-card-name").allInnerTexts();
  assert.deepEqual(yours, ["Forest", "Neon Night"]);
  const broken = card(s, "yours/neon-night.json");
  assert.match(await broken.innerText(), /Broken/);

  await broken.click();
  assert.equal(await broken.getAttribute("aria-checked"), "true", "the broken card is selected");
  await s.page.locator("#theme-detail").filter({ hasText: "Neon Night is broken: Light: body text is unreadable" }).waitFor();
  assert.match(await s.page.locator("#theme-detail").innerText(), /The page keeps your last good look/);
  assert.equal(await pageBg(s), before, "the page background did not change");
  assert.equal(savedThemeId(), undefined, "nothing was saved");
  assert.equal(await s.page.locator("#theme-note").isHidden(), true, "no switched note");

  // Saved straight into looks.json, a reload still shows Default.
  fs.writeFileSync(LOOKS_FILE, JSON.stringify({ at: new Date().toISOString(), looks: { themeId: "yours/neon-night.json" } }));
  await s.page.reload({ waitUntil: "domcontentloaded" });
  await drawn(s.page);
  assert.equal(await pageBg(s), before, "the page still shows Default after a reload");
  const link = await s.page.locator("#theme-css").getAttribute("href");
  const css = await (await s.context.request.get(new URL(link, s.page.url()).href)).text();
  assert.equal(css, "", "the theme stylesheet is Default's, empty");
});

test("a quick second pick wins even when the first sheet loads last", async (t) => {
  stageThemes(t, {});
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openAppearance(s);
  // Hold every theme sheet, so the test decides which one finishes first.
  const held = [];
  await s.page.route(/\/theme\.css/, (route) => held.push(route));
  const release = (route) => route.continue().catch(() => {});

  await card(s, "builtin/campfire").click();
  await s.page.waitForFunction(() => document.querySelectorAll('link[href^="theme.css"]').length === 2);
  for (let i = 0; held.length < 1 && i < 250; i += 1) await s.page.waitForTimeout(20);
  await card(s, "builtin/arcade").click();
  for (let i = 0; held.length < 2 && i < 250; i += 1) await s.page.waitForTimeout(20);
  assert.equal(held.length, 2, "both sheets were asked for");
  const wanted = new URL(held[1].request().url());

  // Campfire's sheet arrives first; it must not take over from Arcade's.
  await release(held[0]);
  await s.page.waitForTimeout(150);
  await release(held[1]);
  await s.page.waitForFunction((href) => document.getElementById("theme-css")?.getAttribute("href") === href, "theme.css" + wanted.search);
  assert.equal(await s.page.locator('link[href^="theme.css"]').count(), 1, "one theme link is left");
  assert.equal(savedThemeId(), "builtin/arcade");
  await s.page.unroute(/\/theme\.css/);
});

test("Use Default and the key work under an unreadable theme", async (t) => {
  stageThemes(t, { "faint-ink.json": FAINT });
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await lightPage(s);
  const defaultBg = await pageBg(s);
  await openAppearance(s);

  await card(s, "yours/faint-ink.json").click();
  await s.page.waitForFunction(() => getComputedStyle(document.body).color === "rgb(138, 138, 138)");
  assert.equal(savedThemeId(), "yours/faint-ink.json");
  // Its warnings show under the selected card.
  assert.match(await s.page.locator("#theme-detail .theme-warnings").innerText(), /body text on the page reads at 3\.4:1/);

  // The way back keeps its own colors whatever the theme.
  const fixed = { color: "rgb(17, 17, 17)", "background-color": "rgb(255, 255, 255)", "border-top-color": "rgb(17, 17, 17)", "border-top-width": "2px" };
  assert.deepEqual(await stylesOf(s.page.locator("#theme-use-default"), Object.keys(fixed)), fixed, "Use Default is drawn in fixed colors");

  // The button.
  await s.page.click("#theme-use-default");
  await s.page.waitForFunction(() => getComputedStyle(document.body).color !== "rgb(138, 138, 138)");
  assert.equal(await pageBg(s), defaultBg);
  const note = s.page.locator("#theme-note");
  await note.filter({ hasText: "Switched to Default." }).waitFor();
  assert.deepEqual(await stylesOf(note, Object.keys(fixed)), fixed, "the note is drawn in fixed colors");
  await waitInPage(s.page, async () => (await (await fetch("/looks")).json()).looks.themeId === "builtin/default");
  assert.equal(await card(s, "yours/faint-ink.json").locator(".theme-card-broken").count(), 0, "the theme is never marked broken");

  // Undo brings the theme back.
  await note.getByRole("button", { name: "Undo" }).click();
  await s.page.waitForFunction(() => getComputedStyle(document.body).color === "rgb(138, 138, 138)");
  await waitInPage(s.page, async () => (await (await fetch("/looks")).json()).looks.themeId === "yours/faint-ink.json");

  // The key, from anywhere on the page.
  await s.page.click("#looks-done");
  await s.page.keyboard.press("ControlOrMeta+Shift+D");
  await s.page.waitForFunction(() => getComputedStyle(document.body).color !== "rgb(138, 138, 138)");
  assert.equal(await pageBg(s), defaultBg, "the key lands on Default");
  const toast = s.page.locator("#theme-toast");
  await toast.filter({ hasText: "Switched to Default." }).waitFor();
  assert.deepEqual(await stylesOf(toast, Object.keys(fixed)), fixed, "the page note is drawn in fixed colors");
  await waitInPage(s.page, async () => (await (await fetch("/looks")).json()).looks.themeId === "builtin/default");

  // The key on another Preferences tab: the note shows over the page, Undo reachable.
  await toast.getByRole("button", { name: "Undo" }).click();
  await s.page.waitForFunction(() => getComputedStyle(document.body).color === "rgb(138, 138, 138)");
  await s.page.click("#btn-looks");
  await s.page.locator("#looks-modal[open]").waitFor();
  await s.page.click("#prefs-tab-sounds");
  await s.page.keyboard.press("ControlOrMeta+Shift+D");
  await s.page.waitForFunction(() => getComputedStyle(document.body).color !== "rgb(138, 138, 138)");
  await toast.filter({ hasText: "Switched to Default." }).waitFor();
  await toast.getByRole("button", { name: "Undo" }).click();
  await s.page.waitForFunction(() => getComputedStyle(document.body).color === "rgb(138, 138, 138)");
  await s.page.click("#looks-done");
  await s.page.keyboard.press("ControlOrMeta+Shift+D");
  await s.page.waitForFunction(() => getComputedStyle(document.body).color !== "rgb(138, 138, 138)");
  await toast.filter({ hasText: "Switched to Default." }).waitFor();
  // Pressed again on Default, it says so and offers nothing to undo.
  await s.page.keyboard.press("ControlOrMeta+Shift+D");
  await toast.filter({ hasText: "Already on Default." }).waitFor();
  assert.equal(await toast.getByRole("button", { name: "Undo" }).count(), 0);

  // The console command, from outside the page: it switches live.
  await s.page.click("#btn-looks");
  await card(s, "yours/faint-ink.json").click();
  await s.page.click("#looks-done");
  await s.page.waitForFunction(() => getComputedStyle(document.body).color === "rgb(138, 138, 138)");
  await waitInPage(s.page, async () => (await (await fetch("/looks")).json()).looks.themeId === "yours/faint-ink.json");
  const ran = cli(["theme", "default", "--session", s.sid], { cwd: s.project });
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(ran.json, { ok: true, sessions: 1 });
  await s.page.waitForFunction(() => getComputedStyle(document.body).color !== "rgb(138, 138, 138)");
  assert.equal(await pageBg(s), defaultBg, "the command lands on Default");
  await toast.filter({ hasText: "Switched to Default." }).waitFor();
  assert.equal(savedThemeId(), "builtin/default");
});

test("a card click applies with Undo", async (t) => {
  stageThemes(t, { "forest.json": FOREST });
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await lightPage(s);
  const defaultBg = await pageBg(s);
  await openAppearance(s);
  assert.equal(await card(s, "builtin/default").getAttribute("aria-checked"), "true", "Default starts selected");

  await card(s, "yours/forest.json").click();
  assert.equal(await bgBecomes(s, "rgb(227, 238, 220)"), "rgb(227, 238, 220)", "the page wears Forest's light page color");
  await waitInPage(s.page, async () => (await (await fetch("/looks")).json()).looks.themeId === "yours/forest.json");
  assert.equal(savedThemeId(), "yours/forest.json");
  assert.equal(await card(s, "yours/forest.json").getAttribute("aria-checked"), "true");
  const note = s.page.locator("#theme-note");
  await note.filter({ hasText: "Switched to Forest." }).waitFor();

  await note.getByRole("button", { name: "Undo" }).click();
  assert.equal(await bgBecomes(s, defaultBg), defaultBg, "Default is back on the page");
  await waitInPage(s.page, async () => (await (await fetch("/looks")).json()).looks.themeId === "builtin/default");
  assert.equal(savedThemeId(), "builtin/default");
  assert.equal(await card(s, "builtin/default").getAttribute("aria-checked"), "true");

  // From the keyboard: arrows move between the cards, Enter applies, and focus
  // stays on the card through the redraw the server's answer brings. Ink
  // Wave is the last built-in, so the next card is the first of Yours.
  await card(s, "builtin/default").focus();
  await s.page.keyboard.press("ArrowRight");
  assert.equal(await s.page.evaluate(() => document.activeElement.dataset.themeId), "builtin/outrun");
  await card(s, "builtin/ink-wave").focus();
  await s.page.keyboard.press("ArrowRight");
  assert.equal(await s.page.evaluate(() => document.activeElement.dataset.themeId), "yours/forest.json");
  await s.page.keyboard.press("Enter");
  await bgBecomes(s, "rgb(227, 238, 220)");
  await waitInPage(s.page, async () => (await (await fetch("/looks")).json()).looks.themeId === "yours/forest.json");
  await s.page.waitForFunction(() => document.activeElement && document.activeElement.dataset.themeId === "yours/forest.json");
  await s.page.keyboard.press("ArrowLeft");
  assert.equal(await s.page.evaluate(() => document.activeElement.dataset.themeId), "builtin/ink-wave", "the arrows still work after the redraw");
});

test("the random roll's note offers Undo, which saves the highlight from before even when the roll kept it", async (t) => {
  stageThemes(t, { "forest.json": FOREST });
  // Forest names no highlight, so a roll onto it keeps violet; Default names
  // ocean, which the server would apply to an Undo that sent only themeId.
  fs.writeFileSync(LOOKS_FILE, JSON.stringify({ looks: { themeId: "yours/forest.json", accent: "violet" } }));
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  // The page as the server draws it right after a roll onto Forest.
  const roll = { name: "Forest", from: { themeId: "builtin/default", accent: "violet" } };
  await s.page.route(
    (url) => url.pathname.endsWith("/") && !url.search,
    async (route) => {
      const res = await route.fetch();
      const html = (await res.text()).replace('<script type="application/json" id="boot">{', () => `<script type="application/json" id="boot">{"randomRoll":${JSON.stringify(roll)},`);
      await route.fulfill({ response: res, body: html });
    }
  );
  await s.page.reload({ waitUntil: "domcontentloaded" });
  const note = s.page.locator("#theme-toast");
  await note.filter({ hasText: "Opened in Forest, picked at random." }).waitFor();
  const saved = s.page.waitForRequest((req) => req.method() === "POST" && new URL(req.url()).pathname.endsWith("/looks"));
  await note.getByRole("button", { name: "Undo" }).click();
  assert.deepEqual((await saved).postDataJSON().set, { themeId: "builtin/default", accent: "violet" }, "the Undo sends the highlight even though it did not change");
  await waitInPage(s.page, async () => (await (await fetch("looks")).json()).looks.themeId === "builtin/default");
  assert.equal(JSON.parse(fs.readFileSync(LOOKS_FILE, "utf8")).looks.accent, "violet", "the highlight from before the roll is kept, not Default's own");
});

test("a Themes skill draft goes up live, and Use Default takes it down", async (t) => {
  stageThemes(t, {});
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await lightPage(s);
  const defaultBg = await pageBg(s);
  fs.writeFileSync(path.join(s.session, "draft-1.json"), JSON.stringify({ ...FOREST, name: "Forest draft" }));
  const up = cli(["theme", "--session", s.sid, "--draft", "draft-1.json"]);
  assert.equal(up.status, 0, up.stderr);
  assert.equal(await bgBecomes(s, "rgb(227, 238, 220)"), "rgb(227, 238, 220)", "the draft is on the page with no click");
  assert.equal(savedThemeId(), undefined, "a draft saves nothing");

  // Default is already the saved theme, so Use Default has to end the draft itself.
  await openAppearance(s);
  await s.page.click("#theme-use-default");
  assert.equal(await bgBecomes(s, defaultBg), defaultBg, "Default is back on the page");
  assert.equal(savedThemeId(), "builtin/default");
});

test("the picker's Export starts Themes in the session, asking first while a skill runs", async (t) => {
  stageThemes(t, {});
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await openAppearance(s);
  for (const id of ["theme-make", "theme-import"]) assert.equal(await s.page.locator(`#${id}`).isVisible(), true, `${id} shows`);
  const detail = s.page.locator("#theme-detail");
  await detail.getByRole("button", { name: "Export" }).click();
  const ask = detail.locator(".theme-launch-ask");
  await ask.filter({ hasText: /Themes starts in this session and stops .+\. Go ahead\?/ }).waitFor();
  await ask.getByRole("button", { name: "Not now" }).click();
  await ask.waitFor({ state: "detached" });

  await detail.getByRole("button", { name: "Export" }).click();
  await ask.getByRole("button", { name: "Go ahead" }).click();
  const sent = s.wait(10);
  assert.equal(sent.code, 0);
  const launch = (sent.actions || []).find((a) => a.i === "__launch");
  assert.ok(launch, JSON.stringify(sent));
  assert.equal(launch.skill, "plan2code-themes");
  assert.equal(launch.workflow, "themes");
  assert.equal(launch.task, "export");
  assert.equal(launch.theme, "builtin/default");
  assert.match(sent.reply, /\/plan2code-themes/);
  assert.equal(await s.page.locator("#looks-modal[open]").count(), 0, "Preferences closes for the hop");
});

test("the Themes picture card shows the Attach file row only when marked attach", async (t) => {
  stageThemes(t, {});
  const s = await openSession(await suite.browser(), {
    t,
    workflow: "themes",
    payload: { items: [{ id: "pic", kind: "text", title: "Your picture", body: "Add the picture with Attach file.", attach: true }], agent: { status: "waiting" } },
  });
  await drawn(s.page);
  const row = s.page.locator('[data-item="pic"] .attach-row.is-under');
  await row.first().waitFor({ timeout: 5000 });
  assert.equal(await row.count(), 1, "the marked box has the Attach file row under it");
  // The same card without the mark: Themes is no idea-box workflow, so no row.
  s.post({ items: [{ id: "pic", _delete: true }, { id: "pic2", kind: "text", title: "Your picture", body: "Describe it." }] });
  await s.page.locator('[data-item="pic2"] .field').first().waitFor({ timeout: 5000 });
  assert.equal(await s.page.locator('[data-item="pic2"] .attach-row.is-under').count(), 0, "an unmarked box on Themes has none");
});

test("a theme card is a large mini-page of its theme", async (t) => {
  stageThemes(t, {
    "forest.json": FOREST,
    "night-only.json": { format: 1, name: "Night Only", dark: FOREST.dark },
    "day-only.json": { format: 1, name: "Day Only", light: FOREST.light },
  });
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  await lightPage(s);
  await openAppearance(s);
  const part = (id, name) => card(s, id).locator(`.theme-mini-${name}`);
  const image = (id, name) => styleOf(part(id, name), "background-image");

  assert.ok((await card(s, "builtin/default").boundingBox()).width >= 170, "the cards are large");
  assert.match(await image("builtin/campfire", "art"), /^url\("data:image\/svg\+xml/, "the page art");
  assert.match(await image("builtin/arcade", "corner"), /^url\("data:image\/svg\+xml/, "the corner figure");
  assert.equal(await image("builtin/default", "art"), "none", "a theme with no art draws none");
  assert.match(await styleOf(part("builtin/campfire", "title"), "font-family"), /^"?Fraunces/, "the heading font");
  assert.match(await styleOf(part("builtin/campfire", "text"), "font-family"), /^"?Nunito/, "the body font");
  assert.equal(await card(s, "builtin/campfire").locator(".theme-mini-dot").count(), 3);
  assert.equal(await styleOf(part("builtin/campfire", "dot").first(), "background-color"), "rgb(61, 110, 47)", "the done color");
  assert.equal(await card(s, "yours/day-only.json").locator(".theme-tag").innerText(), "Light only");
  assert.equal(await card(s, "builtin/campfire").locator(".theme-tag").count(), 0);
  assert.equal(await card(s, "builtin/pixel-garden").locator(".theme-tag").count(), 0, "Pixel Garden has both halves");
  assert.match(await card(s, "yours/day-only.json").getAttribute("aria-label"), /, light only/, "the tag is read out too");
  assert.match(await image("yours/forest.json", "art"), /none/, "a theme of Yours without art");
  assert.match(await styleOf(card(s, "builtin/pixel-garden").locator(".theme-card-face"), "background-image"), /gradient/, "the page gradient");
  assert.equal(await styleOf(part("builtin/campfire", "art"), "transform"), "matrix(0.25, 0, 0, 0.25, 0, 0)", "art shrunk with the page");
  assert.equal(await card(s, "yours/night-only.json").locator(".theme-tag").innerText(), "Dark only");
});

test("a card's text stays inside its card at the narrowest card, in every theme's fonts", async (t) => {
  stageThemes(t, {});
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: PLAN_QUESTION });
  for (const mode of ["light", "dark"]) {
    await s.page.emulateMedia({ colorScheme: mode });
    await openAppearance(s);
    // 180px is the least the grid gives a card. Set from script, as the page's
    // CSP refuses style attributes.
    await s.page.evaluate(() => {
      for (const list of document.querySelectorAll(".theme-list")) list.style.setProperty("grid-template-columns", "repeat(auto-fill, 180px)");
    });
    await s.page.evaluate(() => document.fonts.ready);
    await s.page.waitForFunction(() => [...document.fonts].every((f) => f.status !== "loading"));
    assert.ok(await s.page.evaluate(() => document.fonts.check('12px "Martian Mono"')), "the wide monospace heading font is loaded");
    const spills = await s.page.evaluate(() => {
      const inside = (a, b) => a.left >= b.left - 0.5 && a.right <= b.right + 0.5 && a.top >= b.top - 0.5 && a.bottom <= b.bottom + 0.5;
      const out = [];
      for (const c of document.querySelectorAll("#theme-list-builtin .theme-card")) {
        const face = c.querySelector(".theme-card-face").getBoundingClientRect();
        const question = c.querySelector(".theme-mini-question");
        const box = question.getBoundingClientRect();
        if (c.offsetWidth !== 180) out.push(`${c.dataset.themeId}: card is ${c.offsetWidth}px`);
        if (!inside(box, face)) out.push(`${c.dataset.themeId}: question`);
        for (const name of ["title", "text", "button", "ghost"]) {
          const r = c.querySelector(`.theme-mini-${name}`).getBoundingClientRect();
          if (!inside(r, box)) out.push(`${c.dataset.themeId}: ${name}`);
        }
      }
      return out;
    });
    assert.deepEqual(spills, [], `${mode}: every card's text inside its card`);
    await s.page.keyboard.press("Escape");
    await s.page.waitForFunction(() => !document.getElementById("looks-modal").open);
  }
});
