// Page tests for what is on a canvas board: pan, zoom and selection, text
// cards, notes and web links, editing in place, the selected card's controls,
// placeholders, a refused save, cards out of view left undrawn, arrows, regions
// with their layouts, pictures, and the tools under More.
// Run with:
// npm run test:page -- scripts/test-web-console-page-canvas-board.mjs
//
// Boards are made through the store, in the file's throwaway BOARDS_DIR, and
// read back from their files. The dialog around the board is
// test-web-console-page-canvas.mjs's.

import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { drawn, openSession, pageSuite, styleOf } from "./page-test-helpers.mjs";
import { until } from "./web-console-test-helpers.mjs";

// Loaded after the helpers, which point it at the throwaway folder.
const store = await import("../src/web-console/board-store.mjs");

const suite = pageSuite(test);
const QUESTION = { items: [{ id: "q1", kind: "text", title: "What to call it", body: "A short name." }], agent: { status: "waiting" } };
const MOD = process.platform === "darwin" ? "Meta" : "Control";

const rootOf = (s) => fs.realpathSync.native(s.project);
const hex = (n) => n.toString(16).padStart(16, "0");
const text = (n, x, y, more = {}) => ({ op: "add", kind: "text", id: hex(n), text: `Card ${n}`, place: { x, y }, ...more });

const change = (s, ops) => store.saveOps(rootOf(s), s.board, { fingerprint: store.readBoard(rootOf(s), s.board).fingerprint, ops, by: "page" });
const fileOf = (s) => store.listBoards(rootOf(s)).find((b) => b.id === s.board).file;
const lines = (s) => fs.readFileSync(fileOf(s), "utf8").split("\n");
const nodes = (s) => JSON.parse(fs.readFileSync(fileOf(s), "utf8")).nodes;
const nodeOn = (s, n) => nodes(s).find((x) => x.id === hex(n));

// Waits for the file to say so; a read that lands mid-save is taken again.
async function saved(s, ok, what) {
  const holds = () => {
    try {
      return Boolean(ok(nodes(s)));
    } catch {
      return false;
    }
  };
  await until(holds, 8000);
  assert.ok(holds(), what ?? `the file never came to it: ${JSON.stringify(nodes(s))}`);
}

const card = (s, n) => s.page.locator(`.cv-card[data-id="${hex(n)}"]`);
const picked = (s) => s.page.locator(".cv-card.is-selected").evaluateAll((all) => all.map((c) => parseInt(c.dataset.id, 16)));
const view = (s) => s.page.evaluate(() => {
  const m = new DOMMatrix(document.querySelector(".cv-layer").style.transform);
  return { x: m.e, y: m.f, z: m.a };
});
const tool = (s, name) => s.page.locator("#canvas-tools").getByRole("button", { name, exact: true });
const picks = (s, name) => s.page.locator(".cv-picks").getByRole("button", { name, exact: true });

// The middle of the board area, and of empty board near its left bottom corner.
const EMPTY = { x: 120, y: 700 };

// A session with one board holding `ops`, open at full size with the board's origin at 100, 100 of the board area.
async function openBoard(t, ops, { noEvents = false } = {}) {
  const s = await openSession(await suite.browser(), { t, workflow: "plan", payload: QUESTION });
  s.board = store.createBoard(rootOf(s), { title: "Board" }).board.meta.id;
  if (ops.length) change(s, ops);
  store.saveUi(rootOf(s), { open: [s.board], last: s.board, views: { [s.board]: { x: 100, y: 100, z: 1 } } });
  if (noEvents) {
    await s.page.route(/\/events(\?|$)/, (route) => route.abort());
    await s.page.reload({ waitUntil: "domcontentloaded" });
    await drawn(s.page);
  }
  await s.page.click("#btn-canvas");
  await s.page.waitForFunction((n) => document.querySelectorAll(".cv-card, .cv-region").length === n && !document.getElementById("canvas-fit").disabled, ops.filter((o) => o.op === "add").length);
  assert.deepEqual(await view(s), { x: 100, y: 100, z: 1 }, "it opens where the person last looked");
  return s;
}

async function dragBy(s, from, dx, dy, { shift = false } = {}) {
  if (shift) await s.page.keyboard.down("Shift");
  await s.page.mouse.move(from.x, from.y);
  await s.page.mouse.down();
  await s.page.mouse.move(from.x + dx / 2, from.y + dy / 2, { steps: 3 });
  await s.page.mouse.move(from.x + dx, from.y + dy, { steps: 3 });
  await s.page.mouse.up();
  if (shift) await s.page.keyboard.up("Shift");
}

const middleOf = async (locator) => {
  const b = await locator.boundingBox();
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
};

test("a drag on empty board pans; Shift and drag selects; Shift and click adds; a click on nothing clears", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0), text(2, 400, 0), text(3, 0, 300)]);
  await dragBy(s, EMPTY, 60, -40);
  assert.deepEqual(await view(s), { x: 160, y: 60, z: 1 });
  assert.deepEqual(await picked(s), []);

  // From left of the first card, across it and into the second.
  const one = await card(s, 1).boundingBox();
  await dragBy(s, { x: one.x - 20, y: one.y + 40 }, 460, 60, { shift: true });
  assert.deepEqual(await picked(s), [1, 2]);
  assert.deepEqual(await view(s), { x: 160, y: 60, z: 1 }, "it did not pan");
  await card(s, 3).click({ modifiers: ["Shift"] });
  assert.deepEqual(await picked(s), [1, 2, 3]);
  await card(s, 1).click({ modifiers: ["Shift"] });
  assert.deepEqual(await picked(s), [2, 3]);
  await card(s, 1).click();
  assert.deepEqual(await picked(s), [1]);
  await s.page.mouse.click(EMPTY.x, EMPTY.y);
  assert.deepEqual(await picked(s), []);
});

test("the wheel pans, Ctrl plus wheel and a pinch zoom toward the pointer, and the page never does either", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0), text(2, 0, 300, { text: Array(60).fill("A long card.").join("\n\n") })]);
  await s.page.evaluate(() => {
    window.__wheels = [];
    addEventListener("wheel", (e) => window.__wheels.push(e.defaultPrevented));
  });
  await s.page.mouse.move(800, 500);
  await s.page.mouse.wheel(30, 50);
  await s.page.waitForFunction(() => window.__wheels.length === 1);
  assert.deepEqual(await view(s), { x: 70, y: 50, z: 1 });

  const under = async () => {
    const v = await view(s);
    const area = await s.page.locator("#canvas-board").boundingBox();
    return { x: (800 - area.x - v.x) / v.z, y: (500 - area.y - v.y) / v.z, z: v.z };
  };
  const before = await under();
  await s.page.keyboard.down("Control");
  await s.page.mouse.wheel(0, -100);
  await s.page.keyboard.up("Control");
  await s.page.waitForFunction(() => window.__wheels.length === 2);
  const after = await under();
  assert.ok(after.z > 1.1, `zoomed in: ${after.z}`);
  assert.ok(Math.abs(after.x - before.x) * after.z < 1 && Math.abs(after.y - before.y) * after.z < 1, "the point under the pointer stays");
  assert.equal(await s.page.locator("#canvas-zoom-at").textContent(), `${Math.round(after.z * 100)}%`);
  assert.deepEqual(await s.page.evaluate(() => window.__wheels), [true, true]);
  assert.deepEqual(await s.page.evaluate(() => [scrollX, scrollY, visualViewport.scale]), [0, 0, 1]);

  // WebKit's own pinch events, which no other browser sends.
  const pinched = await s.page.evaluate(() => {
    const board = document.getElementById("canvas-board");
    const send = (type, scale) => {
      const e = Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 800, clientY: 500 }), { scale });
      board.dispatchEvent(e);
      return e.defaultPrevented;
    };
    return [send("gesturestart", 1), send("gesturechange", 1.2), send("gesturechange", 1.5), send("gestureend", 1.5)];
  });
  assert.deepEqual(pinched, [true, true, true, true]);
  const pinch = await under();
  assert.ok(Math.abs(pinch.z / after.z - 1.5) < 0.01);
  assert.ok(Math.abs(pinch.x - before.x) < 1 && Math.abs(pinch.y - before.y) < 1);

  // Over a long card the wheel scrolls it, and pans once it is at its end.
  await s.page.click("#canvas-fit");
  const body = card(s, 2).locator(".cv-card-body");
  const at = await middleOf(card(s, 2));
  await s.page.mouse.move(at.x, at.y);
  await s.page.waitForTimeout(300); // past the last pan
  const still = await view(s);
  await s.page.mouse.wheel(0, 120);
  await s.page.waitForFunction(() => window.__wheels.length === 3);
  assert.equal(await body.evaluate((b) => b.scrollTop), 120);
  assert.deepEqual(await view(s), still);
  await s.page.mouse.wheel(0, 100000);
  await s.page.waitForFunction(() => window.__wheels.length === 4);
  assert.deepEqual(await view(s), still);
  await s.page.mouse.wheel(0, 80);
  await s.page.waitForFunction(() => window.__wheels.length === 5);
  assert.equal((await view(s)).y, still.y - 80);
});

