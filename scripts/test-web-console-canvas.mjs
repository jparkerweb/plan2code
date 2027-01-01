// Unit tests for the canvas's page rules that need no browser: the board list
// (public/canvas/board-list.js), the view's math (layer.js), the selection box
// (selection.js), where arrows run (arrow-geometry.js), and task boxes, ids,
// moves, free room and the order of saves (ops.js with store.js), and the words
// for the agent's lock and its sets of changes (record.js).
// Run with: node scripts/node-test.mjs scripts/test-web-console-canvas.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { arrowHead, arrowLine, edgePoint, labelPoint, lineBox } from "../src/web-console/public/canvas/arrow-geometry.js";
import { boardMarks, defaultFeature, editedWords, featureNames, filterBoards, groupBoards, groupTargets, linkChoices, linkView, movedWords, recentBoards, tabsToShow, titleProblem } from "../src/web-console/public/canvas/board-list.js";
import { applyOps, gridOrder, membersOf } from "../src/web-console/public/canvas/board-core.js";
import { deleteWords, keepWords, unkeepWords, weight, whereMark } from "../src/web-console/public/canvas/keep.js";
import { fittedView, zoomedView } from "../src/web-console/public/canvas/layer.js";
import { changeBoard, moveOps, movingWith, onLine, roomAt, send, toggleTick, withIds } from "../src/web-console/public/canvas/ops.js";
import { withChanges } from "../src/web-console/public/chat.js";
import { askText, goneLines, keptLines, landedSets, lockView, noticeText, setLines, timeLabel, touchedSince, unseenSets } from "../src/web-console/public/canvas/record.js";
import { landingRegion, slotOps } from "../src/web-console/public/canvas/regions.js";
import { boxSelect, itemAt } from "../src/web-console/public/canvas/selection.js";
import { cachedBoard, checkBoard, dropBoard, forgetBoard, loadBoard, onBoard, putBoard } from "../src/web-console/public/canvas/store.js";

const board = (id, feature, day) => ({ id, title: id, feature, changed: `2026-12-${day}T10:00:00.000Z` });
const ids = (boards) => boards.map((b) => b.id);

const BOARDS = [board("a", null, "10"), board("b", "xsi", "12"), board("c", "canvas", "11"), board("d", "canvas", "14"), board("e", null, "20"), board("f", "gone", "01")];

test("boards group by Project and by feature, newest first, the feature being worked on before the rest", () => {
  const specs = [{ name: "canvas", state: "exploring" }, { name: "xsi", state: "building" }, { name: "empty", state: "mapped" }];
  const { recent, project, features } = groupBoards(BOARDS, { specs, currentSpec: "xsi", ui: { recent: ["c"] } });
  assert.deepEqual(ids(recent), ["c"]);
  assert.deepEqual(ids(project), ["e", "a"]);
  assert.deepEqual(features.map((f) => [f.name, f.label, ids(f.boards)]), [
    ["xsi", "Building", ["b"]],
    ["canvas", "Exploring", ["d", "c"]],
    ["gone", "", ["f"]],
  ]);
  assert.deepEqual(groupBoards(BOARDS, { currentSpec: "" }).features.map((f) => f.name), ["canvas", "gone", "xsi"], "by name with no spec");
  assert.deepEqual(groupBoards([]), { recent: [], project: [], features: [], finished: [] });
});

test("a spec folder with an odd name or state gets no label", () => {
  const { features } = groupBoards([board("a", "constructor", "10")], { specs: [{ name: "constructor", state: "toString" }] });
  assert.deepEqual(features.map((f) => f.label), [""]);
});

test("Recent keeps the order boards were opened in, at most five, without gone or unreadable ones", () => {
  const all = [..."abcdefg"].map((id) => board(id, null, "10")).concat({ id: null, title: "bad.canvas", feature: null, changed: "" });
  assert.deepEqual(ids(recentBoards(all, { recent: ["g", "zz", "a", null, "c", "b", "e", "d"] })), ["g", "a", "c", "b", "e"]);
  assert.deepEqual(recentBoards(all, null), []);
});

test("a board can move to every feature with a spec folder or with boards", () => {
  assert.deepEqual(featureNames(BOARDS, [{ name: "zebra" }, { name: "canvas" }]), ["canvas", "gone", "xsi", "zebra"]);
});

test("a new board lands under the session's spec, else under Project", () => {
  assert.equal(defaultFeature({ specDir: "specs/canvas" }), "canvas");
  assert.equal(defaultFeature({ specDir: "specs/canvas/" }), "canvas");
  for (const none of [null, {}, { specDir: "" }, { specDir: null }]) assert.equal(defaultFeature(none), "");
});

test("the active board always has a tab, then the ones opened last, in the order they were", () => {
  const open = ["a", "b", "c", "d", "e"];
  assert.deepEqual(tabsToShow(open, "e", 5), { shown: open, more: [] });
  assert.deepEqual(tabsToShow(open, "a", 3), { shown: ["a", "d", "e"], more: ["b", "c"] });
  assert.deepEqual(tabsToShow(open, "e", 3), { shown: ["c", "d", "e"], more: ["a", "b"] });
  assert.deepEqual(tabsToShow(open, "b", 0), { shown: ["b"], more: ["a", "c", "d", "e"] }, "never fewer than one");
  assert.deepEqual(tabsToShow(["a", "b"], null, 1), { shown: ["b"], more: ["a"] });
  assert.deepEqual(tabsToShow([], null, 3), { shown: [], more: [] });
});

test("a title is 1 to 80 characters, counted as a person counts them", () => {
  assert.match(titleProblem("   "), /title/);
  assert.match(titleProblem("x".repeat(81)), /80/);
  assert.equal(titleProblem("x".repeat(80)), "");
  assert.equal(titleProblem("\u{1F5FA}".repeat(80)), "");
});

