// Page tests for the Visual overview button (screens/overview.js), its popover,
// the `__overview` send, the Drawing state, opening a finished picture once,
// the notices, the Overviews group on the Prototypes tab (overviews.js,
// screens/docs.js) and the honest Prototypes opener. Run with:
// npm run test:page -- scripts/test-web-console-page-overview.mjs
//
// Each test drives the real console in a real Chrome or Edge through
// scripts/page-test-helpers.mjs. `/overviews`, `/open-overview` and
// `/open-prototype` are stubbed with page.route(), so no browser is started
// and nothing is written outside the session.

import test from "node:test";
import assert from "node:assert/strict";
import { pageSuite, openSession, quiet, textOf } from "./page-test-helpers.mjs";
import { until } from "./web-console-test-helpers.mjs";

const suite = pageSuite(test);

const QUESTION = {
  items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name for the export." }],
  agent: { status: "waiting" },
};

const DRAWN = "2026-12-07T10:00:00.000Z";

const button = (s) => s.page.locator("#btn-overview");
const pop = (s) => s.page.locator("#overview-pop");
const banner = (s) => s.page.locator("#banner");

// The button's label, title and whether it is hidden, read in one go.
const buttonState = (s) =>
  button(s).evaluate((b) => ({
    hidden: b.hidden,
    text: b.textContent.trim(),
    title: b.title,
    busy: b.getAttribute("aria-busy") === "true",
    spin: Boolean(b.querySelector(".spinner")),
  }));

const shown = () => !document.getElementById("btn-overview").hidden;
const gone = () => document.getElementById("btn-overview").hidden;

async function waitFor(s, check, what) {
  await s.page.waitForFunction(check, null, { timeout: 15000 }).catch(() => {
    throw new Error("never saw " + what);
  });
}

// Stubs the list and the open routes. `files` is what /overviews lists; each
// /open-overview body is kept in `opened`, answered by `answer(body)`.
async function stubOverviews(s, { files = [], answer = () => ({ ok: true }) } = {}) {
  const opened = [];
  await s.page.route(/\/overviews\?/, (route) =>
    files.length
      ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ files }) })
      : route.fulfill({ status: 204, body: "" })
  );
  await s.page.route(/\/open-overview$/, (route) => {
    const body = JSON.parse(route.request().postData() || "{}");
    opened.push(body);
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(answer(body, opened.length)) });
  });
  return opened;
}

for (const workflow of ["pathfinder", "plan", "revise-plan"]) {
  test(`${workflow}: the button shows while working, and hides once a finish is up`, async (t) => {
    const s = await openSession(await suite.browser(), { t, workflow, payload: QUESTION });
    await waitFor(s, shown, "the button");
    const st = await buttonState(s);
    assert.equal(st.text, "Visual overview");
    s.post({ settle: true, finish: { headline: "Paused here", body: "Picked up later." } });
    await waitFor(s, gone, "the hidden button");
  });
}

test("xray: hidden until a doc `answer` is posted, then shown", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "xray", payload: QUESTION });
  await s.page.locator("#views .view-tab").first().waitFor();
  await quiet(s.page);
  assert.equal((await buttonState(s)).hidden, true);
  s.post({ docs: [{ id: "answer", title: "How it works", blocks: [{ id: "b1", md: "## The answer\n\nIt works." }] }] });
  await waitFor(s, shown, "the button");
  assert.match((await buttonState(s)).title, /this X-ray answer/);
});

test("diagnose: hidden until the doc `cause` carries `saved`, then shown", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "diagnose", payload: QUESTION });
  s.post({ docs: [{ id: "cause", title: "The cause", blocks: [{ id: "b1", md: "## Cause\n\nA race." }] }] });
  await s.page.locator("#views .view-tab", { hasText: "The cause" }).waitFor();
  await quiet(s.page);
  assert.equal((await buttonState(s)).hidden, true);
  s.post({ docs: [{ id: "cause", saved: "specs/bug/diagnosis.md" }] });
  await waitFor(s, shown, "the button");
  assert.match((await buttonState(s)).title, /the diagnosis/);
});

for (const workflow of ["implement", "implement-review", "finalize", "quick-task", "dashboard"]) {
  test(`${workflow}: the button is hidden`, async (t) => {
    // The dashboard draws no question cards: it opens on its menu alone.
    const s = await openSession(await suite.browser(), { t, workflow, payload: workflow === "dashboard" ? undefined : QUESTION });
    await s.page.locator("#views .view-tab").first().waitFor();
    await quiet(s.page);
    assert.equal((await buttonState(s)).hidden, true);
    assert.equal(await s.page.locator(".overview-slot").isVisible(), false, "the slot takes no room");
  });
}