test("Fit frames every card, the zoom buttons step, and the place is remembered", async (t) => {
  const s = await openBoard(t, [text(1, -900, -400), text(2, 1800, 1200)]);
  await s.page.click("#canvas-fit");
  const area = await s.page.locator("#canvas-board").boundingBox();
  for (const n of [1, 2]) {
    const b = await card(s, n).boundingBox();
    assert.ok(b.x >= area.x + 39 && b.y >= area.y + 39 && b.x + b.width <= area.x + area.width - 39 && b.y + b.height <= area.y + area.height - 39, `card ${n} is in view`);
  }
  const { z } = await view(s);
  await s.page.click("#canvas-zoom-in");
  assert.ok(Math.abs((await view(s)).z / z - 1.25) < 1e-3);
  await s.page.click("#canvas-zoom-out");
  await s.page.click("#canvas-zoom-out");
  const last = await view(s);
  assert.ok(Math.abs(last.z / z - 0.8) < 1e-3);
  await until(() => Math.abs(store.readUi(rootOf(s)).views[s.board].z - last.z) < 1e-3, 5000);
  await s.page.click("#canvas-back");
  await s.page.click("#btn-canvas");
  await card(s, 1).waitFor();
  assert.deepEqual(await view(s), last);
});

test("the strip adds a text card, typed in place and saved; a note is one tool away", async (t) => {
  const s = await openBoard(t, []);
  assert.equal(await tool(s, "Text card").getAttribute("title"), "Text card. Drag the board to move around. Shift and drag selects.");
  await tool(s, "Text card").click();
  await s.page.locator(".cv-card.is-editing .cm-content").waitFor();
  await s.page.keyboard.type("Plan the **export**");
  await saved(s, (all) => all[0].text === "Plan the **export**", "saved while still typing, a second after the last key");
  await s.page.keyboard.type(" soon");
  await s.page.keyboard.press("Escape");
  await s.page.locator(".cv-card strong", { hasText: "export" }).waitFor();
  await saved(s, (all) => all[0].text === "Plan the **export** soon");
  assert.deepEqual([nodes(s)[0].width, nodes(s)[0].height], [320, 200]);
  assert.equal(await s.page.locator("#canvas-modal").evaluate((d) => d.open), true, "Escape closed only the editor");

  await tool(s, "Note").click();
  await s.page.locator(".cv-card.is-editing .cm-content").waitFor();
  await s.page.keyboard.type("Ask Ana");
  await s.page.keyboard.press(`${MOD}+Enter`);
  await s.page.locator(".cv-card.is-note", { hasText: "Ask Ana" }).waitFor();
  await saved(s, (all) => all.length === 2 && all[1].text === "Ask Ana" && all[1].p2cLook === "note");
  const [a, b] = nodes(s);
  assert.ok(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y, "beside the first, not over it");

  // A double-click opens it again; a click outside keeps what was typed.
  await s.page.locator(".cv-card.is-note").dblclick();
  await s.page.locator(".cv-card.is-editing .cm-content").waitFor();
  await s.page.keyboard.type(" today");
  await s.page.mouse.click(EMPTY.x, EMPTY.y);
  await saved(s, (all) => all[1].text === "Ask Ana today");
  assert.equal(await s.page.locator(".is-editing").count(), 0);
});

test("a card typed in when the canvas is left is saved", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  await card(s, 1).click();
  await s.page.keyboard.press("Enter");
  await s.page.locator(".cv-card.is-editing .cm-content").waitFor();
  await s.page.keyboard.type(" and more");
  await s.page.click("#canvas-back");
  await saved(s, () => nodeOn(s, 1).text === "Card 1 and more");
});

test("a card becomes a note and back, takes a color and a size, and is deleted", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0), text(2, 400, 0, { width: 500 }), text(3, 0, 300)]);
  await card(s, 1).click();
  await picks(s, "Note").click();
  await saved(s, () => nodeOn(s, 1).p2cLook === "note" && nodeOn(s, 1).width === 200);
  assert.match(await card(s, 1).getAttribute("class"), /is-note/);
  await picks(s, "Card").click();
  await saved(s, () => nodeOn(s, 1).p2cLook === undefined && nodeOn(s, 1).width === 320);
  // A size the person chose is kept.
  await card(s, 2).click();
  await picks(s, "Note").click();
  await saved(s, () => nodeOn(s, 2).p2cLook === "note");
  assert.equal(nodeOn(s, 2).width, 500);

  await card(s, 1).click();
  const plain = await styleOf(card(s, 1), "backgroundColor");
  await picks(s, "Green").click();
  await saved(s, () => nodeOn(s, 1).color === "4");
  assert.notEqual(await styleOf(card(s, 1), "backgroundColor"), plain);
  await picks(s, "No color").click();
  await saved(s, () => nodeOn(s, 1).color === undefined);

  const corner = await middleOf(s.page.locator(".cv-handle"));
  await dragBy(s, corner, 80, 40);
  await saved(s, () => nodeOn(s, 1).width === 400 && nodeOn(s, 1).height === 240);
  await dragBy(s, await middleOf(s.page.locator(".cv-handle")), -700, -500);
  await saved(s, () => nodeOn(s, 1).width === 40 && nodeOn(s, 1).height === 40);

  // Several at once: colors and Delete only.
  await card(s, 3).click({ modifiers: ["Shift"] });
  assert.equal(await picks(s, "Note").count(), 0);
  assert.equal(await s.page.locator(".cv-handle").isVisible(), false);
  await picks(s, "Red").click();
  await saved(s, () => nodeOn(s, 1).color === "1" && nodeOn(s, 3).color === "1");
  await picks(s, "Delete").click();
  await saved(s, (all) => all.length === 1);
  await card(s, 2).click();
  await s.page.keyboard.press("Delete");
  await saved(s, (all) => all.length === 0);
  assert.equal(await s.page.locator(".cv-picks").isVisible(), false);
});

test("a drag moves the card, or all that are selected, and only their lines of the file change", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0), text(2, 400, 0), text(3, 0, 300)]);
  const before = lines(s);
  await card(s, 3).click();
  // Not part of the selection: it moves alone.
  await dragBy(s, await middleOf(card(s, 1)), 60, 90);
  await saved(s, () => nodeOn(s, 1).x === 60 && nodeOn(s, 1).y === 90);
  const now = lines(s);
  assert.deepEqual(now.map((line, i) => (line === before[i] ? null : i)).filter((i) => i !== null).length, 1);
  assert.deepEqual(await picked(s), [1]);
  await card(s, 2).click({ modifiers: ["Shift"] });
  await dragBy(s, await middleOf(card(s, 2)), -20, 100);
  await saved(s, () => nodeOn(s, 1).x === 40 && nodeOn(s, 1).y === 190 && nodeOn(s, 2).x === 380 && nodeOn(s, 2).y === 100);
  assert.equal(nodeOn(s, 3).y, 300);

  // A press that hardly moves is a click, and Escape gives a drag up.
  await dragBy(s, await middleOf(card(s, 3)), 2, 1);
  assert.deepEqual(await picked(s), [3]);
  const at = await middleOf(card(s, 3));
  await s.page.mouse.move(at.x, at.y);
  await s.page.mouse.down();
  await s.page.mouse.move(at.x + 200, at.y, { steps: 4 });
  await s.page.keyboard.press("Escape");
  await s.page.mouse.up();
  assert.deepEqual(await middleOf(card(s, 3)), at);
  assert.equal(nodeOn(s, 3).x, 0);
});