test("a date reads as a day, with the year only when it is another one", () => {
  const now = new Date(2026, 11, 28, 0, 30).getTime();
  const at = (...parts) => new Date(...parts).toISOString();
  assert.equal(editedWords(at(2026, 11, 28, 0, 5), now), "edited today");
  assert.equal(editedWords(at(2026, 11, 28, 9), now), "edited today", "a clock that runs ahead");
  assert.equal(editedWords(at(2026, 11, 27, 23, 59), now), "edited yesterday");
  assert.equal(editedWords(at(2026, 11, 20, 12), now), "edited Dec 20");
  assert.equal(editedWords(at(2025, 11, 20, 12), now), "edited Dec 20, 2025");
  assert.equal(editedWords("", now), "");
});

/* ------------------------------------------------------- the board itself */

const card = (id, x, y, width = 320, height = 200, more = {}) => ({ id, type: "text", x, y, width, height, text: "", ...more });

test("a tick flips the box the card draws at that place, and nothing else", () => {
  const nested = "- [ ] one\n  - [x] two\n    1. [ ] three\n- plain\n* [X] four";
  assert.equal(toggleTick(nested, 0), nested.replace("[ ] one", "[x] one"));
  assert.equal(toggleTick(nested, 1), nested.replace("[x] two", "[ ] two"));
  assert.equal(toggleTick(nested, 2), nested.replace("[ ] three", "[x] three"));
  assert.equal(toggleTick(nested, 3), nested.replace("[X] four", "[ ] four"));
  const fenced = "```\n- [ ] sample\n```\n\n    - [ ] indented\n\n- [/] doing\n- [ ] real";
  assert.equal(toggleTick(fenced, 0), fenced.replace("[ ] real", "[x] real"), "a box in a code block is left alone");
  assert.equal(toggleTick("> - [ ] quoted\r\n", 0), "> - [x] quoted\r\n");
  for (const [text, n] of [[nested, 4], [nested, -1], ["no boxes", 0], ["", 0]]) assert.equal(toggleTick(text, n), text);
});

test("a zoom keeps the board point under the pointer, and stays between 10% and 400%", () => {
  const view = { x: 30, y: -50, z: 0.8 };
  const point = { x: 400, y: 300 };
  const under = (v) => [(point.x - v.x) / v.z, (point.y - v.y) / v.z];
  for (const factor of [1.25, 0.8, 100, 0.0001]) {
    const next = zoomedView(view, point, factor);
    under(next).forEach((n, i) => assert.ok(Math.abs(n - under(view)[i]) < 1e-6, `factor ${factor}`));
    assert.ok(next.z >= 0.1 && next.z <= 4);
  }
  assert.equal(zoomedView(view, point, 100).z, 4);
});

test("Fit frames every box with a margin, never closer than full size", () => {
  const size = { width: 1000, height: 800 };
  assert.deepEqual(fittedView([], size), { x: 0, y: 0, z: 1 });
  assert.deepEqual(fittedView([card("a", 100, 100, 200, 200)], size), { x: 300, y: 200, z: 1 });
  const { x, y, z } = fittedView([card("a", -1000, 0), card("b", 2000, 500)], size);
  assert.ok(z < 1);
  assert.ok(Math.abs(-1000 * z + x - 40) < 1e-6 && Math.abs(2320 * z + x - 960) < 1e-6, "40 on each side");
  assert.ok(0 * z + y >= 40 && 700 * z + y <= 760);
});

test("the selection box takes every item it overlaps", () => {
  const board = { nodes: [card("a", 0, 0), card("b", 400, 0), card("c", 0, 900), { id: "bare", type: "other" }] };
  assert.deepEqual(boxSelect({ x: 300, y: 60, width: 120, height: 10 }, board), ["a", "b", "bare"]);
  assert.deepEqual(boxSelect({ x: 320, y: 300, width: 10, height: 10 }, board), [], "touching is not overlapping");
});

test("what makes an item gets an id, once", () => {
  const ops = withIds([{ op: "add", kind: "text" }, { op: "connect", from: "a", to: "b" }, { op: "add", id: "kept" }, { op: "move", id: "m" }]);
  assert.match(ops[0].id, /^[0-9a-f]{16}$/);
  assert.match(ops[1].id, /^[0-9a-f]{16}$/);
  assert.notEqual(ops[0].id, ops[1].id);
  assert.deepEqual(ops.slice(2).map((o) => o.id), ["kept", "m"]);
});

test("a dragged region goes first, so a card dragged with it is not moved twice", () => {
  const board = { nodes: [card("in", 100.4, 100), { ...card("r", 0, 0, 600, 600), type: "group" }, card("out", 900, 0)] };
  assert.deepEqual(moveOps(board, ["in", "r"], 10, -5), [
    { op: "move", id: "r", x: 10, y: -5 },
    { op: "move", id: "in", x: 110, y: 95 },
  ]);
  assert.deepEqual(movingWith(board, ["r"]), ["r", "in"]);
});

test("several regions dragged together all move by the drag, and keep their size", () => {
  for (const layout of ["", "row"]) {
    const region = (id, x) => ({ ...card(id, x, 0, 480, 400), type: "group", ...(layout && { p2cLayout: layout }) });
    const board = { meta: {}, nodes: [region("r", 0), region("s", 500), card("a", 40, 80), card("b", 540, 80)], edges: [] };
    for (const [dx, dy] of [[500, 0], [-500, 0], [0, 300]]) {
      for (const picked of [["r", "s"], ["r", "s", "a", "b"]]) {
        const done = applyOps(board, moveOps(board, picked, dx, dy));
        assert.equal(done.ok, true, JSON.stringify(done.problems));
        const boxes = (nodes) => nodes.map(({ id, x, y, width, height }) => ({ id, x, y, width, height }));
        const want = boxes(board.nodes).map((n) => ({ ...n, x: n.x + dx, y: n.y + dy }));
        assert.deepEqual(boxes(done.board.nodes), want, `${layout} ${dx},${dy} ${picked}`);
      }
    }
  }
});

