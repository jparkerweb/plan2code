// Web console tests, the canvas board core: public/canvas/board-core.js reads,
// changes and writes a board on plain inputs. No browser and no files.
// Run with: node --test scripts/test-board-core.mjs

import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SIZE,
  FORMAT_VERSION,
  KINDS,
  LAYOUTS,
  STARTER_IDS,
  applyOps,
  compare,
  fileKind,
  fileNameFor,
  fileStem,
  findRoom,
  layoutRegion,
  membersOf,
  parseBoard,
  pathProblem,
  titleOf,
  writeBoard,
} from "../src/web-console/public/canvas/board-core.js";

const BOARD_ID = "b0a4d00000000001";
const hex = (n) => n.toString(16).padStart(16, "0");
const counter = (from = 1) => {
  let n = from;
  return () => hex(n++);
};
const empty = () => parseBoard(`{"plan2code":{"version":1,"id":"${BOARD_ID}","title":"Ideas"},"nodes":[],"edges":[]}`).board;
const boardOf = (nodes, edges = []) => ({ ...empty(), nodes: structuredClone(nodes), edges: structuredClone(edges) });
const card = (n, x, y, more = {}) => ({ id: hex(n), type: "text", x, y, width: 200, height: 100, text: `Card ${n}`, ...more });
const region = (n, x, y, width, height, more = {}) => ({ id: hex(n), type: "group", x, y, width, height, ...more });

// The board after a list that must land.
function run(board, ops, newId = counter(0x1000)) {
  const r = applyOps(board, ops, { newId });
  assert.deepEqual(r.problems, undefined);
  assert.equal(r.ok, true);
  return r;
}
// The one problem of a list that must not land, and the board untouched.
function problem(board, ops) {
  const copy = structuredClone(board);
  const r = applyOps(board, ops, { newId: counter(0x1000) });
  assert.equal(r.ok, false, `${JSON.stringify(ops)} was accepted`);
  assert.equal(r.problems.length, 1);
  assert.deepEqual(board, copy, "the board passed in is unchanged");
  return r.problems[0];
}
const nodeOf = (board, id) => board.nodes.find((n) => n.id === id);
const at = (board, n) => {
  const { x, y } = nodeOf(board, hex(n));
  return [x, y];
};

// Every pair of cards at least 24 apart on one axis.
function assertApart(nodes) {
  for (const [i, a] of nodes.entries()) {
    for (const b of nodes.slice(i + 1)) {
      const apart = a.x + a.width + 24 <= b.x || b.x + b.width + 24 <= a.x || a.y + a.height + 24 <= b.y || b.y + b.height + 24 <= a.y;
      assert.ok(apart, `${a.id} and ${b.id} are too close: ${JSON.stringify([a, b])}`);
    }
  }
}

// ---- the file ----

test("file: a board is written in the fixed shape", () => {
  const { board } = parseBoard(
    JSON.stringify({
      theme: { b: 1, a: 2 },
      edges: [{ label: "then", toNode: "b", zeta: 1, fromNode: "a", id: "e", toEnd: "arrow", fromSide: "left" }],
      nodes: [
        { p2cLayout: "row", label: "R", height: 9.6, width: 5, y: -0.2, x: 1, type: "group", id: "r", background: "b.png" },
        { zed: 1, text: "hi\r\n", color: "1", p2cLook: "note", height: 1, width: 1, y: 1, x: 1, type: "text", id: "a", url: "kept" },
        { subpath: "#x", file: "docs/a.md", id: "b", type: "file" },
      ],
      plan2code: { extra: true, starter: "s", feature: "f", title: "T", id: "i", version: 1 },
    }),
  );
  assert.equal(
    writeBoard(board),
    [
      "{",
      '"plan2code":{"version":1,"id":"i","title":"T","feature":"f","starter":"s","extra":true},',
      '"nodes":[',
      '{"id":"r","type":"group","x":1,"y":0,"width":5,"height":10,"label":"R","background":"b.png","p2cLayout":"row"},',
      '{"id":"a","type":"text","x":1,"y":1,"width":1,"height":1,"color":"1","text":"hi\\r\\n","p2cLook":"note","zed":1,"url":"kept"},',
      '{"id":"b","type":"file","file":"docs/a.md","subpath":"#x"}',
      "],",
      '"edges":[',
      '{"id":"e","fromNode":"a","fromSide":"left","toNode":"b","toEnd":"arrow","label":"then","zeta":1}',
      "],",
      '"theme":{"b":1,"a":2}',
      "}",
      "",
    ].join("\n"),
  );
  assert.equal(writeBoard(empty()), `{\n"plan2code":{"version":1,"id":"${BOARD_ID}","title":"Ideas"},\n"nodes":[\n],\n"edges":[\n]\n}\n`);
});

test("file: a written board reads back equal, and writes the same bytes again", () => {
  const { board } = run(empty(), [
    { op: "add", kind: "region", label: "Plan", layout: "grid", as: "r" },
    { op: "add", kind: "text", text: 'Quote " and\nline } , {', look: "note", color: "#a1b2c3", place: { in: "r" }, as: "a" },
    { op: "add", kind: "link", url: "https://example.com/a?b=1", as: "b" },
    { op: "add", kind: "image", file: `${BOARD_ID}.pictures/p.jpg` },
    { op: "connect", from: "a", to: "b", label: "see" },
  ]);
  const text = writeBoard(board);
  const back = parseBoard(text);
  assert.deepEqual(back.problems, []);
  assert.deepEqual(back.board, board);
  assert.equal(writeBoard(back.board), text);
  assert.ok(!text.includes("\r") && text.endsWith("}\n"));
});

test("file: moving one card changes one line", () => {
  const before = boardOf([card(1, 0, 0), card(2, 400, 0), card(3, 800, 0)]);
  const { board, touched } = run(before, [{ op: "move", id: hex(2), x: 420.4, y: 60 }]);
  const a = writeBoard(before).split("\n");
  const b = writeBoard(board).split("\n");
  assert.equal(a.length, b.length);
  assert.deepEqual(a.flatMap((line, i) => (line === b[i] ? [] : [b[i]])), [
    `{"id":"${hex(2)}","type":"text","x":420,"y":60,"width":200,"height":100,"text":"Card 2"},`,
  ]);
  assert.deepEqual(touched, [hex(2)]);
});

