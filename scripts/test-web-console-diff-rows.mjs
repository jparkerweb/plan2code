// Web console tests, the Git page's diff window logic: public/diff-rows.js
// turns a parsed diff into side by side rows, folds, a list of changes and
// word marks. Rows are always built from unified diff text read by parseDiff().
// Run with:
// node --test scripts/test-web-console-diff-rows.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { parseDiff } from "../src/web-console/public/diff-parse.js";
import {
  buildRows,
  onlyLineEndings,
  makeFolds,
  unfold,
  showRow,
  listChanges,
  readDiffView,
  writeDiffView,
  markWords,
  FOLD_CONTEXT,
  FOLD_STEP,
  MARK_MAX_CHARS,
} from "../src/web-console/public/diff-rows.js";

// The lines of a whole-file diff whose one hunk holds `body`, as the page reads them.
function linesOf(body) {
  const oldCount = body.filter((l) => l[0] === " " || l[0] === "-").length;
  const newCount = body.filter((l) => l[0] === " " || l[0] === "+").length;
  const at = (count) => `${count ? 1 : 0},${count}`;
  const text = ["diff --git a/f.txt b/f.txt", "--- a/f.txt", "+++ b/f.txt", `@@ -${at(oldCount)} +${at(newCount)} @@`, ...body, ""].join("\n");
  const r = parseDiff(text);
  assert.equal(r.bad, undefined, "read as a diff");
  const lines = r.files[0].hunks.flatMap((h) => h.lines);
  assert.equal(lines.length, body.length, "every line of the diff was read");
  return lines;
}
const rowsOf = (body) => buildRows(linesOf(body));
const side = (s) => (s ? [s.no, s.text] : null);
const shape = (rows) => rows.map((r) => [r.kind, side(r.old), side(r.new)]);
const same = (n) => Array.from({ length: n }, (_, i) => ` line ${i}`);
// Rows of `count` unchanged lines with a changed pair before each index in `at`.
const withChanges = (count, at) => rowsOf(same(count).flatMap((l, i) => (at.includes(i) ? ["-old", "+new", l] : [l])));
const ranges = (list) => list.map((r) => [r.from, r.to]);
const NO_NEWLINE = "\\ No newline at end of file";

// ---- rows ----

test("an equal run of removed and added lines pairs up in order", () => {
  const rows = rowsOf([" top", "-one", "-two", "+ONE", "+TWO", " end"]);
  assert.deepEqual(shape(rows), [
    ["same", [1, "top"], [1, "top"]],
    ["change", [2, "one"], [2, "ONE"]],
    ["change", [3, "two"], [3, "TWO"]],
    ["same", [4, "end"], [4, "end"]],
  ]);
  assert.ok(rows.every((r) => r.eolOnly === false));
});

test("an uneven run leaves its extra lines alone on their side", () => {
  assert.deepEqual(shape(rowsOf([" top", "-one", "+ONE", "+more", "+most", " mid", "-a", "-b", "+A", " end"])), [
    ["same", [1, "top"], [1, "top"]],
    ["change", [2, "one"], [2, "ONE"]],
    ["add", null, [3, "more"]],
    ["add", null, [4, "most"]],
    ["same", [3, "mid"], [5, "mid"]],
    ["change", [4, "a"], [6, "A"]],
    ["del", [5, "b"], null],
    ["same", [6, "end"], [7, "end"]],
  ]);
});

test("runs that only add or only remove", () => {
  assert.deepEqual(shape(rowsOf([" a", "+b", "+c", " d"])), [
    ["same", [1, "a"], [1, "a"]],
    ["add", null, [2, "b"]],
    ["add", null, [3, "c"]],
    ["same", [2, "d"], [4, "d"]],
  ]);
  assert.deepEqual(shape(rowsOf([" a", "-b", "-c", " d"])), [
    ["same", [1, "a"], [1, "a"]],
    ["del", [2, "b"], null],
    ["del", [3, "c"], null],
    ["same", [4, "d"], [2, "d"]],
  ]);
});

