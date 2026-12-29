// Render test for a Visual overview page: the generic-ok fixture drawn by the
// built overview.mjs and opened from file:// in a real Chrome or Edge,
// through scripts/browser.mjs. Proves the page makes no request, follows the
// system light or dark setting, flips with its switch, prints light, names
// every diagram, and keeps every card's text inside its card on a narrow
// screen. Run with: node scripts/node-test.mjs scripts/test-overview-page.mjs

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, SKILLS, runScript, tmp, copyFixture } from "./skill-script-helpers.mjs";
import { launchBrowser } from "./browser.mjs";

const SCRIPTS = path.join(SKILLS, "plan2code-1-plan", "scripts");
const { TOKENS } = await import(pathToFileURL(path.join(SCRIPTS, "overview-page.mjs")).href);
const { projectKey } = await import(pathToFileURL(path.join(SCRIPTS, "ui-prototype-drafts.mjs")).href);
const FIXTURES = path.join(ROOT, "scripts", "fixtures", "overview");
const FIXTURE = path.join(FIXTURES, "generic-ok");

const madeDirs = [];
let browser = null;
let pageUrl = null;

before(async () => {
  const root = tmp("ov-page");
  madeDirs.push(root);
  fs.cpSync(path.join(FIXTURE, "project"), root, { recursive: true });
  fs.mkdirSync(path.join(root, "specs", "demo"), { recursive: true });
  const home = tmp("ov-page-home");
  madeDirs.push(home);
  const r = runScript("plan2code-1-plan", "overview.mjs", ["draw", "--picture", "plan", "--data", path.join(FIXTURE, "data.json"), "--spec", "specs/demo"], {
    cwd: root,
    env: { PLAN2CODE_OVERVIEWS_DIR: home },
  });
  assert.equal(r.code, 0, `draw: ${r.stdout} ${r.stderr}`);
  pageUrl = pathToFileURL(r.json.path).href;
  browser = await launchBrowser();
});