test("file: unknown keys, items and top-level keys survive an unrelated edit byte for byte", () => {
  const lines = [
    "{",
    '"plan2code":{"version":1,"id":"i","title":"T","x":2.5,"later":{"z":[1,{"y":null}],"a":"\\u0001"}},',
    '"nodes":[',
    '{"id":"odd","type":"drawing","x":5,"y":5,"width":50,"height":50,"strokes":[[1.5,2],[3,4e-7]],"b":1,"a":2},',
    '{"id":"doc","type":"file","x":0,"y":900,"width":300,"height":300,"file":"docs/xsi.md","subpath":"#top","pinned":true},',
    `{"id":"${hex(1)}","type":"text","x":0,"y":300,"width":200,"height":100,"text":"one","styleAttributes":{"border":"dashed"},"__proto__":{"p":1}}`,
    "],",
    '"edges":[',
    `{"id":"e1","fromNode":"odd","fromSide":"right","toNode":"${hex(1)}","toSide":"left","style":"wavy","width":1.5}`,
    "],",
    '"metadata":{"version":"1.0-1.0","frontmatter":{}},',
    '"__proto__":{"q":2},',
    '"another":[ ]'.replace(" ", ""),
    "}",
    "",
  ];
  const { board } = parseBoard(lines.join("\n"));
  assert.equal(writeBoard(board), lines.join("\n"));
  const next = run(board, [{ op: "edit", id: hex(1), text: "two" }]).board;
  assert.equal(writeBoard(next), lines.join("\n").replace('"text":"one"', '"text":"two"'));
});

test("file: a tab-indented board of another tool reads, and the next write is in the fixed shape", () => {
  const text = [
    "{",
    '\t"nodes":[',
    '\t\t{"id":"754a8ef995f366bc","type":"group","x":-300,"y":-460,"width":610,"height":200,"label":"Group"},',
    '\t\t{"id":"8132d4d894c80022","type":"file","file":"notes/readme.md","x":-280,"y":-200,"width":570,"height":560,"color":"6"},',
    '\t\t{"id":"7efdbbe0c4742315","type":"file","file":"img/logo.svg","x":-280,"y":-440,"width":217,"height":80},',
    '\t\t{"id":"59e896bc8da20699","type":"text","text":"Learn more:\\n\\n- [Apps](/docs/apps.md)","x":40,"y":-440,"width":250,"height":160},',
    '\t\t{"id":"0ba565e7f30e0652","type":"link","url":"https://example.com","x":360,"y":-400,"width":400,"height":400}',
    "\t],",
    '\t"edges":[',
    '\t\t{"id":"6fa11ab87f90b8af","fromNode":"7efdbbe0c4742315","fromSide":"right","toNode":"59e896bc8da20699","toSide":"left"}',
    "\t]",
    "}",
  ].join("\r\n");
  const { board, problems } = parseBoard(`\uFEFF${text}`);
  assert.deepEqual(problems, []);
  assert.deepEqual(board.meta, { version: 1 }, "no id and no title until a save gives it both");
  assert.equal(board.readOnly, false);
  const out = writeBoard(run(board, [{ op: "move", id: "59e896bc8da20699", x: 60, y: -440 }]).board).split("\n");
  assert.deepEqual(out.slice(0, 5), [
    "{",
    '"plan2code":{"version":1},',
    '"nodes":[',
    '{"id":"754a8ef995f366bc","type":"group","x":-300,"y":-460,"width":610,"height":200,"label":"Group"},',
    '{"id":"8132d4d894c80022","type":"file","x":-280,"y":-200,"width":570,"height":560,"color":"6","file":"notes/readme.md"},',
  ]);
  assert.equal(out.length, 14, "a line for each of the 5 nodes and the edge, and 8 around them");
});

test("file: a pretty-printed and a minified copy read as the same board", () => {
  const raw = JSON.parse(writeBoard(boardOf([card(1, 0, 0), region(2, 0, 0, 500, 500)], [{ id: "e", fromNode: hex(1), toNode: hex(2) }])));
  assert.deepEqual(parseBoard(JSON.stringify(raw, null, 2)), parseBoard(JSON.stringify(raw)));
});

test("file: what is not a board gives a problem and no board, and never throws", () => {
  const bad = [undefined, null, 7, "", "nope", "null", "[]", "{}", '{"nodes":{}}', '{"nodes":[1]}', '{"nodes":[],"edges":{}}', '{"nodes":[],"edges":[null]}', '{"nodes":[],"plan2code":"x"}'];
  for (const text of bad) {
    const r = parseBoard(text);
    assert.equal(r.board, null, String(text));
    assert.equal(r.problems.length, 1, String(text));
  }
});

test("file: a newer board reads as read-only and refuses every list", () => {
  for (const version of ["2", '"2"', '"next"']) {
    const { board } = parseBoard(`{"plan2code":{"version":${version}},"nodes":[],"edges":[]}`);
    assert.equal(board.readOnly, true, version);
    for (const ops of [[], [{ op: "add", kind: "text" }], [{ op: "nope" }, { op: "board", title: "x" }]]) {
      assert.deepEqual(problem(board, ops), { at: 0, message: "newer" });
    }
  }
  assert.equal(empty().readOnly, false);
  assert.equal(FORMAT_VERSION, 1);
});