test("the keyboard moves, selects all and clears, and leaves typing alone", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0), text(2, 400, 0)]);
  await card(s, 1).click();
  await s.page.keyboard.press("ArrowRight");
  await s.page.keyboard.press("Shift+ArrowDown");
  await saved(s, () => nodeOn(s, 1).x === 20 && nodeOn(s, 1).y === 1);
  await s.page.keyboard.press(`${MOD}+a`);
  assert.deepEqual(await picked(s), [1, 2]);
  await s.page.keyboard.press("Escape");
  assert.deepEqual(await picked(s), []);
  await card(s, 2).dblclick();
  await s.page.locator(".cv-card.is-editing .cm-content").waitFor();
  await s.page.keyboard.press("Backspace");
  await s.page.keyboard.press("ArrowLeft");
  await s.page.keyboard.press("Escape");
  await saved(s, () => nodeOn(s, 2).text === "Card ");
  assert.equal(nodeOn(s, 2).x, 400);
  assert.equal(nodes(s).length, 2);
  // A title being typed keeps its keys too.
  await s.page.locator('#canvas-tabs [role="tab"]').dblclick();
  await s.page.keyboard.press("Backspace");
  await s.page.keyboard.press("Escape");
  assert.equal(nodes(s).length, 2);
});

test("a task box is ticked on the board, without opening the card or moving it", async (t) => {
  const list = "- [ ] first\n- [!] blocked\n- [x] second";
  const s = await openBoard(t, [text(1, 0, 0, { text: list })]);
  const boxes = card(s, 1).getByRole("checkbox");
  assert.equal(await boxes.count(), 2, "the blocked mark is not a box to tick");
  await boxes.nth(1).click();
  await saved(s, () => nodeOn(s, 1).text === list.replace("[x]", "[ ]"));
  await boxes.nth(0).press("Space");
  await saved(s, () => nodeOn(s, 1).text === "- [x] first\n- [!] blocked\n- [ ] second");
  assert.equal(await boxes.nth(0).getAttribute("aria-checked"), "true");
  assert.equal(await boxes.nth(0).evaluate((b) => b === document.activeElement), true, "the keyboard stays on it");
  assert.equal(await s.page.locator(".is-editing").count(), 0);
  assert.deepEqual(await picked(s), []);
});

test("a web link opens through the console, and its address is checked where it is typed", async (t) => {
  const s = await openBoard(t, [{ op: "add", kind: "link", id: hex(1), url: "https://docs.example.com/guide", place: { x: 0, y: 0 } }]);
  assert.equal(await card(s, 1).locator(".cv-link-host").textContent(), "docs.example.com");
  let asked = null;
  await s.page.route(/\/open-link$/, (route) => {
    asked = route.request().postDataJSON();
    return route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":false,"reason":"No browser here."}' });
  });
  await card(s, 1).getByRole("button", { name: "Open" }).click();
  await s.page.locator("#canvas-note", { hasText: "No browser here." }).waitFor();
  assert.deepEqual(asked, { url: "https://docs.example.com/guide" });

  await card(s, 1).dblclick({ position: { x: 60, y: 20 } });
  const box = card(s, 1).getByRole("textbox", { name: "Web address" });
  await box.fill("example.org");
  await box.press("Enter");
  await card(s, 1).getByText("The address must start with http:// or https://.").waitFor();
  await box.fill("https://example.org/a");
  await box.press("Enter");
  await card(s, 1).locator(".cv-link-host", { hasText: "example.org" }).waitFor();
  await saved(s, () => nodeOn(s, 1).url === "https://example.org/a");
  // Escape drops what was typed.
  await card(s, 1).dblclick({ position: { x: 60, y: 20 } });
  await box.fill("https://example.net");
  await box.press("Escape");
  await box.waitFor({ state: "detached" });
  assert.equal(nodeOn(s, 1).url, "https://example.org/a");

  await tool(s, "Web link").click();
  await s.page.keyboard.type("https://example.com/new");
  await s.page.keyboard.press("Enter");
  await saved(s, (all) => all.length === 2 && all[1].url === "https://example.com/new");
});

test("kinds this page does not draw show as placeholders, and are saved back whole", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  const file = fileOf(s);
  const odd = [
    { id: hex(8), type: "timeline", x: 400, y: 0, width: 200, height: 150, lanes: [1, { a: null }], color: "9" },
    { id: hex(9), type: "file", x: 0, y: 300, width: 200, height: 150, file: "docs/plan.txt", subpath: "#Goals", zoom: 2 },
    { id: hex(10), type: "file", x: 400, y: 300, width: 200, height: 150, file: "../outside.md" },
  ];
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  raw.nodes.push(...odd);
  fs.writeFileSync(file, JSON.stringify(raw));
  await card(s, 8).getByText("This kind of card is not shown yet.").waitFor();
  assert.match(await card(s, 8).textContent(), /^timeline/);
  assert.match(await card(s, 9).textContent(), /docs\/plan\.txt/);
  await card(s, 10).getByText("This path was refused.").waitFor();
  assert.equal(await s.page.locator(".cv-card.is-placeholder").count(), 3);

  await card(s, 9).dblclick();
  assert.equal(await s.page.locator(".is-editing").count(), 0, "never edited");
  assert.equal(await picks(s, "Red").count(), 0);
  assert.equal(await s.page.locator(".cv-handle").isVisible(), false, "nor sized");
  await dragBy(s, await middleOf(card(s, 9)), 20, 40);
  await saved(s, () => nodeOn(s, 9).x === 20 && nodeOn(s, 9).y === 340);
  assert.deepEqual(nodeOn(s, 8), odd[0]);
  assert.deepEqual(nodeOn(s, 9), { ...odd[1], x: 20, y: 340 });
  await card(s, 8).click();
  await s.page.keyboard.press("Delete");
  await saved(s, (all) => all.length === 3 && !all.some((n) => n.type === "timeline"));
});

test("a save the server refuses as stale puts its board back and says so", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0), text(2, 400, 0)], { noEvents: true });
  // The page's own check would tell it first.
  await s.page.route(/\/board\?id=\w+&have=/, (route) => route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true,"same":true}' }));
  change(s, [{ op: "edit", id: hex(1), text: "Changed elsewhere" }]);
  await dragBy(s, await middleOf(card(s, 2)), 0, 200);
  await s.page.locator("#canvas-note", { hasText: "That change was not saved: the board changed in the meantime." }).waitFor();
  await card(s, 1).getByText("Changed elsewhere").waitFor();
  assert.equal((await card(s, 2).boundingBox()).y, (await card(s, 1).boundingBox()).y, "back where the server has it");
  assert.equal(nodeOn(s, 2).y, 0);
  // The next change is made from the board just read.
  await dragBy(s, await middleOf(card(s, 2)), 0, 200);
  await saved(s, () => nodeOn(s, 2).y === 200);
});

test("a change on disk leaves the card being typed in alone, and a deleted one says so", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0), text(2, 400, 0)]);
  await card(s, 1).dblclick();
  await s.page.locator(".cv-card.is-editing .cm-content").waitFor();
  change(s, [{ op: "edit", id: hex(2), text: "From the agent" }]);
  await card(s, 2).getByText("From the agent").waitFor();
  await s.page.keyboard.type(", still typing");
  await saved(s, () => nodeOn(s, 1).text === "Card 1, still typing" && nodeOn(s, 2).text === "From the agent");
  change(s, [{ op: "delete", id: hex(1) }]);
  const kept = s.page.locator(".cv-kept", { hasText: "The card you were typing in was deleted." });
  await kept.waitFor();
  assert.equal(await kept.getByRole("textbox").inputValue(), "Card 1, still typing", "what it said can be copied");
  assert.equal(await s.page.locator(".cv-card").count(), 1);
});

test("words whose save is refused after the editor closed are kept to copy, once", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  const kept = s.page.locator(".cv-kept");
  const waiting = [];
  await s.page.route(/\/board\/ops$/, (route) => new Promise((go) => waiting.push(go)).then(() => route.fulfill({ status: 500, contentType: "application/json", body: "{}" })));
  await card(s, 1).dblclick();
  await s.page.locator(".cv-card.is-editing .cm-content").waitFor();
  await s.page.keyboard.type(" one");
  await until(() => waiting.length === 1, 8000); // the save a second after the last key
  await s.page.keyboard.type(" two");
  await s.page.keyboard.press("Escape");
  await card(s, 1).getByText("Card 1 one two").waitFor();
  waiting[0]();
  await kept.waitFor();
  assert.equal(await kept.count(), 1);
  assert.equal(await kept.getByRole("textbox").inputValue(), "Card 1 one two");
  await card(s, 1).getByText("Card 1", { exact: true }).waitFor();
  assert.equal(nodeOn(s, 1).text, "Card 1");
});