test("the button sits in the tab strip right before Ask, and stays there as tabs come and go", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: QUESTION });
  await waitFor(s, shown, "the button");
  const order = () =>
    s.page.evaluate(() =>
      [...document.getElementById("views").children].map((n) => (n.classList.contains("overview-slot") ? "OVERVIEW" : n.textContent.trim()))
    );
  let got = await order();
  assert.equal(got[got.length - 1], "Ask");
  assert.equal(got[got.length - 2], "OVERVIEW");
  s.post({ docs: [{ id: "draft", title: "Plan draft", blocks: [{ id: "b1", md: "## Draft\n\nSteps." }] }] });
  await s.page.locator("#views .view-tab", { hasText: "Plan draft" }).waitFor();
  got = await order();
  assert.deepEqual(got.slice(-4), ["Plan draft", "Subagents", "OVERVIEW", "Ask"]);
  // On the line of the tabs: the button's middle sits inside the Ask tab's height.
  const box = await button(s).boundingBox();
  const ask = await s.page.locator("#views .view-tab", { hasText: "Ask" }).boundingBox();
  const mid = box.y + box.height / 2;
  assert.ok(mid > ask.y && mid < ask.y + ask.height, "the button lines up with the tabs");
});

test("a note typed in the open popover keeps focus and text across a tab redraw", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: QUESTION });
  await stubOverviews(s);
  await button(s).click();
  await pop(s).waitFor();
  await s.page.locator("#overview-note").fill("the risky parts");
  await s.page.locator("#overview-note").focus();
  s.post({ docs: [{ id: "draft", title: "Plan draft", blocks: [{ id: "b1", md: "## Draft\n\nSteps." }] }] });
  await s.page.locator("#views .view-tab", { hasText: "Plan draft" }).waitFor();
  await quiet(s.page);
  assert.equal(await pop(s).isVisible(), true, "the popover is still open");
  assert.equal(await s.page.locator("#overview-note").inputValue(), "the risky parts");
  assert.equal(await s.page.evaluate(() => document.activeElement && document.activeElement.id), "overview-note", "the note box kept focus");
  await s.page.keyboard.type(" first");
  assert.equal(await s.page.locator("#overview-note").inputValue(), "the risky parts first");
});

test("the tab strip's arrows show beside tabs and hide when the strip holds none", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: QUESTION });
  await s.page.locator("#views .view-tab").first().waitFor();
  const arrows = () => s.page.evaluate(() => getComputedStyle(document.querySelector(".views-arrow")).visibility);
  assert.equal(await arrows(), "visible");
  // The overview slot stays in the strip, so an "empty" strip still has a child.
  await s.page.evaluate(() => document.querySelectorAll("#views > .view-tab").forEach((b) => b.remove()));
  assert.equal(await arrows(), "hidden");
});

test("at 800px with a wrapped tab strip, the popover opens inside the window wherever the button lands", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: QUESTION });
  await s.page.setViewportSize({ width: 800, height: 800 });
  await stubOverviews(s);
  await waitFor(s, shown, "the button");
  for (let n = 0; n <= 8; n++) {
    if (n) {
      s.post({ docs: [{ id: "d" + n, title: "Draft number " + n, blocks: [{ id: "b1", md: "## Draft\n\nText." }] }] });
      await s.page.locator("#views .view-tab", { hasText: "Draft number " + n }).waitFor();
    }
    await button(s).click();
    await pop(s).waitFor();
    const box = await pop(s).boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 800, `with ${n} extra tabs the popover spans ${box.x} to ${box.x + box.width}`);
    await s.page.keyboard.press("Escape");
    await pop(s).waitFor({ state: "hidden" });
  }
});

for (const width of [1280, 600]) {
  test(`at ${width}px the popover opens fully inside the window`, async (t) => {
    const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: QUESTION });
    await s.page.setViewportSize({ width, height: 800 });
    await stubOverviews(s);
    await waitFor(s, shown, "the button");
    await button(s).click();
    await pop(s).waitFor();
    const box = await pop(s).boundingBox();
    assert.ok(box.x >= 0, `left edge ${box.x} is on screen`);
    assert.ok(box.x + box.width <= width, `right edge ${box.x + box.width} is on screen`);
  });
}