test("file: a path that is empty, absolute, climbs out or has a backslash is refused, and its node is kept", () => {
  const bad = ["", " ", "a\\b.md", "/etc/passwd", "C:/x.md", "c:x.md", "~/x.md", "../x.md", "docs/../../x.md", "docs/.."];
  const nodes = [...bad.map((file, i) => ({ id: `bad${i}`, type: "file", x: 0, y: 0, width: 1, height: 1, file })), { id: "none", type: "file" }];
  const good = ["docs/xsi.md", "a..b/c.md", ".plan/x.md", "notes/a: b.md"];
  nodes.push(...good.map((file, i) => ({ id: `good${i}`, type: "file", file })));
  const { board } = parseBoard(JSON.stringify({ nodes }));
  assert.deepEqual(board.refused, [...bad.map((_, i) => `bad${i}`), "none"]);
  const written = JSON.parse(writeBoard(board));
  assert.deepEqual(written.nodes, nodes);
  for (const p of bad) assert.equal(typeof pathProblem(p), "string", p);
  for (const p of good) assert.equal(pathProblem(p), null, p);
  assert.ok(!run(board, [{ op: "delete", id: "bad0" }]).board.refused.includes("bad0"));
});

test("file name: made from the title, numbered on a clash, never a Windows device name", () => {
  assert.equal(fileStem("File format: options!"), "file-format-options");
  assert.equal(fileStem("  --  "), "board");
  assert.equal(fileStem(undefined), "board");
  assert.equal(fileStem("Über 日本語"), "über-日本語");
  assert.equal(fileStem(`${"a".repeat(59)} bcd`), "a".repeat(59), "no hyphen left at the cut");
  assert.equal([...fileStem("x".repeat(200))].length, 60);
  for (const name of ["CON", "nul", "Prn", "aux", "com1", "LPT9", "com¹"]) assert.match(fileStem(name), /-board$/, name);
  assert.equal(fileStem("com10"), "com10");
  assert.equal(fileNameFor("Ideas", []), "ideas.canvas");
  assert.equal(fileNameFor("Ideas", ["IDEAS.canvas", "ideas-2.Canvas"]), "ideas-3.canvas");
  assert.equal(fileNameFor("nul", ["nul-board.canvas"]), "nul-board-2.canvas");
});

// ---- operations ----

test("operations: add writes each kind with its default size, regions behind cards", () => {
  assert.deepEqual(KINDS, ["text", "link", "image", "doc", "page", "board", "region"]);
  const { board, touched, names } = run(empty(), [
    { op: "add", kind: "text", text: "Hi", as: "t" },
    { op: "add", kind: "text", look: "note" },
    { op: "add", kind: "link", url: "http://example.com" },
    { op: "add", kind: "image", file: "p.jpg" },
    { op: "add", kind: "region", label: "R1" },
    { op: "add", kind: "region", id: "00000000000000ff", width: 600.4, height: 300, place: { x: -5.5, y: 7 } },
  ]);
  assert.deepEqual(board.nodes.map((n) => n.type), ["group", "group", "text", "text", "link", "file"]);
  assert.deepEqual(board.nodes[1], { id: "00000000000000ff", type: "group", x: -5, y: 7, width: 600, height: 300 });
  const sizes = Object.fromEntries(board.nodes.map((n) => [n.p2cLook || n.type, { width: n.width, height: n.height }]));
  assert.deepEqual(
    [sizes.text, sizes.note, sizes.link, sizes.file],
    [DEFAULT_SIZE.text, DEFAULT_SIZE.note, DEFAULT_SIZE.link, DEFAULT_SIZE.image],
  );
  assert.deepEqual(names, { t: hex(0x1000) });
  assert.equal(touched.length, 6);
});

test("operations: a list whose fourth is bad changes nothing", () => {
  const board = boardOf([card(1, 0, 0), card(2, 400, 0)]);
  const ops = [
    { op: "edit", id: hex(1), text: "changed" },
    { op: "delete", id: hex(2) },
    { op: "board", title: "New" },
    { op: "move", id: hex(2), x: 0, y: 0 },
    { op: "add", kind: "text" },
  ];
  assert.equal(problem(board, ops).at, 3);
});

test("operations: names stand for ids later in the same list", () => {
  const { board, names } = run(empty(), [
    { op: "add", kind: "text", as: "first" },
    { op: "add", kind: "text", as: "second", place: { below: "first" } },
    { op: "connect", from: "first", to: "second", as: "arrow" },
    { op: "edit", id: "arrow", label: "then", color: "3" },
  ]);
  assert.deepEqual(board.edges, [{ id: names.arrow, fromNode: names.first, toNode: names.second, toEnd: "arrow", label: "then", color: "3" }]);
  assert.match(problem(empty(), [{ op: "connect", from: "a", to: "b" }]).message, /no item "a"/);
  assert.match(problem(boardOf([card(1, 0, 0)]), [{ op: "add", kind: "text", as: "a" }, { op: "add", kind: "text", as: "a" }]).message, /already used/);
  assert.match(problem(boardOf([card(1, 0, 0)]), [{ op: "add", kind: "text", as: hex(1) }]).message, /is an id/);
});

test("operations: edit changes only what it is given, and clears with the plain values", () => {
  const board = boardOf([card(1, 0, 0, { color: "2", p2cLook: "note", mine: 1 }), region(2, 900, 0, 300, 300, { label: "R", p2cLayout: "row" })]);
  assert.deepEqual(nodeOf(run(board, [{ op: "edit", id: hex(1), text: "" }]).board, hex(1)), { ...board.nodes[0], text: "" });
  const { board: cleared } = run(board, [
    { op: "edit", id: hex(1), look: "card", color: "" },
    { op: "edit", id: hex(2), layout: "free", label: "" },
  ]);
  assert.deepEqual(cleared.nodes, [card(1, 0, 0, { mine: 1 }), region(2, 900, 0, 300, 300)]);
});