test("changes on the first and the last line", () => {
  assert.deepEqual(shape(rowsOf(["-first", "+FIRST", " mid", "-last", "+LAST"])), [
    ["change", [1, "first"], [1, "FIRST"]],
    ["same", [2, "mid"], [2, "mid"]],
    ["change", [3, "last"], [3, "LAST"]],
  ]);
});

test("the lines of several hunks follow on, and an empty list is no rows", () => {
  const f = parseDiff(
    ["diff --git a/f b/f", "--- a/f", "+++ b/f", "@@ -1,2 +1,2 @@", "-a", "+A", " b", "@@ -9,2 +9,1 @@", " i", "-j", ""].join("\n")
  ).files[0];
  assert.deepEqual(shape(buildRows(f.hunks.flatMap((h) => h.lines))), [
    ["change", [1, "a"], [1, "A"]],
    ["same", [2, "b"], [2, "b"]],
    ["same", [9, "i"], [9, "i"]],
    ["del", [10, "j"], null],
  ]);
  assert.deepEqual(buildRows([]), []);
  assert.equal(onlyLineEndings([]), false);
  assert.deepEqual(makeFolds([]), []);
  assert.deepEqual(listChanges([]), []);
});

test("a change of line endings only is named, and a real change beside it is not", () => {
  const eol = rowsOf([" top", "-one\r", "-two\r", "+one", "+two"]);
  assert.deepEqual(eol.map((r) => [r.kind, r.eolOnly]), [["same", false], ["change", true], ["change", true]]);
  assert.equal(onlyLineEndings(eol), true);

  const mixed = rowsOf([" top", "-one\r", "-two\r", "+one", "+TWO"]);
  assert.deepEqual(mixed.map((r) => r.eolOnly), [false, true, false]);
  assert.equal(onlyLineEndings(mixed), false);

  assert.equal(onlyLineEndings(rowsOf(["-one\r", "+one", "+two"])), false, "an added line is a real change");
  assert.equal(onlyLineEndings(rowsOf(same(3))), false, "no change at all is not a line ending change");
});

test("a newline added at the end of the file makes no row of its own", () => {
  const rows = rowsOf([" top", "-last", NO_NEWLINE, "+last"]);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[1], {
    kind: "change",
    old: { no: 2, text: "last", noNewline: true },
    new: { no: 2, text: "last" },
    eolOnly: true,
  });
  assert.equal(onlyLineEndings(rows), true);

  const unchanged = rowsOf(["-a", "+b", " last", NO_NEWLINE]);
  assert.equal(unchanged.length, 2);
  assert.equal(unchanged[1].kind, "same");
  assert.equal(unchanged[1].old.noNewline, true);
  assert.equal(unchanged[1].new.noNewline, true);
});

test("building rows leaves the parsed lines as they were", () => {
  const lines = linesOf([" top", "-a", "-b", NO_NEWLINE, "+A", NO_NEWLINE]);
  const before = structuredClone(lines);
  buildRows(lines);
  assert.deepEqual(lines, before);
});

// ---- changes and folds ----

test("changes are listed as runs of rows, in order", () => {
  assert.deepEqual(ranges(listChanges(rowsOf(["-a", "+A", "+B", " c", " d", "-e"]))), [[0, 2], [4, 5]]);
  assert.deepEqual(listChanges(rowsOf(same(4))), []);
});

test("folds keep 3 rows on each side of a change, at the start, between and at the end", () => {
  // Rows: 0-19 same, 20 change, 21-50 same, 51 change, 52-70 same.
  const rows = withChanges(69, [20, 50]);
  assert.equal(rows.length, 71);
  assert.deepEqual(ranges(listChanges(rows)), [[20, 21], [51, 52]]);
  assert.equal(FOLD_CONTEXT, 3);
  assert.deepEqual(ranges(makeFolds(rows)), [[0, 17], [24, 48], [55, 71]]);
});

test("short stretches are not folded", () => {
  // Between two changes: 6 rows are all context, 7 leave one row, 8 leave two.
  const between = (n) => ranges(makeFolds(withChanges(n, [0, n]).concat(rowsOf(["-z", "+Z"]))));
  assert.deepEqual(between(6), []);
  assert.deepEqual(between(7), []);
  assert.deepEqual(between(8), [[4, 6]]);
  assert.deepEqual(makeFolds(rowsOf(same(50))), [], "with no change nothing is folded");
});