test("words typed in a card are kept to copy when its whole board is deleted elsewhere", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  await card(s, 1).dblclick();
  await s.page.locator(".cv-card.is-editing .cm-content").waitFor();
  await s.page.keyboard.type(" and more");
  store.deleteBoard(rootOf(s), s.board);
  const kept = s.page.locator(".cv-kept", { hasText: "What you typed could not be saved." });
  // Typing goes on, so no save is on its way when the board goes: the refused one is the editor's last.
  const gone = s.page.locator("#canvas-empty", { hasText: "No board is open." });
  for (let i = 0; i < 150 && !(await gone.isVisible()); i++) {
    await s.page.keyboard.type(".");
    await s.page.waitForTimeout(100);
  }
  await kept.first().waitFor();
  assert.equal(await kept.count(), 1);
  assert.equal(await kept.getByRole("textbox").inputValue().then((v) => v.replace(/\.+$/, "")), "Card 1 and more");
});

test("a save refused while typing goes on, for a card changed elsewhere, keeps the newest words in one box", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)], { noEvents: true });
  await s.page.route(/\/board\?id=\w+&have=/, (route) => route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true,"same":true}' }));
  let go = null;
  await s.page.route(/\/board\/ops$/, (route) => new Promise((r) => (go = r)).then(() => route.continue()));
  await card(s, 1).dblclick();
  await s.page.locator(".cv-card.is-editing .cm-content").waitFor();
  change(s, [{ op: "edit", id: hex(1), text: "Theirs" }]);
  await s.page.keyboard.type(" one");
  await until(() => go !== null, 8000);
  await s.page.keyboard.type(" two");
  go();
  const kept = s.page.locator(".cv-kept");
  await kept.first().waitFor();
  await card(s, 1).getByText("Theirs").waitFor();
  await s.page.waitForTimeout(300); // past the refused save's own answer
  assert.equal(await kept.count(), 1);
  assert.equal(await kept.getByRole("textbox").inputValue(), "Card 1 one two");
  assert.equal(nodeOn(s, 1).text, "Theirs");
});

test("a card changed elsewhere while it is typed in is never written over", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0), { op: "add", kind: "link", id: hex(2), url: "https://example.com/a", place: { x: 400, y: 0 } }]);
  const kept = s.page.locator(".cv-kept");
  await card(s, 1).dblclick();
  const words = s.page.locator(".cv-card.is-editing .cm-content");
  await words.waitFor();
  // Nothing typed yet: the editor takes the new text, and typing goes on from it.
  change(s, [{ op: "edit", id: hex(1), text: "Theirs" }]);
  await words.getByText("Theirs").waitFor();
  assert.equal(await kept.count(), 0);
  await s.page.keyboard.press(`${MOD}+End`);
  await s.page.keyboard.type(" and mine");
  await saved(s, () => nodeOn(s, 1).text === "Theirs and mine");

  // Typed and not saved: theirs stays, mine is kept to copy.
  await s.page.keyboard.type(", unsaved");
  change(s, [{ op: "edit", id: hex(1), text: "Theirs again" }]);
  await kept.waitFor();
  assert.equal(await kept.getByRole("textbox").inputValue(), "Theirs and mine, unsaved");
  assert.equal(await s.page.locator(".is-editing").count(), 0);
  await card(s, 1).getByText("Theirs again").waitFor();
  await s.page.waitForTimeout(1300); // past the autosave
  assert.equal(nodeOn(s, 1).text, "Theirs again");
  await kept.getByRole("button", { name: "Dismiss" }).click();
  assert.equal(await kept.count(), 0);

  // The same for an address.
  await card(s, 2).dblclick({ position: { x: 60, y: 20 } });
  await card(s, 2).getByRole("textbox").fill("https://example.com/mine");
  change(s, [{ op: "edit", id: hex(2), url: "https://example.com/theirs" }]);
  await kept.waitFor();
  assert.equal(nodeOn(s, 2).url, "https://example.com/theirs");
  assert.equal(await kept.getByRole("textbox").inputValue(), "https://example.com/mine");
});

test("the selection is each tab's own, and is there again on the way back", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0), text(2, 400, 0)]);
  const other = store.createBoard(rootOf(s), { title: "Other" }).board.meta.id;
  store.saveOps(rootOf(s), other, { fingerprint: store.readBoard(rootOf(s), other).fingerprint, ops: [text(5, 0, 0)], by: "page" });
  await s.page.click("#canvas-back");
  store.saveUi(rootOf(s), { open: [s.board, other], last: s.board });
  await s.page.reload({ waitUntil: "domcontentloaded" });
  await drawn(s.page);
  await s.page.click("#btn-canvas");
  await card(s, 2).click();
  const tab = (name) => s.page.locator("#canvas-tabs").getByRole("tab", { name });
  await tab("Other").click();
  await card(s, 5).waitFor();
  assert.deepEqual(await picked(s), []);
  await tab("Board").click();
  await card(s, 2).waitFor();
  assert.deepEqual(await picked(s), [2]);
});

test("the controls stay with the selection: during a drag, at the edge, and not on a placeholder", async (t) => {
  const s = await openBoard(t, [text(1, 0, 200), text(2, 800, 200)]);
  await s.page.mouse.move(700, 600);
  const corner = async (n) => {
    const b = await card(s, n).boundingBox();
    const h = await middleOf(s.page.locator(".cv-handle"));
    return [Math.round(h.x - b.x - b.width), Math.round(h.y - b.y - b.height)];
  };
  await card(s, 1).click();
  const at = await middleOf(card(s, 1));
  await s.page.mouse.move(at.x, at.y);
  await s.page.mouse.down();
  await s.page.mouse.move(at.x + 200, at.y + 150, { steps: 4 });
  assert.deepEqual(await corner(1), [0, 0], "the corner goes along");
  // Carried on by the wheel, further than a screen from where it was.
  await s.page.mouse.wheel(4000, 0);
  await s.page.waitForTimeout(250); // past the settling
  assert.equal(await card(s, 1).isVisible(), true, "still in hand");
  assert.deepEqual(await middleOf(card(s, 1)), { x: at.x + 200, y: at.y + 150 }, "and under the pointer");
  await s.page.keyboard.press("Escape");
  await s.page.mouse.up();

  // Out of view with the first card, then on a card at the right edge.
  await s.page.mouse.move(700, 600);
  await s.page.mouse.wheel(-3900, 0);
  await s.page.waitForFunction((id) => document.querySelector(`.cv-card[data-id="${id}"]`).style.display === "", hex(2));
  await s.page.click("#canvas-fit");
  await card(s, 1).click();
  await s.page.mouse.move(700, 600);
  const area = await s.page.locator("#canvas-board").boundingBox();
  const two = await card(s, 2).boundingBox();
  await s.page.mouse.wheel(two.x - (area.x + area.width - 60), 0);
  await card(s, 2).click({ position: { x: 20, y: 20 } });
  const bar = await s.page.locator(".cv-picks").boundingBox();
  assert.ok(bar.width > 50 && bar.x + bar.width <= area.x + area.width, `the bar ends inside: ${JSON.stringify(bar)}`);
});

test("Enter brings a card that is out of view back before it opens", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  await card(s, 1).click();
  await s.page.mouse.move(700, 600);
  await s.page.mouse.wheel(0, 900);
  await s.page.keyboard.press("Enter");
  await s.page.locator(".cv-card.is-editing .cm-content").waitFor();
  const area = await s.page.locator("#canvas-board").boundingBox();
  const b = await card(s, 1).boundingBox();
  assert.ok(b.y >= area.y && b.y + b.height <= area.y + area.height);
});

test("a board deleted under a drag ends the drag", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  const errors = [];
  s.page.on("pageerror", (e) => errors.push(e.message));
  const at = await middleOf(card(s, 1));
  await s.page.mouse.move(at.x, at.y);
  await s.page.mouse.down();
  await s.page.mouse.move(at.x + 100, at.y, { steps: 3 });
  store.deleteBoard(rootOf(s), s.board);
  await card(s, 1).waitFor({ state: "detached" });
  await s.page.mouse.move(at.x + 200, at.y, { steps: 3 });
  await s.page.mouse.up();
  assert.deepEqual(errors, []);
  assert.equal(await s.page.locator("#canvas-board.is-dragging").count(), 0);
});