test("operations: resize, delete with its arrows, and the board's title and feature", () => {
  const edges = [
    { id: "e1", fromNode: hex(1), toNode: hex(2) },
    { id: "e2", fromNode: hex(2), toNode: hex(3) },
    { id: "e3", fromNode: hex(1), toNode: hex(3) },
  ];
  const board = boardOf([region(3, -50, -50, 400, 400), card(1, 0, 0), card(2, 400, 0)], edges);
  const resized = run(board, [{ op: "resize", id: hex(1), width: 40, height: 41.6 }]).board;
  assert.deepEqual([nodeOf(resized, hex(1)).width, nodeOf(resized, hex(1)).height], [40, 42]);
  const gone = run(board, [{ op: "delete", id: hex(2) }]);
  assert.deepEqual(gone.board.edges.map((e) => e.id), ["e3"]);
  assert.deepEqual([...gone.touched].sort(), [hex(2), "e1", "e2"].sort());
  const noRegion = run(board, [{ op: "delete", id: hex(3) }]).board;
  assert.deepEqual(noRegion.nodes, board.nodes.slice(1), "the members stay where they are");
  assert.deepEqual(run(board, [{ op: "delete", id: "e1" }]).board.edges.map((e) => e.id), ["e2", "e3"]);
  const named = run(board, [{ op: "board", title: "  New  ", feature: "canvas" }]);
  assert.deepEqual(named.board.meta, { version: 1, id: BOARD_ID, title: "New", feature: "canvas" });
  assert.deepEqual(named.touched, []);
  assert.deepEqual(run(named.board, [{ op: "board", feature: "" }]).board.meta, { version: 1, id: BOARD_ID, title: "New" });
});

test("operations: the board remembers its starter, and an unknown one in a file is kept", () => {
  assert.deepEqual(STARTER_IDS, ["key-docs", "feature-glance", "project-map"]);
  assert.ok(Object.isFrozen(STARTER_IDS));
  let board = empty();
  for (const starter of STARTER_IDS) {
    board = run(board, [{ op: "board", starter }]).board;
    assert.equal(board.meta.starter, starter);
  }
  assert.match(writeBoard(board), /"plan2code":\{"version":1,"id":"[0-9a-f]+","title":"Ideas","starter":"project-map"\},/);
  assert.equal("starter" in run(board, [{ op: "board", starter: "" }]).board.meta, false);
  for (const starter of ["other", "Key-docs", 1, null]) assert.match(problem(board, [{ op: "board", starter }]).message, /^starter must be/);

  const odd = { ...board, meta: { ...board.meta, starter: "from-later" } };
  const renamed = run(odd, [{ op: "board", title: "New" }]).board;
  assert.equal(parseBoard(writeBoard(renamed)).board.meta.starter, "from-later");
  assert.equal("starter" in run(odd, [{ op: "board", starter: "" }]).board.meta, false);
});

test("operations: what is not allowed is a problem", () => {
  const board = boardOf([card(1, 0, 0), card(2, 400, 0), region(3, 0, 900, 300, 300)], [{ id: "e", fromNode: hex(1), toNode: hex(2) }]);
  const bad = [
    null,
    { op: "paint" },
    { op: "constructor" },
    { op: "add", kind: "drawing" },
    { op: "add", kind: "link" },
    { op: "add", kind: "link", url: "javascript:alert(1)" },
    { op: "add", kind: "image" },
    { op: "add", kind: "image", file: "../a.jpg" },
    { op: "add", kind: "text", url: "https://example.com" },
    { op: "add", kind: "text", colr: "1" },
    { op: "add", kind: "text", color: "7" },
    { op: "add", kind: "text", color: 1 },
    { op: "add", kind: "text", look: "big" },
    { op: "add", kind: "text", text: 5 },
    { op: "add", kind: "region", layout: "circle" },
    { op: "add", kind: "text", width: 39 },
    { op: "add", kind: "text", id: "short" },
    { op: "add", kind: "text", id: hex(1) },
    { op: "add", kind: "text", place: { x: 1 } },
    { op: "add", kind: "text", place: { x: Infinity, y: 0 } },
    { op: "add", kind: "text", place: { in: hex(1) } },
    { op: "add", kind: "text", place: { in: hex(3), beside: hex(1) } },
    { op: "add", kind: "text", place: { beside: "e" } },
    { op: "add", kind: "text", place: { free: false } },
    { op: "edit", id: "gone", text: "x" },
    { op: "edit", id: hex(1), url: "https://example.com" },
    { op: "edit", id: "e", text: "x" },
    { op: "move", id: hex(1) },
    { op: "move", id: hex(1), x: 1 },
    { op: "move", id: hex(1), x: 1, y: 1, place: { free: true } },
    { op: "move", id: "e", x: 1, y: 1 },
    { op: "move", id: hex(1), place: { beside: hex(1) } },
    { op: "resize", id: hex(1), width: 200 },
    { op: "resize", id: hex(1), width: 200, height: 20 },
    { op: "resize", id: "e", width: 200, height: 200 },
    { op: "delete" },
    { op: "connect", from: hex(1), to: hex(1) },
    { op: "connect", from: hex(1), to: hex(2) },
    { op: "connect", from: hex(1), to: "e" },
    { op: "board" },
    { op: "board", title: "   " },
    { op: "board", title: "x".repeat(81) },
    { op: "board", feature: "a/b" },
    { op: "board", feature: "a\\b" },
    { op: "board", feature: ".." },
  ];
  for (const op of bad) assert.equal(problem(board, [{ op: "edit", id: hex(1), text: "x" }, op]).at, 1);
  assert.equal(problem(board, "x").at, 0);
  assert.equal(run(board, [{ op: "connect", from: hex(2), to: hex(1) }]).board.edges.length, 2, "the other direction is another arrow");
});

// ---- file cards ----

test("files: a path's kind is told by its ending, or by this board's pictures folder", () => {
  const kinds = {
    image: ["a.png", "a.JPG", "a.jpeg", "a.gif", "a.webp", "a.avif", "a.bmp", "docs/a.SVG"],
    doc: ["a.md", "docs/README.MD", "a.markdown"],
    page: ["a.html", "specs/one/a.HTM"],
    other: ["a.txt", "a.js", "a.canvas", "md", "a.md/b", "a.md ", "a.constructor", "", undefined],
  };
  for (const [kind, list] of Object.entries(kinds)) for (const file of list) assert.equal(fileKind(file), kind, String(file));
  assert.equal(fileKind(`${BOARD_ID}.pictures/p`, BOARD_ID), "image");
  assert.equal(fileKind(`${BOARD_ID}.pictures/p`), "other");
  assert.equal(fileKind(`${hex(2)}.pictures/p`, BOARD_ID), "other", "another board's folder goes by the ending");
});