test("a region with a layout keeps its size when a loose card or a taller region is dragged with it", () => {
  const region = (id, x, y, height, layout, width = 480) => ({ ...card(id, x, y, width, height), type: "group", p2cLayout: layout });
  const cases = [
    // The region lands where the loose card was, and the card where the region was.
    [[region("r", 0, 0, 400, "row"), card("a", 40, 80), card("loose", 700, 80, 200, 100)], ["r", "loose"], [[600, 0], [-600, 0], [500, 10]]],
    [[region("r", 0, 0, 400, "grid"), card("a", 40, 80), card("loose", 500, 80, 200, 100)], ["r", "a", "loose"], [[400, 0], [-400, 0], [20, 0]]],
    // Side by side, one much taller: neither lands on the other's card.
    [[region("r", 0, 0, 300, "row", 200), region("s", 220, 0, 1200, "row", 200), card("a", 40, 80, 120, 60), card("b", 260, 80, 120, 60)], ["r", "s"], [[-200, 100], [200, -100], [-200, 200]]],
  ];
  for (const [nodes, picked, drags] of cases) {
    // Lined up first, as every region with a layout on a board is.
    const lined = applyOps({ meta: {}, nodes, edges: [] }, nodes.filter((n) => n.p2cLayout).map((n) => ({ op: "edit", id: n.id, layout: n.p2cLayout }))).board;
    for (const [dx, dy] of drags) {
      const ops = moveOps(lined, picked, dx, dy);
      assert.equal(new Set(ops.map((op) => op.id)).size, ops.length, "one move per item");
      const boxes = (list) => list.map(({ id, x, y, width, height }) => ({ id, x, y, width, height }));
      const want = boxes(lined.nodes).map((n) => ({ ...n, x: n.x + dx, y: n.y + dy }));
      assert.deepEqual(boxes(applyOps(lined, ops).board.nodes), want, `${picked} by ${dx},${dy}`);
    }
  }
});

test("cards dropped together in a region with a layout keep their order, whichever way they came and whichever was made first", () => {
  const spots = { row: [[0, 0], [220, 0], [440, 0]], column: [[0, 0], [0, 140], [0, 280]], grid: [[0, 0], [220, 0], [0, 140]] };
  for (const [layout, at] of Object.entries(spots)) {
    for (const [dx, dy] of [[1500, 0], [-1500, 0], [0, 1500], [0, -1500]]) {
      const cards = at.map(([x, y], i) => card("abc"[i], x, y, 200, 100));
      const region = { ...card("r", dx - 60, dy - 60, 900, 700), type: "group", p2cLayout: layout };
      for (const made of [cards, [...cards].reverse()]) {
        const board = { meta: {}, nodes: [region, ...made], edges: [] };
        const done = applyOps(board, moveOps(board, ["a", "b", "c"], dx, dy)).board;
        const order = gridOrder(done.nodes.filter((n) => n.id !== "r")).map((n) => n.id);
        assert.deepEqual(order, ["a", "b", "c"], `${layout} ${dx},${dy}`);
      }
    }
  }
});

test("a new card lands near the middle of the view, over nothing", () => {
  const size = { width: 200, height: 200 };
  assert.deepEqual(roomAt({ nodes: [] }, size, { x: 500, y: 300 }), { x: 400, y: 200 });
  const board = { nodes: [card("a", 300, 150)] };
  const at = roomAt(board, size, { x: 500, y: 300 });
  assert.deepEqual(boxSelect({ ...at, ...size }, board), []);
  assert.ok(Math.hypot(at.x - 400, at.y - 200) < 300, JSON.stringify(at));
});

// A server of one board, answering when told to. `fetch` is the page's only way out.
function fakeServer(t, id) {
  const state = { fingerprint: "f0", nodes: [card("a".repeat(16), 0, 0)], title: "Board", posts: [], refuse: null };
  const waiting = [];
  const real = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = real;
    forgetBoard(id);
  });
  globalThis.fetch = async (url, init) => {
    const reply = (status, body) => ({ status, json: async () => body });
    if (!init) {
      const { fingerprint, nodes, title } = state;
      if (state.gone && !url.startsWith("boards")) return reply(404, { ok: false, refused: "missing" });
      return url.startsWith("boards") ? reply(200, { boards: [] }) : reply(200, { ok: true, board: { id, title, readOnly: false, nodes: structuredClone(nodes), edges: [], refused: [] }, fingerprint, lock: null, sets: [] });
    }
    const body = JSON.parse(init.body);
    state.posts.push(body);
    await new Promise((go) => waiting.push(go));
    if (state.refuse || body.fingerprint !== state.fingerprint) return reply(409, { ok: false, refused: state.refuse ?? "stale" });
    for (const op of body.ops) {
      if (op.op === "move") Object.assign(state.nodes.find((n) => n.id === op.id), { x: op.x, y: op.y });
      if (op.op === "board") state.title = op.title;
    }
    state.fingerprint = `f${state.posts.length}`;
    return reply(200, { ok: true, fingerprint: state.fingerprint, names: {} });
  };
  state.answer = async () => {
    while (!waiting.length) await new Promise((r) => setTimeout(r, 1));
    waiting.shift()();
  };
  return state;
}

const move = (x) => [{ op: "move", id: "a".repeat(16), x, y: 0 }];
const xOf = (id) => cachedBoard(id).board.nodes[0].x;

