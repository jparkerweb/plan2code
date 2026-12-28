// Plan2Code Web Console - a parsed diff turned into side by side rows, folds, a list of changes and word marks; defines only.
//
// The Git page's diff window draws what these return. No imports and no DOM,
// so plain Node can test it, and no function changes what it is given.

// ---- rows ----

// The lines of all of a file's hunks (parseDiff's `lines`), in order, as rows:
//   { kind: "same" | "change" | "add" | "del", old: { no, text } | null, new: { no, text } | null, eolOnly }
// A side whose line ends the file without a newline also carries `noNewline: true`.
export function buildRows(lines) {
  const rows = [];
  let dels = [];
  let adds = [];
  // The sides made from the line before, which a "\ No newline" line speaks of.
  let last = [];

  // A block ends at an unchanged line: its removed and added lines pair up in
  // order, and what is left over stands alone.
  const closeBlock = () => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i++) {
      const before = dels[i] || null;
      const after = adds[i] || null;
      const kind = before && after ? "change" : before ? "del" : "add";
      // The parser drops the carriage return, so two equal texts differ only
      // in the line ending or in the newline at the end of the file. Rarely
      // they do not differ at all: git can list an unchanged line inside a
      // rewritten block. So trust the flag for a whole file
      // (onlyLineEndings()), not to say what changed in one row.
      rows.push({ kind, old: before, new: after, eolOnly: kind === "change" && before.text === after.text });
    }
    dels = [];
    adds = [];
  };

  for (const line of lines) {
    if (line.kind === "meta") {
      for (const side of last) side.noNewline = true;
      continue;
    }
    const before = line.kind === "add" ? null : { no: line.oldNo, text: line.text };
    const after = line.kind === "del" ? null : { no: line.newNo, text: line.text };
    last = [before, after].filter(Boolean);
    if (line.kind === "del") dels.push(before);
    else if (line.kind === "add") adds.push(after);
    else {
      closeBlock();
      rows.push({ kind: "same", old: before, new: after, eolOnly: false });
    }
  }
  closeBlock();
  return rows;
}

export function onlyLineEndings(rows) {
  const changed = rows.filter((row) => row.kind !== "same");
  return changed.length > 0 && changed.every((row) => row.eolOnly);
}

// Every run of rows that are not the same on both sides, as { from, to }, `to` not included.
export function listChanges(rows) {
  const changes = [];
  let from = -1;
  for (let i = 0; i <= rows.length; i++) {
    const changed = i < rows.length && rows[i].kind !== "same";
    if (changed && from < 0) from = i;
    if (!changed && from >= 0) {
      changes.push({ from, to: i });
      from = -1;
    }
  }
  return changes;
}

// ---- folds ----

export const FOLD_CONTEXT = 3; // unchanged rows kept on each side of a change
export const FOLD_STEP = 20; // rows one press shows

// A fold of one row is no fold: its button would take the same space.
const worthFolding = (fold) => fold.to - fold.from > 1;

// The unchanged stretches to hide, as sorted { from, to } ranges, `to` not included.
export function makeFolds(rows) {
  const changes = listChanges(rows);
  if (!changes.length) return [];
  const folds = [];
  let from = 0;
  for (const change of changes) {
    folds.push({ from, to: change.from - FOLD_CONTEXT });
    from = change.to + FOLD_CONTEXT;
  }
  folds.push({ from, to: rows.length });
  return folds.filter(worthFolding);
}

// Opens one fold: "up" shows more at its start, "down" more at its end, "all" the whole of it.
export function unfold(folds, index, how) {
  return folds
    .map((fold, i) => {
      if (i !== index) return fold;
      if (how === "up") return { from: fold.from + FOLD_STEP, to: fold.to };
      if (how === "down") return { from: fold.from, to: fold.to - FOLD_STEP };
      return { from: fold.to, to: fold.to };
    })
    .filter(worthFolding);
}

// Opens the folds holding `row`, or any row from it to `last`, just enough to
// show them with their context: what is left before and after stays folded.
export function showRow(folds, row, last = row) {
  return folds
    .flatMap((fold) => {
      if (last < fold.from || row >= fold.to) return [fold];
      return [
        { from: fold.from, to: row - FOLD_CONTEXT },
        { from: last + FOLD_CONTEXT + 1, to: fold.to },
      ];
    })
    .filter(worthFolding);
}

// ---- word marks ----

export const MARK_MAX_CHARS = 10000; // a longer line gets no marks
// Steps one compare may take, so a call stays under about 5 milliseconds.
export const MARK_MAX_COST = 100000;
const MIN_SHARED = 1 / 3; // of both lines' characters that are not spaces

// A word in any alphabet with its accents, a run of spaces, or one other
// character (whole, so a surrogate pair stays one).
const TOKEN = /[\p{L}\p{N}_][\p{L}\p{N}\p{M}_]*|\s+|./gsu;
const SPACES = /^\s+$/;