test("files: a doc, a page and a project picture are added as plain file nodes with their default size", () => {
  assert.deepEqual([DEFAULT_SIZE.doc, DEFAULT_SIZE.page], [{ width: 420, height: 480 }, { width: 640, height: 480 }]);
  const pasted = `${BOARD_ID}.pictures/p.jpg`;
  const added = [
    ["doc", "docs/a.md"],
    ["page", "specs/one/prototype.html"],
    ["image", "docs/logo.png"],
    ["image", pasted],
  ];
  const { board } = run(empty(), added.map(([kind, file]) => ({ op: "add", kind, file })));
  assert.deepEqual(board.nodes.map(({ id, x, y, ...node }) => node), added.map(([kind, file]) => ({ type: "file", ...DEFAULT_SIZE[kind], file })));
  assert.equal(FORMAT_VERSION, 1);
  const text = writeBoard(board);
  assert.equal(board.meta.version, 1);
  assert.match(text, /\{"id":"[0-9a-f]{16}","type":"file","x":0,"y":0,"width":420,"height":480,"file":"docs\/a\.md"\}/);
  assert.deepEqual(parseBoard(text).board, board);
});

test("files: a path whose ending does not fit its kind is refused, naming the endings that do", () => {
  const wrong = [
    ["doc", "a.html", "a doc needs a file ending in .md, .markdown"],
    ["page", "a.md", "a page needs a file ending in .html, .htm"],
    ["image", "a.md", "an image needs a file ending in .png, .jpg, .jpeg, .gif, .webp, .avif, .bmp, .svg"],
    ["doc", `${BOARD_ID}.pictures/p.jpg`, "a doc needs a file ending in .md, .markdown"],
  ];
  for (const [kind, file, message] of wrong) assert.equal(problem(empty(), [{ op: "add", kind, file }]).message, message);
  assert.equal(problem(empty(), [{ op: "add", kind: "doc" }]).message, "a doc needs a file");
  assert.equal(problem(empty(), [{ op: "add", kind: "page" }]).message, "a page needs a file");
  assert.match(problem(empty(), [{ op: "add", kind: "doc", file: "../a.md" }]).message, /climbs out/);
});

test("files: an edit changes a file card's color, never its file", () => {
  for (const [kind, file] of [["doc", "a.md"], ["page", "a.html"], ["image", "a.png"]]) {
    const { board, names } = run(empty(), [{ op: "add", kind, file, as: "c" }]);
    assert.equal(nodeOf(run(board, [{ op: "edit", id: names.c, color: "2" }]).board, names.c).color, "2");
    assert.match(problem(board, [{ op: "edit", id: names.c, file }]).message, new RegExp(`"file" does not apply to an edit of a(n)? ${kind}`));
  }
});

// ---- free room ----

test("room: 50 cards with no positions overlap nothing, and land the same twice", () => {
  const ops = Array.from({ length: 50 }, (_, i) => ({ op: "add", kind: KINDS[i % 3], ...[{ look: i % 2 ? "note" : "card" }, { url: "https://example.com" }, { file: "p.jpg" }][i % 3] }));
  const start = boardOf([card(1, 13, -7, { width: 333, height: 111 }), region(2, -100, -100, 700, 500), { id: "odd", type: "drawing" }]);
  const a = run(start, ops).board;
  assert.deepEqual(run(start, ops).board, a);
  const cards = a.nodes.filter((n) => n.type !== "group" && n.width);
  assert.equal(cards.length, 51);
  assertApart(cards);
  for (const n of cards.slice(1)) assert.deepEqual([n.x % 20 === 0, n.y % 20 === 0], [true, true], "on the grid");
});

test("room: anywhere free starts at 0, 0, fills a row at least 1,600 wide, then goes down", () => {
  const size = { width: 320, height: 200 };
  assert.deepEqual(findRoom(empty(), size), { x: 0, y: 0 });
  assert.deepEqual(findRoom(boardOf([card(1, 0, 0)]), size, { free: true }), { x: 240, y: 0 });
  assert.deepEqual(findRoom(boardOf([card(1, 0, 0, { width: 1500 })]), size), { x: 0, y: 140 });
  assert.deepEqual(findRoom(empty(), size, { x: 3, y: 4 }), { x: 3, y: 4 });
  assert.equal(findRoom(empty(), size, { beside: "gone" }), null);
});

test("room: beside slides down and below slides right until free", () => {
  const size = { width: 200, height: 100 };
  const board = boardOf([card(1, 0, 10), card(2, 300, 0), card(3, 300, 130), card(4, 0, 200)]);
  assert.deepEqual(findRoom(boardOf([card(1, 0, 10)]), size, { beside: hex(1) }), { x: 240, y: 10 });
  assert.deepEqual(findRoom(board, size, { beside: hex(1) }), { x: 240, y: 260 });
  assert.deepEqual(findRoom(boardOf([card(1, 5, 0)]), size, { below: hex(1) }), { x: 5, y: 140 });
  assert.deepEqual(findRoom(board, size, { below: hex(1) }), { x: 540, y: 140 });
});

test("room: in a region fills it, then goes under the lowest card and grows the region", () => {
  const board = boardOf([region(1, 0, 0, 500, 200)]);
  const add = { op: "add", kind: "text", width: 200, height: 100, place: { in: hex(1) } };
  const two = run(board, [add, add]).board;
  assert.deepEqual(two.nodes.slice(1).map((n) => [n.x, n.y]), [[40, 40], [40, 180]], "a second card in the row would end at 480, past the 24 kept at the right edge");
  assert.deepEqual([two.nodes[0].width, two.nodes[0].height], [500, 304]);
  assert.equal(membersOf(two, hex(1)).length, 2);
  const wide = run(boardOf([region(1, 0, 0, 520, 200)]), [add, add, add]);
  assert.deepEqual(wide.board.nodes.slice(1).map((n) => [n.x, n.y]), [[40, 40], [280, 40], [40, 180]]);
  assert.ok(wide.touched.includes(hex(1)), "the region that grew is touched");
  assertApart(wide.board.nodes.slice(1));
});