test("edits show at once and are saved one request at a time, each from the last one's fingerprint", async (t) => {
  const id = "1".repeat(16);
  const server = fakeServer(t, id);
  await loadBoard(id);
  const first = send(id, move(10));
  const second = send(id, move(20));
  const titled = changeBoard(id, [{ op: "board", title: "Renamed" }]);
  const third = send(id, move(30));
  assert.equal(xOf(id), 30, "on screen before any answer");
  await checkBoard(id);
  assert.equal(xOf(id), 30, "a read meanwhile does not put an older board back");
  assert.equal(server.posts.length, 1);
  for (let i = 0; i < 4; i++) await server.answer();
  assert.deepEqual((await Promise.all([first.saved, second.saved, titled, third.saved])).map((d) => d.ok), [true, true, true, true]);
  assert.deepEqual(server.posts.map((p) => p.fingerprint), ["f0", "f1", "f2", "f3"]);
  assert.equal(server.nodes[0].x, 30);
  assert.equal(cachedBoard(id).fingerprint, server.fingerprint);
  assert.equal(cachedBoard(id).board.title, "Renamed");
});

test("a refused save drops what was waiting, puts the server's board back and says so", async (t) => {
  const id = "2".repeat(16);
  const server = fakeServer(t, id);
  await loadBoard(id);
  const lines = [];
  onLine((line) => lines.push(line));
  t.after(() => onLine(() => {}));
  const first = send(id, move(10));
  const second = send(id, move(20));
  Object.assign(server, { fingerprint: "elsewhere" });
  server.nodes[0].x = 500;
  await server.answer();
  assert.deepEqual([await first.saved, await second.saved].map((d) => d.refused), ["stale", "stale"]);
  assert.equal(server.posts.length, 1, "the second was never sent");
  assert.equal(xOf(id), 500);
  assert.deepEqual(lines, ["That change was not saved: the board changed in the meantime."]);
  // The next one is made from what was read, so it goes through.
  const next = send(id, move(40));
  await server.answer();
  assert.equal((await next.saved).ok, true);
  for (const [refuse, line] of [["newer", "This board was saved by a newer Plan2Code. Update to edit it."], ["locked", "That change was not saved: the agent was changing the board."], ["odd", "That change could not be saved."]]) {
    lines.length = 0;
    server.refuse = refuse;
    const { saved } = send(id, move(60));
    await server.answer();
    assert.equal((await saved).ok, false);
    assert.equal(xOf(id), 40, refuse);
    assert.deepEqual(lines, [line]);
  }
});

test("a change of more items than one request may hold goes in several", async (t) => {
  const id = "5".repeat(16);
  const server = fakeServer(t, id);
  server.nodes = Array.from({ length: 1001 }, (_, i) => card(String(i).padStart(16, "0"), i * 400, 0));
  await loadBoard(id);
  const all = server.nodes.map((n) => n.id);
  const { ids, saved } = send(id, moveOps(cachedBoard(id).board, all, 0, 40));
  assert.equal(ids.length, 1001);
  for (let i = 0; i < 3; i++) await server.answer();
  assert.equal((await saved).ok, true);
  assert.deepEqual(server.posts.map((p) => p.ops.length), [500, 500, 1]);
  assert.ok(server.nodes.every((n) => n.y === 40));
});

test("an operation the core refuses changes nothing and is not sent", async (t) => {
  const id = "3".repeat(16);
  const server = fakeServer(t, id);
  await loadBoard(id);
  const lines = [];
  onLine((line) => lines.push(line));
  t.after(() => onLine(() => {}));
  assert.equal(send(id, [{ op: "add", kind: "link", url: "nope" }]).ok, false);
  assert.deepEqual(lines, ["Url must start with http:// or https://."]);
  assert.equal(send(id, [{ op: "delete", id: "gone" }], { quiet: true }).ok, false);
  assert.equal(lines.length, 1);
  assert.equal(cachedBoard(id).board.nodes.length, 1);
  assert.equal(server.posts.length, 0);
});

test("a change made just before its tab closes is still saved", async (t) => {
  const id = "4".repeat(16);
  const server = fakeServer(t, id);
  await loadBoard(id);
  const one = send(id, move(10));
  const two = send(id, move(70));
  forgetBoard(id);
  await server.answer();
  await server.answer();
  await Promise.all([one.saved, two.saved]);
  assert.equal(server.nodes[0].x, 70);
  assert.equal(cachedBoard(id), null);
});

const rect = (x, y, width = 100, height = 60) => ({ x, y, width, height });

test("an arrow runs from edge to edge along the line between the middles, a little short of each", () => {
  const from = rect(0, 0);
  assert.deepEqual(arrowLine(from, rect(300, 0)), { x1: 104, y1: 30, x2: 296, y2: 30 });
  assert.deepEqual(arrowLine(from, rect(-300, 0)), { x1: -4, y1: 30, x2: -196, y2: 30 });
  assert.deepEqual(arrowLine(from, rect(0, -300)), { x1: 50, y1: -4, x2: 50, y2: -236 });
  assert.deepEqual(arrowLine(from, rect(0, 300)), { x1: 50, y1: 64, x2: 50, y2: 296 });
  // A square's diagonal leaves through its corner.
  assert.deepEqual(edgePoint(rect(0, 0, 100, 100), { x: 250, y: 250 }), { x: 100, y: 100 });
  const { x1, y1 } = arrowLine(rect(0, 0, 100, 100), rect(200, 200, 100, 100));
  assert.ok(Math.abs(x1 - (100 + 4 / Math.SQRT2)) < 1e-9 && Math.abs(x1 - y1) < 1e-9);
});

test("there is no arrow where items touch, overlap or share a middle", () => {
  const from = rect(0, 0);
  for (const to of [rect(100, 0), rect(108, 0), rect(50, 20), rect(0, 0), rect(20, 10, 10, 10)]) assert.equal(arrowLine(from, to), null, JSON.stringify(to));
  assert.deepEqual(arrowLine(from, rect(109, 0)), { x1: 104, y1: 30, x2: 105, y2: 30 });
});