after(async () => {
  if (browser) await browser.close();
  for (const dir of madeDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const rgb = (hex) => {
  const [r, g, b] = hex.replace("#", "").match(/../g).map((h) => parseInt(h, 16));
  return `rgb(${r}, ${g}, ${b})`;
};

/** A fresh context and page on the drawn overview; returns { page, requests, errors }. */
async function open(t, { width = 1280, height = 900 } = {}) {
  const context = await browser.newContext({ viewport: { width, height } });
  t.after(() => context.close());
  const page = await context.newPage();
  const requests = [];
  const errors = [];
  page.on("request", (q) => requests.push(q.url()));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(pageUrl);
  await page.waitForSelector(".ov-stamp");
  return { page, requests, errors };
}

const background = (page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor);

test("the page makes no request but itself and logs no error", async (t) => {
  const { page, requests, errors } = await open(t);
  await page.waitForLoadState("load");
  assert.deepEqual(requests, [pageUrl]);
  assert.deepEqual(errors, []);
  assert.equal(await page.locator("script, link").count(), 0);
});

test("the page follows the system light or dark setting, and the switch flips each", async (t) => {
  const { page } = await open(t);
  await page.emulateMedia({ colorScheme: "light" });
  assert.equal(await background(page), rgb(TOKENS.light["--bg"]));
  await page.locator('label[for="ov-flip"]').click();
  assert.equal(await page.locator("#ov-flip").isChecked(), true);
  assert.equal(await background(page), rgb(TOKENS.dark["--bg"]));
  await page.locator('label[for="ov-flip"]').click();
  assert.equal(await background(page), rgb(TOKENS.light["--bg"]));

  await page.emulateMedia({ colorScheme: "dark" });
  assert.equal(await background(page), rgb(TOKENS.dark["--bg"]));
  await page.locator('label[for="ov-flip"]').click();
  assert.equal(await background(page), rgb(TOKENS.light["--bg"]));
});

test("the page prints light, even on a dark system with the switch untouched", async (t) => {
  const { page } = await open(t);
  await page.emulateMedia({ media: "print", colorScheme: "dark" });
  assert.equal(await background(page), rgb(TOKENS.light["--bg"]));
  assert.equal(await page.locator(".ov-flip-label").evaluate((el) => getComputedStyle(el).display), "none");
});

test("every svg carries a title", async (t) => {
  const { page } = await open(t);
  const svgs = await page.evaluate(() => [...document.querySelectorAll("svg")].map((s) => !!s.querySelector(":scope > title") && s.querySelector(":scope > title").textContent.trim() !== ""));
  assert.ok(svgs.length >= 4, `only ${svgs.length} svgs`);
  assert.ok(svgs.every(Boolean), JSON.stringify(svgs));
});

const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:";

/** Draw one of the overview fixtures the way its case.json says; returns the written page's path. */
function drawFixture(name) {
  const c = JSON.parse(fs.readFileSync(path.join(FIXTURES, name, "case.json"), "utf8"));
  const fixture = copyFixture("overview", name, (into) => fs.cpSync(path.join(FIXTURES, name), into, { recursive: true }));
  const root = path.join(fixture, "project");
  fs.mkdirSync(root, { recursive: true });
  if (c.spec) {
    fs.mkdirSync(path.join(root, c.spec), { recursive: true });
    if (fs.existsSync(path.join(fixture, "spec"))) fs.cpSync(path.join(fixture, "spec"), path.join(root, c.spec), { recursive: true });
  }
  const home = tmp(`ov-page-${name}`);
  madeDirs.push(home);
  const seed = path.join(fixture, "overviews");
  if (fs.existsSync(seed)) {
    fs.cpSync(seed, home, { recursive: true });
    if (fs.existsSync(path.join(home, "PROJECT_KEY"))) fs.renameSync(path.join(home, "PROJECT_KEY"), path.join(home, projectKey(root)));
  }
  const machine = path.join(home, projectKey(root));
  const args = c.args.map((a) => a.replaceAll("{fixture}", fixture).replaceAll("{root}", root).replaceAll("{machine}", machine));
  const r = runScript("plan2code-1-plan", "overview.mjs", args, { cwd: root, env: { PLAN2CODE_OVERVIEWS_DIR: home, PLAN2CODE_NOW: "2026-12-06 10:00" } });
  assert.equal(r.code, 0, `${name}: ${r.stdout} ${r.stderr}`);
  return r.json.path;
}

async function openAt(t, file, { width = 1280, height = 720, reducedMotion } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, ...(reducedMotion ? { reducedMotion } : {}) });
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(pathToFileURL(file).href);
  await page.waitForSelector(".ov-stamp");
  return page;
}

const FRAMES = [
  { fixture: "plan-draft-ok", picture: "plan", tabs: ["Overview", "How it works", "Requirements and risks", "Phases"], ring: "Confidence" },
  { fixture: "map-ok", picture: "map", tabs: ["Overview", "Decided"], ring: "Decisions made" },
  { fixture: "xray-explain-ok", picture: "xray-explain", tabs: ["Answer", "How it works"], ring: null },
  { fixture: "xray-spots-ok", picture: "xray-spots", tabs: ["Overview", "Rough spots"], ring: null },
  { fixture: "diagnose-proven-ok", picture: "diagnose", tabs: ["Symptom", "Cause", "Fix"], ring: null },
];

for (const f of FRAMES) {
  test(`${f.picture}: the page has its own tab strip in order, no Glossary tab, its ring only where the picture has one, no script and the same CSP`, async (t) => {
    const file = drawFixture(f.fixture);
    const html = fs.readFileSync(file, "utf8");
    assert.ok(html.includes(`<meta http-equiv="Content-Security-Policy" content="${CSP}">`));
    assert.ok(!html.includes("<script"));
    const page = await openAt(t, file);
    const labels = await page.locator(".ov-tabs label").allTextContents();
    assert.deepEqual(labels, f.tabs);
    assert.equal(await page.locator("#ov-panel-glossary").count(), 0);
    assert.equal(await page.locator(".ov-tabpanel").count(), f.tabs.length);
    assert.equal(await page.locator(".ov-ring").count(), f.ring ? 1 : 0);
    if (f.ring) assert.equal(await page.locator(".ov-ring-text span").textContent(), f.ring);
  });
}

test("the plan ring shows the Confidence gauge's score and the map ring decisions made of all questions", async (t) => {
  const plan = await openAt(t, drawFixture("plan-draft-ok"));
  const gauge = await plan.locator('.ov-gauge:has(b:text-is("Confidence")) .ov-gauge-top span').textContent();
  const score = gauge.split(" of ")[0];
  assert.equal(await plan.locator(".ov-ring-text b").textContent(), `${score}%`);
  assert.match(await plan.locator(".ov-ring svg title").textContent(), new RegExp(`Confidence: ${score}%`));
  const map = await openAt(t, drawFixture("map-ok"));
  assert.equal(await map.locator(".ov-ring-text b").textContent(), "17 of 17");
});

test("at 1280 x 720 the pinned title row and tabs stay in view on a long scroll and take at most 160 px; a tab label shows only its panel", async (t) => {
  const page = await openAt(t, drawFixture("plan-draft-ok"));
  await page.addStyleTag({ content: ".ov-tabpanel{min-height:3000px}" });
  await page.mouse.wheel(0, 1500);
  await page.waitForFunction(() => window.scrollY > 1000);
  const pin = await page.locator(".ov-pin").boundingBox();
  assert.ok(Math.abs(pin.y) <= 1, `pin top ${pin.y}`);
  assert.ok(pin.height <= 160, `pin height ${pin.height}`);
  const visible = () => page.evaluate(() => [...document.querySelectorAll(".ov-tabpanel")].filter((p) => getComputedStyle(p).display !== "none").map((p) => p.id));
  assert.deepEqual(await visible(), ["ov-panel-overview"]);
  await page.locator('label[for="ov-tab-phases"]').click();
  assert.deepEqual(await visible(), ["ov-panel-phases"]);
});

test("a browser without :has() would show every panel: the hiding rules sit inside @supports selector(:has(*))", () => {
  const html = fs.readFileSync(drawFixture("plan-draft-ok"), "utf8");
  const css = /<style>([\s\S]*?)<\/style>/.exec(html)[1];
  const at = css.indexOf("@supports selector(:has(*))");
  assert.ok(at > -1);
  assert.ok(!css.slice(0, at).includes(".ov-multi .ov-tabpanel"));
  assert.ok(css.slice(at).includes(".ov-multi .ov-tabpanel{display:none}"));
});

test("arrow motion runs with no preference and is off under reduced motion", async (t) => {
  for (const [reducedMotion, expectNone] of [["reduce", true], ["no-preference", false]]) {
    const page = await openAt(t, drawFixture("plan-draft-ok"), { reducedMotion });
    await page.locator('label[for="ov-tab-how"]').click();
    const names = await page.locator(".ov-link").evaluateAll((els) => els.map((el) => getComputedStyle(el).animationName));
    assert.ok(names.length > 0);
    for (const n of names) assert.equal(n === "none", expectNone, `${reducedMotion}: ${n}`);
  }
});

test("the tab strip and ring use theme tokens in light and dark", async (t) => {
  const page = await openAt(t, drawFixture("plan-draft-ok"));
  for (const scheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: scheme });
    const on = await page.locator('label[for="ov-tab-overview"]').evaluate((el) => getComputedStyle(el).color);
    assert.equal(on, rgb(TOKENS[scheme]["--accent"]));
    const arc = await page.locator(".ov-ring-arc").evaluate((el) => getComputedStyle(el).stroke);
    assert.equal(arc, rgb(TOKENS[scheme]["--accent"]));
    assert.equal(await page.locator(".ov-pin").evaluate((el) => getComputedStyle(el).backgroundColor), rgb(TOKENS[scheme]["--bg"]));
  }
});