test("a board made by a newer Plan2Code can be looked at, and not changed", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0, { text: "- [ ] box" })]);
  const raw = JSON.parse(fs.readFileSync(fileOf(s), "utf8"));
  raw.plan2code.version = 99;
  fs.writeFileSync(fileOf(s), JSON.stringify(raw));
  await s.page.waitForFunction(() => document.querySelector("#canvas-tools button").getAttribute("aria-disabled") === "true");
  assert.equal(await tool(s, "Note").getAttribute("title"), "This board was saved by a newer Plan2Code. Update to edit it.");
  await dragBy(s, await middleOf(card(s, 1)), 50, 0);
  assert.equal((await view(s)).x, 150, "a drag on a card moves the view");
  await card(s, 1).click();
  assert.equal(await picks(s, "Delete").getAttribute("aria-disabled"), "true");
  assert.equal(await card(s, 1).getByRole("checkbox").getAttribute("aria-disabled"), "true");
});

test("with 300 cards, those far from view are not drawn, and come back after a pan", async (t) => {
  const many = Array.from({ length: 300 }, (_, i) => text(i + 1, (i % 20) * 400, Math.floor(i / 20) * 300));
  const s = await openBoard(t, many);
  const display = (n) => card(s, n).evaluate((c) => c.style.display);
  assert.equal(await display(1), "");
  assert.equal(await display(300), "none");
  assert.equal(await card(s, 300).evaluate((c) => c.childElementCount), 0, "its Markdown was not drawn either");
  const { x, y } = await view(s);
  // The last card is at 7600, 4200.
  await s.page.mouse.move(800, 500);
  await s.page.mouse.wheel(7600, 4200);
  await s.page.waitForFunction((id) => document.querySelector(`.cv-card[data-id="${id}"]`).style.display === "", hex(300));
  assert.deepEqual(await view(s), { x: x - 7600, y: y - 4200, z: 1 });
  await card(s, 300).getByText("Card 300").waitFor();
  assert.equal(await display(1), "none");
  await s.page.mouse.wheel(-7600, -4200);
  await s.page.waitForFunction((id) => document.querySelector(`.cv-card[data-id="${id}"]`).style.display === "", hex(1));
});

/* ---------------------------------------------------- arrows and regions */

const region = (n, x, y, more = {}) => ({ op: "add", kind: "region", id: hex(n), label: `Region ${n}`, width: 480, height: 320, place: { x, y }, ...more });
const join = (n, from, to, more = {}) => ({ op: "connect", id: hex(n), from: hex(from), to: hex(to), ...more });
const edges = (s) => JSON.parse(fs.readFileSync(fileOf(s), "utf8")).edges;
const savedEdges = (s, ok) => saved(s, () => ok(edges(s)));
const arrow = (s, n) => s.page.locator(`svg.cv-arrow[data-id="${hex(n)}"]`);
const label = (s, n) => s.page.locator(`.cv-arrow-label[data-id="${hex(n)}"]`);
const area = (s, n) => s.page.locator(`.cv-region[data-id="${hex(n)}"]`);
const place = (n) => [n.x, n.y];

// An arrow's two ends on the screen, from its wide line.
const ends = (s, n) => arrow(s, n).locator(".cv-arrow-hit").evaluate((l) => {
  const m = l.getScreenCTM();
  const at = (x, y) => [Math.round(m.a * x + m.e), Math.round(m.d * y + m.f)];
  return [at(l.x1.baseVal.value, l.y1.baseVal.value), at(l.x2.baseVal.value, l.y2.baseVal.value)];
});

test("the Arrow tool joins two items, and draws nothing over empty board", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0), text(2, 500, 0), text(3, 0, 400)]);
  await tool(s, "Arrow").click();
  assert.equal(await tool(s, "Arrow").getAttribute("aria-pressed"), "true");
  assert.equal(await styleOf(s.page.locator("#canvas-board"), "cursor"), "crosshair");
  const one = await middleOf(card(s, 1));
  // Over empty board: nothing, and the tool stays up.
  await dragBy(s, one, 230, 250);
  assert.equal(await tool(s, "Arrow").getAttribute("aria-pressed"), "true");
  assert.equal(await s.page.locator(".cv-arrow.is-preview").isVisible(), false);
  // Back on the item it started from: nothing either.
  await dragBy(s, one, 30, 40);
  assert.deepEqual(edges(s), []);

  const two = await middleOf(card(s, 2));
  await s.page.mouse.move(one.x, one.y);
  await s.page.mouse.down();
  await s.page.mouse.move(two.x - 210, two.y, { steps: 3 });
  assert.equal(await s.page.locator(".cv-arrow.is-preview").isVisible(), true, "a line follows the pointer");
  await s.page.mouse.move(two.x, two.y, { steps: 3 });
  assert.match(await card(s, 2).getAttribute("class"), /is-target/);
  await s.page.mouse.up();
  await savedEdges(s, (all) => all.length === 1 && all[0].fromNode === hex(1) && all[0].toNode === hex(2));
  assert.equal(nodeOn(s, 1).x, 0, "the card did not move");
  assert.equal(await tool(s, "Arrow").getAttribute("aria-pressed"), "false");
  assert.equal(await s.page.locator(".is-target").count(), 0);

  // The same two again is refused in plain words.
  await tool(s, "Arrow").click();
  await dragBy(s, one, two.x - one.x, 0);
  await s.page.locator("#canvas-note", { hasText: "An arrow already runs from that item to the other one." }).waitFor();
  // Escape puts the tool away, and so does a second press.
  await s.page.keyboard.press("Escape");
  assert.equal(await tool(s, "Arrow").getAttribute("aria-pressed"), "false");
  await tool(s, "Arrow").click();
  await tool(s, "Arrow").click();
  assert.equal(await tool(s, "Arrow").getAttribute("aria-pressed"), "false");

  // Another tool puts it away too, and typing in what that one added is not in its way.
  await tool(s, "Arrow").click();
  await tool(s, "Text card").click();
  assert.equal(await tool(s, "Arrow").getAttribute("aria-pressed"), "false");
  await s.page.locator(".cv-card.is-editing .cm-content").waitFor();
  await s.page.keyboard.press("Escape");
  assert.equal(await s.page.locator(".is-editing").count(), 0);
  await s.page.keyboard.press("Delete");
  await saved(s, (all) => all.length === 3);

  // The handle on a selected card starts the same drag.
  await card(s, 3).click();
  const handle = await middleOf(s.page.locator(".cv-connect"));
  const at = await middleOf(card(s, 2));
  await dragBy(s, handle, at.x - handle.x, at.y - handle.y);
  await savedEdges(s, (all) => all.length === 2 && all[1].fromNode === hex(3) && all[1].toNode === hex(2));
});

test("an arrow may start on a button in a card, and one with no room to show says it is saved", async (t) => {
  const s = await openBoard(t, [{ op: "add", kind: "link", id: hex(1), url: "https://example.com", place: { x: 0, y: 0 } }, text(2, 500, 0), text(3, 822, 0)]);
  let opened = 0;
  await s.page.route(/\/open-link$/, (route) => {
    opened++;
    return route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' });
  });
  const [go, two, three] = [await middleOf(card(s, 1).getByRole("button", { name: "Open" })), await middleOf(card(s, 2)), await middleOf(card(s, 3))];
  await tool(s, "Arrow").click();
  await s.page.mouse.click(go.x, go.y);
  await dragBy(s, go, two.x - go.x, two.y - go.y);
  await savedEdges(s, (all) => all.length === 1 && all[0].fromNode === hex(1));
  assert.equal(opened, 0);
  await tool(s, "Arrow").click();
  await dragBy(s, two, three.x - two.x, 0);
  await s.page.locator("#canvas-note", { hasText: "The arrow is saved. It shows once there is room between the two items." }).waitFor();
  await savedEdges(s, (all) => all.length === 2);
});

