// Render test for a Visual Overview page: the generic-ok fixture drawn by the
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
import { ROOT, SKILLS, runScript, tmp } from "./skill-script-helpers.mjs";
import { launchBrowser } from "./browser.mjs";

const { TOKENS } = await import(pathToFileURL(path.join(SKILLS, "plan2code-1-plan", "scripts", "overview-page.mjs")).href);
const FIXTURE = path.join(ROOT, "scripts", "fixtures", "overview", "generic-ok");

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

for (const font of [100, 125]) test(`at 640 px wide and a ${font}% font the flow scrolls sideways and no card's text overflows its card or shows a cut line`, async (t) => {
  const { page } = await open(t, { width: 640, height: 900 });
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
