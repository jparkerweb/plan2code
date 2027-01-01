// Page tests for the agent on a canvas board: the lock's strip and what waits
// for it, words being typed when it comes, taking a stuck board back, the tab's
// spinner and dot, the notice of each set with Show me, Undo and Put it back,
// a board of a newer Plan2Code, Ask beside the board with the line of each
// set, and all of it with no agent running.
// Run with:
// npm run test:page -- scripts/test-web-console-page-canvas-agent.mjs
//
// A lock is held by this process through the store; a real set is made by the
// agent's own script from the built skills/ tree (npm run build:skills).

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { CHAT_OFFLINE_TEXT } from "../src/web-console/public/chat.js";
import { drawn, openSession, pageSuite, sendAsk, textOf } from "./page-test-helpers.mjs";
import { BOARDS_DIR, ENV, ROOT, until } from "./web-console-test-helpers.mjs";

// Loaded after the helpers, which point it at the throwaway folder.
const store = await import("../src/web-console/board-store.mjs");

const suite = pageSuite(test);
const QUESTION = { items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name." }], agent: { status: "waiting" } };
const MOD = process.platform === "darwin" ? "Meta" : "Control";
const STRIP = "The agent is changing this board. You can pan, zoom and read; editing comes back when it is done.";
const WAIT = "Wait for the agent to finish.";
const EMPTY = { x: 120, y: 700 }; // empty board, near its left bottom corner

const rootOf = (s) => fs.realpathSync.native(s.project);
const hex = (n) => n.toString(16).padStart(16, "0");
const text = (n, x, y, words = `Card ${n}`) => ({ op: "add", kind: "text", id: hex(n), text: words, place: { x, y } });
const read = (s, id = s.board) => store.readBoard(rootOf(s), id);
const change = (s, ops, { id = s.board, by = "page" } = {}) => store.saveOps(rootOf(s), id, { fingerprint: read(s, id).fingerprint, ops, by });
const nodeOn = (s, n, id = s.board) => read(s, id)?.board.nodes.find((x) => x.id === hex(n));
const textOn = (s, n) => nodeOn(s, n)?.text;
const make = (s, title, ops = []) => {
  const { id } = store.createBoard(rootOf(s), { title }).board.meta;
  if (ops.length) change(s, ops, { id });
  return id;
};

const strip = (s, page = s.page) => page.locator("#canvas-lock");
const card = (s, n) => s.page.locator(`.cv-card[data-id="${hex(n)}"]`);
const tool = (s, name) => s.page.locator("#canvas-tools").getByRole("button", { name, exact: true });
const notice = (s) => s.page.locator(".cv-set");
const press = (s, name) => notice(s).first().getByRole("button", { name, exact: true });
const editor = (s) => s.page.locator(".cv-card.is-editing .cm-content");
const kept = (s) => s.page.locator(".cv-kept");
const view = (s) => s.page.evaluate(() => {
  const m = new DOMMatrix(document.querySelector(".cv-layer").style.transform);
  return { x: m.e, y: m.f };
});
const waits = (locator) => locator.evaluate((b) => [b.disabled, b.getAttribute("aria-disabled"), b.title]);

// The agent's lock, held until the returned function is called.
function hold(t, s, id = s.board) {
  let done;
  const held = store.withBoardLock(rootOf(s), id, "agent", () => new Promise((resolve) => (done = resolve)));
  const release = () => {
    done();
    return held;
  };
  t.after(release);
  return release;
}

const lockFile = (s) => path.join(store.localDir(rootOf(s)), `${s.board}.lock.json`);
const agoBy = (s, ms) => {
  const lock = JSON.parse(fs.readFileSync(lockFile(s), "utf8"));
  fs.writeFileSync(lockFile(s), JSON.stringify({ ...lock, since: new Date(Date.now() - ms).toISOString() }));
};

// What the agent does under a lock this test holds: the board and its record change, the lock stays.
function changeUnderLock(s, ops) {
  const was = read(s);
  const nodes = was.board.nodes.map((n) => ({ ...n, ...ops[n.id] }));
  const after = { ...was.board, nodes };
  const set = store.recordSet(rootOf(s), s.board, { by: "agent", say: "", before: was.board, after });
  store.saveBoard(rootOf(s), after, { fingerprint: was.fingerprint });
  store.markDone(rootOf(s), s.board, set);
}

// One batch through the agent's own script.
function apply(s, ops, id = s.board) {
  const env = { ...ENV, PLAN2CODE_BOARDS_DIR: BOARDS_DIR };
  delete env.PLAN2CODE_UNATTENDED;
  const batch = JSON.stringify({ board: id, read: read(s, id).fingerprint, say: "Laid it out", ops });
  const r = spawnSync(process.execPath, [path.join(ROOT, "skills", "plan2code", "scripts", "board.mjs"), "apply", "--file", "-"], { cwd: s.project, env, input: batch, encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
}

async function show(page, cards) {
  await page.click("#btn-canvas");
  await page.waitForFunction((n) => document.querySelectorAll(".cv-card").length === n && !document.getElementById("canvas-fit").disabled, cards);
}

// A session with a board holding `ops`, and a second one in a tab beside it.
async function openBoard(t, ops, { noEvents = false, before, clock } = {}) {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: QUESTION, clock });
  s.board = make(s, "Board", ops);
  s.other = make(s, "Other", [text(50, 0, 0)]);
  store.saveUi(rootOf(s), { open: [s.board, s.other], last: s.board, views: { [s.board]: { x: 100, y: 150, z: 1 }, [s.other]: { x: 100, y: 150, z: 1 } } });
  await before?.(s);
  if (noEvents) {
    await s.page.route(/\/events(\?|$)/, (route) => route.abort());
    await s.page.reload({ waitUntil: "domcontentloaded" });
    await drawn(s.page);
  }
  await show(s.page, read(s).board.nodes.length);
  return s;
}

async function drag(s, locator, dx, dy) {
  const b = await locator.boundingBox();
  const from = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  await s.page.mouse.move(from.x, from.y);
  await s.page.mouse.down();
  await s.page.mouse.move(from.x + dx / 2, from.y + dy / 2, { steps: 3 });
  await s.page.mouse.move(from.x + dx, from.y + dy, { steps: 3 });
  await s.page.mouse.up();
}

const asking = (s) => s.page.locator("#canvas-ask");
const openAsk = async (s) => {
  await s.page.click("#canvas-ask-open");
  await asking(s).locator("#ask-input .cm-content").waitFor();
};
const leave = async (s) => {
  await s.page.click("#canvas-back");
  await s.page.locator("#canvas-modal").waitFor({ state: "hidden" });
  await s.page.waitForFunction(() => !document.querySelector("#canvas-ask-body > *")); // its close event comes a moment after
};
const askTab = (s) => s.page.locator("nav").getByRole("button", { name: "Ask", exact: true }).click();
const composers = (s) => s.page.locator("#ask-input").count();
async function ask(s, words) {
  await sendAsk(s.page, words);
  await s.page.locator(".ask-row.person:not(.pending)").getByText(words, { exact: true }).waitFor();
  return fs.readFileSync(path.join(s.session, "chat.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((e) => e.text === words);
}
const changeRow = (s) => s.page.locator(".ask-row.change");

const goTo = async (s, title) => {
  await s.page.locator("#canvas-tabs").getByRole("tab", { name: title }).click();
  await s.page.waitForFunction((name) => document.querySelector('#canvas-tabs [aria-selected="true"]')?.textContent === name, title);
};

for (const noEvents of [false, true]) {
  test(`the strip comes and goes with the agent's lock within 2 seconds${noEvents ? ", with the event stream cut" : ""}`, async (t) => {
    const s = await openBoard(t, [text(1, 0, 0)], { noEvents });
    assert.equal(await strip(s).isVisible(), false);
    const release = hold(t, s);
    // The 2 second check, with room for a busy machine to draw.
    await strip(s).getByText(STRIP).waitFor({ timeout: 4000 });
    assert.equal(await s.page.locator("#canvas-tabs .cv-tab.is-on .cv-spin").count(), 1);
    await release();
    await strip(s).waitFor({ state: "hidden", timeout: 4000 });
    assert.equal(await s.page.locator("#canvas-tabs .cv-spin").count(), 0);
    assert.deepEqual(await waits(tool(s, "Note")).then((w) => w.slice(0, 2)), [false, null]);
  });
}

test("while locked, reading works and writing waits; another board is free, and a second window sees it too", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0, "- [ ] Alphabet soup")]);
  const second = await s.context.newPage();
  await second.goto(s.url, { waitUntil: "domcontentloaded" });
  await drawn(second);
  await show(second, 1);
  const release = hold(t, s);
  await strip(s).getByText(STRIP).waitFor();
  await strip(s, second).getByText(STRIP).waitFor();
  await second.close();

  for (const name of ["Text card", "Note", "Picture", "Region", "Arrow", "Web link"]) assert.deepEqual(await waits(tool(s, name)), [false, "true", WAIT], name);
  await tool(s, "Note").click({ force: true });
  await tool(s, "Region").click({ force: true });
  const was = await view(s);
  await drag(s, card(s, 1), 60, 40);
  assert.deepEqual(await view(s), { x: was.x + 60, y: was.y + 40 }, "the drag pans");
  assert.equal(await s.page.evaluate(() => getSelection().toString()), "", "and selects no words");

  await card(s, 1).click();
  assert.deepEqual(await waits(s.page.locator(".cv-picks").getByRole("button", { name: "Delete" })), [false, "true", WAIT]);
  await s.page.locator(".cv-picks").getByRole("button", { name: "Delete" }).click({ force: true });
  await s.page.keyboard.press("Delete");
  await s.page.keyboard.press("ArrowRight");
  await card(s, 1).getByRole("checkbox").click({ force: true });
  await card(s, 1).getByText("Alphabet").dblclick({ position: { x: 20, y: 8 } });
  assert.equal((await s.page.evaluate(() => getSelection().toString())).trim(), "Alphabet", "words can be selected to copy");
  assert.equal(await editor(s).count(), 0, "and the card did not open");

  // Its title, and its row in the panel.
  await s.page.locator('#canvas-tabs [aria-selected="true"]').dblclick();
  assert.equal(await s.page.locator(".cv-name").count(), 0);
  await s.page.click("#canvas-boards");
  const panel = s.page.locator("#canvas-list");
  await panel.locator(".cv-row-when", { hasText: "(busy)" }).first().waitFor();
  await panel.getByRole("button", { name: "Rename, move or delete Board" }).last().click();
  for (const name of ["Rename", "Move to", "Delete"]) assert.deepEqual(await waits(panel.locator(".cv-row-menu").getByRole("button", { name, exact: true })), [false, "true", WAIT], name);
  await s.page.click("#canvas-boards");

  await goTo(s, "Other");
  await strip(s).waitFor({ state: "hidden" });
  assert.equal(await s.page.locator("#canvas-tabs .cv-tab:not(.is-on) .cv-spin").count(), 1, "the busy board's tab still says so");
  await drag(s, card(s, 50), 200, 0);
  await until(() => nodeOn(s, 50, s.other).x === 200, 8000);
  assert.equal(nodeOn(s, 50, s.other).x, 200);

  assert.deepEqual([read(s).board.nodes.length, nodeOn(s, 1).x, textOn(s, 1)], [1, 0, "- [ ] Alphabet soup"], "nothing on the locked board changed");
  await release();
});