test("room: a region never lands on another region, and anywhere free keeps out of regions", () => {
  const first = { op: "add", kind: "region", as: "a" };
  const { board, names } = run(empty(), [first, { op: "add", kind: "region", as: "b" }, { op: "add", kind: "text", place: { in: "a" }, as: "t" }, { op: "add", kind: "text", as: "free" }]);
  assert.deepEqual(membersOf(board, names.a), [names.t]);
  assert.deepEqual(membersOf(board, names.b), []);
  for (const way of ["beside", "below", "in"]) {
    const add = { op: "add", kind: "region", width: 200, height: 100, place: { [way]: "a" } };
    const regions = run(empty(), [first, add, add]).board.nodes;
    assertApart(way === "in" ? regions.slice(1) : regions);
  }
});

test("room: a region placed by a nested one stays inside the region around both", () => {
  const nested = boardOf([region(1, 0, 0, 1600, 1000), region(2, 100, 100, 400, 700)]);
  const put = (board, place) => {
    const next = run(board, [{ op: "add", kind: "region", id: hex(9), width: 200, height: 160, place }]).board;
    return { at: at(next, 9), heights: next.nodes.filter((n) => n.id !== hex(9)).map((n) => n.height) };
  };
  assert.deepEqual(put(nested, { in: hex(2) }), { at: [140, 140], heights: [1000, 700] });
  assert.deepEqual(put(nested, { beside: hex(2) }), { at: [540, 100], heights: [1000, 700] });
  assert.deepEqual(put(nested, { below: hex(2) }), { at: [100, 840], heights: [1000, 700] });
  const past = boardOf([region(1, 0, 0, 1000, 700), region(2, 100, 500, 300, 240)]);
  assert.deepEqual(put(past, { beside: hex(2) }), { at: [440, 500], heights: [700, 240] }, "nested by its middle, past the outer edge");
  const stacked = boardOf([region(1, 0, 0, 480, 320), region(2, 0, 360, 480, 320)]);
  assert.deepEqual(put(stacked, { in: hex(1) }), { at: [40, 40], heights: [320, 320] }, "one under the target is not in the way");
});

// ---- regions ----

test("regions: a card belongs by its middle, to the smallest region, and moves with it", () => {
  const board = boardOf([region(1, 0, 0, 1000, 1000), region(2, 0, 0, 300, 300), card(3, 100, 100), card(4, 250, 100), card(5, 950, 100)]);
  assert.deepEqual(membersOf(board, hex(1)), [hex(4)]);
  assert.deepEqual(membersOf(board, hex(2)), [hex(3)]);
  assert.deepEqual(membersOf(board, hex(3)), []);
  const { board: moved, touched } = run(board, [{ op: "move", id: hex(2), x: 10, y: 2000 }]);
  assert.deepEqual([at(moved, 3), at(moved, 4), at(moved, 5)], [[110, 2100], [250, 100], [950, 100]]);
  assert.deepEqual(touched, [hex(2), hex(3)]);
  assert.match(problem(board, [{ op: "move", id: hex(2), place: { below: hex(3) } }]).message, /moves with it/);
});

const members = () => [card(2, 320, 60), card(3, 30, 90, { height: 150 }), card(4, 180, 200)];

test("regions: row, column and grid line the members up and grow the region; free moves nothing", () => {
  const board = boardOf([region(1, 0, 0, 480, 320), ...members()]);
  const laid = (layout) => run(board, [{ op: "edit", id: hex(1), layout }]).board;
  const size = (b) => [nodeOf(b, hex(1)).width, nodeOf(b, hex(1)).height];
  const row = laid("row");
  assert.deepEqual([at(row, 3), at(row, 4), at(row, 2)], [[24, 40], [240, 40], [456, 40]]);
  assert.deepEqual(size(row), [680, 320]);
  const column = laid("column");
  assert.deepEqual([at(column, 2), at(column, 3), at(column, 4)], [[24, 40], [24, 156], [24, 322]]);
  assert.deepEqual(size(column), [480, 446]);
  const grid = laid("grid");
  assert.deepEqual([at(grid, 3), at(grid, 2), at(grid, 4)], [[24, 40], [240, 40], [24, 206]]);
  assert.deepEqual(size(grid), [480, 330]);
  for (const b of [row, column, grid]) assert.equal(layoutRegion(structuredClone(b), hex(1)), false, "lining up again moves nothing");
  const free = run(row, [{ op: "edit", id: hex(1), layout: "free" }]).board;
  assert.deepEqual(free.nodes.slice(1), row.nodes.slice(1));
  assert.deepEqual(size(free), size(row));
  assert.equal(layoutRegion(free, hex(1)), false);
  assert.deepEqual(LAYOUTS, ["row", "column", "grid"]);
});

test("regions: a layout follows a member added, dragged, resized, taken out or deleted", () => {
  const xs = (b) => [2, 3, 4, 9].map((n) => nodeOf(b, hex(n))?.x);
  const row = run(boardOf([region(1, 0, 0, 480, 320, { p2cLayout: "row" }), ...members()]), [{ op: "resize", id: hex(2), width: 200, height: 120 }]).board;
  assert.deepEqual(xs(row), [456, 24, 240, undefined]);
  assert.deepEqual(xs(run(row, [{ op: "add", kind: "text", id: hex(9), width: 100, place: { in: hex(1) } }]).board), [456, 24, 240, 672], "a new one goes last");
  assert.deepEqual(xs(run(row, [{ op: "move", id: hex(2), x: 0, y: 60 }]).board), [24, 240, 456, undefined], "dropped at the front");
  assert.deepEqual(xs(run(row, [{ op: "resize", id: hex(3), width: 300, height: 100 }]).board), [556, 24, 340, undefined]);
  assert.deepEqual(xs(run(row, [{ op: "move", id: hex(3), x: 3000, y: 0 }]).board), [240, 3000, 24, undefined], "the rest close the gap");
  assert.deepEqual(xs(run(row, [{ op: "delete", id: hex(3) }]).board), [240, undefined, 24, undefined]);
  const moved = run(row, [{ op: "move", id: hex(1), x: 7, y: 3 }]).board;
  assert.deepEqual(xs(moved), [463, 31, 247, undefined], "a moved region carries its members as they are");
});