// What a person sees break: a drawing that ends after the session did, with the
// button already hidden, never opening or never saying it failed.
test("a drawing that finishes after the button hid still opens by itself", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "pathfinder", payload: QUESTION });
  const opened = await stubOverviews(s);
  await waitFor(s, shown, "the button");
  s.post({ settle: true, finish: { headline: "Paused here", body: "Picked up later." } });
  await waitFor(s, gone, "the hidden button");
  s.post({ overview: { state: "done", picture: "map", file: "map.html", where: "spec", drawn: DRAWN, gaps: 0 } });
  await until(() => opened.length === 1, 15000);
  assert.equal(opened[0].name, "map.html");
});

test("a drawing that fails after the button hid still warns", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "pathfinder", payload: QUESTION });
  await waitFor(s, shown, "the button");
  s.post({ settle: true, finish: { headline: "Paused here", body: "Picked up later." } });
  await waitFor(s, gone, "the hidden button");
  s.post({ overview: { state: "failed", picture: "map", reason: "No room on disk." } });
  await banner(s).getByText(/could not be drawn: No room on disk/).waitFor();
});

test("setup: the button is hidden on the agent-less page", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "setup" });
  await s.page.locator(".setup-screen").first().waitFor();
  assert.equal((await buttonState(s)).hidden, true);
});

for (const workflow of ["implement", "implement-review", "finalize"]) {
  test(`${workflow}: with a spec the button offers the build picture and its popover says when it is drawn`, async (t) => {
    const s = await openSession(await suite.browser(), { t, workflow, payload: QUESTION, open: ["--spec", "specs/demo"] });
    const opened = await stubOverviews(s, { files: [{ name: "build.html", where: "spec", picture: "build", saved: DRAWN }] });
    await waitFor(s, shown, "the button");
    assert.match((await buttonState(s)).title, /the build so far/);
    await button(s).click();
    await pop(s).waitFor();
    assert.equal(await textOf(s.page.locator("#overview-later")), "Drawn when the agent next hands you the turn.");
    await s.page.locator("#overview-existing").waitFor();
    await s.page.locator("#overview-open").click();
    await waitFor(s, () => /Opened the build picture/.test(document.getElementById("banner").textContent), "the opened notice");
    assert.deepEqual(opened, [{ spec: "specs/demo", where: "spec", name: "build.html" }]);
  });
}

test("document: the button is hidden even with a spec", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "document", payload: QUESTION, open: ["--spec", "specs/demo"] });
  await s.page.locator("#views .view-tab").first().waitFor();
  await quiet(s.page);
  assert.equal((await buttonState(s)).hidden, true);
});

test("a plan popover does not carry the build line", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: QUESTION, open: ["--spec", "specs/demo"] });
  await stubOverviews(s);
  await button(s).click();
  await pop(s).waitFor();
  assert.equal(await s.page.locator("#overview-later").isVisible(), false);
});

test("the popover opens, shows Open with the drawn time for an existing picture, and closes on Escape", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "pathfinder", payload: QUESTION });
  const opened = await stubOverviews(s, { files: [{ name: "map.html", where: "spec", picture: "map", saved: DRAWN }] });
  await button(s).click();
  await pop(s).waitFor();
  assert.equal(await button(s).getAttribute("aria-expanded"), "true");
  await s.page.locator("#overview-existing").waitFor();
  assert.match(await textOf(s.page.locator("#overview-existing-text")), /^A picture drawn .+ already exists$/);
  await s.page.keyboard.press("Escape");
  await pop(s).waitFor({ state: "hidden" });
  assert.equal(await button(s).getAttribute("aria-expanded"), "false");
  // Open from the popover posts the existing file, without `drawn`.
  await button(s).click();
  await s.page.locator("#overview-open").click();
  await waitFor(s, () => /Opened the map picture/.test(document.getElementById("banner").textContent), "the opened notice");
  assert.deepEqual(opened, [{ spec: "", where: "spec", name: "map.html" }]);
});

