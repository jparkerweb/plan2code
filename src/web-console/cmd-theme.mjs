// Plan2Code Web Console - `theme default`: save the Default look and switch open pages to it.
// `theme --session <sid> --draft <file name>` / `--clear-draft`: put a Themes
// skill draft up on that session's page for a live preview, or take it down.

import fs from "node:fs";
import path from "node:path";

import { LOOKS_FILE, ensureDir, nowIso, readJson, updateState, writeJsonAtomic } from "./files.mjs";
import { listHandles, pidAlive, projectRoot } from "./sessions.mjs";
import { applyPatch, isDraftName, themeProblems } from "./patches.mjs";
import { checkTheme } from "./themes/check.mjs";
import { highlightDefault } from "./themes/names.mjs";
import { DEFAULT_THEME_ID, readThemeById } from "./themes/store.mjs";

// The CLI's own pieces, handed over by console.mjs through useCli() before
// any command runs: console.mjs runs on import, so it cannot be imported back.
let args, print, die, mustSession;
export function useCli(cli) {
  ({ args, print, die, mustSession } = cli);
}

const USAGE = "theme needs: theme default [--session <sid>], theme --session <sid> --draft <file name>, or theme --session <sid> --clear-draft";

// Write one theme patch into a session's state through the state write `post`
// uses. Only the theme part is checked: the way back and a preview must reach
// the page even while the session has something else pending (an unanswered
// note on a card would fail the whole-state check). `make` builds the patch
// from the fresh state. Returns true when it wrote, or the reason it did not.
function writeTheme(dir, make) {
  let problems = [];
  let refused = null;
  const written = updateState(dir, (fresh) => {
    if (!fresh) return null;
    try {
      const patch = make(fresh);
      problems = themeProblems(patch.theme);
      return problems.length ? null : applyPatch(fresh, patch);
    } catch (e) {
      refused = e.message;
      return null;
    }
  });
  return written ? true : refused || problems.join("; ") || "that session has no state";
}

// --draft <name>: the file must sit directly in the session's folder (a bare
// file name, where the skill writes its drafts, never Yours) and pass the
// checker; a broken draft changes nothing. --clear-draft takes it down. The
// rest of the theme signal (a reset stamp) is kept, so the page reads no
// second way back from it.
function cmdDraft() {
  if (args._.length) die(USAGE, 2);
  if (!(args.session || args.sid)) die("--session <sid> is required with --draft and --clear-draft", 2);
  const clear = args["clear-draft"] !== undefined;
  if (clear === (args.draft !== undefined)) die(USAGE, 2);
  const dir = mustSession();
  let name = null;
  if (!clear) {
    name = args.draft;
    if (!isDraftName(name)) die(`--draft takes a bare file name in the session folder, draft- then letters, digits, ".", "_" or "-", ending .json, not ${JSON.stringify(String(name))}`, 2);
    const file = path.join(dir, name);
    let st;
    try {
      st = fs.lstatSync(file);
    } catch {
      st = null;
    }
    if (!st || !st.isFile()) die(`no draft named ${name} in the session folder ${dir}`, 3);
    const buf = fs.readFileSync(file);
    const result = checkTheme(buf.toString("utf8"), { bytes: buf.length });
    if (result.broken) die(`the draft is broken: ${result.broken}`, 4);
  }
  const wrote = writeTheme(dir, (fresh) => ({ theme: { ...(fresh.theme && typeof fresh.theme === "object" ? fresh.theme : {}), draft: name } }));
  if (wrote !== true) die(wrote, 3);
  print({ ok: true, draft: name });
}

// Merges themeId into looks.json the way POST /looks does (the saved keys stay),
// then writes `{ theme: { reset } }` into one session's state, or into every
// live session of this project. The reset replaces the whole theme signal, so
// a draft on preview comes down with it.
export function cmdTheme() {
  if (args.draft !== undefined || args["clear-draft"] !== undefined) return cmdDraft();
  if (args._[0] !== "default" || args._.length > 1) die(USAGE, 2);

  ensureDir(path.dirname(LOOKS_FILE));
  const fallback = readThemeById(DEFAULT_THEME_ID);
  const accent = fallback && fallback.theme ? highlightDefault(fallback.theme) : null;
  const looks = { ...(readJson(LOOKS_FILE, null)?.looks || {}), themeId: DEFAULT_THEME_ID, ...(accent ? { accent } : {}) };
  writeJsonAtomic(LOOKS_FILE, { at: nowIso(), looks });

  const dirs = args.session || args.sid ? [mustSession()] : listHandles(projectRoot()).filter((h) => h.stateDir && pidAlive(h.pid)).map((h) => h.stateDir);
  const patch = { theme: { reset: nowIso() } };
  let sessions = 0;
  for (const dir of dirs) {
    const wrote = writeTheme(dir, () => patch);
    if (wrote === true) sessions++;
    else if (args.session || args.sid) die(wrote, 3);
  }
  print({ ok: true, sessions });
}