for (const font of [100, 125]) test(`at 640 px wide and a ${font}% font the flow scrolls sideways and no card's text overflows its card or shows a cut line`, async (t) => {
  const { page } = await open(t, { width: 640, height: 900 });
  const how = page.locator('label[for="ov-tab-how"]');
  if (await how.count()) await how.click();
  if (font !== 100) await page.addStyleTag({ content: `html{font-size:${font}%}` });
  const scroll = await page.locator(".ov-scroll").evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, ox: getComputedStyle(el).overflowX }));
  assert.equal(scroll.ox, "auto");
  assert.ok(scroll.sw > scroll.cw, JSON.stringify(scroll));
  const cards = await page.evaluate(() =>
    [...document.querySelectorAll(".ov-canvas .ov-card")].map((card) => {
      const box = card.getBoundingClientRect();
      const gist = card.querySelector(".ov-gist");
      const g = gist ? gist.getBoundingClientRect() : null;
      const lines = g ? g.height / parseFloat(getComputedStyle(gist).lineHeight) : 0;
      // scrollHeight leaves out a flex card's bottom padding, so measure the last
      // in-flow child against the content box instead.
      const cs = getComputedStyle(card);
      const contentBottom = box.bottom - parseFloat(cs.borderBottomWidth) - parseFloat(cs.paddingBottom);
      const last = [...card.children].filter((k) => getComputedStyle(k).position !== "absolute").at(-1);
      const over = last ? last.getBoundingClientRect().bottom - contentBottom : 0;
      return { src: card.dataset.ovSrc, fits: over <= 0.5, over, gistInside: !g || g.bottom <= contentBottom + 0.5, wholeLines: Math.abs(lines - Math.round(lines)) < 0.05, lines };
    })
  );
  assert.equal(cards.length, 5);
  for (const c of cards) {
    assert.ok(c.fits, `${c.src}: content runs ${c.over.toFixed(1)} px past its card's content box`);
    assert.ok(c.gistInside, `${c.src}: the gist runs past the card`);
    assert.ok(c.wholeLines, `${c.src}: the gist shows a cut line (${c.lines.toFixed(2)} lines)`);
  }
});