test("regions: cards added to a row in one list keep the order they were given", () => {
  const add = (i) => ({ op: "add", kind: "text", look: "note", text: String(i), place: { in: "r" } });
  for (const layout of LAYOUTS) {
    const { board, names } = run(empty(), [{ op: "add", kind: "region", layout, as: "r" }, ...[1, 2, 3, 4, 5].map(add)]);
    const cards = board.nodes.slice(1);
    assert.equal(membersOf(board, names.r).length, 5);
    const read = [...cards].sort((a, b) => (layout === "row" ? 0 : a.y - b.y) || a.x - b.x).map((n) => n.text);
    assert.deepEqual(read, ["1", "2", "3", "4", "5"], layout);
  }
});

test("regions: adding to a layout grows the region only as far as the layout needs", () => {
  const note = { op: "add", kind: "text", look: "note", place: { in: hex(1) } };
  const { board } = run(boardOf([region(1, 0, 0, 480, 320, { p2cLayout: "row" }), card(2, 0, 360)]), [note, note]);
  assert.deepEqual([nodeOf(board, hex(1)).width, nodeOf(board, hex(1)).height], [480, 320]);
  assert.deepEqual(at(board, 2), [0, 360], "the card below is left alone");
});

test("regions: a card added or moved into a layout goes last, whatever touches the region", () => {
  const touching = [region(8, 200, 100, 200, 300), region(8, 400, 0, 300, 100), region(8, 380, 80, 100, 100)];
  for (const p2cLayout of LAYOUTS) {
    for (const neighbor of touching) {
      const start = boardOf([region(1, 400, 100, 700, 300, { p2cLayout }), neighbor, card(9, 3000, 3000, { text: "5" })]);
      const add = (text) => ({ op: "add", kind: "text", text, width: 100, height: 100, place: { in: hex(1) } });
      const { board } = run(start, [...["1", "2", "3", "4"].map(add), { op: "move", id: hex(9), place: { in: hex(1) } }]);
      const cards = board.nodes.filter((n) => n.type === "text").sort((a, b) => a.y - b.y || a.x - b.x);
      assert.deepEqual(cards.map((n) => n.text), ["1", "2", "3", "4", "5"], `${p2cLayout} beside ${JSON.stringify(neighbor)}`);
      assert.equal(membersOf(board, hex(1)).length, 5);
    }
  }
});

test("regions: a member made much bigger stays, and setting the same layout lines up again", () => {
  for (const p2cLayout of LAYOUTS) {
    const start = boardOf([region(1, 0, 0, 480, 320, { p2cLayout }), card(2, 24, 40)]);
    const { board } = run(start, [{ op: "resize", id: hex(2), width: 900, height: 700 }]);
    assert.deepEqual(membersOf(board, hex(1)), [hex(2)], p2cLayout);
    assert.deepEqual([nodeOf(board, hex(1)).width, nodeOf(board, hex(1)).height], [948, 764], p2cLayout);
    const astray = boardOf([region(1, 0, 0, 480, 320, { p2cLayout }), card(2, 90, 90)]);
    assert.deepEqual(at(run(astray, [{ op: "edit", id: hex(1), layout: p2cLayout }]).board, 2), [24, 40], p2cLayout);
  }
});

test("regions: a card added to a layout leaves the others in order, and never joins a region nested in it", () => {
  const link = (n) => ({ op: "add", kind: "link", url: `https://example.com/${n}`, as: n, place: { in: "p" } });
  const { board, names } = run(empty(), [{ op: "add", kind: "region", layout: "grid", as: "p" }, ..."abcd".split("").map(link), { op: "add", kind: "text", as: "new", place: { in: "p" } }]);
  const read = board.nodes.slice(1).sort((a, b) => a.y - b.y || a.x - b.x).map((n) => n.id);
  assert.deepEqual(read, ["a", "b", "c", "d", "new"].map((n) => names[n]));
  const uneven = boardOf([region(1, 0, 0, 480, 320, { p2cLayout: "grid" }), card(2, 24, 40, { height: 80 }), card(3, 240, 40, { height: 80 }), card(4, 24, 136)]);
  const tall = run(uneven, [{ op: "add", kind: "text", width: 200, height: 400, place: { in: hex(1) } }]).board;
  assert.deepEqual([at(tall, 2), at(tall, 3), at(tall, 4)], [[24, 40], [240, 40], [24, 136]], "a tall new card does not join two rows");
  for (const p2cLayout of LAYOUTS) {
    const start = boardOf([region(1, 0.4, 0, 1000, 800, { p2cLayout }), region(2, 300, 200, 400, 400)]);
    const next = run(start, [{ op: "add", kind: "text", id: hex(9), place: { in: hex(1) } }]).board;
    assert.deepEqual([membersOf(next, hex(1)), at(next, 9)], [[hex(9)], [24, 40]], p2cLayout);
  }
});

// ---- what changed ----