test("each way to unfold, down to the last rows", () => {
  assert.equal(FOLD_STEP, 20);
  const folds = [{ from: 0, to: 50 }, { from: 60, to: 90 }];
  const before = structuredClone(folds);
  assert.deepEqual(ranges(unfold(folds, 0, "up")), [[20, 50], [60, 90]]);
  assert.deepEqual(ranges(unfold(folds, 0, "down")), [[0, 30], [60, 90]]);
  assert.deepEqual(ranges(unfold(folds, 1, "all")), [[0, 50]]);
  assert.deepEqual(folds, before, "the folds given are left as they were");

  const twice = unfold(unfold(folds, 1, "up"), 1, "up");
  assert.deepEqual(ranges(twice), [[0, 50]], "a fold with fewer than 20 rows left opens whole");
  assert.deepEqual(unfold([{ from: 0, to: 21 }], 0, "up"), [], "one row left is no fold");
  assert.deepEqual(unfold([{ from: 0, to: 21 }], 0, "down"), []);
  assert.deepEqual(ranges(unfold([{ from: 0, to: 22 }], 0, "down")), [[0, 2]]);
});

test("showing a row opens its fold just enough", () => {
  const folds = [{ from: 0, to: 50 }, { from: 60, to: 90 }];
  const before = structuredClone(folds);
  assert.deepEqual(ranges(showRow(folds, 25)), [[0, 22], [29, 50], [60, 90]]);
  assert.deepEqual(ranges(showRow(folds, 0)), [[4, 50], [60, 90]]);
  assert.deepEqual(ranges(showRow(folds, 89)), [[0, 50], [60, 86]]);
  assert.deepEqual(ranges(showRow(folds, 4)), [[8, 50], [60, 90]], "a single row left before it is shown too");
  assert.deepEqual(showRow(folds, 50), folds, "the row after a fold is already on show");
  assert.deepEqual(showRow(folds, 55), folds);
  assert.deepEqual(folds, before);
});

// ---- word marks ----

const text = (pieces) => pieces.map((p) => p.text).join("");
// A line's pieces with the marked ones in brackets, after checking they join back.
function marked(oldText, newText) {
  const r = markWords(oldText, newText);
  if (!r) return null;
  assert.equal(text(r.old), oldText);
  assert.equal(text(r.new), newText);
  const show = (pieces) => pieces.map((p) => (p.mark ? `[${p.text}]` : p.text)).join("");
  return [show(r.old), show(r.new)];
}

test("one changed word, an added word and a removed one", () => {
  assert.deepEqual(marked("const total = 1;", "const count = 1;"), ["const [total] = 1;", "const [count] = 1;"]);
  assert.deepEqual(marked("call(a, b)", "call(a, b, c)"), ["call(a, b)", "call(a, b[, c])"]);
  assert.deepEqual(marked("one two three", "one three"), ["one [two ]three", "one three"]);
});

test("changes in two places leave the words between them unmarked", () => {
  assert.deepEqual(marked("let a = first(x) + 1;", "let b = first(x) + 2;"), ["let [a] = first(x) + [1];", "let [b] = first(x) + [2];"]);
});

test("punctuation only, and spaces only", () => {
  assert.deepEqual(marked("return value,", "return value;"), ["return value[,]", "return value[;]"]);
  assert.deepEqual(marked("  return value", "\treturn value"), ["[  ]return value", "[\t]return value"]);
});

test("marked words that only spaces separate become one mark", () => {
  assert.deepEqual(marked("keep these words: red green end of line", "keep these words: blue pink end of line"), [
    "keep these words: [red green] end of line",
    "keep these words: [blue pink] end of line",
  ]);
});

test("accented and non-Latin words are whole words", () => {
  assert.deepEqual(marked("le café est ouvert", "le cafés est ouvert"), ["le [café] est ouvert", "le [cafés] est ouvert"]);
  // The accent as a combining character of its own.
  assert.deepEqual(marked("le cafe\u0301 ouvert", "le cafe ouvert"), ["le [cafe\u0301] ouvert", "le [cafe] ouvert"]);
  assert.deepEqual(marked("это старый текст", "это новый текст"), ["это [старый] текст", "это [новый] текст"]);
});