// Which words changed between two lines: { old, new }, each a list of
// { text, mark } pieces that join back into the line, or null for "mark nothing".
export function markWords(oldText, newText) {
  if (oldText === newText) return null;
  if (oldText.length > MARK_MAX_CHARS || newText.length > MARK_MAX_CHARS) return null;
  const a = oldText.match(TOKEN) || [];
  const b = newText.match(TOKEN) || [];
  const total = inkOf(a) + inkOf(b);
  if (mostShared(a, b) < total * MIN_SHARED) return null;

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;

  const kept = sharedTokens(a.slice(start, a.length - end), b.slice(start, b.length - end));
  if (!kept) return null;
  const isKept = (flags, i) => i < start || i >= start + flags.length || flags[i - start] === 1;

  const shared = 2 * inkOf(a.filter((_, i) => isKept(kept.a, i)));
  if (shared < total * MIN_SHARED) return null;

  return { old: toPieces(a, (i) => isKept(kept.a, i)), new: toPieces(b, (i) => isKept(kept.b, i)) };
}

// How many characters of these tokens are not spaces.
const inkOf = (tokens) => tokens.reduce((sum, token) => (SPACES.test(token) ? sum : sum + token.length), 0);

// The most two lines could share if order did not matter, in characters of
// both. It is quick to count, and spares two unlike lines the whole compare.
function mostShared(a, b) {
  const left = new Map();
  for (const token of a) left.set(token, (left.get(token) || 0) + 1);
  const both = b.filter((token) => {
    const count = left.get(token) || 0;
    if (count) left.set(token, count - 1);
    return count > 0;
  });
  return 2 * inkOf(both);
}

// Neighbors with the same mark as one piece; spaces between two marked pieces
// are marked too, so the marks do not flicker word by word.
function toPieces(tokens, isKept) {
  const marks = tokens.map((_, i) => !isKept(i));
  const pieces = [];
  tokens.forEach((text, i) => {
    const mark = marks[i] || (marks[i - 1] === true && marks[i + 1] === true && SPACES.test(text));
    const piece = pieces[pieces.length - 1];
    if (piece && piece.mark === mark) piece.text += text;
    else pieces.push({ text, mark });
  });
  return pieces;
}

// Myers' method ("An O(ND) Difference Algorithm", 1986): the fewest removals
// and additions that turn `a` into `b`. Returns a flag per token, 1 for one
// both share, or null once it passes MARK_MAX_COST steps.
//
// Diagonal k holds the points with x - y = k. Round d finds how far along each
// diagonal d edits reach; only diagonals still inside the grid are followed.
function sharedTokens(a, b) {
  const keep = { a: new Uint8Array(a.length), b: new Uint8Array(b.length) };
  if (!a.length || !b.length) return keep;
  // Numbers compare faster than strings.
  const ids = new Map();
  const toIds = (tokens) =>
    Int32Array.from(tokens, (token) => {
      if (!ids.has(token)) ids.set(token, ids.size);
      return ids.get(token);
    });
  const A = toIds(a);
  const B = toIds(b);
  const N = A.length;
  const M = B.length;

  const DEAD = -2; // a diagonal d edits do not reach inside the grid
  const zero = M + 2;
  const reach = new Int32Array(N + M + 5).fill(DEAD);
  // For the way back: per round its first diagonal and its first entry in
  // `moves`, which holds where each diagonal's run of shared tokens began,
  // times 2, plus 1 when an added token led there.
  const rounds = [];
  const moves = [];
  let cost = 0;
  let lo = 0;
  let hi = 0;

  for (let d = 0; ; d++) {
    rounds.push({ lo, at: moves.length });
    for (let k = lo; k <= hi; k += 2) {
      if (++cost > MARK_MAX_COST) return null;
      let x = 0;
      let added = 0;
      if (d > 0) {
        const right = reach[zero + k - 1]; // remove one token of a
        const down = reach[zero + k + 1]; // add one token of b
        x = right !== DEAD && right < N ? right + 1 : DEAD;
        if (down !== DEAD && down - k <= M && down >= x) {
          x = down;
          added = 1;
        }
      }
      moves.push(x * 2 + added);
      if (x !== DEAD) {
        while (x < N && x - k < M && A[x] === B[x - k]) {
          x++;
          cost++;
        }
        if (x === N && x - k === M) return walkBack(keep, rounds, moves, N, M);
      }
      reach[zero + k] = x;
    }
    while (reach[zero + lo] === DEAD) lo += 2;
    while (reach[zero + hi] === DEAD) hi -= 2;
    lo--;
    hi++;
  }
}

function walkBack(keep, rounds, moves, N, M) {
  let x = N;
  let k = N - M;
  for (let d = rounds.length - 1; d >= 0; d--) {
    const move = moves[rounds[d].at + (k - rounds[d].lo) / 2];
    const began = move >> 1;
    while (x > began) {
      x--;
      keep.a[x] = 1;
      keep.b[x - k] = 1;
    }
    if (move & 1) k++;
    else {
      k--;
      x--;
    }
  }
  return keep;
}

// ---- the window's remembered switches ----

// looks.gitDiffView as words: "split" or "one", with "wrap" and "ignore-space"
// when they are on. Anything without "split" or "one" reads as the default.
export function readDiffView(text) {
  const words = new Set(typeof text === "string" ? text.split(/\s+/) : []);
  if (!words.has("split") && !words.has("one")) return { wrap: true, oneColumn: false, ignoreSpace: false };
  return { wrap: words.has("wrap"), oneColumn: !words.has("split"), ignoreSpace: words.has("ignore-space") };
}

export function writeDiffView({ wrap, oneColumn, ignoreSpace }) {
  return [wrap && "wrap", oneColumn ? "one" : "split", ignoreSpace && "ignore-space"].filter(Boolean).join(" ");
}
