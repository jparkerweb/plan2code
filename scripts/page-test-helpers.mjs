// Start a real console and open its page in a real browser, for the page tests
// (scripts/test-web-console-page-*.mjs).
//
// One browser per test file (pageSuite), a fresh console session and browser
// context per test (openSession). Sessions run against the file's own console
// home from web-console-test-helpers.mjs, in a temp project unless a test
// names one. Any uncaught error on the page fails the test that opened it, so
// a later split that breaks a screen shows as a named error, not a blank page.

import fs from "node:fs";
import path from "node:path";
import { cli, payload, until, CONSOLE_VERSION, HOME, REMEMBERED } from "./web-console-test-helpers.mjs";
import { launchBrowser } from "./browser.mjs";

// `test` is node:test's test function (or any context with .after): the
// browser is launched the first time a test asks for it and closed once the
// file is done.
export function pageSuite(test) {
  let launching = null;
  test.after(async () => {
    if (launching) await (await launching).close();
  });
  return {
    browser: () => (launching ??= launchBrowser()),
  };
}

/**
 * Starts the console home as one that has seen the Welcome and What's New, for a file whose tests
 * work the dashboard. Closing the Welcome by hand is not enough: the page saves that at once but
 * marks What's New only after asking for the version, so a test that ended first left What's New
 * over the dashboard of every later one.
 */
export function seeFirstRunDialogs() {
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(path.join(HOME, "looks.json"), JSON.stringify({ looks: { welcomeSeen: true, whatsNewSeen: CONSOLE_VERSION } }));
}

/**
 * Waits until `fn`, run in the page, resolves truthy; throws after `timeout` ms. Use it in place of
 * page.waitForFunction for an async check (a fetch, an import, the clipboard): waitForFunction takes
 * the Promise an async function returns as truthy and resolves at once, so such a wait never waits.
 */
export async function waitInPage(page, fn, arg, { timeout = 15000 } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    last = await page.evaluate(fn, arg).catch(() => undefined);
    if (last) return last;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`waitInPage: ${fn} never held within ${timeout} ms (last: ${JSON.stringify(last)})`);
}

// Past the dashboard's wake-up by Escape, which works on a first run too, when
// there is no Skip button to click. `page` may be a frame.
export async function skipWake(page) {
  await page.locator("#wake").waitFor();
  await page.locator("body").press("Escape");
  await page.locator("#wake").waitFor({ state: "hidden" });
}

let projects = 0;
let payloads = 0;

