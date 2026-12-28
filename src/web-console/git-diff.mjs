// git-diff.mjs: one listed file's whole diff, for the git board's diff window.
//
// readFileDiff() compares the last commit with the file as it is on disk now,
// which is what Commit takes, and names the reason when there are no lines to
// show. It only reads, it never blocks the server's single thread (every git
// call is asynchronous, unlike git() in git-repo.mjs), and it opens only files
// git itself lists as modified or renamed at that moment: every name handed to
// git comes from that list, never from the caller. Node built-ins only.

import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";

import { isSensitive, parseStatusV2 } from "./git-repo.mjs";

// One request's limit, shared by all the git calls it makes.
export const DIFF_TIMEOUT_MS = 10000;
// The largest file, on either side, whose lines are read.
export const DIFF_MAX_BYTES = 2 * 1024 * 1024;
// A file of DIFF_MAX_BYTES cannot hold this many lines, so this much context
// always covers the whole file.
const WHOLE_FILE = "-U3000000";
// Before every diff. A diff that finds a listed file unchanged rewrites the
// index afterward, and GIT_OPTIONAL_LOCKS does not stop it: this does.
const DIFF = ["--literal-pathspecs", "-c", "diff.autoRefreshIndex=false", "-c", "core.quotePath=false", "diff"];

/** Run git with an args array (never a shell). Resolves to { ok, out, err, timedOut } and never rejects. */
function runGit(args, root, { deadline }) {
  return new Promise((resolve) => {
    const left = Math.ceil(deadline - Date.now());
    // execFile reads a timeout of 0 as "no limit".
    if (left <= 0) return resolve({ ok: false, out: "", err: "", timedOut: true });
    const options = {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
      timeout: left,
      // Without this, git status refreshes the index on disk: a write.
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    };
    try {
      execFile("git", args, options, (e, stdout, stderr) => {
        if (!e) return resolve({ ok: true, out: stdout, err: "", timedOut: false });
        // Output past maxBuffer also kills git, and is not a timeout.
        const timedOut = Boolean(e.killed) && e.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        resolve({ ok: false, out: "", err: String(stderr || e.message || "").trim(), timedOut });
      });
    } catch (e) {
      resolve({ ok: false, out: "", err: String(e?.message || e), timedOut: false });
    }
  });
}

/**
 * The committed file against the one on disk, as runGit() answers. HEAD is
 * named, not the old file's content, wherever that works: only then does git
 * read its index, and with it the rule that a file committed with CRLF keeps
 * its line endings. A rename's answer is used only when it holds that one pair
 * and nothing else, and the rename is compared by content otherwise: git may
 * no longer pair the names (rewritten since, or a copy), and it reads a name
 * as a folder too, so one that was or became a folder would bring every other
 * file in it, secrets included.
 */
async function runDiff(root, { from, to }, flags, deadline) {
  if (from === to) return runGit([...DIFF, ...flags, "HEAD", "--", to], root, { deadline });
  const res = await runGit([...DIFF, ...flags, "-M1%", "HEAD", "--", from, to], root, { deadline });
  if (!res.ok || isOnlyPair(res.out, from, to)) return res;
  return runGit([...DIFF, ...flags, `HEAD:${from}`, "--", to], root, { deadline });
}

/** Is this diff, or --numstat -z answer, the rename of `from` to `to` and no other file? */
function isOnlyPair(out, from, to) {
  if (!out.startsWith("diff --git ")) return out.replace(/^[^\t]*\t[^\t]*\t/, "") === `\0${from}\0${to}\0`;
  // A file's own lines always start with a space, + or -. A name git quotes
  // does not match, and is compared by content.
  return out.includes(`\nrename from ${from}\nrename to ${to}\n`) && !out.includes("\ndiff --git ");
}

const notListed = () => ({
  ok: false,
  error: "not-listed",
  message: "Git does not list this file as modified or renamed.",
});

/** The answer for a git call that did not work out. */
function failure(res) {
  if (res.timedOut) return { ok: false, error: "timeout", message: "Git took too long to read this file." };
  // Warnings can come before the line that says what went wrong.
  const lines = res.err.split(/\r?\n/);
  const line = lines.find((l) => /^(fatal|error):/.test(l)) || lines[0];
  return { ok: false, error: "git-failed", message: line || "Git could not read this file." };
}