test("plan-draft-explain-ok opens on the Overview tab, holds at least three diagrams across its tabs and shows Glossary last", async (t) => {
  const page = await openAt(t, drawFixture("plan-draft-explain-ok"));
  const labels = await page.locator(".ov-tabs label").allTextContents();
  assert.equal(labels[0], "Overview");
  assert.equal(labels.at(-1), "Glossary");
  const visible = () => page.evaluate(() => [...document.querySelectorAll(".ov-tabpanel")].filter((p) => getComputedStyle(p).display !== "none").map((p) => p.id));
  assert.deepEqual(await visible(), ["ov-panel-overview"]);
  assert.ok((await page.locator('[data-ov="diagram"]').count()) >= 3);
  const tabsWithDiagrams = await page.evaluate(() => [...document.querySelectorAll(".ov-tabpanel")].filter((p) => p.querySelector('[data-ov="diagram"]')).length);
  assert.ok(tabsWithDiagrams >= 2, `diagrams sit on ${tabsWithDiagrams} tab(s)`);
  await page.locator('label[for="ov-tab-glossary"]').click();
  assert.deepEqual(await visible(), ["ov-panel-glossary"]);
});

test("the build picture's phase bars are thin like the gauge bars, never sized by their viewBox", async (t) => {
  const page = await openAt(t, drawFixture("build-ok"));
  const heights = await page.locator(".ov-phbar svg").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height));
  assert.equal(heights.length, 3);
  for (const h of heights) assert.ok(h > 8 && h < 16, `phase bar ${h} px tall`);
});