test("an emoji is never split", () => {
  // The two share their first half (a high surrogate).
  assert.deepEqual(marked("ship it 😀 now", "ship it 😁 now"), ["ship it [😀] now", "ship it [😁] now"]);
});

test("equal lines and lines with little in common get no marks", () => {
  assert.equal(markWords("same", "same"), null);
  assert.equal(markWords("", ""), null);
  assert.equal(markWords("", "added"), null);
  assert.equal(markWords("import fs from 'node:fs';", "return a + b * c;"), null);
  // Exactly a third of the characters are shared (4 of 12, both lines together).
  assert.deepEqual(marked("ab cdef", "ab wxyz"), ["ab [cdef]", "ab [wxyz]"]);
  assert.equal(markWords("ab cdefg", "ab vwxyz"), null);
  // The same words in another order: only what lines up counts as shared.
  assert.equal(markWords("aa bb cc dd", "dd cc bb aa"), null);
});

test("a line past the length limit gets no marks", () => {
  const long = "word ".repeat(MARK_MAX_CHARS / 5);
  assert.equal(long.length, MARK_MAX_CHARS);
  assert.ok(markWords(long, long.slice(0, -5) + "last "));
  assert.equal(markWords(long + "x", long), null);
  assert.equal(markWords(long, long + "x"), null);
});

// ---- speed ----

const took = (run) => {
  const start = performance.now();
  run();
  return performance.now() - start;
};

test("20,000 rows are built, folded and listed in under 2 seconds", () => {
  const lines = linesOf(same(20000).flatMap((l, i) => (i % 100 === 0 ? [`-old ${i}`, `+new ${i}`] : [l])));
  let rows;
  const ms = took(() => {
    rows = buildRows(lines);
    assert.equal(makeFolds(rows).length, 200);
    assert.equal(listChanges(rows).length, 200);
  });
  assert.equal(rows.length, 20000);
  assert.ok(ms < 2000, `took ${Math.round(ms)} ms`);
});

test("long lines are marked, or given up on, in under a second", () => {
  const words = Array.from({ length: 1600 }, (_, i) => `w${i % 97}`).join(" ").slice(0, 6000);
  assert.equal(words.length, 6000);
  const edited = words.replaceAll("w50 ", "changed ");
  let r;
  let ms = took(() => (r = markWords(words, edited)));
  assert.ok(r, "the 6,000 character lines are marked");
  assert.equal(text(r.new), edited);
  assert.ok(ms < 1000, `marking took ${Math.round(ms)} ms`);

  // Enough characters are shared by chance, so only the cost limit gives up here.
  const noise = (seed) => {
    let n = seed;
    return Array.from({ length: 9999 }, () => "!?.,"[(n = (n * 48271) % 2147483647) % 4]).join("");
  };
  ms = took(() => (r = markWords(noise(1), noise(2))));
  assert.equal(r, null, "the two unlike lines are given up on");
  assert.ok(ms < 1000, `giving up took ${Math.round(ms)} ms`);
});

test("the remembered switches go there and back in every combination", () => {
  for (const wrap of [true, false])
    for (const oneColumn of [true, false])
      for (const ignoreSpace of [true, false]) {
        const view = { wrap, oneColumn, ignoreSpace };
        assert.deepEqual(readDiffView(writeDiffView(view)), view);
      }
  assert.equal(writeDiffView({ wrap: true, oneColumn: false, ignoreSpace: false }), "wrap split", "the default");
  assert.equal(writeDiffView({ wrap: true, oneColumn: true, ignoreSpace: true }), "wrap one ignore-space");
});

test("unknown words are ignored, and a missing, odd or wrong-typed value reads as the default", () => {
  const usual = { wrap: true, oneColumn: false, ignoreSpace: false };
  for (const value of [undefined, null, "", "   ", "shiny", 7, true, {}, ["one"]]) assert.deepEqual(readDiffView(value), usual, String(value));
  assert.deepEqual(readDiffView("split shiny ignore-space"), { wrap: false, oneColumn: false, ignoreSpace: true });
});