test("Draw sends __overview with the picture, the note and the plain reply, and reads Drawing at once", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: QUESTION });
  await stubOverviews(s);
  await button(s).click();
  await s.page.locator("#overview-note").fill("the risky parts");
  await s.page.locator("#overview-draw").click();
  await waitFor(s, () => document.getElementById("btn-overview").textContent.trim() === "Drawing…", "Drawing…");
  assert.equal((await buttonState(s)).busy, true);
  assert.equal(await pop(s).isHidden(), true, "the popover closed");
  const got = s.wait(10);
  assert.equal(got.code, 0);
  const action = (got.actions || []).find((a) => a.i === "__overview");
  assert.deepEqual({ type: action.type, picture: action.picture, note: action.note }, { type: "overview", picture: "plan", note: "the risky parts" });
  assert.equal(got.reply, "Draw a visual overview of the plan. Stress: the risky parts.");
  // Opening the popover while drawing: Draw is off and the activity line shows.
  s.post({ overview: { state: "drawing", picture: "plan" }, agent: { status: "working", activity: "Drawing the plan picture" } });
  await waitFor(s, () => document.getElementById("btn-overview").title === "Drawing the plan picture", "the activity title");
  await button(s).click();
  await pop(s).waitFor();
  assert.equal(await s.page.locator("#overview-draw").isDisabled(), true);
  assert.equal(await textOf(s.page.locator("#overview-drawing")), "Drawing now: Drawing the plan picture");
});

test("a drawing patch alone reads Drawing…", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "pathfinder", payload: QUESTION });
  s.post({ overview: { state: "drawing", picture: "map" } });
  await waitFor(s, () => document.getElementById("btn-overview").textContent.trim() === "Drawing…", "Drawing…");
  assert.equal((await buttonState(s)).spin, true, "a ring spins in front of Drawing…");
  // A redraw keeps the same ring, so its turn never restarts: tag it, change
  // only the activity, and the tagged ring is still the one there.
  await button(s).evaluate((b) => (b.querySelector(".spinner").dataset.keep = "1"));
  s.post({ agent: { status: "working", activity: "Still drawing the map" } });
  await waitFor(s, () => document.getElementById("btn-overview").title === "Still drawing the map", "the new activity title");
  assert.equal(await button(s).evaluate((b) => Boolean(b.querySelector(".spinner[data-keep]"))), true, "the ring was not rebuilt");
});

test("a done patch opens the picture once with `drawn`, shows Open again and the gap line, and a reload does not open it again", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "pathfinder", payload: QUESTION });
  const opened = await stubOverviews(s, { answer: (body, n) => (n === 1 || !body.drawn ? { ok: true } : { ok: true, already: true }) });
  s.post({ overview: { state: "drawing", picture: "map" } });
  await waitFor(s, () => document.getElementById("btn-overview").textContent.trim() === "Drawing…", "Drawing…");
  s.post({ overview: { state: "done", picture: "map", file: "map.html", where: "spec", drawn: DRAWN, gaps: 2 } });
  await waitFor(s, () => /Opened the map picture in your browser/.test(document.getElementById("banner").textContent), "the opened notice");
  assert.match(await textOf(banner(s)), /The check found 2 gaps; they are listed at the top of the page\./);
  const after = await buttonState(s);
  assert.equal(after.text, "Visual overview", "the button is lit again");
  assert.equal(after.spin, false, "the ring is gone once the picture is done");
  assert.deepEqual(opened, [{ spec: "", where: "spec", name: "map.html", drawn: DRAWN }]);
  // Open again posts the same body without `drawn`.
  await banner(s).getByRole("button", { name: "Open again" }).click();
  await until(() => opened.length >= 2, 10000);
  assert.deepEqual(opened[1], { spec: "", where: "spec", name: "map.html" }, "Open again sent no drawn");
  // A reload posts the same drawn once more; the server answers already, and no notice shows.
  await s.page.reload({ waitUntil: "domcontentloaded" });
  await until(() => opened.filter((b) => b.drawn === DRAWN).length >= 2, 15000);
  await quiet(s.page);
  const withDrawn = opened.filter((b) => b.drawn === DRAWN);
  assert.equal(withDrawn.length, 2, "the reload asked once, as `already`");
  assert.equal(await banner(s).isHidden(), true, "no notice for already");
});

test("an { ok: false } answer shows the reason, the full path and Copy", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "pathfinder", payload: QUESTION });
  const where = "C:\\work\\specs\\x\\overviews\\map.html";
  await stubOverviews(s, { answer: () => ({ ok: false, reason: "No browser is set up here (NO_BROWSER).", path: where }) });
  s.post({ overview: { state: "done", picture: "map", file: "map.html", where: "spec", drawn: DRAWN, gaps: 0 } });
  await waitFor(s, () => /could not open in your browser/.test(document.getElementById("banner").textContent), "the not-opened notice");
  const text = await textOf(banner(s));
  assert.match(text, /^The map picture could not open in your browser: No browser is set up here \(NO_BROWSER\)\./);
  assert.equal(await textOf(banner(s).locator("code")), where);
  assert.equal(await banner(s).getByRole("button", { name: "Copy" }).count(), 1);
});