test("Back to the console leaves the canvas while the agent works", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  hold(t, s);
  await strip(s).getByRole("button", { name: "Back to the console" }).click();
  await s.page.locator("#canvas-modal").waitFor({ state: "hidden" });
});

test("words typed when the lock came are saved after it, and the card opens again where the caret was", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0), text(2, 400, 0)]);
  await card(s, 1).dblclick();
  await editor(s).waitFor();
  const release = hold(t, s);
  await s.page.keyboard.type(" and more");
  await s.page.keyboard.press("ArrowLeft");
  await strip(s).getByText(STRIP).waitFor();
  assert.equal(await editor(s).count(), 0, "the editor closed");
  changeUnderLock(s, { [hex(2)]: { text: "From the agent" } });
  await release();
  await editor(s).waitFor();
  await until(() => textOn(s, 1) === "Card 1 and more", 8000);
  assert.deepEqual([textOn(s, 1), textOn(s, 2)], ["Card 1 and more", "From the agent"]);
  await s.page.keyboard.type("X");
  await s.page.keyboard.press("Escape");
  await until(() => textOn(s, 1) === "Card 1 and morXe", 8000);
  assert.equal(textOn(s, 1), "Card 1 and morXe");
  assert.equal(await kept(s).count(), 0);
});

test("words typed in a card the agent changed are shown to copy, and written over nothing", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  await card(s, 1).dblclick();
  await editor(s).waitFor();
  const release = hold(t, s);
  await s.page.keyboard.type(", mine");
  await strip(s).getByText(STRIP).waitFor();
  changeUnderLock(s, { [hex(1)]: { text: "The agent's" } });
  await release();
  await kept(s).getByText("The agent changed the card you were typing in. What you had typed is kept here:").waitFor();
  assert.equal(await kept(s).getByRole("textbox").inputValue(), "Card 1, mine");
  assert.equal(await editor(s).count(), 0);
  for (const key of ["Backspace", "ArrowRight"]) await s.page.keyboard.press(key); // meant for the text
  await s.page.waitForTimeout(1300); // past the autosave
  assert.deepEqual([textOn(s, 1), nodeOn(s, 1).x], ["The agent's", 0]);
  await kept(s).getByRole("button", { name: "Dismiss" }).click();
  assert.equal(await kept(s).count(), 0);
});

