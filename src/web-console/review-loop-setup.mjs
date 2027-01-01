// Plan2Code Web Console - the Review Loop's setup, remembered per project.

import path from "node:path";

import { ensureDir, HOME_DIR, readJson, withStateLock, writeJsonAtomic } from "./files.mjs";
import { foldKey } from "./workspace.mjs";

// One file for the person, beside loop-setup.json, keyed by the folder a
// session runs in (FR-29: its own entry per project):
//
//   { "schema": 1, "projects": { "<folded worktree>": { ...setup, "saved": "<iso>" } } }
//
// Never under specs/: the server never writes into a project, except boards
// the person keeps, under `.plan2code/boards/`. The notify
// address and kind are not kept here: the Review Loop reads them from the Implementation Loop's setup (FR-26).
export const REVIEW_LOOP_SETUP_FILE = path.join(HOME_DIR, "review-loop-setup.json");
export const REVIEW_LOOP_SETUP_LOCK = "review-loop-setup.json.lock";

const SCOPES = ["branch", "uncommitted", "spec"];
const STRENGTH_WORDS = ["", "thrifty", "balanced", "best"];
// A spec folder directly under specs/, no leading dot (the route's own rule).
const SPEC_KEY = /^specs\/[^/\\.][^/\\]*$/;

export const REVIEW_LOOP_DEFAULTS = Object.freeze({
  scope: "branch",
  spec: "",
  cap: 3,
  commit: true,
  suggestions: false,
  strength: "",
  silenceMinutes: 20,
  notifyRounds: false,
});

/** Problems with a setup entry, as sentences naming the field; empty when it is good. */
export function reviewLoopSetupProblems(entry) {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return ["the setup must be an object"];
  const problems = [];
  for (const key of Object.keys(entry)) {
    if (!Object.hasOwn(REVIEW_LOOP_DEFAULTS, key)) problems.push(`"${key}" is not a setup field`);
  }
  if (!SCOPES.includes(entry.scope)) problems.push(`"scope" must be one of ${SCOPES.join(", ")}`);
  if (typeof entry.spec !== "string" || (entry.spec !== "" && !SPEC_KEY.test(entry.spec))) {
    problems.push('"spec" must be empty or a folder directly under specs/');
  }
  if (!Number.isInteger(entry.cap) || entry.cap < 1 || entry.cap > 6) problems.push('"cap" must be a whole number from 1 to 6');
  for (const key of ["commit", "suggestions", "notifyRounds"]) {
    if (typeof entry[key] !== "boolean") problems.push(`"${key}" must be true or false`);
  }
  if (!STRENGTH_WORDS.includes(entry.strength)) problems.push('"strength" must be empty, thrifty, balanced or best');
  if (!Number.isInteger(entry.silenceMinutes) || entry.silenceMinutes < 1 || entry.silenceMinutes > 60) {
    problems.push('"silenceMinutes" must be a whole number from 1 to 60');
  }
  return problems;
}

function readStore() {
  const saved = readJson(REVIEW_LOOP_SETUP_FILE, null);
  const ok = saved && saved.schema === 1 && saved.projects && typeof saved.projects === "object" && !Array.isArray(saved.projects);
  return ok ? saved : { schema: 1, projects: {} };
}

/**
 * The setup for this project: the saved entry over the defaults, or the
 * defaults alone. `remembered` says which, so the screen can tell a first
 * visit from a returning one. A missing, unreadable or foreign-schema file
 * reads as empty.
 */
export function readReviewLoopSetup(project) {
  const saved = readStore().projects[foldKey(project)];
  if (saved && typeof saved === "object") return { ...REVIEW_LOOP_DEFAULTS, ...saved, remembered: true };
  return { ...REVIEW_LOOP_DEFAULTS, remembered: false };
}

/** Validate and save this project's setup; throws an Error listing the problems. */
export function saveReviewLoopSetup(project, entry) {
  const problems = reviewLoopSetupProblems(entry);
  if (problems.length) {
    const err = new Error(`the review loop setup is not valid: ${problems.join("; ")}`);
    err.problems = problems;
    throw err;
  }
  ensureDir(path.dirname(REVIEW_LOOP_SETUP_FILE));
  return withStateLock(
    path.dirname(REVIEW_LOOP_SETUP_FILE),
    () => {
      const store = readStore();
      // Only the known fields are kept, in the defaults' order.
      const known = Object.fromEntries(Object.keys(REVIEW_LOOP_DEFAULTS).map((key) => [key, entry[key]]));
      store.projects[foldKey(project)] = { ...known, saved: new Date().toISOString() };
      writeJsonAtomic(REVIEW_LOOP_SETUP_FILE, { schema: 1, projects: store.projects });
      return readReviewLoopSetup(project);
    },
    REVIEW_LOOP_SETUP_LOCK,
  );
}