/** Git's own entry for `wanted`, as { entry }, or the failure as { failed }. */
async function findListed(root, wanted, deadline) {
  // No path is given to git here: with one, it could not see a rename.
  const res = await runGit(["status", "--porcelain=v2", "-z", "--untracked-files=no"], root, { deadline });
  if (!res.ok) return { failed: failure(res) };
  const entry = parseStatusV2(res.out).files.find(
    (f) => f.path === wanted && (f.state === "modified" || f.state === "renamed"),
  );
  return entry ? { entry } : { failed: notListed() };
}

/**
 * Lines added and removed, whitespace counted: { ok, added, removed, res }.
 * Both are null for a binary file, and when git could not say (ok is false).
 */
async function readCounts(root, names, deadline) {
  const res = await runDiff(root, names, ["--numstat", "-z", "--no-ext-diff", "--no-textconv"], deadline);
  if (!res.ok) return { ok: false, added: null, removed: null, res };
  if (!res.out) return { ok: true, added: 0, removed: 0, res };
  const [added, removed] = res.out.split("\t", 2).map((n) => (/^\d+$/.test(n) ? Number(n) : null));
  return { ok: true, added, removed, res };
}

/** The + and - lines inside the hunks of a unified diff, or null when it has no hunk. */
function countLines(diff) {
  let inHunk = false;
  let any = false;
  let added = 0;
  let removed = 0;
  for (const line of diff.split("\n")) {
    // Every line of a hunk starts with a space, +, - or a backslash.
    if (line.startsWith("diff --git ")) inHunk = false;
    else if (line.startsWith("@@ ")) inHunk = any = true;
    else if (inHunk && line[0] === "+") added++;
    else if (inHunk && line[0] === "-") removed++;
  }
  return any ? { added, removed } : null;
}

/**
 * The whole-file diff of `wanted` (a path from the repository's top, `root`).
 * Resolves to { ok: true, path, oldPath, state, at, kind, added, removed, diff }
 * or { ok: false, error, message }, where error is "not-listed", "timeout" or
 * "git-failed". `diff` is null for every kind but "text".
 */
export async function readFileDiff(root, wanted, { ignoreSpace = false, timeout = DIFF_TIMEOUT_MS } = {}) {
  const deadline = Date.now() + timeout;
  const at = new Date().toISOString();
  const { entry, failed } = await findListed(root, wanted, deadline);
  if (failed) return failed;

  const oldPath = entry.origPath || null;
  const from = oldPath || entry.path;
  const names = { from, to: entry.path };
  const answer = (kind, { added = null, removed = null, diff = null } = {}) => ({
    ok: true,
    path: entry.path,
    oldPath,
    state: entry.state,
    at,
    kind,
    added,
    removed,
    diff,
  });

  let stat;
  try {
    stat = await fs.lstat(path.join(root, entry.path));
  } catch {
    return notListed(); // gone since git listed it
  }
  if (stat.isDirectory()) return answer("submodule");

  if (isSensitive(entry.path) || isSensitive(from)) {
    return answer("hidden", await readCounts(root, names, deadline));
  }

  let tooLarge = stat.size > DIFF_MAX_BYTES;
  if (!tooLarge) {
    const size = await runGit(["cat-file", "-s", `HEAD:${from}`], root, { deadline });
    if (!size.ok) return failure(size);
    tooLarge = Number(size.out) > DIFF_MAX_BYTES;
  }
  if (tooLarge) return answer("too-large", await readCounts(root, names, deadline));

  const res = await runDiff(
    root,
    names,
    [
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--submodule=short",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      WHOLE_FILE,
      ...(ignoreSpace ? ["-w"] : []),
    ],
    deadline,
  );
  if (!res.ok) return failure(res);

  const counts = countLines(res.out);
  // A file that became a link, or the other way, comes as two files: the one
  // deleted and the one made.
  if (res.out.split(/^diff --git /m).length > 2) return answer("type-changed", counts || {});
  if (counts) return answer("text", { ...counts, diff: res.out });
  if (/^Binary files .* differ$/m.test(res.out)) return answer("binary");
  const none = { added: 0, removed: 0 };
  if (!ignoreSpace) return answer("mode-only", none);
  // Nothing left with whitespace ignored: was there anything with it counted?
  const all = await readCounts(root, names, deadline);
  if (!all.ok) return failure(all.res);
  return answer(all.added > 0 || all.removed > 0 ? "whitespace-only" : "mode-only", none);
}