test("a key pressed as a card changed with no lock seen closes under the typing leaves the card alone", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  await card(s, 1).dblclick();
  await editor(s).waitFor();
  await s.page.keyboard.type(", mine");
  change(s, [{ op: "edit", id: hex(1), text: "The agent's" }], { by: "agent" });
  await kept(s).waitFor();
  await s.page.keyboard.press("Backspace");
  await s.page.waitForTimeout(500);
  assert.equal(textOn(s, 1), "The agent's");
});

test("text changed back to how the card opened is kept too when the lock comes", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  await card(s, 1).dblclick();
  await editor(s).waitFor();
  await s.page.keyboard.type("abc");
  await until(() => textOn(s, 1) === "Card 1abc", 8000);
  const release = hold(t, s);
  for (let i = 0; i < 3; i++) await s.page.keyboard.press("Backspace");
  await strip(s).getByText(STRIP).waitFor();
  await release();
  await until(() => textOn(s, 1) === "Card 1", 8000);
  assert.equal(textOn(s, 1), "Card 1");
});

for (const refused of ["locked", "stale"]) {
  test(`words whose save is refused as ${refused} are saved again by themselves, and no line says otherwise`, async (t) => {
    const s = await openBoard(t, [text(1, 0, 0)]);
    let refusals = 0;
    await s.page.route(/\/board\/ops$/, (route) => {
      refusals++;
      return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ ok: false, refused }) });
    }, { times: 1 });
    await card(s, 1).dblclick();
    await editor(s).waitFor();
    await s.page.keyboard.type(" more");
    await until(() => textOn(s, 1) === "Card 1 more", 8000);
    assert.deepEqual([refusals, textOn(s, 1)], [1, "Card 1 more"]);
    assert.equal(await s.page.locator("#canvas-note").textContent(), "");
    assert.equal(await editor(s).count(), 1, "the editor stayed open");
  });
}

test("the notices cover neither a card's bar nor what Show me points at", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)], {
    before(s) {
      for (const x of [40, 80]) change(s, [{ op: "move", id: hex(1), x, y: 0 }], { by: "agent" });
      change(s, [{ op: "add", kind: "text", id: hex(2), text: "Tall", width: 300, height: 1500, place: { x: 600, y: 0 } }], { by: "agent" });
    },
  });
  const bottom = async () => {
    const b = await s.page.locator("#canvas-sets").boundingBox();
    return b.y + b.height;
  };
  await press(s, "Show me").click();
  await s.page.locator(".is-outlined").waitFor();
  assert.ok((await card(s, 2).boundingBox()).y >= (await bottom()), "the card is below them");
  await card(s, 2).click();
  assert.ok((await s.page.locator(".cv-picks").boundingBox()).y >= (await bottom()), "and so is its bar");
});

test("Fit, a first opening and Enter put no card behind the notices", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)], {
    before(s) {
      for (const x of [40, 80]) change(s, [{ op: "move", id: hex(1), x, y: 0 }], { by: "agent" });
      change(s, [{ op: "add", kind: "text", id: hex(2), text: "Tall", width: 300, height: 1500, place: { x: 600, y: 0 } }], { by: "agent" });
      // As a board nobody has looked at yet: with no view to go back to.
      const file = path.join(store.localDir(rootOf(s)), "ui.json");
      const ui = JSON.parse(fs.readFileSync(file, "utf8"));
      delete ui.views[s.board];
      fs.writeFileSync(file, JSON.stringify(ui));
    },
  });
  const bottom = async () => {
    const b = await s.page.locator("#canvas-sets").boundingBox();
    return b.y + b.height;
  };
  const clearOf = async (n, when) => assert.ok((await card(s, n).boundingBox()).y >= (await bottom()), `${when}: the card is below the notices`);
  assert.equal(await notice(s).count(), 3);
  await clearOf(2, "first opening");
  await s.page.click("#canvas-zoom-in");
  await s.page.click("#canvas-fit");
  await clearOf(2, "Fit");

  await card(s, 1).click();
  const { height } = await s.page.locator("#canvas-sets").boundingBox();
  const b = await card(s, 1).boundingBox();
  const area = await s.page.locator("#canvas-board").boundingBox();
  assert.ok(b.height < height, "the card fits behind them");
  await s.page.mouse.move(EMPTY.x, EMPTY.y);
  await s.page.mouse.wheel(0, b.y - area.y - (height - b.height) / 2);
  await s.page.waitForFunction((at) => document.querySelector(".cv-card.is-selected").getBoundingClientRect().bottom <= at, await bottom());
  await s.page.keyboard.press("Enter");
  await editor(s).waitFor();
  await clearOf(1, "Enter");
});

test("a key pressed as the typed-in board is deleted elsewhere deletes nothing on the board beside it", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  await goTo(s, "Other");
  await card(s, 50).click();
  await s.page.locator(".cv-picks").waitFor();
  await goTo(s, "Board");
  await card(s, 1).dblclick();
  await editor(s).waitFor();
  await s.page.keyboard.type(", mine");
  store.deleteBoard(rootOf(s), s.board);
  await card(s, 50).waitFor();
  await s.page.keyboard.press("Backspace");
  await s.page.waitForTimeout(500);
  assert.equal(nodeOn(s, 50, s.other)?.text, "Card 50");
  assert.equal(await kept(s).getByRole("textbox").inputValue(), "Card 1, mine");
});

for (const away of ["picked another card", "panned away"]) {
  test(`words typed when the lock came are saved, and the card stays shut, once the person has ${away}`, async (t) => {
    const s = await openBoard(t, [text(1, 0, 0), text(2, 400, 0)]);
    await card(s, 1).dblclick();
    await editor(s).waitFor();
    const release = hold(t, s);
    await s.page.keyboard.type(", kept");
    await strip(s).getByText(STRIP).waitFor();
    if (away === "panned away") {
      await s.page.mouse.move(EMPTY.x, EMPTY.y);
      await s.page.mouse.wheel(0, 3000);
    } else await card(s, 2).click();
    await release();
    await strip(s).waitFor({ state: "hidden" });
    await until(() => textOn(s, 1) === "Card 1, kept", 8000);
    assert.equal(textOn(s, 1), "Card 1, kept");
    assert.equal(await editor(s).count(), 0);
    if (away !== "panned away") return;
    await s.page.keyboard.press("Backspace"); // meant for the text
    await s.page.waitForTimeout(500);
    assert.equal(textOn(s, 1), "Card 1, kept", "the card out of sight is still there");
  });
}