// A fresh project folder under the file's console home, removed with it.
export function tempProject(files = {}) {
  const dir = path.join(HOME, "projects", `p${++projects}`);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Opens a console session the way an agent does (`console.mjs open`, then
// `post`), and its page in a new browser context. Resolves once the page has
// drawn from the session's real state, not the boot pane in the markup.
// `t` is the test's context: stop() is registered with t.after, so a failing
// test still cleans up, and a page error fails the test. `clock: true` gives
// the page Playwright's fake clock before it loads (s.page.clock), so a test
// can jump past the page's silence limits instead of sitting through them.
export async function openSession(browser, { t, workflow, payload: first, project, open = [], clock = false, env, init } = {}) {
  fs.rmSync(REMEMBERED, { force: true });
  const cwd = project || tempProject();
  const opened = cli(["open", "--workflow", workflow, "--no-open", ...open], { cwd, env }).json;
  const s = {
    sid: opened.sid,
    session: opened.session,
    url: opened.url,
    project: cwd,
    errors: [],
    context: null,
    page: null,
  };

  // The agent's side, run from the project like an agent would.
  s.post = (patch) => {
    const r = cli(["post", "--session", s.sid, "--file", payload(`page-post-${++payloads}.json`, patch)], { cwd });
    if (r.status !== 0) throw new Error(`post failed (${r.status}): ${r.stderr}`);
    return r.json;
  };
  s.wait = (seconds = 10) => {
    const r = cli(["wait", "--session", s.sid, "--seconds", String(seconds)], { cwd });
    // The wire carries only what an agent reads (reply, hop fields); what the
    // person sent whole stays in result.json, which a page test reads from there.
    let sent = {};
    if (r.status === 0) {
      try {
        sent = JSON.parse(fs.readFileSync(path.join(s.session, "result.json"), "utf8"));
      } catch {}
    }
    return { code: r.status, ...sent, ...(r.json || {}) };
  };
  // Whether the session's server still answers on its port.
  s.answers = async () => {
    try {
      await fetch(new URL("/health", s.url), { signal: AbortSignal.timeout(1000) });
      return true;
    } catch {
      return false;
    }
  };
  let stopped = false;
  s.stop = async () => {
    if (stopped) return;
    stopped = true;
    cli(["stop", "--session", s.sid, "--force"], { cwd });
    if (s.context) await s.context.close().catch(() => {});
    await until(async () => !(await s.answers()), 5000);
  };
  t.after(async () => {
    await s.stop();
    if (s.errors.length) throw new Error(`uncaught error on the page: ${s.errors[0]}`);
  });

  if (first) s.post(first);
  s.context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  if (clock) await s.context.clock.install();
  // A script run before the page's own, such as a stand-in for the app's frame.
  if (init) await s.context.addInitScript(init);
  s.page = await s.context.newPage();
  // Playwright's own default (30s) assumes a dedicated machine: the whole
  // suite runs dozens of these pages at once, and a host under that load can
  // leave one of them waiting past 30s for its turn at the CPU to paint a
  // dropdown or settle a click, with nothing wrong in the page itself. Twice
  // the default still catches a genuinely broken page, just gives a busy host
  // room to breathe.
  s.page.setDefaultTimeout(60000);
  s.page.on("pageerror", (e) => s.errors.push(e.message));
  await s.page.goto(s.url, { waitUntil: "domcontentloaded" });
  await drawn(s.page);
  // Redraws that follow the first one (the workspace frame, a scan, the update check) land a
  // moment later, and on a busy runner a test that has already scrolled, typed or opened
  // something loses it to them. Hand the test a page that has gone quiet. A fake clock freezes
  // the page's own timers, so those sessions are left as they are.
  if (!clock) await quiet(s.page);
  return s;
}

// Stands a real window in for the desktop app that frames the page, listening
// to what the page tells it (kept in window.__told); the returned function
// replies the way the app's window does.
export async function frameInFakeApp(s) {
  await s.page.evaluate(() => {
    const frame = document.createElement("iframe");
    frame.hidden = true;
    document.body.appendChild(frame);
    const app = frame.contentWindow;
    window.__told = [];
    app.postMessage = (message) => window.__told.push(message);
    Object.defineProperty(window, "parent", { value: app, configurable: true });
  });
  return (data) =>
    s.page.evaluate((message) => {
      window.dispatchEvent(new MessageEvent("message", { source: window.parent, data: message }));
    }, data);
}

// Waits until the document has not changed for `quietMs`, or `maxMs` at most (a page that never
// goes quiet must not block a test). Counts mutations in the page and polls the count from
// here, so it needs no timer in the page.
export async function quiet(page, { quietMs = 300, maxMs = 4000 } = {}) {
  await page
    .evaluate(() => {
      if (window.__quiet) return;
      window.__quiet = { n: 0 };
      new MutationObserver(() => window.__quiet.n++).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    })
    .catch(() => {});
  const end = Date.now() + maxMs;
  let last = -1;
  let since = Date.now();
  while (Date.now() < end) {
    const n = await page.evaluate(() => (window.__quiet ? window.__quiet.n : -1)).catch(() => -1);
    if (n !== last) {
      last = n;
      since = Date.now();
    } else if (Date.now() - since >= quietMs) return;
    await new Promise((r) => setTimeout(r, 50));
  }
}

// The page has adopted a state frame: app.js has replaced the boot pane the
// markup ships with.
export async function drawn(page) {
  await page.waitForFunction(() => !document.querySelector("#main .boot-pane"), null, { timeout: 30000 });
}

// Presses Send on the page and collects the send the way an agent's `wait`
// does: the same JSON an agent receives.
export async function sendAndCollect(s) {
  await s.page.click("#btn-send");
  const got = s.wait(10);
  if (got.code !== 0) throw new Error(`nothing was sent (wait exit ${got.code}): ${got.message || ""}`);
  return got;
}

// The card for one item id.
export const itemCard = (page, id) => page.locator(`[data-item="${id}"]`).first();

// A locator's visible text, trimmed.
export const textOf = async (locator) => (await locator.innerText()).trim();

// The scroll offset of the first element matching `selector`, found and read in
// one step: a redraw between the two leaves a card off the page, which reads 0.
export const scrollTopOf = (page, selector) => page.evaluate((want) => document.querySelector(want).scrollTop, selector);

// Scrolls what `locator` names to `top` ("end" for its bottom), or as far as
// it goes when that is less, and returns where it landed. A redraw can replace
// the element between Playwright finding it and the scroll, and one not laid
// out yet cannot scroll, so it scrolls again until the element on the page
// holds a place past its top.
export async function scrollCard(locator, top) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const at = await locator.evaluate((el, want) => {
      if (!el.isConnected) return null;
      const max = el.scrollHeight - el.clientHeight;
      const target = want === "end" ? max : Math.min(want, max);
      el.scrollTop = target;
      return max > 0 && Math.abs(el.scrollTop - target) < 1 ? el.scrollTop : null;
    }, top);
    if (at !== null) return at;
    if (Date.now() > deadline) throw new Error(`the element never held a scroll to ${top}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

// The computed `props` of the element `locator` names. A redraw can replace the
// element between Playwright finding it and the read, and an element off the
// page reads "" for every style, so a read of one is taken again.
export async function stylesOf(locator, props) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const got = await locator.evaluate((x, ps) => (x.isConnected ? Object.fromEntries(ps.map((p) => [p, getComputedStyle(x)[p]])) : null), props);
    if (got) return got;
    if (Date.now() > deadline) throw new Error(`${props.join(", ")}: the element never stayed on the page long enough to read`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
export const styleOf = async (locator, prop) => (await stylesOf(locator, [prop]))[prop];

// Fills an answer box on the page, whether it is a plain input or a Markdown
// field (.md-host). fill() cannot reach the editor inside the field's shadow
// root, so the field is driven through its facade: the same "input" path a
// keystroke takes (drafts, staging, counters) runs off the assignment.
export async function fillBox(locator, text) {
  const box = locator.first();
  const isField = await box.evaluate((n) => Boolean(n.field)).catch(() => false);
  if (!isField) return box.fill(text);
  // A field is drawn disabled until the page knows the agent's state (the Ask box, for one),
  // and a disabled field drops what is typed into it, leaving Send off for good: give it a
  // moment to open, on whichever element the box is by then.
  // Checked and filled in one step: the locator finds the box first and runs this
  // after, and a redraw in between leaves it holding a box that is off the page,
  // whose field is ended and drops the text without a word.
  for (let i = 0; i < 200; i++) {
    const filled = await box
      .evaluate((n, t) => {
        if (!n.isConnected || n.classList.contains("is-disabled")) return false;
        n.field.value = t;
        n.field.emitInput();
        return true;
      }, text)
      .catch(() => false);
    if (filled) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("the text box never opened for typing");
}

// Waits until nothing inside the element has changed for `quietMs`. A late redraw (state that
// rides an event, a scan that lands after the page is drawn) replaces what a test has just
// scrolled or opened, and the test then fails on a slow runner: let the page go quiet first.
export async function settled(page, selector, quietMs = 500) {
  await page.locator(selector).first().evaluate(
    (n, ms) =>
      new Promise((resolve) => {
        let timer;
        const done = () => {
          observer.disconnect();
          resolve();
        };
        const observer = new MutationObserver(() => {
          clearTimeout(timer);
          timer = setTimeout(done, ms);
        });
        observer.observe(n, { subtree: true, childList: true, attributes: true, characterData: true });
        timer = setTimeout(done, ms);
      }),
    quietMs
  );
}

// Types a message in the Ask box and presses Send. The composer is rebuilt whenever the page's
// view of the agent changes, and a box filled just before a rebuild can come back empty with Send
// off: fill again until Send is on, and when it never is, fail with the composer's own reason
// (its disabled note) instead of a minute-long click timeout.
export async function sendAsk(page, text) {
  const send = page.locator(".ask-composer").getByRole("button", { name: "Send", exact: true });
  let on = false;
  for (let attempt = 0; attempt < 6 && !on; attempt++) {
    await fillBox(page.locator("#ask-input"), text);
    on = await send.isEnabled().catch(() => false);
    if (!on) await page.waitForTimeout(500);
  }
  if (!on) {
    const note = await page.locator(".ask-composer .ask-disabled-note").innerText().catch(() => "no disabled note");
    throw new Error(`Send in the Ask box stayed off after typing ${text.length} characters: ${note}`);
  }
  await send.click();
}

// The text a box holds: a Markdown field through its facade, a real input
// through its value.
export const boxValue = (locator) => locator.first().evaluate((n) => (n.field ? n.field.value : n.value));