test("compare: names each kind of change and counts them in one sentence", () => {
  const edge = (id, more = {}) => ({ id, fromNode: hex(1), toNode: hex(2), toEnd: "arrow", ...more });
  const before = boardOf([card(1, 0, 0), card(2, 0, 0), card(3, 0, 0), card(4, 0, 0), card(5, 0, 0), card(6, 0, 0), card(7, 0.4, 0)], [edge("e1"), edge("e2")]);
  const after = boardOf(
    [card(1, 9, 0), card(2, 0, 9), card(3, 0, 0, { width: 300 }), card(4, 0, 0, { text: "New" }), card(5, 0, 0, { color: "1" }), card(7, 0, 0), card(8, 0, 0), card(9, 0, 0), card(10, 0, 0)],
    [edge("e1", { label: "why", color: "2" }), edge("e2")],
  );
  const { cards, summary } = compare(before, after);
  assert.deepEqual(Object.fromEntries(cards.map((c) => [c.id, c.change])), {
    [hex(1)]: "moved",
    [hex(2)]: "moved",
    [hex(3)]: "resized",
    [hex(4)]: "reworded",
    [hex(5)]: "recolored",
    [hex(6)]: "removed",
    [hex(8)]: "added",
    [hex(9)]: "added",
    [hex(10)]: "added",
    e1: "changed",
  });
  assert.equal(summary, "Added 3 cards, removed 1, moved 2, resized 1, reworded 1, recolored 1, changed 1 arrow");
  assert.deepEqual(cards.find((c) => c.id === hex(6)), { id: hex(6), title: "Card 6", change: "removed", before: card(6, 0, 0), after: null });
  assert.deepEqual(cards.find((c) => c.id === "e1"), { id: "e1", title: "why", change: "changed", before: edge("e1"), after: edge("e1", { label: "why", color: "2" }) });
  assert.deepEqual(compare(before, before), { cards: [], summary: "" });
});

test("compare: says arrow or region when every item of a part is one", () => {
  const edge = { id: "e", fromNode: hex(1), toNode: hex(2) };
  const summary = (a, b) => compare(a, b).summary;
  assert.equal(summary(empty(), boardOf([card(1, 0, 0)])), "Added 1 card");
  assert.equal(summary(empty(), boardOf([region(1, 0, 0, 1, 1), region(2, 0, 0, 1, 1)])), "Added 2 regions");
  assert.equal(summary(empty(), boardOf([region(1, 0, 0, 1, 1), card(2, 0, 0)])), "Added 2 cards");
  assert.equal(summary(boardOf([card(1, 0, 0), card(3, 0, 0)]), boardOf([card(1, 5, 0)], [edge])), "Added 1 arrow, removed 1 card, moved 1");
});

test("compare: an arrow of another tool keeps its own keys apart, even with a type", () => {
  const arrow = (x) => ({ id: "e", type: "curve", fromNode: "a", toNode: "b", x });
  assert.equal(compare(boardOf([], [arrow(1.5)]), boardOf([], [arrow(1.6)])).cards.length, 1);
});

test("titles: the first line of words, without its Markdown marks", () => {
  const title = (text, more) => titleOf(card(1, 0, 0, { text, ...more }));
  assert.equal(title("\n---\n## **Big** _idea_ with `code`\nmore"), "Big idea with code");
  assert.equal(title("- [ ] Ask [the team](https://example.com) about snake_case_names"), "Ask the team about snake_case_names");
  assert.equal(title("> 1. ***Both*** 2 * 3 * 4"), "Both 2 * 3 * 4");
  assert.equal(title("```js\nrun()\n```"), "run()");
  assert.equal(title("😀".repeat(80)), "😀".repeat(60));
  assert.equal(title("  \n"), "Card");
  assert.equal(title("", { p2cLook: "note" }), "Note");
  assert.equal(titleOf({ type: "link", url: "https://example.com/a" }), "https://example.com/a");
  assert.equal(titleOf({ type: "file", file: "x.pictures/shot.jpg" }), "shot.jpg");
  assert.equal(titleOf(region(1, 0, 0, 1, 1)), "Region");
  assert.equal(titleOf(region(1, 0, 0, 1, 1, { label: "Plan" })), "Plan");
  assert.equal(titleOf({ id: "e", fromNode: "a", toNode: "b" }), "Arrow");
  assert.equal(titleOf({ id: "odd", type: "drawing" }), "Item");
});

// ---- board links ----

const TARGET = "0123456789abcdef";
const link = (more = {}) => ({ op: "add", kind: "board", board: TARGET, text: "File format", ...more });

test("board links: a text node with p2cBoard, written after p2cLayout, that reads back as it was", () => {
  const { board } = run(boardOf([]), [link()]);
  const [node] = board.nodes;
  assert.deepEqual([node.type, node.text, node.p2cBoard, node.width, node.height], ["text", "File format", TARGET, 320, 80]);
  assert.equal(board.meta.version ?? 1, 1);
  const text = writeBoard(board);
  assert.ok(text.includes(`"text":"File format","p2cBoard":"${TARGET}"}`), text);
  const back = parseBoard(text).board;
  assert.equal(writeBoard(back), text, "the same bytes again");
  // A tool that knows nothing of links reads a text card, and keeps the key.
  const other = parseBoard(text).board;
  other.nodes[0].text = "Renamed by another tool";
  assert.ok(writeBoard(other).includes(`"p2cBoard":"${TARGET}"`));
});

test("board links: add needs board, edit changes text and color but never board", () => {
  assert.match(problem(boardOf([]), [{ op: "add", kind: "board" }]).message, /needs board/);
  for (const bad of ["abc", "0123456789ABCDEF", 5]) assert.match(problem(boardOf([]), [link({ board: bad })]).message, /needs board/);
  assert.match(problem(boardOf([]), [link({ url: "https://example.com" })]).message, /"url" does not apply/);
  const { board } = run(boardOf([]), [link({ as: "a" })]);
  const id = board.nodes[0].id;
  const edited = run(board, [{ op: "edit", id, text: "Other", color: "4" }]).board.nodes[0];
  assert.deepEqual([edited.text, edited.color, edited.p2cBoard], ["Other", "4", TARGET]);
  assert.match(problem(board, [{ op: "edit", id, board: TARGET }]).message, /does not apply to an edit of a board link/);
  assert.match(problem(board, [{ op: "edit", id, look: "note" }]).message, /does not apply/);
});

test("board links: a p2cBoard that is not an id is a plain text card", () => {
  const board = boardOf([card(1, 0, 0, { p2cBoard: "nope" })]);
  assert.equal(run(board, [{ op: "edit", id: hex(1), look: "note" }]).board.nodes[0].p2cLook, "note");
});