test("a card the agent's new notice covers as the lock goes stays shut, and a key leaves it alone", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0), text(2, 600, 0)], {
    before(s) {
      for (const x of [640, 680]) change(s, [{ op: "move", id: hex(2), x, y: 0 }], { by: "agent" });
    },
  });
  await card(s, 1).dblclick();
  await editor(s).waitFor();
  const release = hold(t, s);
  await s.page.keyboard.type(", kept");
  await strip(s).getByText(STRIP).waitFor();
  assert.equal(await notice(s).count(), 2);
  // Its last pixels show below two notices, and are behind the third.
  const { height } = await s.page.locator("#canvas-sets").boundingBox();
  const area = await s.page.locator("#canvas-board").boundingBox();
  const b = await card(s, 1).boundingBox();
  await s.page.mouse.move(EMPTY.x, EMPTY.y);
  await s.page.mouse.wheel(0, b.y + b.height - area.y - height * 1.25);
  await s.page.waitForFunction((at) => document.querySelector(".cv-card.is-selected").getBoundingClientRect().bottom <= at, area.y + height * 1.5);
  changeUnderLock(s, { [hex(2)]: { text: "From the agent" } });
  await release();
  await strip(s).waitFor({ state: "hidden" });
  await until(() => textOn(s, 1) === "Card 1, kept", 8000);
  assert.equal(await notice(s).count(), 3);
  assert.equal(await editor(s).count(), 0);
  await s.page.keyboard.press("Backspace"); // meant for the text
  await s.page.waitForTimeout(500);
  assert.equal(textOn(s, 1), "Card 1, kept");
});

test("words typed when the lock came survive leaving the canvas until the board is opened again", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  await card(s, 1).dblclick();
  await editor(s).waitFor();
  const release = hold(t, s);
  await s.page.keyboard.type(", kept");
  await strip(s).getByRole("button", { name: "Back to the console" }).click();
  await release();
  await show(s.page, 1);
  await until(() => textOn(s, 1) === "Card 1, kept", 8000);
  assert.equal(textOn(s, 1), "Card 1, kept");
});

const typeIn = async (s, words) => {
  await card(s, 1).dblclick();
  await editor(s).waitFor();
  await s.page.keyboard.type(words);
};
const reload = async (s) => {
  await s.page.reload({ waitUntil: "domcontentloaded" });
  await drawn(s.page);
};
const refuseOnce = (s, refused) =>
  s.page.route(/\/board\/ops$/, (route) => route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ ok: false, refused }) }), { times: 1 });

test("words typed without a pause are saved every few seconds", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  await typeIn(s, "!");
  const end = Date.now() + 9000;
  while (Date.now() < end && textOn(s, 1) === "Card 1") {
    await s.page.keyboard.type(".");
    await s.page.waitForTimeout(150);
  }
  assert.match(textOn(s, 1), /^Card 1!\.+$/);
});

for (const closed of [false, true]) {
  test(`words typed right before the page goes away are saved${closed ? ", also with the save of a closed card on its way" : ""}`, async (t) => {
    const s = await openBoard(t, [text(1, 0, 0)]);
    // A save that never reaches the server, as one the browser drops with its page.
    if (closed) await s.page.route(/\/board\/ops$/, () => {});
    await typeIn(s, ", last words");
    if (closed) await s.page.keyboard.press("Escape");
    await s.page.goto("about:blank"); // another origin, so nothing is left to try again
    await until(() => textOn(s, 1) === "Card 1, last words", 5000);
    assert.equal(textOn(s, 1), "Card 1, last words");
  });
}

for (const left of ["the canvas is closed", "its tab is closed", "the board is on show"]) {
  test(`words the lock caught are saved after the page loads again, when ${left}`, async (t) => {
    const s = await openBoard(t, [text(1, 0, 0)]);
    await card(s, 1).dblclick();
    await editor(s).waitFor();
    const release = hold(t, s);
    await s.page.keyboard.type(", kept");
    await strip(s).getByText(STRIP).waitFor();
    if (left === "its tab is closed") await s.page.getByRole("button", { name: "Close Board", exact: true }).click();
    if (left !== "the board is on show") await leave(s);
    await reload(s);
    assert.equal(textOn(s, 1), "Card 1");
    await release();
    await until(() => textOn(s, 1) === "Card 1, kept", 8000);
    assert.equal(textOn(s, 1), "Card 1, kept");
    await until(async () => (await s.page.evaluate(() => localStorage.getItem("p2c-canvas-typed"))) === "{}", 5000);
    assert.equal(await kept(s).count(), 0);
  });
}

for (const refused of ["locked", "stale"]) {
  for (const away of [false, true]) {
    test(`words refused as ${refused} after the card closed are saved by themselves${away ? ", with the canvas closed" : ""}`, async (t) => {
      const s = await openBoard(t, [text(1, 0, 0)]);
      await refuseOnce(s, refused);
      await typeIn(s, ", kept");
      if (away) await leave(s);
      else await s.page.keyboard.press("Escape");
      await until(() => textOn(s, 1) === "Card 1, kept", 8000);
      assert.equal(textOn(s, 1), "Card 1, kept");
      assert.equal(await kept(s).count(), 0);
      assert.equal(await editor(s).count(), 0, "the card stays shut");
    });
  }
}

test("words that cannot be saved once the canvas is closed are shown beside the page, and go along into the canvas", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  await refuseOnce(s, "stale");
  await typeIn(s, ", mine");
  change(s, [{ op: "edit", id: hex(1), text: "Theirs" }]);
  await s.page.click("#canvas-back");
  await kept(s).waitFor();
  assert.equal(await kept(s).getByRole("textbox").inputValue(), "Card 1, mine");
  assert.equal(textOn(s, 1), "Theirs");
  if (await s.page.locator("#canvas-modal").isVisible()) await leave(s);
  assert.equal(await kept(s).isVisible(), true);
  await show(s.page, 1);
  await s.page.locator("#canvas-over .cv-kept").waitFor();
  await kept(s).getByRole("button", { name: "Dismiss" }).click();
  assert.equal(await kept(s).count(), 0);
});

const stillHeld = (page) => page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem("p2c-canvas-typed") ?? "{}")).length);