test("an arrow meets both edges, follows a card while it is dragged, and goes when the card does", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0), text(2, 500, 0), text(3, 0, 400), join(10, 1, 2), join(11, 3, 1)]);
  const [a, b] = [await card(s, 1).boundingBox(), await card(s, 2).boundingBox()];
  assert.deepEqual(await ends(s, 10), [[a.x + a.width + 4, a.y + a.height / 2], [b.x - 4, b.y + b.height / 2]].map((p) => p.map(Math.round)));
  const other = await ends(s, 11);
  const from = await middleOf(card(s, 2));
  await s.page.mouse.move(from.x, from.y);
  await s.page.mouse.down();
  await s.page.mouse.move(from.x + 100, from.y, { steps: 4 });
  assert.equal((await ends(s, 10))[1][0], Math.round(b.x + 100 - 4), "before the drag ends");
  assert.deepEqual(await ends(s, 11), other);
  await s.page.mouse.up();
  await saved(s, () => nodeOn(s, 2).x === 600);
  assert.equal((await ends(s, 10))[1][0], Math.round(b.x + 100 - 4));

  await card(s, 2).click();
  await s.page.keyboard.press("Delete");
  await savedEdges(s, (all) => all.length === 1 && all[0].id === hex(11));
  assert.equal(await arrow(s, 10).count(), 0);
  // Everything at once, arrows and the items they join.
  await s.page.keyboard.press(`${MOD}+a`);
  await s.page.keyboard.press("Delete");
  await saved(s, (all) => all.length === 0 && edges(s).length === 0);
});

test("an arrow is selected, colored, labeled and deleted; the board under its box still pans", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0), text(2, 700, 400), join(10, 1, 2)]);
  const [[x1, y1], [x2, y2]] = await ends(s, 10);
  const middle = { x: (x1 + x2) / 2, y: (y1 + y2) / 2 };
  await s.page.mouse.click(middle.x, middle.y);
  assert.match(await arrow(s, 10).getAttribute("class"), /is-selected/);
  await picks(s, "Red").click();
  await savedEdges(s, (all) => all[0].color === "1");
  assert.equal(await s.page.locator(".cv-handle").isVisible(), false);

  await s.page.mouse.dblclick(middle.x, middle.y);
  const box = s.page.getByRole("textbox", { name: "The arrow's label" });
  await box.fill("needs".padEnd(90, "."));
  assert.equal((await box.inputValue()).length, 90 - 10, "80 characters at most");
  await box.fill("needs");
  await box.press("Enter");
  await savedEdges(s, (all) => all[0].label === "needs");
  const at = await middleOf(label(s, 10));
  assert.ok(Math.hypot(at.x - middle.x, at.y - middle.y) < 2, "in the middle of the line");
  // Escape drops what was typed, and an empty box takes the label away.
  await label(s, 10).dblclick();
  await box.fill("other");
  await box.press("Escape");
  await label(s, 10).getByText("needs").waitFor();
  await label(s, 10).dblclick();
  await box.fill("");
  await s.page.mouse.click(EMPTY.x, EMPTY.y);
  await savedEdges(s, (all) => all[0].label === undefined);
  assert.equal(await label(s, 10).isVisible(), false);

  const before = await view(s);
  await dragBy(s, { x: x1 + 10, y: y2 - 10 }, 30, 20); // in the arrow's box, off its line
  assert.deepEqual(await view(s), { x: before.x + 30, y: before.y + 20, z: 1 });
  await s.page.mouse.click(middle.x + 30, middle.y + 20);
  await s.page.keyboard.press("Delete");
  await savedEdges(s, (all) => all.length === 0);
  assert.equal(nodes(s).length, 2);
});

test("a label typed while its arrow or region changes elsewhere is kept to copy", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0), text(2, 500, 0), join(10, 1, 2, { label: "old" }), region(5, 0, 300)]);
  const kept = s.page.locator(".cv-kept");
  await label(s, 10).dblclick();
  await s.page.getByRole("textbox", { name: "The arrow's label" }).fill("mine");
  change(s, [{ op: "edit", id: hex(10), label: "theirs" }]);
  await kept.waitFor();
  assert.equal(await kept.getByRole("textbox").inputValue(), "mine");
  await label(s, 10).getByText("theirs").waitFor();
  await kept.getByRole("button", { name: "Dismiss" }).click();
  await area(s, 5).locator(".cv-region-label").dblclick();
  await s.page.getByRole("textbox", { name: "The region's label" }).fill("Mine too");
  change(s, [{ op: "delete", id: hex(5) }]);
  await s.page.locator(".cv-kept", { hasText: "The region you were typing in was deleted." }).waitFor();
  assert.equal(edges(s)[0].label, "theirs");
});

test("a region is drawn by a drag or a click, named in place, taken by its rim, and a drag inside it pans", async (t) => {
  const s = await openBoard(t, [text(1, 40, 60)]);
  const board = await s.page.locator("#canvas-board").boundingBox();
  const at = (x, y) => ({ x: board.x + 100 + x, y: board.y + 100 + y }); // the view opens at 100, 100
  await tool(s, "Region").click();
  await dragBy(s, at(0, 0), 500, 400);
  await saved(s, (all) => all.length === 2 && all[0].type === "group");
  const made = nodes(s)[0];
  assert.deepEqual([made.x, made.y, made.width, made.height], [0, 0, 500, 400]);
  assert.equal(await tool(s, "Region").getAttribute("aria-pressed"), "false");
  const box = s.page.locator(`.cv-region[data-id="${made.id}"]`);
  assert.match(await box.getAttribute("class"), /is-selected/);

  await box.locator(".cv-region-label").dblclick();
  await s.page.getByRole("textbox", { name: "The region's label" }).fill("Phase one");
  await s.page.keyboard.press("Enter");
  await saved(s, (all) => all[0].label === "Phase one");
  await picks(s, "Cyan").click();
  await saved(s, (all) => all[0].color === "5");

  // Inside it: a click selects nothing, a drag pans.
  await s.page.mouse.click(at(450, 350).x, at(450, 350).y);
  assert.equal(await s.page.locator(".is-selected").count(), 0);
  await dragBy(s, at(450, 350), -40, -30);
  assert.deepEqual(await view(s), { x: 60, y: 70, z: 1 });
  assert.equal(nodes(s)[0].x, 0);
  await dragBy(s, at(450, 350), 40, 30);
  // By its rim it moves, by its corner it is sized.
  await dragBy(s, at(500, 200), 20, 10);
  await saved(s, (all) => all[0].x === 20 && all[0].y === 10);
  await dragBy(s, await middleOf(s.page.locator(".cv-handle")), 60, 50);
  await saved(s, (all) => all[0].width === 560 && all[0].height === 450);
  // A selection box drawn inside it takes the card and not the region.
  await dragBy(s, at(30, 40), 60, 60, { shift: true });
  assert.deepEqual(await picked(s), [1]);
  assert.equal(await s.page.locator(".cv-region.is-selected").isVisible(), true, "added to the region still selected");
  await s.page.keyboard.press("Escape");
  await dragBy(s, at(30, 45), 60, 60, { shift: true });
  assert.equal(await s.page.locator(".cv-region.is-selected").count(), 0);

  await tool(s, "Region").click();
  await s.page.mouse.click(at(700, 100).x, at(700, 100).y);
  await saved(s, (all) => all.length === 3);
  const plain = nodes(s).find((n) => n.type === "group" && n.id !== made.id);
  assert.deepEqual([plain.x, plain.y, plain.width, plain.height], [700, 100, 480, 320]);
});