test("an arrow to a point, as one being drawn is, ends just before it", () => {
  assert.deepEqual(edgePoint(rect(40, 50, 0, 0), { x: 900, y: 1 }), { x: 40, y: 50 });
  assert.deepEqual(edgePoint(rect(0, 0), { x: 50, y: 30 }), { x: 50, y: 30 });
  assert.deepEqual(arrowLine(rect(0, 0), rect(200, 30, 0, 0)), { x1: 104, y1: 30, x2: 196, y2: 30 });
  assert.equal(arrowLine(rect(0, 0), rect(70, 30, 0, 0)), null, "still inside the item it starts at");
});

test("a side named by another tool is where the arrow is tied", () => {
  const [from, to] = [rect(0, 0), rect(300, 0)];
  const both = arrowLine(from, to, { fromSide: "right", toSide: "left" });
  assert.deepEqual(both, { x1: 104, y1: 30, x2: 296, y2: 30 });
  const top = arrowLine(from, to, { fromSide: "top", toSide: "top" });
  assert.deepEqual(top, { x1: 54, y1: 0, x2: 346, y2: 0 });
  const one = arrowLine(from, to, { fromSide: "bottom" });
  assert.ok(Math.abs(Math.hypot(one.x1 - 50, one.y1 - 60) - 4) < 1e-9, "from the middle of the bottom");
  assert.ok(Math.abs(one.x2 - 296) < 1 && one.y2 > 30 && one.y2 < 60, "to the edge facing it");
  for (const odd of ["middle", "constructor", 7, null]) assert.deepEqual(arrowLine(from, to, { fromSide: odd, toSide: odd }), arrowLine(from, to));
});

test("the head has its tip at the end and its corners behind it, the label its middle, and the box holds it all", () => {
  for (const to of [rect(300, 0), rect(-300, 40), rect(20, -400), rect(-250, 330), rect(500, 500, 0, 0)]) {
    const line = arrowLine(rect(0, 0), to);
    const [tip, ...corners] = arrowHead(line, 12);
    assert.deepEqual(tip, { x: line.x2, y: line.y2 });
    const long = Math.hypot(line.x2 - line.x1, line.y2 - line.y1);
    const along = (p) => ((p.x - line.x1) * (line.x2 - line.x1) + (p.y - line.y1) * (line.y2 - line.y1)) / long;
    for (const c of corners) assert.ok(Math.abs(along(c) - (long - 12)) < 1e-6, "on the far side of the end from the item");
    const box = lineBox(line, 14);
    for (const p of [tip, ...corners, labelPoint(line)]) {
      assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y));
      assert.ok(p.x >= box.x && p.x <= box.x + box.width && p.y >= box.y && p.y <= box.y + box.height);
    }
  }
  assert.deepEqual(labelPoint({ x1: 0, y1: 10, x2: 100, y2: 50 }), { x: 50, y: 30 });
  assert.deepEqual(lineBox({ x1: 100, y1: 0, x2: 0, y2: 50 }, 5), { x: -5, y: -5, width: 110, height: 60 });
  for (const p of arrowHead({ x1: 5, y1: 5, x2: 5, y2: 5 }, 12)) assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y));
});

const box = (id, type, x, y, width, height) => ({ id, type, x, y, width, height });

test("a point is on the front card, else on a region's rim or label, never on its inside", () => {
  const nodes = [box("r", "group", 0, 0, 500, 400), box("a", "text", 100, 100, 100, 100), box("b", "text", 150, 150, 100, 100)];
  const at = (x, y) => itemAt({ x, y }, { nodes });
  assert.equal(at(160, 160), "b");
  assert.equal(at(110, 110), "a");
  assert.equal(at(400, 300), null);
  for (const [x, y] of [[0, 200], [-7, 200], [506, 200], [300, 395], [300, 20]]) assert.equal(at(x, y), "r", `${x}, ${y}`);
  assert.equal(at(-9, 200), null);
  assert.deepEqual(boxSelect({ x: 90, y: 90, width: 50, height: 50 }, { nodes }), ["a"]);
  assert.deepEqual(boxSelect({ x: -10, y: 90, width: 150, height: 50 }, { nodes }), ["r", "a"]);
});

test("a dragged card lands in the smallest region its middle is over, and not in one that is dragged too", () => {
  const nodes = [box("big", "group", 0, 0, 900, 900), box("small", "group", 100, 100, 300, 300), box("a", "text", 1000, 0, 100, 100)];
  const land = (x, y, moving = ["a"]) => landingRegion({ nodes }, "a", { x, y }, moving);
  assert.equal(land(0, 0), null);
  assert.equal(land(-850, 150), "small");
  assert.equal(land(-400, 600), "big");
  assert.equal(land(-850, 150, ["a", "small"]), "big");
  assert.equal(landingRegion({ nodes }, "small", { x: 0, y: 0 }, ["small"]), null, "a region belongs to none");
});