for (const then of ["the agent's lock comes", "more is typed and the lock comes", "the page loads again"]) {
  test(`refused words of a card that is open again outlive it when ${then}`, async (t) => {
    const s = await openBoard(t, [text(1, 0, 0)]);
    await refuseOnce(s, "stale");
    await typeIn(s, ", first");
    await s.page.keyboard.press("Escape");
    await until(async () => (await stillHeld(s.page)) === 1, 5000);
    await card(s, 1).dblclick(); // within the 2 seconds to the next try
    await editor(s).waitFor();
    if (then === "the page loads again") {
      await s.page.keyboard.type(", second");
      await reload(s);
      await kept(s).waitFor();
      const both = [textOn(s, 1), await kept(s).getByRole("textbox").inputValue()];
      assert.deepEqual(both, ["Card 1, second", "Card 1, first"]);
      return;
    }
    const more = then.startsWith("more");
    const release = hold(t, s);
    if (more) await s.page.keyboard.type(", second");
    await strip(s).getByText(STRIP).waitFor();
    await release();
    if (more) {
      await until(() => textOn(s, 1) === "Card 1, second", 8000);
      assert.equal(textOn(s, 1), "Card 1, second", "the newer words are the card's");
      assert.equal(await kept(s).getByRole("textbox").inputValue(), "Card 1, first");
      return;
    }
    await until(() => textOn(s, 1) === "Card 1, first", 8000);
    assert.equal(textOn(s, 1), "Card 1, first");
  });
}

test("words typed on a card that was opened again before its last save was refused are all saved", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  let refuse;
  const asked = new Promise((go) => s.page.route(/\/board\/ops$/, (route) => go((refuse = route)), { times: 1 }));
  await typeIn(s, ", first");
  await s.page.keyboard.press("Escape");
  await asked;
  await card(s, 1).dblclick();
  await editor(s).waitFor();
  const release = hold(t, s);
  await s.page.keyboard.type(", second");
  // The board is drawn with its lock before the refused save hears of it.
  await refuse.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ ok: false, refused: "locked" }) });
  await strip(s).getByText(STRIP).waitFor();
  await until(async () => (await stillHeld(s.page)) === 1, 3000);
  await release();
  await until(() => textOn(s, 1) === "Card 1, first, second", 8000);
  assert.equal(textOn(s, 1), "Card 1, first, second");
  assert.equal(await kept(s).count(), 0);
});

// Words typed, the card closed and opened again before their save is answered.
async function openedAgainBeforeRefusal(t) {
  const s = await openBoard(t, [text(1, 0, 0)]);
  let refuse;
  const asked = new Promise((go) => s.page.route(/\/board\/ops$/, (route) => go((refuse = route)), { times: 1 }));
  await typeIn(s, ", first");
  await s.page.keyboard.press("Escape");
  await asked;
  await card(s, 1).dblclick();
  await editor(s).waitFor();
  return { s, refuse: () => refuse.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ ok: false, refused: "stale" }) }) };
}

test("refused words outlive a lock that closes the card they were opened again in, nothing more typed", async (t) => {
  const { s, refuse } = await openedAgainBeforeRefusal(t);
  await refuse();
  assert.ok(await until(async () => (await stillHeld(s.page)) === 1, 3000), "the refused words are held");
  const release = hold(t, s);
  await strip(s).getByText(STRIP).waitFor();
  assert.equal(await stillHeld(s.page), 1, "the lock did not drop them");
  await release();
  await until(() => textOn(s, 1) === "Card 1, first", 8000);
  assert.equal(textOn(s, 1), "Card 1, first");
});

test("refused words are let go of once a later save of the card stands for them", async (t) => {
  const { s, refuse } = await openedAgainBeforeRefusal(t);
  await refuse();
  assert.ok(await until(async () => (await stillHeld(s.page)) === 1, 3000), "the refused words are held");
  await s.page.keyboard.type(", second");
  await until(() => textOn(s, 1) === "Card 1, first, second", 8000);
  assert.ok(await until(async () => (await stillHeld(s.page)) === 0, 3000), "the later save stands for them");
  await s.page.keyboard.press("Escape");
  await s.page.waitForTimeout(2500); // past the next try
  assert.equal(textOn(s, 1), "Card 1, first, second");
  assert.equal(await kept(s).count(), 0, "no box for words that are on the card");
});

test("held words on their way to the board are sent again as the page goes away", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  let sent = 0;
  await s.page.route(/\/board\/ops$/, () => void sent++); // never answered
  await refuseOnce(s, "stale");
  await typeIn(s, ", kept");
  await s.page.keyboard.press("Escape");
  assert.ok(await until(() => sent === 1, 8000), "the second try is on its way");
  await s.page.goto("about:blank");
  await until(() => textOn(s, 1) === "Card 1, kept", 5000);
  assert.equal(textOn(s, 1), "Card 1, kept");
});

test("a second window does not write held words back once the first has dealt with them", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  await card(s, 1).dblclick();
  await editor(s).waitFor();
  const release = hold(t, s);
  await s.page.keyboard.type(", mine");
  await strip(s).getByText(STRIP).waitFor();
  const other = await s.context.newPage();
  let tries = 0;
  await other.route(/\/board\/typed$/, (route) => (tries++, route.abort()));
  await other.goto(s.page.url(), { waitUntil: "domcontentloaded" });
  assert.ok(await until(() => tries > 0, 10000), "the second window has them too");
  await release();
  assert.ok(await until(() => textOn(s, 1) === "Card 1, mine", 8000));
  await s.page.keyboard.press("Escape");
  change(s, [{ op: "edit", id: hex(1), text: "Card 1" }]); // and taken out again
  await other.unroute(/\/board\/typed$/);
  await other.waitForTimeout(4500); // two tries
  assert.equal(textOn(s, 1), "Card 1");
});

test("a stuck lock can be taken back once it is 20 seconds old", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  hold(t, s);
  await strip(s).getByText(STRIP).waitFor();
  const back = strip(s).getByRole("button", { name: "Take the board back" });
  assert.equal(await back.count(), 0);
  agoBy(s, 18000);
  await back.waitFor();
  await back.click();
  await strip(s).waitFor({ state: "hidden" });
  assert.equal(fs.existsSync(lockFile(s)), false);
  assert.deepEqual((await waits(tool(s, "Note"))).slice(0, 2), [false, null]);
});