test("a card belongs to the region its middle is in, moves with it, and the file says nothing of it", async (t) => {
  const s = await openBoard(t, [region(5, 0, 0), text(1, 600, 0), text(2, 380, 120)]);
  // Card 2 overlaps the region, with its middle outside.
  const from = await middleOf(card(s, 1));
  await s.page.mouse.move(from.x, from.y);
  await s.page.mouse.down();
  await s.page.mouse.move(from.x - 300, from.y, { steps: 4 });
  assert.match(await area(s, 5).getAttribute("class"), /is-target/, "where it would land");
  await s.page.mouse.move(from.x - 560, from.y + 60, { steps: 4 });
  await s.page.mouse.up();
  await saved(s, () => nodeOn(s, 1).x === 40 && nodeOn(s, 1).y === 60);
  assert.equal(await s.page.locator(".is-target").count(), 0);
  assert.deepEqual(Object.keys(nodeOn(s, 1)).sort(), ["height", "id", "text", "type", "width", "x", "y"]);
  assert.deepEqual(Object.keys(nodeOn(s, 5)).sort(), ["height", "id", "label", "type", "width", "x", "y"]);

  await s.page.keyboard.press("Escape"); // the selected card's controls lie over the label
  const title = await middleOf(area(s, 5).locator(".cv-region-label"));
  const inside = await card(s, 1).boundingBox();
  await s.page.mouse.move(title.x, title.y);
  await s.page.mouse.down();
  await s.page.mouse.move(title.x + 30, title.y + 200, { steps: 4 });
  const along = await card(s, 1).boundingBox();
  assert.deepEqual([along.x - inside.x, along.y - inside.y], [30, 200], "seen moving with it");
  await s.page.mouse.up();
  await saved(s, () => nodeOn(s, 5).y === 200 && nodeOn(s, 1).x === 70 && nodeOn(s, 1).y === 260);
  assert.deepEqual(place(nodeOn(s, 2)), [380, 120]);

  // Dragged out, it stays behind; the region goes and its members stay.
  await dragBy(s, await middleOf(card(s, 1)), 500, 0);
  await saved(s, () => nodeOn(s, 1).x === 570);
  await dragBy(s, await middleOf(area(s, 5).locator(".cv-region-label")), 0, -100);
  await saved(s, () => nodeOn(s, 5).y === 100);
  assert.deepEqual(place(nodeOn(s, 1)), [570, 260]);
  await s.page.keyboard.press("Delete");
  await saved(s, (all) => all.length === 2);
});

test("Row, Column and Grid line a region up and grow it, a card dropped in takes its place, and Free leaves all", async (t) => {
  const small = { width: 200, height: 100 };
  const s = await openBoard(t, [region(5, 0, 0), text(1, 30, 60, small), text(2, 180, 150, small), text(3, 40, 200, small)]);
  const spots = () => [1, 2, 3].map((n) => place(nodeOn(s, n)));
  await area(s, 5).locator(".cv-region-label").click();
  assert.equal(await picks(s, "Free").getAttribute("aria-pressed"), "true");
  await picks(s, "Row").click();
  await saved(s, () => nodeOn(s, 5).p2cLayout === "row");
  assert.deepEqual(spots(), [[24, 40], [456, 40], [240, 40]]);
  assert.equal(nodeOn(s, 5).width, 680);
  assert.equal((await card(s, 2).boundingBox()).x - (await card(s, 1).boundingBox()).x, 432, "as on the screen");

  // Dropped right on its neighbor, one takes that place, both ways; dropped near its own, it goes back.
  await dragBy(s, await middleOf(card(s, 1)), 216, 0);
  await saved(s, () => nodeOn(s, 1).x === 240 && nodeOn(s, 3).x === 24);
  await dragBy(s, await middleOf(card(s, 1)), -216, 0);
  await saved(s, () => nodeOn(s, 1).x === 24 && nodeOn(s, 3).x === 240);
  const own = await card(s, 1).boundingBox();
  await dragBy(s, await middleOf(card(s, 1)), 60, 30);
  assert.deepEqual(await card(s, 1).boundingBox(), own);

  // The first dragged past the last, then out: the rest close up.
  await dragBy(s, await middleOf(card(s, 1)), 460, 20);
  await saved(s, () => nodeOn(s, 1).x === 456);
  assert.deepEqual(spots(), [[456, 40], [240, 40], [24, 40]]);
  await dragBy(s, await middleOf(card(s, 3)), 0, 420);
  await saved(s, () => nodeOn(s, 3).y === 460);
  assert.deepEqual(spots(), [[240, 40], [24, 40], [24, 460]]);
  await dragBy(s, await middleOf(card(s, 3)), 100, -420);
  await saved(s, () => nodeOn(s, 3).y === 40);

  await area(s, 5).locator(".cv-region-label").click();
  await picks(s, "Column").click();
  await saved(s, () => nodeOn(s, 5).p2cLayout === "column");
  assert.deepEqual(spots().map(([x]) => x), [24, 24, 24]);
  assert.deepEqual(spots().map(([, y]) => y).sort((a, b) => a - b), [40, 156, 272]);
  assert.equal(nodeOn(s, 5).height, 396);
  await picks(s, "Grid").click();
  await saved(s, () => nodeOn(s, 5).p2cLayout === "grid");
  assert.deepEqual(spots().map(String).sort(), ["24,156", "24,40", "240,40"]);
  const before = nodes(s).map(place);
  await picks(s, "Free").click();
  await saved(s, () => nodeOn(s, 5).p2cLayout === undefined);
  assert.deepEqual(nodes(s).map(place), before);
});

test("a card takes another slot of its region also with an arrow selected, and with a smaller region over the edge", async (t) => {
  const small = { width: 200, height: 100 };
  const row = [region(5, 0, 0), text(1, 30, 60, small), text(2, 180, 60, small), region(6, -60, -20, { width: 70, height: 400 }), { op: "edit", id: hex(5), layout: "row" }];
  const s = await openBoard(t, [...row, text(3, 0, 420, small), text(4, 400, 420, small), join(10, 3, 4)]);
  const sides = () => [5, 6].map((n) => [nodeOn(s, n).width, nodeOn(s, n).height]);
  const was = sides();
  const [[x1, y1], [x2, y2]] = await ends(s, 10);
  await s.page.mouse.click((x1 + x2) / 2, (y1 + y2) / 2);
  await card(s, 1).click({ modifiers: ["Shift"] });
  assert.equal(await s.page.locator(".cv-arrow.is-selected, .cv-card.is-selected").count(), 2);
  await dragBy(s, await middleOf(card(s, 1)), 200, 0);
  await saved(s, () => nodeOn(s, 1).x === 240);
  assert.deepEqual([1, 2].map((n) => place(nodeOn(s, n))), [[240, 40], [24, 40]]);
  assert.deepEqual(sides(), was);
});

/* --------------------------------------------------------------- pictures */

const TEN_MINUTES = 11 * 60 * 1000;
const folder = (s) => path.join(path.dirname(fileOf(s)), `${s.board}.pictures`);
const onDisk = (s) => (fs.existsSync(folder(s)) ? fs.readdirSync(folder(s)) : []);

// Hands the page files as a paste or a drop would: `sizes` pictures drawn in it, and `texts` text files.
const give = (s, type, { sizes = [], texts = [], words = {}, x = 0, y = 0 }) =>
  s.page.evaluate(async ([type, sizes, texts, words, x, y]) => {
    const data = new DataTransfer();
    for (const [width, height] of sizes) {
      const canvas = Object.assign(document.createElement("canvas"), { width, height });
      canvas.getContext("2d").fillRect(0, 0, width / 2, height);
      data.items.add(new File([await new Promise((r) => canvas.toBlob(r, "image/jpeg"))], "shot.jpg", { type: "image/jpeg" }));
    }
    for (const [kind, value] of Object.entries(words)) data.setData(kind, value);
    for (const text of texts) data.items.add(new File([text], "notes.txt", { type: "text/plain" }));
    const init = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y };
    const e = type === "paste" ? new ClipboardEvent("paste", { ...init, clipboardData: data }) : new DragEvent(type, { ...init, dataTransfer: data });
    document.getElementById("canvas-board").dispatchEvent(e);
    return e.defaultPrevented;
  }, [type, sizes, texts, words, x, y]);

test("a pasted picture lands as a card, is served back, opens full screen and keeps its proportions", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  assert.equal(await give(s, "paste", { sizes: [[800, 400]] }), true);
  await saved(s, (all) => all.length === 2);
  const pic = nodes(s)[1];
  assert.equal(pic.type, "file");
  assert.deepEqual([pic.width, pic.height], [480, 240]);
  assert.deepEqual(onDisk(s).map((name) => `${s.board}.pictures/${name}`), [pic.file]);
  const shown = s.page.locator(`.cv-card[data-id="${pic.id}"]`);
  await s.page.waitForFunction((id) => document.querySelector(`.cv-card[data-id="${id}"] img`)?.naturalWidth === 800, pic.id);
  assert.match(await shown.getAttribute("class"), /is-selected/);

  await dragBy(s, await middleOf(s.page.locator(".cv-handle")), -120, 90);
  await saved(s, (all) => all[1].width === 360 && all[1].height === 180);
  await shown.dblclick();
  await s.page.locator("#picview[open]").waitFor();
  await s.page.keyboard.press("Escape");
  assert.equal(await s.page.locator("#picview[open]").count(), 0);
  assert.equal(await s.page.locator("#canvas-modal").evaluate((d) => d.open), true);

  // Its file stays until nothing names it and it is no longer new.
  await shown.click();
  await s.page.keyboard.press("Delete");
  await saved(s, (all) => all.length === 1);
  const [name] = onDisk(s);
  const old = new Date(Date.now() - TEN_MINUTES);
  fs.utimesSync(path.join(folder(s), name), old, old);
  change(s, [{ op: "move", id: hex(1), x: 5, y: 5 }]);
  assert.deepEqual(onDisk(s), []);
});