test("a member dropped on another slot of its region takes it, whatever the layout and the sizes", () => {
  const inOrder = ({ nodes: [r, ...cards] }) => {
    const [x, y] = [(n) => n.x + n.width / 2, (n) => n.y + n.height / 2];
    if (r.p2cLayout === "grid") return ids(gridOrder(cards));
    return ids([...cards].sort((a, b) => (r.p2cLayout === "row" ? x(a) - x(b) : y(a) - y(b))));
  };
  const sizes = [[320, 200], [200, 200], [200, 640], [480, 60], [321, 77]];
  for (const layout of ["row", "column", "grid"]) {
    for (let many = 2; many <= 7; many++) {
      const cards = Array.from({ length: many }, (_, i) => box(`c${i}`, "text", 30 + i, 50 + i, ...sizes[(i * 3 + many) % sizes.length]));
      const region = { ...box("r", "group", 0, 0, 3000, 3000), p2cLayout: layout };
      const { board: laid } = applyOps({ meta: {}, nodes: [region, ...cards], edges: [] }, [{ op: "edit", id: "r", layout }]);
      const order = inOrder(laid);
      const at = (id) => laid.nodes.find((n) => n.id === id);
      for (const [from, id] of order.entries()) {
        for (const [to, target] of order.entries()) {
          const [a, b] = [at(id), at(target)];
          const by = { x: b.x + b.width / 2 - a.x - a.width / 2, y: b.y + b.height / 2 - a.y - a.height / 2 };
          const ops = slotOps(laid, id, by);
          if (from === to) assert.deepEqual(ops, []);
          const after = applyOps(laid, ops);
          assert.equal(after.ok, true);
          const want = order.filter((c) => c !== id);
          want.splice(to, 0, id);
          assert.deepEqual(inOrder(after.board), want, `${layout}, ${many} cards, ${from} to ${to}`);
          assert.equal(after.board.nodes[0].p2cLayout, layout);
        }
      }
      assert.equal(slotOps(laid, order[0], { x: 9000, y: 0 }), null, "out of the region");
    }
  }
  const free = { nodes: [box("r", "group", 0, 0, 900, 900), box("a", "text", 10, 50, 100, 100)], edges: [] };
  assert.equal(slotOps(free, "a", { x: 20, y: 0 }), null, "no layout");
});

test("a member that takes another slot stays in its region, as the rest do, when a smaller region lies over an edge", () => {
  const cards = ["a", "b", "c"].map((id, i) => box(id, "text", 30 + i, 50 + i, 200, 100));
  const over = { left: [-300, -20, 310, 440], top: [-20, -300, 760, 310], corner: [-300, -300, 320, 320] };
  for (const layout of ["row", "column", "grid"]) {
    for (const [where, at] of Object.entries(over)) {
      for (const theirs of [undefined, "row", "column"]) {
        const home = box("r", "group", 0, 0, 800, 500);
        const other = { ...box("o", "group", ...at), ...(theirs && { p2cLayout: theirs }) };
        const { board } = applyOps({ meta: {}, nodes: [home, other, ...cards], edges: [] }, [{ op: "edit", id: "r", layout }]);
        const [r, , a, b] = board.nodes;
        const after = applyOps(board, slotOps(board, "a", { x: b.x - a.x, y: b.y - a.y })).board;
        const what = `${layout}, a region over the ${where}, ${theirs ?? "free"}`;
        assert.deepEqual(membersOf(after, "r"), ["a", "b", "c"], what);
        assert.deepEqual(after.nodes.slice(0, 2), [r, board.nodes[1]], what);
        assert.deepEqual([after.nodes[2], after.nodes[3]].map((n) => [n.x, n.y]), [[b.x, b.y], [a.x, a.y]], what);
      }
    }
  }
});

test("a member takes no slot where another region leaves no place to put the cards in order", () => {
  const home = { ...box("r", "group", 0, 0, 800, 200), p2cLayout: "row" };
  const { board } = applyOps({ meta: {}, nodes: [home, box("a", "text", 30, 50, 200, 100), box("b", "text", 40, 50, 200, 100)], edges: [] }, [{ op: "edit", id: "r", layout: "row" }]);
  // Right beside each card's middle, on both sides, lies a smaller region.
  const strips = [124, 340].flatMap((x, i) => [box(`s${i}`, "group", x + 0.5, 0, 40, 200), box(`t${i}`, "group", x - 40.5, 0, 40, 200)]);
  const tight = { ...board, nodes: [...strips, ...board.nodes] };
  assert.deepEqual(membersOf(tight, "r"), ["a", "b"]);
  assert.equal(slotOps(tight, "a", { x: 216, y: 0 }), null);
});

test("a selection box takes the arrows whose whole line is in it", () => {
  const nodes = [box("a", "text", 0, 0, 100, 100), box("b", "text", 300, 0, 100, 100), box("c", "text", 900, 0, 100, 100)];
  const edges = [{ id: "ab", fromNode: "a", toNode: "b" }, { id: "bc", fromNode: "b", toNode: "c" }, { id: "gone", fromNode: "a", toNode: "x" }];
  assert.deepEqual(boxSelect({ x: 102, y: 20, width: 196, height: 60 }, { nodes, edges }), ["ab"]);
  assert.deepEqual(boxSelect({ x: 120, y: 20, width: 100, height: 60 }, { nodes, edges }), []);
  assert.deepEqual(boxSelect({ x: 50, y: 20, width: 600, height: 60 }, { nodes, edges }), ["a", "b", "ab"]);
});

/* ------------------------------------------------- the lock and the record */

const NOON = new Date(2026, 11, 28, 14, 10).getTime();
const agoIso = (ms) => new Date(NOON - ms).toISOString();
const setAt = (id, ms, more = {}) => ({ id, at: agoIso(ms), state: "done", summary: "Added 3 cards", cards: [], ...more });

test("only the agent's lock shows a strip, and it can be taken back once it is 20 seconds old", () => {
  assert.equal(lockView(null, NOON), null);
  assert.equal(lockView({ by: "page", since: agoIso(60000) }, NOON), null);
  assert.deepEqual(lockView({ by: "agent", since: agoIso(19999) }, NOON), { strip: true, takeBack: false });
  assert.deepEqual(lockView({ by: "agent", since: agoIso(20000) }, NOON), { strip: true, takeBack: true });
});

test("the unseen sets are those since the last look, newest first, and all of them before a first look", () => {
  const sets = [setAt("a", 3000), setAt("c", 1000), setAt("b", 2000)];
  assert.deepEqual(ids(unseenSets(sets, agoIso(3000))), ["c", "b"]);
  assert.deepEqual(ids(unseenSets(sets, undefined)), ["c", "b", "a"]);
  assert.deepEqual(ids(unseenSets(sets, agoIso(0))), []);
  assert.deepEqual(ids(sets), ["a", "c", "b"], "the list given is left as it was");
});