test("a set shows as a dot and a notice; Show me outlines it, Undo leaves what changed since, Put it back reverses it", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  const dot = s.page.locator("#canvas-tabs .cv-tab.is-on .cv-dot");
  apply(s, [{ op: "add", kind: "text", id: hex(11), text: "Open questions", place: { x: 1500, y: 0 } }, { op: "add", kind: "text", id: hex(12), text: "Formats", place: { x: 1900, y: 0 } }, { op: "delete", id: hex(1) }]);
  const line = notice(s).locator(".cv-set-line");
  await line.waitFor();
  assert.match(await line.textContent(), /^The agent added 2 cards, removed 1, \d{1,2}:\d\d$/);
  assert.equal(await dot.count(), 1);
  await line.click();
  assert.deepEqual((await notice(s).locator("li").allTextContents()).sort(), ["Added: Formats", "Added: Open questions", "Removed: Card 1"]);

  await press(s, "Show me").click();
  await s.page.waitForFunction(() => document.querySelectorAll(".cv-card.is-outlined").length === 2);
  const area = await s.page.locator("#canvas-board").boundingBox();
  const box = await card(s, 12).boundingBox();
  assert.ok(box.x >= area.x && box.x + box.width <= area.x + area.width, "it is in view");
  await notice(s).getByText("Removed: Card 1", { exact: true }).last().waitFor();
  await dot.waitFor({ state: "detached" });
  await until(() => store.readUi(rootOf(s)).seen[s.board] === read(s).sets[0].at, 5000);
  assert.equal(store.readUi(rootOf(s)).seen[s.board], read(s).sets[0].at);
  await s.page.keyboard.press("Escape");
  assert.equal(await s.page.locator(".is-outlined").count(), 0);
  await press(s, "Show me").click();
  await s.page.mouse.click(EMPTY.x, EMPTY.y);
  assert.equal(await s.page.locator(".is-outlined").count(), 0, "a click on the board ends it too");

  change(s, [{ op: "edit", id: hex(11), text: "Open questions, mine" }]);
  await card(s, 11).getByText("mine").waitFor();
  await press(s, "Undo").click();
  await notice(s).getByText("Undone: added 2 cards, removed 1").waitFor();
  await notice(s).getByText("1 card kept because you changed it: Open questions, mine").waitFor();
  assert.deepEqual(read(s).board.nodes.map((n) => n.id).sort(), [hex(1), hex(11)]);
  assert.deepEqual(await waits(press(s, "Put it back")), [false, "true", "The cards involved have changed since."]);
  await notice(s).getByRole("button", { name: "Dismiss" }).click();
  assert.equal(await notice(s).count(), 0);
});

test("Put it back restores an undone set, and grays out once the person changes one of its cards", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  apply(s, [{ op: "move", id: hex(1), x: 200, y: 200 }]);
  await press(s, "Undo").click();
  await press(s, "Put it back").click();
  await press(s, "Undo").waitFor();
  assert.equal(nodeOn(s, 1).x, 200);
  await press(s, "Undo").click();
  await press(s, "Put it back").waitFor();
  assert.equal((await waits(press(s, "Put it back")))[1], null);
  await drag(s, card(s, 1), 100, 100);
  await s.page.waitForFunction(() => [...document.querySelectorAll(".cv-set button")].some((b) => b.textContent === "Put it back" && b.getAttribute("aria-disabled") === "true"));
  assert.equal(nodeOn(s, 1).x, 100);
});

test("an Undo from an older copy is refused, and says to try again", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  apply(s, [{ op: "move", id: hex(1), x: 200, y: 200 }]);
  await press(s, "Undo").waitFor();
  await s.page.route(/\/board\/undo$/, (route) => route.fulfill({ status: 409, contentType: "application/json", body: '{"ok":false,"refused":"stale"}' }), { times: 1 });
  await press(s, "Undo").click();
  await s.page.locator("#canvas-note", { hasText: "The board changed in the meantime. Try again." }).waitFor();
  await press(s, "Undo").click();
  await notice(s).getByText("Undone: moved 1 card").waitFor();
  assert.equal(nodeOn(s, 1).x, 0);
});

test("a set the agent stopped partway says so and can be undone; at most three notices show", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)], {
    before(s) {
      for (const x of [40, 80, 120, 160]) change(s, [{ op: "move", id: hex(1), x, y: 0 }], { by: "agent" });
      store.markUnfinished(rootOf(s), s.board, read(s).sets[0].id);
    },
  });
  await notice(s).first().getByText(/^The agent stopped partway: moved 1 card, \d/).waitFor();
  assert.equal(await notice(s).count(), 3);
  await s.page.getByText("and 1 more").waitFor();
  await press(s, "Undo").click();
  await notice(s).getByText("Undone: moved 1 card").waitFor();
  assert.equal(nodeOn(s, 1).x, 120);
  assert.equal(await s.page.locator("#canvas-tabs .cv-tab.is-on .cv-dot").count(), 1, "three are still to be looked at");
  for (let left = 4; left > 0; left--) {
    await notice(s).first().getByRole("button", { name: "Dismiss" }).click();
    await s.page.waitForFunction((n) => document.querySelectorAll(".cv-set").length === Math.min(n, 3), left - 1);
  }
  assert.equal(await s.page.locator("#canvas-tabs .cv-tab.is-on .cv-dot").count(), 0);
});

test("a board that is not the one on show gets the dot, and its notice when it is opened", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  await goTo(s, "Other");
  apply(s, [{ op: "move", id: hex(1), x: 200, y: 200 }]);
  await s.page.locator("#canvas-tabs .cv-tab:not(.is-on) .cv-dot").waitFor();
  assert.equal(await notice(s).count(), 0);
  await goTo(s, "Board");
  await notice(s).getByText(/^The agent moved 1 card/).waitFor();
});

test("a board of a newer Plan2Code says so, and is read only", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)], {
    before(s) {
      const { file } = read(s);
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      raw.plan2code.version = 2;
      fs.writeFileSync(file, JSON.stringify(raw));
    },
  });
  const line = "This board was saved by a newer Plan2Code. Update to edit it.";
  await strip(s).getByText(line).waitFor();
  assert.deepEqual([await strip(s).locator(".cv-spin").count(), await strip(s).getByRole("button").count()], [0, 0]);
  assert.deepEqual(await waits(tool(s, "Note")), [false, "true", line]);
  const was = await view(s);
  await drag(s, card(s, 1), 50, 0);
  assert.equal((await view(s)).x, was.x + 50);
  await card(s, 1).dblclick();
  assert.equal(await editor(s).count(), 0);
  assert.equal(nodeOn(s, 1).x, 0);
});

test("with no agent running, a board is edited by hand and a set is undone and put back", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)], {
    clock: true,
    async before(s) {
      change(s, [{ op: "move", id: hex(1), x: 300, y: 0 }], { by: "agent" });
      // Nobody has collected from the session for so long that the page says there is no agent.
      await s.page.locator("nav").getByRole("button", { name: "Ask", exact: true }).click();
      await s.page.clock.fastForward(200_000);
      await s.page.waitForFunction((line) => document.body.innerText.includes(line), CHAT_OFFLINE_TEXT);
    },
  });
  await press(s, "Undo").click();
  await press(s, "Put it back").click();
  await press(s, "Undo").waitFor();
  assert.equal(nodeOn(s, 1).x, 300);
  await tool(s, "Text card").click();
  await editor(s).waitFor();
  await s.page.keyboard.type("By hand");
  await s.page.keyboard.press(`${MOD}+Enter`);
  await until(() => read(s).board.nodes.some((n) => n.text === "By hand"), 8000);
  assert.ok(read(s).board.nodes.some((n) => n.text === "By hand"));
});