test("dropped pictures land side by side at the drop point; a text file is refused, and one kind of typing keeps its paste", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  const board = await s.page.locator("#canvas-board").boundingBox();
  const at = { x: board.x + 100 + 400, y: board.y + 100 + 50 };
  assert.equal(await give(s, "dragover", { texts: ["x"] }), true);
  await give(s, "drop", { sizes: [[300, 150], [100, 200]], ...at });
  await saved(s, (all) => all.length === 3);
  assert.deepEqual(nodes(s).slice(1).map((n) => [n.x, n.y, n.width, n.height]), [[400, 50, 300, 150], [724, 50, 100, 200]]);

  assert.equal(await give(s, "drop", { texts: ["hello"], ...at }), true, "or the browser would open the file");
  await s.page.locator("#canvas-note", { hasText: "Only pictures can be dropped on a board for now." }).waitFor();
  assert.equal(nodes(s).length, 3);

  // Cells of a spreadsheet are text; a picture file that brings its name is a picture.
  assert.equal(await give(s, "paste", { sizes: [[50, 50]], words: { "text/plain": "a", "text/html": "<b>a</b>" } }), false);
  assert.equal(await give(s, "paste", { sizes: [[50, 50]], words: { "text/plain": "shot.jpg" } }), true);
  await saved(s, (all) => all.length === 4);

  // While a title is typed, a paste is the box's.
  await s.page.locator('#canvas-tabs [role="tab"]').dblclick();
  const taken = await s.page.evaluate(() => {
    const data = new DataTransfer();
    data.items.add(new File(["x"], "a.jpg", { type: "image/jpeg" }));
    const e = new ClipboardEvent("paste", { bubbles: true, cancelable: true, composed: true, clipboardData: data });
    document.querySelector("#canvas-modal .cv-name").dispatchEvent(e);
    return e.defaultPrevented;
  });
  assert.equal(taken, false);
  await s.page.keyboard.press("Escape");

  // The Picture tool, with a file that is no picture inside.
  const chooser = s.page.waitForEvent("filechooser");
  await tool(s, "Picture").click();
  await (await chooser).setFiles({ name: "broken.jpg", mimeType: "image/jpeg", buffer: Buffer.from("not one") });
  await s.page.locator("#canvas-note", { hasText: "That picture could not be added." }).waitFor();
});

test("a full board and a picture that is too large say so, and a missing picture shows its line", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0), { op: "add", kind: "text", id: hex(2), place: { x: 400, y: 0 } }]);
  let refused = "full";
  await s.page.route(/\/board\/picture\?/, (route) => route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ ok: false, refused }) }));
  await give(s, "paste", { sizes: [[50, 50]] });
  await s.page.locator("#canvas-note", { hasText: "This board already holds 200 pictures." }).waitFor();
  refused = "tooBig";
  await give(s, "paste", { sizes: [[50, 50]] });
  await s.page.locator("#canvas-note", { hasText: "That picture is still over 4 MB after shrinking." }).waitFor();
  assert.equal(nodes(s).length, 2);
  change(s, [{ op: "add", kind: "image", id: hex(3), file: `${s.board}.pictures/${hex(77)}.jpg`, place: { x: 0, y: 300 } }]);
  await card(s, 3).getByText("This picture is missing.").waitFor();
  await card(s, 3).dblclick();
  assert.equal(await s.page.locator("#picview[open]").count(), 0);
});

test("at 600 tall the last three tools are under More, and work from there", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0), text(2, 400, 0)]);
  const names = () => s.page.locator("#canvas-tools .cv-tool").evaluateAll((all) => all.map((b) => b.getAttribute("aria-label")));
  assert.deepEqual(await names(), ["Text card", "Note", "Picture", "Region", "Arrow", "Web link", "Project file", "Link to a board"]);
  await s.page.setViewportSize({ width: 960, height: 600 });
  await tool(s, "More").waitFor();
  assert.deepEqual(await names(), ["Text card", "Note", "Picture", "Region", "Arrow", "More"]);
  await tool(s, "More").click();
  const items = s.page.locator("#canvas-tools .cv-menu-item");
  assert.deepEqual(await items.allTextContents(), ["Web link", "Project file", "Link to a board"]);
  const menu = await s.page.locator("#canvas-tools .cv-menu").boundingBox();
  const strip = await s.page.locator("#canvas-tools").boundingBox();
  assert.ok(menu.x >= strip.x + strip.width && menu.y + menu.height <= 600, "to its right, inside the window");
  await s.page.keyboard.press("Escape");
  assert.equal(await items.count(), 0);

  await tool(s, "Arrow").click();
  assert.equal(await tool(s, "Arrow").getAttribute("aria-pressed"), "true");
  const [one, two] = [await middleOf(card(s, 1)), await middleOf(card(s, 2))];
  await dragBy(s, one, two.x - one.x, 0);
  await savedEdges(s, (all) => all.length === 1);
  await tool(s, "More").click();
  await items.filter({ hasText: "Web link" }).click();
  await s.page.keyboard.type("https://example.com/new");
  await s.page.keyboard.press("Enter");
  await saved(s, (all) => all.some((n) => n.url === "https://example.com/new"));
  await tool(s, "More").click();
  await items.filter({ hasText: "Project file" }).click();
  await s.page.locator("#canvas-find-file[open]").waitFor();
});

test("a drag whose release was never heard ends at the next move, as after Ctrl and click on a Mac", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0)]);
  // The mouse moves on with no button down, after a press that got no release.
  const lost = (from, to) => s.page.evaluate(([from, to]) => {
    const send = (type, target, at, buttons) => target.dispatchEvent(new PointerEvent(type, { pointerId: 1, isPrimary: true, pointerType: "mouse", button: type === "pointerdown" ? 0 : -1, buttons, clientX: at.x, clientY: at.y, bubbles: true, composed: true }));
    send("pointerdown", document.elementFromPoint(from.x, from.y), from, 1);
    send("pointermove", document.body, to, 0);
  }, [from, to]);
  const was = await view(s);
  await lost({ x: 120, y: 700 }, { x: 320, y: 600 });
  assert.deepEqual(await view(s), was, "the board stays");
  const b = await card(s, 1).boundingBox();
  await lost({ x: b.x + 20, y: b.y + 20 }, { x: b.x + 220, y: b.y + 120 });
  assert.deepEqual(await card(s, 1).boundingBox(), b, "the card stays");
  assert.equal(await s.page.locator(".is-dragging").count(), 0);
});

test("a key an input method uses saves and drops no half-typed title or address", async (t) => {
  const s = await openBoard(t, [text(1, 0, 0), { op: "add", kind: "link", id: hex(2), url: "https://example.com/", place: { x: 400, y: 0 } }]);
  let sent = 0;
  await s.page.route(/\/board\/ops/, (route) => {
    sent++;
    return route.continue();
  });
  // WebKit sends the key after the composition ended, so only its key code tells.
  const composed = async (box) => {
    for (const key of ["Enter", "Escape"]) await box.evaluate((el, key) => el.dispatchEvent(new KeyboardEvent("keydown", { key, keyCode: 229, bubbles: true, cancelable: true, composed: true })), key);
    await s.page.waitForTimeout(100); // long enough for a save to be sent
  };
  await s.page.locator('#canvas-tabs [role="tab"]').dblclick();
  const name = s.page.locator("#canvas-modal .cv-name");
  await name.fill("Half");
  await composed(name);
  assert.deepEqual([sent, await name.count(), await name.inputValue()], [0, 1, "Half"]);
  await s.page.keyboard.press("Enter");
  await name.waitFor({ state: "detached" });
  assert.equal(store.readBoard(rootOf(s), s.board).title, "Half");

  sent = 0;
  await card(s, 2).click();
  await s.page.keyboard.press("Enter");
  const address = card(s, 2).getByRole("textbox", { name: "Web address" });
  await address.fill("https://example.com/half");
  await composed(address);
  assert.deepEqual([sent, await address.count(), await address.inputValue()], [0, 1, "https://example.com/half"]);
});