test("a set the agent is still saving is not shown as one it stopped partway", () => {
  const sets = [setAt("now", 500, { state: "unfinished" }), setAt("old", 90000, { state: "unfinished" }), setAt("done", 400)];
  const lock = { by: "agent", since: agoIso(1000) };
  assert.deepEqual(ids(landedSets(sets, lock)), ["old", "done"]);
  assert.deepEqual(ids(landedSets(sets, null)), ["now", "old", "done"]);
  assert.deepEqual(ids(landedSets(sets, { by: "page", since: agoIso(1000) })), ["now", "old", "done"]);
});

test("a card counts as touched only by a set since the lock was taken", () => {
  const sets = [setAt("a", 1000, { cards: [{ id: "x" }] }), setAt("b", 9000, { cards: [{ id: "y" }] })];
  assert.equal(touchedSince(sets, agoIso(1000), "x"), true);
  assert.equal(touchedSince(sets, agoIso(1000), "y"), false);
});

test("a notice says what was counted, and when", () => {
  assert.equal(timeLabel(NOON, NOON), "2:10");
  assert.equal(timeLabel(new Date(2026, 11, 28, 0, 5), NOON), "12:05");
  assert.equal(timeLabel(new Date(2026, 11, 20, 9, 0), NOON), "Dec 20");
  assert.equal(timeLabel(new Date(2025, 11, 20, 9, 0), NOON), "Dec 20, 2025");
  assert.equal(timeLabel("nonsense", NOON), "");
  assert.equal(noticeText(setAt("a", 0), NOON), "The agent added 3 cards, 2:10");
  assert.equal(noticeText(setAt("a", 0, { state: "unfinished", summary: "Added 2 cards" }), NOON), "The agent stopped partway: added 2 cards, 2:10");
  assert.equal(noticeText(setAt("a", 0, { state: "undone" }), NOON), "Undone: added 3 cards");
});

test("the line of a set in Ask names its board and says when it was cut short or undone", () => {
  const set = (more) => askText(setAt("a", 0, { boardTitle: "File format options", summary: "Added 3 cards, moved 1", ...more }));
  assert.equal(set(), "Added 3 cards, moved 1 on File format options");
  assert.equal(set({ state: "unfinished" }), "The agent stopped partway: added 3 cards, moved 1 on File format options");
  assert.equal(set({ state: "undone" }), "Undone: added 3 cards, moved 1 on File format options");
});

test("the agent's changes stand between the messages by time, after a reply with no time and before a send on its way", () => {
  const rows = [{ id: "q1", at: agoIso(9000) }, { id: "r1" }, { id: "q2", at: agoIso(5000) }, { id: "r2", at: agoIso(1000) }, { id: "sending", pending: true }];
  const changes = [setAt("late", 500), setAt("early", 10000), setAt("mid", 3000), setAt("mid2", 2000), setAt("first", 8000)];
  assert.deepEqual(ids(withChanges(rows, changes)), ["early", "q1", "r1", "first", "q2", "mid", "mid2", "r2", "late", "sending"]);
  assert.deepEqual(ids(withChanges([], changes)), ["early", "first", "mid", "mid2", "late"]);
});

test("a set's cards, what Show me cannot outline and what an Undo kept are named", () => {
  const set = { cards: [{ id: "a", change: "added", title: "Open questions" }, { id: "b", change: "removed", title: "Old plan" }, { id: "c", change: "removed", title: "Draft 2" }], board: { before: { title: "Was", feature: "x" }, after: { title: "Is", feature: null } } };
  assert.deepEqual(setLines(set), ["Added: Open questions", "Removed: Old plan", "Removed: Draft 2", "Renamed the board: Is", "Moved the board to: Project"]);
  assert.deepEqual(goneLines(set, (id) => id === "a"), ["Removed: Old plan, Draft 2"]);
  assert.deepEqual(goneLines({ cards: set.cards.slice(0, 1) }, () => false), ["Nothing from this set is still on the board."]);
  assert.deepEqual(keptLines([], "board"), []);
  assert.deepEqual(keptLines([{ id: "a", title: "Open questions" }], "board"), ["1 card kept because you changed it: Open questions"]);
  assert.deepEqual(keptLines([{ id: "a", title: "One" }, { id: "b", title: "Two" }, { id: "board", title: "Is" }], "board"), ["2 cards kept because you changed them: One, Two", "The board's name or feature was kept because you changed it."]);
});

test("the words before Keep, Stop keeping and Delete, and the size of the pictures", () => {
  const moves = "This moves the board into .plan2code/boards/ in this project, for you to commit.";
  assert.deepEqual(keepWords({ pictures: 0, bytes: 0 }), [moves]);
  assert.deepEqual(keepWords({ pictures: 3, bytes: 1468006 }), [moves, "3 pictures go along (1.4 MB)."]);
  assert.deepEqual(keepWords({ pictures: 1, bytes: 839680, ignored: true }), ["Git does not take files from this folder here, so the board will not reach anyone else.", moves, "1 picture goes along (820 KB)."]);
  assert.equal(keepWords({ noGit: true, ignored: true })[0], "This project is not a git repository, so the board will not reach anyone else.");
  assert.deepEqual(unkeepWords(), ["This moves the board back to this machine only. Others still have it until you commit and push the removal."]);
  assert.deepEqual(deleteWords({ kept: false }), ["Delete this board and its pictures? This cannot be undone."]);
  const ask = "Delete this board and its pictures from the project?";
  assert.deepEqual(deleteWords({ kept: true, everCommitted: true }), [ask, "Others still have it until you commit and push the removal."]);
  assert.deepEqual(deleteWords({ kept: true, everCommitted: false }), [ask, "Git never had this board, so nothing can bring it back."]);
  assert.deepEqual(deleteWords({ kept: true }), [ask]);
  assert.deepEqual([0, 1, 500, 1024, 1023999, 1024000, 5 * 1024 * 1024].map(weight), ["1 KB", "1 KB", "1 KB", "1 KB", "1000 KB", "1.0 MB", "5.0 MB"]);
});