test("Ask opens 280 wide beside the board and folds away, the middle of the view stays, and the choice is remembered", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  await s.page.setViewportSize({ width: 960, height: 600 });
  const widths = async () => [(await s.page.locator("#canvas-board").boundingBox()).width, (await asking(s).isVisible()) ? (await asking(s).boundingBox()).width : 0];
  assert.deepEqual(await widths(), [912, 0]);
  assert.equal(await composers(s), 0);
  const was = await view(s);
  await openAsk(s);
  assert.deepEqual(await widths(), [632, 280]);
  assert.deepEqual(await view(s), { x: was.x - 140, y: was.y });
  assert.equal(await asking(s).evaluate((n) => n.scrollWidth > n.clientWidth), false);
  await leave(s);
  assert.equal(await composers(s), 0);
  await show(s.page, 1);
  await asking(s).locator("#ask-input").waitFor();
  assert.deepEqual(await widths(), [632, 280]);
  await asking(s).getByRole("button", { name: "Fold Ask away" }).click();
  assert.deepEqual(await widths(), [912, 0]);
  assert.deepEqual(await view(s), was);
  assert.equal(await composers(s), 0);
  await until(() => store.readUi(rootOf(s)).askOpen === false, 5000);
  await leave(s);
  await show(s.page, 1);
  assert.deepEqual(await widths(), [912, 0]);
});

test("one conversation in two places: each shows what was typed in the other, with one composer, and only the panel's messages name the board", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0), text(2, 400, 0)]);
  await leave(s);
  await askTab(s);
  assert.equal(await s.page.locator("main .ask-starter").count() > 0, true);
  assert.equal((await ask(s, "From the console")).board, undefined);

  await show(s.page, 2);
  assert.equal(await composers(s), 0, "folded: it is not left behind the canvas either");
  await openAsk(s);
  assert.equal(await composers(s), 1);
  await asking(s).getByText("From the console").waitFor();
  await asking(s).getByText("Ask about this board").waitFor();
  await asking(s).getByText("About: Board", { exact: true }).waitFor();
  await card(s, 1).click();
  await card(s, 2).click({ modifiers: ["Shift"] });
  await s.page.waitForFunction(() => document.querySelectorAll(".cv-card.is-selected").length === 2);
  const { board } = await ask(s, "From the board");
  assert.deepEqual(board, { id: s.board, title: "Board", path: read(s).file, selected: [{ id: hex(1), title: "Card 1" }, { id: hex(2), title: "Card 2" }], selectedCount: 2 });
  assert.equal(await textOf(asking(s).locator(".ask-row.person", { hasText: "From the board" }).locator(".ask-board")), "Board");
  assert.match(s.wait().reply, /Quick question \(\d+\): From the board\n  Board: Board \(id [0-9a-f]{16}, .+\.canvas\)\n  Selected: Card 1 \(0{15}1\), Card 2 \(0{15}2\)/);
  s.post({ chat: { replies: [{ re: (await ask(s, "And this?")).seq, md: "Answered here." }] } });
  await asking(s).getByText("Answered here.").waitFor();

  await goTo(s, "Other");
  await asking(s).getByText("About: Other", { exact: true }).waitFor();
  await s.page.locator("#ask-input .cm-content").click();
  await s.page.keyboard.press("Escape");
  assert.equal(await s.page.evaluate(() => document.activeElement.id), "canvas-board", "Escape leaves Ask, not the canvas");

  await leave(s);
  assert.equal(await composers(s), 1);
  await s.page.locator("main").getByText("Answered here.").waitFor();
  assert.equal(await textOf(s.page.locator("main .ask-board").first()), "Board");
  await s.page.locator("main").getByText("Ask anything about this project").waitFor();
  assert.equal((await ask(s, "Console again")).board, undefined);
});

test("with no message yet the panel offers no starter questions, and 25 selected cards are sent as 20 and a count", async (t) => {
  const many = Array.from({ length: 25 }, (_, i) => text(i + 1, (i % 5) * 340, Math.floor(i / 5) * 200));
  const s = await openBoard(t, many);
  await openAsk(s);
  assert.equal(await s.page.locator(".ask-starter:not([data-ask])").count(), 0);
  await s.page.locator("#canvas-board").focus();
  await s.page.keyboard.press(`${MOD}+a`);
  await s.page.waitForFunction(() => document.querySelectorAll(".cv-card.is-selected").length === 25);
  const { board } = await ask(s, "All of these");
  assert.deepEqual([board.selected.length, board.selectedCount], [20, 25]);
});

test("a set is one line in Ask in both places: it names its cards, and its Undo turns into Put it back", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  await openAsk(s);
  apply(s, [{ op: "add", kind: "text", id: hex(11), text: "Open questions", place: { x: 0, y: 400 } }, { op: "move", id: hex(1), x: 200, y: 0 }]);
  const line = () => changeRow(s).locator(".ask-change-line");
  await asking(s).getByText("Added 1 card, moved 1 on Board", { exact: true }).waitFor();
  assert.equal(await changeRow(s).count(), 1);
  assert.equal(await textOf(changeRow(s).locator(".ask-text")), "Laid it out");
  assert.equal(await changeRow(s).getByRole("button", { name: "Open board" }).count(), 0);
  await line().click();
  assert.deepEqual((await changeRow(s).locator("li").allTextContents()).sort(), ["Added: Open questions", "Moved: Card 1"]);
  await goTo(s, "Other");
  await changeRow(s).getByRole("button", { name: "Open board" }).click();
  await s.page.waitForFunction(() => document.querySelector('#canvas-tabs [aria-selected="true"]')?.textContent === "Board");
  assert.equal(await s.page.evaluate(() => document.activeElement.dataset.focus), `tab:${s.board}`, "the keyboard goes to the tab");

  change(s, [{ op: "edit", id: hex(11), text: "Open questions, mine" }]);
  await card(s, 11).getByText("mine").waitFor();
  await changeRow(s).getByRole("button", { name: "Undo", exact: true }).click();
  await changeRow(s).getByText("Undone: added 1 card, moved 1 on Board").waitFor();
  await changeRow(s).getByText("1 card kept because you changed it: Open questions, mine").waitFor();
  await notice(s).getByText("Undone: added 1 card, moved 1").waitFor();
  assert.deepEqual([nodeOn(s, 1).x, Boolean(nodeOn(s, 11))], [0, true]);
  assert.deepEqual((await waits(changeRow(s).getByRole("button", { name: "Put it back", exact: true }))).slice(1), ["true", "The cards involved have changed since."]);

  // With the canvas closed: a set that lands meanwhile, on a board no tab has loaded.
  await leave(s);
  await askTab(s);
  await s.page.locator("main .ask-row.change").waitFor();
  apply(s, [{ op: "add", kind: "text", id: hex(60), text: "Second", place: { x: 0, y: 400 } }], s.other);
  const second = s.page.locator("main .ask-row.change", { hasText: "on Other" });
  await second.getByText("Added 1 card on Other", { exact: true }).waitFor();
  await second.getByRole("button", { name: "Undo", exact: true }).click();
  await second.getByRole("button", { name: "Put it back", exact: true }).waitFor();
  assert.equal(nodeOn(s, 60, s.other), undefined);
  assert.equal(await s.page.evaluate(() => document.activeElement.textContent), "Put it back", "the keyboard stays on the button");
  await second.getByRole("button", { name: "Put it back", exact: true }).click();
  await second.getByRole("button", { name: "Undo", exact: true }).waitFor();
  assert.equal(nodeOn(s, 60, s.other).text, "Second");
  assert.equal(await second.getByRole("button", { name: "Open board" }).count(), 0, "only beside a board");

  await s.page.locator("main").getByRole("button", { name: "New conversation" }).click();
  await changeRow(s).first().waitFor({ state: "detached" });
  assert.equal(await changeRow(s).count(), 0, "the lines go with the conversation");
});