test("a failed patch shows the warning banner and relights the button", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: QUESTION });
  s.post({ overview: { state: "drawing", picture: "plan" } });
  await waitFor(s, () => document.getElementById("btn-overview").textContent.trim() === "Drawing…", "Drawing…");
  s.post({ overview: { state: "failed", picture: "plan", reason: "The plan has no phases yet." } });
  await waitFor(s, () => /The overview could not be drawn: The plan has no phases yet\./.test(document.getElementById("banner").textContent), "the warning");
  const st = await buttonState(s);
  assert.equal(st.text, "Visual overview");
  assert.equal(st.busy, false);
  assert.equal(st.hidden, false);
});

test("the Overviews group lists spec and machine rows, opens one, and shows the tab with only overviews", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: QUESTION });
  const opened = await stubOverviews(s, {
    files: [
      { name: "map.html", where: "spec", picture: "map", saved: DRAWN },
      { name: "xray-the-loop.html", where: "machine", picture: "xray", saved: DRAWN },
    ],
  });
  await s.page.reload({ waitUntil: "domcontentloaded" });
  const tab = s.page.locator(".view-tab", { hasText: "Prototypes" });
  await tab.waitFor();
  await tab.click();
  const rows = s.page.locator(".overviews-group .overview-row");
  await rows.first().waitFor();
  assert.equal(await rows.count(), 2);
  assert.match(await textOf(rows.nth(0)), /Map picture/);
  assert.match(await textOf(rows.nth(0)), /saved /);
  assert.doesNotMatch(await textOf(rows.nth(0)), /on this machine/);
  assert.match(await textOf(rows.nth(1)), /X-ray: the loop/);
  assert.match(await textOf(rows.nth(1)), /on this machine/);
  await rows.nth(1).locator("button").click();
  await waitFor(s, () => /Opened the X-ray picture/.test(document.getElementById("banner").textContent), "the opened notice");
  assert.deepEqual(opened, [{ spec: "", where: "machine", name: "xray-the-loop.html" }]);
});

test("the Overviews group labels a build.html row Build picture and opens it", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "implement-review", payload: QUESTION, open: ["--spec", "specs/demo"] });
  const opened = await stubOverviews(s, {
    files: [{ name: "build.html", where: "spec", picture: "build", saved: DRAWN }],
  });
  await s.page.reload({ waitUntil: "domcontentloaded" });
  const tab = s.page.locator(".view-tab", { hasText: "Prototypes" });
  await tab.waitFor();
  await tab.click();
  const row = s.page.locator(".overviews-group .overview-row");
  await row.first().waitFor();
  assert.match(await textOf(row.first()), /Build picture/);
  assert.doesNotMatch(await textOf(row.first()), /on this machine/);
  await row.first().locator("button").click();
  await waitFor(s, () => /Opened the build picture/.test(document.getElementById("banner").textContent), "the opened notice");
  assert.deepEqual(opened, [{ spec: "specs/demo", where: "spec", name: "build.html" }]);
});

test("a failed prototype open shows its reason, the path and Copy", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: QUESTION, open: ["--spec", "specs/demo"] });
  const where = "C:\\work\\specs\\demo\\prototypes\\board.html";
  await s.page.route(/\/prototypes\?/, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ files: [{ name: "board.html", kind: "html" }] }) })
  );
  await s.page.route(/\/overviews\?/, (route) => route.fulfill({ status: 204, body: "" }));
  await s.page.route(/\/open-prototype$/, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: false, reason: "No browser is set up here (NO_BROWSER).", path: where }) })
  );
  await s.page.reload({ waitUntil: "domcontentloaded" });
  const tab = s.page.locator(".view-tab", { hasText: "Prototypes" });
  await tab.waitFor();
  await tab.click();
  await s.page.locator(".proto-open", { hasText: "board.html" }).click();
  await waitFor(s, () => /board\.html could not open in your browser: No browser/.test(document.getElementById("banner").textContent), "the reason");
  assert.equal(await textOf(banner(s).locator("code")), where);
  assert.equal(await banner(s).getByRole("button", { name: "Copy" }).count(), 1);
});