test("where a board lives is marked, and the filter keeps one kind", () => {
  const private_ = { id: "a", kept: false };
  const kept = { id: "b", kept: true };
  const local = { id: "c", kept: true, onlyHere: true, uncommitted: true };
  assert.deepEqual([private_, kept, local].map(whereMark), ["", "kept", "kept, only on this machine"]);
  assert.deepEqual(boardMarks(private_), []);
  assert.deepEqual(boardMarks(kept), ["kept"]);
  assert.deepEqual(boardMarks(local), ["kept", "only on this machine", "changes to commit"]);
  const all = [private_, kept, local];
  assert.deepEqual(ids(filterBoards(all, "kept")), ["b", "c"]);
  assert.deepEqual(ids(filterBoards(all, "private")), ["a"]);
  assert.deepEqual(ids(filterBoards(all, "all")), ["a", "b", "c"]);
});

test("a board a request answers with while changes are on their way is read again once they are saved", async (t) => {
  const id = "6".repeat(16);
  const server = fakeServer(t, id);
  await loadBoard(id);
  const older = structuredClone(cachedBoard(id));
  const { saved } = send(id, move(10));
  putBoard(older); // a move's answer, made before the change
  assert.equal(xOf(id), 10, "the change stays on screen");
  await server.answer();
  assert.equal((await saved).ok, true);
  assert.equal(xOf(id), 10);
  assert.equal(cachedBoard(id).fingerprint, server.fingerprint);
});

test("a lost board keeps a change whose save found no file", async (t) => {
  const id = "7".repeat(16);
  const server = fakeServer(t, id);
  await loadBoard(id);
  putBoard({ ...cachedBoard(id), kept: true });
  t.after(onBoard(id, () => {}));
  const { saved } = send(id, move(10));
  Object.assign(server, { gone: true, refuse: "missing" });
  dropBoard(id);
  await server.answer();
  assert.equal((await saved).ok, false);
  assert.ok(cachedBoard(id).lost);
  assert.equal(xOf(id), 10);
});

test("a save that finds no file before the page is told keeps the change on the board it then holds", async (t) => {
  const id = "8".repeat(16);
  const server = fakeServer(t, id);
  await loadBoard(id);
  putBoard({ ...cachedBoard(id), kept: true });
  t.after(onBoard(id, () => {}));
  const { saved } = send(id, move(10));
  Object.assign(server, { gone: true, refuse: "missing" });
  await server.answer();
  assert.equal((await saved).ok, false);
  assert.ok(cachedBoard(id).lost);
  assert.equal(xOf(id), 10);
});

test("finished features are groups of their own, never the running one, and a group with no folder is marked", () => {
  const { features, finished } = groupBoards(BOARDS, { currentSpec: "xsi", finished: ["canvas", "xsi"], noFolder: ["gone"] });
  assert.deepEqual(finished.map((f) => [f.name, ids(f.boards)]), [["canvas", ["d", "c"]]]);
  assert.deepEqual(features.map((f) => [f.name, Boolean(f.noFolder)]), [["xsi", false], ["gone", true]]);
});

test("Move all to offers Project and every spec folder but the group's own", () => {
  assert.deepEqual(groupTargets("b", [{ name: "c" }, { name: "b" }, { name: "a" }]).map((t) => [t.name, t.feature]), [["Project", ""], ["a", "a"], ["c", "c"]]);
});

test("a group move is said with what stayed and why", () => {
  assert.equal(movedWords({ moved: 3, left: [] }), "Moved 3 boards.");
  assert.equal(movedWords({ moved: 3, left: [{ title: "A", refused: "locked" }] }), "Moved 3 boards. 1 stayed: the agent is changing it (A).");
  assert.equal(
    movedWords({ moved: 1, left: [{ title: "A", refused: "newer" }, { title: "B", refused: "newer" }, { title: "C", refused: "write" }] }),
    "Moved 1 board. 3 stayed: a newer Plan2Code saved them (A, B); it could not be saved (C)."
  );
});

test("a link card shows its board as the list has it, and says gone only once the list has arrived", () => {
  const list = { boards: [{ ...board("a", "canvas", "10"), title: "Now" }, { ...board("k", null, "11"), kept: true }, { id: null, lostId: "torn", broken: true }], finished: ["canvas"] };
  assert.deepEqual(linkView("a", "Then", { list }), { title: "Now", feature: "canvas, finished", state: "ok", onlyHere: false });
  assert.deepEqual(linkView("k", "Then", { list }).feature, "Project");
  assert.deepEqual([linkView("a", "Then", { list: null }).state, linkView("a", "Then", { list: null }).title], ["unknown", "Then"]);
  assert.equal(linkView("x", "Then", { list, stale: true }).state, "unknown");
  assert.deepEqual([linkView("x", "Then", { list }).state, linkView("x", "Then", { list }).title], ["gone", "Then"]);
  assert.equal(linkView("torn", "Then", { list }).state, "broken");
  assert.equal(linkView("a", "Then", { list, here: { id: "a" } }).state, "self");
  assert.equal(linkView("a", "", { list, here: { id: "k", kept: true } }).onlyHere, true);
  assert.equal(linkView("k", "", { list, here: { id: "a", kept: true } }).onlyHere, false);
});

test("the boards a link can go to: Recent first, then by date, without the open one", () => {
  assert.deepEqual(ids(linkChoices(BOARDS, { recent: ["f", "a"] }, "a")), ["f", "e", "d", "b", "c"]);
  assert.deepEqual(ids(linkChoices([...BOARDS, { id: null, title: "a" }], {}, "z", "E")), ["e"]);
});