test("the Delete key on a button in Ask deletes no selected card", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  await openAsk(s);
  await card(s, 1).click();
  await asking(s).getByRole("button", { name: "New conversation" }).focus();
  await s.page.keyboard.press("Delete");
  await s.page.waitForTimeout(500);
  assert.ok(nodeOn(s, 1));
});

test("with no agent the panel closes its box as the console's Ask does, and a line's Undo still works", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)], {
    clock: true,
    async before(s) {
      change(s, [{ op: "move", id: hex(1), x: 300, y: 0 }], { by: "agent" });
      await askTab(s);
      await s.page.clock.fastForward(200_000);
      await s.page.waitForFunction((line) => document.body.innerText.includes(line), CHAT_OFFLINE_TEXT);
    },
  });
  await openAsk(s);
  await asking(s).getByText(CHAT_OFFLINE_TEXT).waitFor();
  assert.equal(await asking(s).locator("#ask-input.is-disabled").count(), 1);
  assert.equal(await asking(s).getByRole("button", { name: "Send" }).isDisabled(), true);
  await changeRow(s).getByRole("button", { name: "Undo", exact: true }).click();
  await changeRow(s).getByRole("button", { name: "Put it back", exact: true }).waitFor();
  assert.equal(nodeOn(s, 1).x, 0);
  await asking(s).getByRole("button", { name: "Fold Ask away" }).click();
  await s.page.click("#canvas-ask-open");
  await changeRow(s).getByText("Undone: moved 1 card on Board").waitFor();
});

test("the agent-less setup page's canvas has no Ask button", async (t) => {
  const s = await openSession(await suite.browser(), { t, workflow: "setup" });
  await s.page.click("#btn-canvas");
  await s.page.locator("#canvas-modal").waitFor();
  assert.equal(await s.page.locator("#canvas-ask-open").isVisible(), false);
});

test("Open board pressed before the tabs are back keeps the other open tabs", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  apply(s, [{ op: "add", kind: "text", id: hex(60), text: "Hi", place: { x: 0, y: 0 } }], s.other);
  await openAsk(s);
  await changeRow(s).getByRole("button", { name: "Open board" }).waitFor();
  await leave(s);
  const had = store.readUi(rootOf(s)).open;
  let letGo;
  const held = new Promise((done) => (letGo = done));
  await s.page.route(/\/boards(\?|$)/, async (route) => {
    await held;
    await route.continue();
  });
  await s.page.click("#btn-canvas");
  if (!(await asking(s).isVisible())) await s.page.click("#canvas-ask-open");
  await changeRow(s).getByRole("button", { name: "Open board" }).click();
  await s.page.waitForTimeout(500);
  assert.deepEqual(store.readUi(rootOf(s)).open, had);
  letGo();
  await s.page.locator("#canvas-tabs [aria-selected='true']").waitFor();
  assert.deepEqual(store.readUi(rootOf(s)).open, had);
});

test("a line that lands between messages leaves the rows around it as they are, and a refusal goes once the set is undone elsewhere", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  await openAsk(s);
  await ask(s, "First");
  // The line comes late: the list is held back until the message after it is in.
  let letGo;
  const held = new Promise((done) => (letGo = done));
  await s.page.route(/\/boards(\?|$)/, async (route) => {
    await held;
    await route.continue();
  });
  apply(s, [{ op: "add", kind: "text", id: hex(60), text: "Hi", place: { x: 0, y: 400 } }]);
  await s.page.waitForTimeout(50);
  await ask(s, "Second");
  await s.page.evaluate(() => document.querySelectorAll(".ask-row.person").forEach((row) => (row.mine = true)));
  letGo();
  await changeRow(s).waitFor();
  const rows = await s.page.evaluate(() => [...document.querySelectorAll(".ask-list > .ask-row")].map((row) => [row.classList.contains("change"), Boolean(row.mine)]));
  assert.deepEqual(rows, [[false, true], [true, false], [false, true]]);

  await s.page.route(/\/board\/undo/, (route) => route.fulfill({ status: 409, contentType: "application/json", body: '{"ok":false,"refused":"stale"}' }));
  await changeRow(s).getByRole("button", { name: "Undo", exact: true }).click();
  await changeRow(s).locator(".ask-change-note").waitFor();
  await s.page.unroute(/\/board\/undo/);
  await notice(s).getByRole("button", { name: "Undo", exact: true }).click();
  await changeRow(s).getByText("Undone: added 1 card on Board").waitFor();
  assert.equal(await changeRow(s).locator(".ask-change-note").count(), 0);
});

test("a file Ask cannot take is named under its box beside the board, and the line goes with the next one", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  await openAsk(s);
  const give = (name) => asking(s).locator('input[type="file"]').first().setInputFiles({ name, mimeType: "application/octet-stream", buffer: Buffer.from("x") });
  await give("tool.exe");
  await asking(s).locator(".ask-error", { hasText: "tool.exe" }).waitFor();
  await give("notes.txt");
  await asking(s).locator(".ask-error").waitFor({ state: "detached" });
});

test("a set that stopped partway keeps its line in Ask while the agent changes that board again", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  await openAsk(s);
  apply(s, [{ op: "add", kind: "text", id: hex(60), text: "Hi", place: { x: 0, y: 400 } }]);
  await changeRow(s).waitFor();
  store.markUnfinished(rootOf(s), s.board, read(s).sets[0].id);
  hold(t, s);
  await strip(s).getByText(STRIP).waitFor();
  const undo = changeRow(s).getByRole("button", { name: "Undo", exact: true });
  await s.page.waitForFunction((why) => [...document.querySelectorAll(".ask-row.change button")].some((b) => b.title === why || b.dataset.tip === why || b.getAttribute("aria-disabled") === "true"), WAIT);
  assert.equal(await undo.count(), 1);
});