test("xray: a `spots` doc lights the button for the rough spots, and Draw sends xray-spots", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "xray", payload: QUESTION });
  await stubOverviews(s);
  s.post({ docs: [{ id: "spots", title: "Rough spots", blocks: [{ id: "b1", md: "## Rough spots\n\nThe loop." }] }] });
  await waitFor(s, shown, "the button");
  assert.match((await buttonState(s)).title, /the rough spots/);
  await button(s).click();
  await s.page.locator("#overview-draw").click();
  const got = s.wait(10);
  assert.equal(got.code, 0);
  const action = (got.actions || []).find((a) => a.i === "__overview");
  assert.equal(action.picture, "xray-spots");
  assert.equal(got.reply, "Draw a visual overview of the rough spots.");
});

test("a pressed Open the route refuses says so", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "pathfinder", payload: QUESTION });
  await s.page.route(/\/overviews\?/, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ files: [{ name: "map.html", where: "spec", picture: "map", saved: DRAWN }] }) })
  );
  await s.page.route(/\/open-overview$/, (route) => route.fulfill({ status: 404, contentType: "application/json", body: "{}" }));
  await button(s).click();
  await s.page.locator("#overview-open").click();
  await waitFor(s, () => /The map picture could not open in your browser\. Try again from the Prototypes tab\./.test(document.getElementById("banner").textContent), "the refusal notice");
});

// The app's frame, so a link off the page goes through /open-link.
const FAKE_APP_FRAME = () => {
  Object.defineProperty(window, "parent", { configurable: true, get: () => ({ postMessage: () => {} }) });
};

test("under the app, a link the console could not open shows the honest reason, the URL and Copy", async (t) => {
  const url = "https://github.com/jparkerweb/plan2code/issues/new/choose";
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: QUESTION, env: { PLAN2CODE_IN_APP: "1" }, init: FAKE_APP_FRAME });
  await s.page.route(/\/open-link$/, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: false, reason: "No browser is set up here (NO_BROWSER).", path: url }) })
  );
  await s.page.locator("#btn-feedback").click();
  await waitFor(s, () => /No browser is set up here \(NO_BROWSER\)\./.test(document.getElementById("banner").textContent), "the reason");
  assert.match(await textOf(banner(s)), /^No browser is set up here \(NO_BROWSER\)\. Copy the link and paste it into your browser:/);
  assert.equal(await textOf(banner(s).locator("code")), url);
  assert.equal(await banner(s).getByRole("button", { name: "Copy" }).count(), 1);
});

const drawingLabel = (s, text) =>
  s.page.waitForFunction((want) => document.getElementById("btn-overview").textContent.trim() === want, text, { timeout: 15000 });

async function pressDraw(s) {
  await button(s).click();
  await s.page.locator("#overview-draw").click();
  await drawingLabel(s, "Drawing…");
  assert.equal(s.wait(10).code, 0);
}

test("a Draw the agent picked up and dropped frees the button and says no picture came", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: QUESTION });
  await stubOverviews(s);
  await pressDraw(s);
  assert.equal((await buttonState(s)).busy, true, "picked up, and not dropped yet");
  assert.equal(s.wait(5).code, 10);
  await waitFor(s, () => /^The picture was not drawn\./.test(document.getElementById("banner").textContent), "the not-drawn notice");
  assert.equal((await buttonState(s)).text, "Visual overview");
});

test("a helper still drawing keeps Drawing… up while the questions go on; with none reported it gives way after ten minutes", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", clock: true, payload: QUESTION });
  await stubOverviews(s);
  await pressDraw(s);
  s.post({
    overview: { state: "drawing", picture: "plan" },
    helpers: [{ id: "h1", title: "Draw the plan", ask: "Draw the plan picture", state: "running" }],
  });
  assert.equal(s.wait(5).code, 10);
  await s.page.clock.fastForward(11 * 60_000);
  assert.equal((await buttonState(s)).text, "Drawing…", "a helper is at it");
  s.post({ helpers: [{ id: "h1", state: "failed" }] });
  await drawingLabel(s, "Visual overview");
});

test("a picture that lands with the agent back in its wait is never called not drawn", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: QUESTION });
  await stubOverviews(s);
  await pressDraw(s);
  s.post({ overview: { state: "done", picture: "plan", file: "plan.html", where: "spec", drawn: DRAWN, gaps: 0 }, agent: { status: "waiting" } });
  await waitFor(s, () => /Opened the plan picture/.test(document.getElementById("banner").textContent), "the opened notice");
  assert.equal((await buttonState(s)).text, "Visual overview");
});
