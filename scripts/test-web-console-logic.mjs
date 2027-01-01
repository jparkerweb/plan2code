// Web console tests, the page's pure logic: hand-offs, resume commands, catalog, scan, roles, meter, workspace and subagent rules.
// Run with: node --test scripts/test-web-console-logic.mjs
//
// Shared setup (a per-process console home, the CLI runner, fixtures) lives in
// web-console-test-helpers.mjs; see the comment at its top.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
// The page's pure answer-shaping logic. app.js itself cannot be imported here
// (it touches `document` at module scope and starts a session on import), which
// is exactly why this lives in its own file.
import { previewWanted,
  ALL_DONE_LEAD,
  ALL_DONE_REST,
  APPROVAL_HINT,
  APPROVAL_HINT_MS,
  APPROVAL_TIP,
  approvalHint,
  attachmentKind,
  DOC_TYPES,
  docExt,
  formatBytes,
  MAX_ATTACHMENTS,
  MAX_DOC_BYTES,
  pickerAccept,
  sortAttachments,
  cardAvailability,
  cardPresentation,
  defaultSpec,
  CATALOG_GROUPS,
  CONTINUE_IN_CONSOLE,
  CONSOLE_WORKFLOWS,
  DASHBOARD_COMMAND,
  DASHBOARD_NOTE,
  DASHBOARD_REPLY,
  dashboardOffer,
  DONE_REPLY,
  finishPaused,
  fitWithin,
  GIT_INIT_NOTE,
  handoffShape,
  handoffText,
  launchReply,
  launchTarget,
  noteSwitchShows,
  noteTabEmpty,
  defaultNoteTicks,
  toggleNoteTick,
  NOTE_LONG_BYTES,
  deleteAction,
  deleteReply,
  chipDetail,
  deleteSummary,
  FIXED_REASON,
  isDeletableSpecDir,
  MAX_NOTE_IMAGES,
  noteAction,
  noteReplyLines,
  pruneStaged,
  seedStaged,
  listUntouched,
  undoClearStaged,
  suggestAction,
  suggestReplyLines,
  progressTotal,
  quietLimitMs,
  resumeCommand,
  REVIEW_REPLY,
  afterFinishButton,
  commitOffer,
  changelogOffer,
  continueOffer,
  nextSliceOffer,
  continueReply,
  pendingNote,
  reviewOffer,
  SKILL_CATALOG,
  launchVariant,
  SPEC_STATE_LABELS,
  STALE_MS,
  STOP_REPLY,
  STOP_HANDOFF_REPLY,
  stopAction,
  pickupAction,
  pickupReply,
  deleteHandoffAction,
  deleteHandoffReply,
  handoffCopyText,
  handoffAge,
  verdictLabel,
  verdictText,
  lastOpenCard,
  nextOpenAfter,
  landingAfter,
  arrivalLanding,
  groupByTopic,
  railOrder,
  answerLines,
  lessonDecision,
  lessonEditStart,
  lessonReworded,
  lessonLines,
  lessonMissing,
  lessonsReply,
  loopLessonsLine,
} from "../src/web-console/public/answers.js";
import { chatView } from "../src/web-console/public/chat.js";
import { LEARNING_BUSY_MS, LEARNING_CHECK_MS, learningBusyLimit, learningBusyNow } from "../src/web-console/public/selectors.js";
import { page } from "../src/web-console/public/state.js";
import { agoWords, whenTitle, whenWords } from "../src/web-console/public/labels.js";
import { ACCENTS, DEFAULT_ACCENT, RETIRED_ACCENTS, accentId } from "../src/web-console/public/palette.js";
import {
  needsRoleNudge,
  normalizeRole,
  ROLE_NOT_SET,
  ROLES,
  STARTER_SET_FOR,
  STARTER_SETS,
  startersFor,
  TEMPLATE_ORDERS,
  TEMPLATE_WORKFLOWS,
  TEMPLATES,
  templatesFor,
  templateSwap,
} from "../src/web-console/public/starters.js";
import {
  changeLine,
  defaultName,
  FOOTER_TIERS,
  footerLabel,
  freeName,
  NAME_MAX,
  nameProblem,
} from "../src/web-console/public/workspace.js";
import {
  levelFor,
  breakdownFrom,
  meterView,
  pointsFrom,
  progressEntry,
  ANSWERS_PER_POINT,
  ringFraction,
  runPoints,
  tooltipFor,
  WEIGHTS,
  LAUNCH_LABELS,
  RUN_LABELS,
} from "../src/web-console/public/meter.js";
import {
  blockFor,
  CHECKIN_LINE,
  checkHelper,
  checkHelpers,
  cleanSetting,
  defaultInstruction,
  defaultSetting,
  effectiveInstruction,
  FRAME_LINES,
  helperRows,
  offered,
  offLine,
  showTab,
  SUBAGENT_WORKFLOWS,
  statusLine,
} from "../src/web-console/public/subagents.js";
import { applyMention, matchNames, mentionAt } from "../src/web-console/public/mentions.js";
import { cardModel, groupThemes, isDefaultThemeKey } from "../src/web-console/public/themes.js";
import { WHATS_NEW, WHATS_NEW_ACTIONS, compareVersions, isVersion, latestNotes, whatsNewPlan } from "../src/web-console/public/whats-new.js";
import {
  pickerCommand,
  pickerOutcome,
  pickFolder,
  WINDOWS_PICKER_SOURCE,
  WORKSPACE_PICKER_PROMPT,
} from "../src/web-console/picker.mjs";
import {
  appendLedger,
  attachmentName,
  checkDocument,
  insideGitRepo,
  pendingFiles,
  PROTECTED_CONSOLE_FILES,
  readLedger,
  repoRoots,
} from "../src/web-console/sessions.mjs";
import { scanProject, removeSpec, SPEC_STATES } from "../src/web-console/scan.mjs";
import { validate } from "../src/web-console/patches.mjs";
import { startsClean } from "../src/web-console/public/hops.js";
import { chatReplyLines } from "../src/web-console/inbox.mjs";
import {
  initialWorkspace,
  pendingWorkspaceChanges,
  pickerStart,
  readWorkspaceCursor,
  WORKSPACE_FILE,
  writeWorkspaceCursor,
} from "../src/web-console/workspace.mjs";
import {
  latestOpenCaps,
  readSubagentCursor,
  readSubagentSetting,
  resetSubagentCursor,
  writeSubagentCursor,
  writeSubagentSetting,
} from "../src/web-console/settings.mjs";
import { ROOT, HOME, cli, PDF, postPatch, ask } from "./web-console-test-helpers.mjs";
import { joinedCss } from "./css-helpers.mjs";

// Someone who worked the whole session in the browser should land back in it.
// Every Plan2Code skill ships a console, so the sentence goes on all of
// them: anything else would send the next session looking for a page that
// does not exist.
test("the copied hand-off asks for the console only where there is one", () => {
  const pf = "/plan2code-0-pathfinder specs/lunch-vote/pathfinder";
  assert.equal(handoffText({ command: pf }), `${pf} ${CONTINUE_IN_CONSOLE}`);
  assert.equal(handoffText({ command: "/plan2code-1-plan" }), "/plan2code-1-plan --web");
  assert.equal(handoffText({ command: "/plan2code-1-plan" }), `/plan2code-1-plan ${CONTINUE_IN_CONSOLE}`);

  assert.equal(handoffText({ command: "/plan2code-2-document" }), `/plan2code-2-document ${CONTINUE_IN_CONSOLE}`);
  assert.equal(handoffText({ command: "/plan2code-init" }), `/plan2code-init ${CONTINUE_IN_CONSOLE}`);
  // A prefix match, not a substring one.
  assert.equal(handoffText({ command: "/plan2code-1-planner" }), "/plan2code-1-planner");
});

// The dashboard and every step it launches ship the console too, so their
// next session lands back in the browser.
test("the hand-off asks for the console on every step that ships one, and nowhere else", () => {
  for (const cmd of [
    "/plan2code",
    "/plan2code-init",
    "/plan2code-init-update",
    "/plan2code-3-implement specs/lunch-vote/overview.md",
    "/plan2code-3-implement-review specs/lunch-vote/overview.md",
    "/plan2code-1b-revise-plan specs/lunch-vote/overview.md",
    "/plan2code-quick-task",
    "/plan2code-2-document specs/lunch-vote/overview.md",
    "/plan2code-review",
    "/plan2code-4-finalize specs/lunch-vote/overview.md",
    "/plan2code-handoff",
  ]) {
    assert.equal(handoffText({ command: cmd }), `${cmd} ${CONTINUE_IN_CONSOLE}`, cmd);
  }
  const commit = 'git add -A && git commit -m "Add the rate limiter" -m "AI Assisted"';
  assert.equal(handoffText({ command: commit }), commit, "a commit command is not a skill");
  // A prefix match, so a longer unrelated name must not pick up the sentence.
  assert.equal(handoffText({ command: "/plan2code-3-implementation" }), "/plan2code-3-implementation");
  assert.equal(handoffText({ command: "/plan2code-extra" }), "/plan2code-extra");
});

// Every CONSOLE_WORKFLOWS entry has to be a skill install.js really bundles
// the console into, or the copied sentence sends the next session looking for
// a page that does not exist.
test("every console workflow the page names ships the console", () => {
  for (const cmd of CONSOLE_WORKFLOWS) {
    const skill = cmd.slice(1);
    const dir = path.join(ROOT, "skills", skill, "references", "web-console");
    assert.ok(fs.existsSync(path.join(dir, "console.mjs")), `${skill} must bundle the console`);
    assert.ok(fs.existsSync(path.join(dir, "building.md")), `${skill} must bundle building.md`);
  }
});

// The dashboard draws its cards from the page's own catalog, so every card
// has to be filled in and launch into a real SKILL.md. Which skills have a
// card is held against install.js in test-web-console-skills.mjs.
test("every dashboard card is filled in and launches a real skill", () => {
  const skillsDir = path.join(ROOT, "skills");
  // The dashboard itself is the hub, not a card.
  assert.ok(!SKILL_CATALOG.some((e) => e.skill === "plan2code"), "the dashboard does not launch itself");

  for (const e of SKILL_CATALOG) {
    assert.ok(CATALOG_GROUPS.some((g) => g.id === e.group), `${e.skill}: unknown group ${e.group}`);
    for (const field of ["workflow", "chip", "title", "blurb"]) {
      assert.ok(e[field] && String(e[field]).trim(), `${e.skill}.${field} must be filled in`);
    }
    // The skill file the dashboard reads for the hand-off must exist.
    assert.ok(
      fs.existsSync(path.join(skillsDir, e.skill, "SKILL.md")),
      `${e.skill} has no SKILL.md to launch into`
    );
    // The launch reply is the human-readable record of the pick; like the
    // other session phrases it keeps clear of Pathfinder's brief words.
    assert.doesNotMatch(launchReply(e), /\b(brief|recap|minutes)\b/i);
    assert.ok(launchReply(e).includes(e.command), "the reply names the command it stands for");
  }
  // Every group with a card renders; an empty one is a heading over nothing.
  for (const g of CATALOG_GROUPS) {
    assert.ok(SKILL_CATALOG.some((e) => e.group === g.id), `group ${g.id} has no cards`);
  }
});

// The review button runs review.md inside the build's own session, so the
// skills that offer it have to carry review.md and its references.
test("the skills that run a review on the page carry the review", () => {
  for (const skill of ["plan2code-3-implement", "plan2code-quick-task", "plan2code-3-implement-review", "plan2code-4-finalize"]) {
    const refs = path.join(ROOT, "skills", skill, "references");
    for (const f of ["review.md", "dimensions.md", "false-positives.md", "session-end.md", "verification-protocol.md", "reviewer-brief.md", "helper-strength.md"]) {
      assert.ok(fs.existsSync(path.join(refs, f)), `${skill} must carry references/${f}`);
    }
    assert.ok(fs.existsSync(path.join(ROOT, "skills", skill, "scripts", "review-scope.mjs")), `${skill} must carry scripts/review-scope.mjs`);
  }
});

test("the hand-off sentence respects an explicit choice and is never doubled", () => {
  const pf = "/plan2code-0-pathfinder specs/x/pathfinder";
  assert.equal(handoffText({ command: pf, console: false }), pf, "they asked for the terminal");
  assert.equal(handoffText({ command: "/custom", console: true }), `/custom ${CONTINUE_IN_CONSOLE}`);
  // A --web flag states the choice already.
  const flagged = "/plan2code-1-plan --web a lunch voting app";
  assert.equal(handoffText({ command: flagged }), flagged);
});

test("the copied hand-off always uses --web, never the long sentence", () => {
  const pf = "/plan2code-0-pathfinder specs/x/pathfinder";
  assert.equal(handoffText({ command: `${pf} Use the web console for this session.` }), `${pf} --web`);
  assert.equal(handoffText({ command: `${pf} use the web console for this session` }), `${pf} --web`);
  assert.equal(handoffText({ command: `/custom Use the web console for this session.` }), "/custom --web");
  assert.equal(
    handoffText({ command: `${pf} Use the web console for this session.`, console: false }),
    pf,
    "they asked for the terminal"
  );
});

// Pathfinder reads these words in its argument as a request for a brief, so
// the sentence riding on the command must never contain one.
test("the hand-off sentence cannot be mistaken for a brief request", () => {
  assert.doesNotMatch(CONTINUE_IN_CONSOLE, /(brief|recap|minutes)/i);
});

// When the agent cannot answer a stop, the page offers the resume command
// itself, from the session state alone. It must never invent a path.
test("the page's own resume command is built only from what the session says", () => {
  assert.equal(resumeCommand({ workflow: "pathfinder", specDir: "specs/lunch-vote" }), "/plan2code-0-pathfinder specs/lunch-vote/pathfinder");
  assert.equal(resumeCommand({ workflow: "pathfinder", specDir: "specs\\lunch-vote\\" }), "/plan2code-0-pathfinder specs/lunch-vote/pathfinder");
  assert.equal(resumeCommand({ workflow: "pathfinder" }), "/plan2code-0-pathfinder");
  assert.equal(resumeCommand({ workflow: "pathfinder", specDir: "/etc/passwd" }), "/plan2code-0-pathfinder");
  assert.equal(resumeCommand({ workflow: "pathfinder", specDir: "specs/a/../../b" }), "/plan2code-0-pathfinder");
  assert.equal(resumeCommand({ workflow: "plan", specDir: "specs/x" }), "/plan2code-1-plan");

  assert.equal(resumeCommand({ workflow: "implement", specDir: "specs/x" }), "/plan2code-3-implement specs/x/overview.md");
  assert.equal(resumeCommand({ workflow: "implement" }), "/plan2code-3-implement");
  assert.equal(resumeCommand({ workflow: "implement", specDir: "../x" }), "/plan2code-3-implement");
  assert.equal(
    resumeCommand({ workflow: "implement-review", specDir: "specs/x/" }),
    "/plan2code-3-implement-review specs/x/overview.md"
  );
  assert.equal(resumeCommand({ workflow: "revise-plan", specDir: "specs/x" }), "/plan2code-1b-revise-plan specs/x/overview.md");
  assert.equal(resumeCommand({ workflow: "quick-task", specDir: "specs/x" }), "/plan2code-quick-task");
  assert.equal(resumeCommand({ workflow: "finalize", specDir: "specs/x" }), "/plan2code-4-finalize specs/x/overview.md");
  assert.equal(resumeCommand({ workflow: "finalize" }), "/plan2code-4-finalize");

  // The dashboard generation: the menu itself, the setup pair, and the
  // utilities all resume as their bare commands — none keep anything on disk
  // that a path would point at.
  assert.equal(resumeCommand({ workflow: "dashboard" }), "/plan2code");
  assert.equal(resumeCommand({ workflow: "init" }), "/plan2code-init");
  assert.equal(resumeCommand({ workflow: "init-update" }), "/plan2code-init-update");
  assert.equal(resumeCommand({ workflow: "document", specDir: "specs/x" }), "/plan2code-2-document specs/x/overview.md");
  assert.equal(resumeCommand({ workflow: "document" }), "/plan2code-2-document");
  assert.equal(resumeCommand({ workflow: "review" }), "/plan2code-review");
  assert.equal(resumeCommand({ workflow: "handoff" }), "/plan2code-handoff");
  // A local skill has no command of its own: back to the dashboard, never Pathfinder.
  assert.equal(resumeCommand({ workflow: "local-skill" }), "/plan2code");
  assert.equal(resumeCommand({ workflow: "local-skill", specDir: "specs/x" }), "/plan2code");
});

// resumeCommand() reads the entry's `resume`: one case per kind.
test("the resume command follows the entry's resume kind, and an unknown workflow resumes as Pathfinder", () => {
  // "overview"
  assert.equal(resumeCommand({ workflow: "document", specDir: "specs/lunch-vote" }), "/plan2code-2-document specs/lunch-vote/overview.md");
  assert.equal(resumeCommand({ workflow: "document" }), "/plan2code-2-document");
  // "folder"
  assert.equal(resumeCommand({ workflow: "pathfinder", specDir: "specs/lunch-vote" }), "/plan2code-0-pathfinder specs/lunch-vote/pathfinder");
  assert.equal(resumeCommand({ workflow: "pathfinder" }), "/plan2code-0-pathfinder");
  // null: a spec is ignored
  assert.equal(resumeCommand({ workflow: "review", specDir: "specs/lunch-vote" }), "/plan2code-review");
  // An old session's workflow the console no longer knows
  assert.equal(resumeCommand({ workflow: "made-up", specDir: "specs/lunch-vote" }), "/plan2code-0-pathfinder specs/lunch-vote/pathfinder");
  assert.equal(resumeCommand({}), "/plan2code-0-pathfinder");
});

test("a hop starts the page clean to or from the dashboard, into Git and between skills, but not out of Git or into Review", () => {
  assert.equal(startsClean("implement", "dashboard"), true);
  assert.equal(startsClean("dashboard", "plan"), true);
  assert.equal(startsClean("changelog", "git"), true);
  assert.equal(startsClean("finalize", "git"), true);
  // A launch from a finished screen (Continue here, Update CHANGELOG first)
  assert.equal(startsClean("plan", "document"), true);
  assert.equal(startsClean("quick-task", "changelog"), true);
  assert.equal(startsClean("finalize", "changelog"), true);
  assert.equal(startsClean("git", "changelog"), false);
  assert.equal(startsClean("git", "plan"), false);
  assert.equal(startsClean("implement", "review"), false);
  assert.equal(startsClean("git", "git"), false);
  assert.equal(startsClean("dashboard", "dashboard"), false);
  assert.equal(startsClean(undefined, "git"), false);
  assert.equal(startsClean("plan", undefined), false);
});

test("the review offer is read from true or a label, and absent otherwise", () => {
  assert.equal(reviewOffer({ command: "/x" }), null);
  assert.equal(reviewOffer({ command: "/x", review: false }), null);
  assert.equal(reviewOffer({ command: "/x", review: true }).label, "Review what was just built");
  assert.equal(reviewOffer({ command: "/x", review: { label: "  Review Phase 3  " } }).label, "Review Phase 3");
  assert.equal(reviewOffer({ command: "/x", review: { label: "" } }).label, "Review what was just built");
  assert.equal(reviewOffer(null), null);
});

// A pause has no flag on the finish: the stop playbook asks for a headline
// that says it is paused rather than done, and the rail's PAUSED item reads
// the same words the person does.
test("a pause is told apart from an ending by its headline", () => {
  assert.equal(finishPaused({ headline: "Paused — your answers so far are saved" }), true);
  assert.equal(finishPaused({ headline: "  paused, saved where we stopped" }), true);
  assert.equal(finishPaused({ headline: "The map is written" }), false);
  assert.equal(finishPaused({ headline: "The unpaused work is done" }), false, "paused inside a word is not the state");
  assert.equal(finishPaused({ headline: "Phase 3 is done" }), false);
  assert.equal(finishPaused({ command: "/x" }), false);
  assert.equal(finishPaused(null), false);
});

// A finish with no command has nothing left to run, and points at the
// dashboard instead of a next step. A pause always offers its resume command.
test("the hand-off shape follows the pause and the command", () => {
  assert.equal(handoffShape({ headline: "Done", command: "/plan2code-2-document" }), "next");
  assert.equal(handoffShape({ headline: "AGENTS.md is updated" }), "all-done");
  assert.equal(handoffShape({ headline: "Done", command: "  " }), "all-done");
  assert.equal(handoffShape({ headline: "Paused at Phase 4", command: "/plan2code-1-plan" }), "paused");
  assert.equal(handoffShape({ headline: "Paused here" }), "paused");
  assert.equal(
    `${ALL_DONE_LEAD} ${ALL_DONE_REST}`,
    "All done, nothing left to run. To start something else, run `/plan2code` in a new conversation to open the dashboard."
  );
  assert.equal(handoffText({ command: DASHBOARD_COMMAND }), "/plan2code --web");
});

// The dashboard button shows only when the agent opted in, and never on a
// pause, whichever finished shape it sits on.
test("the dashboard offer follows the flag and never shows on a pause", () => {
  assert.equal(dashboardOffer({ headline: "Done", command: "/plan2code-2-document" }), false);
  assert.equal(dashboardOffer({ headline: "Done", dashboard: false }), false);
  assert.equal(dashboardOffer({ headline: "Done", dashboard: "yes" }), false);
  assert.equal(dashboardOffer(null), false);
  assert.equal(dashboardOffer({ headline: "Done", command: "/plan2code-2-document", dashboard: true }), true);
  assert.equal(dashboardOffer({ headline: "AGENTS.md is updated", dashboard: true }), true);
  assert.equal(dashboardOffer({ headline: "Paused at Phase 4", command: "/plan2code-1-plan", dashboard: true }), false);
  assert.equal(
    DASHBOARD_NOTE,
    "This picks up in the same conversation. That's fine after a quick or small skill; after a long one, type `/clear` in your terminal and run `/plan2code` for a clean start."
  );
  for (const word of ["brief", "recap", "minutes"]) {
    assert.ok(!DASHBOARD_REPLY.toLowerCase().includes(word), `the reply must not say "${word}"`);
  }
});

// A build task can honestly run twenty minutes with nothing to post. The page
// stretches its "is it stuck?" thresholds only while the agent says it is
// working, never below the default, and never past an hour.
test("a quiet stretch stretches the stuck thresholds only while working", () => {
  const base = 2 * 60 * 1000;
  assert.equal(quietLimitMs(null, base), base);
  assert.equal(quietLimitMs({ status: "working" }, base), base);
  assert.equal(quietLimitMs({ status: "working", quietMinutes: 20 }, base), 20 * 60 * 1000);
  assert.equal(quietLimitMs({ status: "waiting", quietMinutes: 20 }, base), base, "a waiting agent is polling");
  assert.equal(quietLimitMs({ status: "working", quietMinutes: 1 }, base), base, "never below the default");
  assert.equal(quietLimitMs({ status: "working", quietMinutes: 500 }, base), 60 * 60 * 1000, "capped at an hour");
  assert.equal(quietLimitMs({ status: "working", quietMinutes: "soon" }, base), base);
});

// A build that grew tasks mid-phase can post cleared past total; the label
// must never read "7 of 5", so the total rises to meet it.
test("the progress label never reads above its total", () => {
  assert.equal(progressTotal(3, 5), 5);
  assert.equal(progressTotal(7, 5), 7);
  assert.equal(progressTotal(0, 0), 0);
  assert.equal(progressTotal("4", undefined), 4);
});

test("an image is shrunk to fit its long edge, aspect kept, never upscaled", () => {
  assert.equal(MAX_NOTE_IMAGES, 5);
  assert.deepEqual(fitWithin(4000, 3000, 2000), { w: 2000, h: 1500 });
  assert.deepEqual(fitWithin(1000, 3000, 2000), { w: 667, h: 2000 });
  assert.deepEqual(fitWithin(800, 600, 2000), { w: 800, h: 600 });
});

test("a note's action carries only each image's path and name, and no images key when it has none", () => {
  assert.equal("images" in noteAction("q3", "Gap here", []), false);
  const action = noteAction("q3", "Gap here", [
    { key: "k1", id: "i1", path: "C:\\x\\a.jpg", url: "/uploads/i1.jpg", name: "a.png", status: "ready" },
    { key: "k2", id: "i2", path: "C:\\x\\b.jpg", url: "/uploads/i2.jpg", name: "b.png", status: "ready" },
  ]);
  assert.deepEqual(action, {
    i: "q3",
    type: "comment",
    text: "Gap here",
    images: [
      { path: "C:\\x\\a.jpg", name: "a.png" },
      { path: "C:\\x\\b.jpg", name: "b.png" },
    ],
  });
});

test("a note's reply lines list one indented Image line per attachment", () => {
  assert.deepEqual(noteReplyLines("Layout", "Gap here", [{ path: "C:\\x\\a.jpg", name: "shot.png" }]), [
    "Note on Layout: Gap here",
    "  Image: C:\\x\\a.jpg (shot.png)",
  ]);
  assert.deepEqual(noteReplyLines("Layout", "", [{ path: "C:\\x\\a.jpg", name: "shot.png" }]), [
    "Note on Layout: (images only)",
    "  Image: C:\\x\\a.jpg (shot.png)",
  ]);
  assert.deepEqual(noteReplyLines("Layout", "Just words", []), ["Note on Layout: Just words"]);
});

test("a note with documents splits them into files, keeps attach order in its lines, and says attachments only", () => {
  const mixed = [
    { key: "k1", path: "C:\\x\\a.jpg", url: "/uploads/a.jpg", name: "shot.png", status: "ready" },
    { key: "k2", kind: "file", path: "C:\\x\\b.pdf", name: "spec.pdf", size: 10, status: "ready" },
    { key: "k3", kind: "image", path: "C:\\x\\c.jpg", name: "c.png", status: "ready" },
  ];
  assert.deepEqual(noteAction("q3", "See", mixed), {
    i: "q3",
    type: "comment",
    text: "See",
    images: [
      { path: "C:\\x\\a.jpg", name: "shot.png" },
      { path: "C:\\x\\c.jpg", name: "c.png" },
    ],
    files: [{ path: "C:\\x\\b.pdf", name: "spec.pdf" }],
  });
  assert.equal("files" in noteAction("q3", "See", [mixed[0]]), false, "an image-only note has no files key");
  assert.deepEqual(noteReplyLines("Layout", "", mixed), [
    "Note on Layout: (attachments only)",
    "  Image: C:\\x\\a.jpg (shot.png)",
    "  File: C:\\x\\b.pdf (spec.pdf)",
    "  Image: C:\\x\\c.jpg (c.png)",
  ]);
});

test("a request for suggestions reads apart from a note, with its note and attachments", () => {
  assert.deepEqual(suggestReplyLines("Export format", "Which suits Excel?", []), ["Suggestions wanted on Export format: Which suits Excel?"]);
  assert.deepEqual(suggestReplyLines("Export format", "", []), ["Suggestions wanted on Export format: (no note)"]);
  assert.deepEqual(suggestReplyLines("Export format", "", undefined), ["Suggestions wanted on Export format: (no note)"]);
  assert.deepEqual(suggestReplyLines("Export format", "Line one\nLine two", []), [
    "Suggestions wanted on Export format: Line one\n  Line two",
  ]);
  const atts = [
    { key: "k1", path: "C:\\x\\a.jpg", name: "shot.png", status: "ready" },
    { key: "k2", kind: "file", path: "C:\\x\\b.pdf", name: "spec.pdf", status: "ready" },
  ];
  assert.deepEqual(suggestReplyLines("Export format", "See these", atts), [
    "Suggestions wanted on Export format: See these",
    "  Image: C:\\x\\a.jpg (shot.png)",
    "  File: C:\\x\\b.pdf (spec.pdf)",
  ]);
  assert.deepEqual(suggestAction("q1", "See these", atts), {
    i: "q1",
    type: "comment",
    text: "See these",
    images: [{ path: "C:\\x\\a.jpg", name: "shot.png" }],
    files: [{ path: "C:\\x\\b.pdf", name: "spec.pdf" }],
    suggest: true,
  });
  assert.deepEqual(suggestAction("q1", "", []), { i: "q1", type: "comment", text: "", suggest: true });
});

test("pruneStaged drops only the picks a re-posted card no longer offers, without touching its inputs", () => {
  const opts = (...ks) => ks.map((k) => ({ k, text: k }));
  const items = [
    { id: "c1", kind: "choice", options: opts("A", "B") },
    { id: "c2", kind: "choice", options: opts("A") },
    { id: "m1", kind: "multi", options: opts("1", "3") },
    { id: "m2", kind: "multi", options: opts("1") },
    { id: "f1", kind: "confirm" },
    { id: "u1", kind: "choice", options: opts("A", "B") },
  ];
  const staged = {
    c1: { type: "answer", kind: "choice", k: "C" },
    c2: { type: "answer", kind: "choice", k: "B", text: "or something else" },
    m1: { type: "answer", kind: "multi", ks: ["1", "2", "3"] },
    m2: { type: "answer", kind: "multi", ks: ["2"] },
    f1: { type: "answer", kind: "confirm", yes: true },
    u1: { type: "answer", kind: "choice", k: "B" },
    gone: { type: "answer", kind: "choice", k: "Z" },
  };
  const before = structuredClone(staged);
  const itemsBefore = structuredClone(items);
  const out = pruneStaged(items, staged);
  assert.deepEqual(out.dropped.sort(), ["c1", "c2", "m1", "m2"]);
  assert.equal("c1" in out.staged, false, "a choice left with nothing goes");
  assert.deepEqual(out.staged.c2, { type: "answer", kind: "choice", text: "or something else" }, "typed text keeps the entry");
  assert.deepEqual(out.staged.m1.ks, ["1", "3"], "a multi keeps the keys still offered");
  assert.equal("m2" in out.staged, false, "a multi left empty goes");
  assert.equal(out.staged.f1, staged.f1, "a confirm is left alone");
  assert.equal(out.staged.u1, staged.u1, "an unchanged card is left alone");
  assert.equal(out.staged.gone, staged.gone, "an id not among the items is left alone");
  assert.notEqual(out.staged, staged, "a new object comes back");
  assert.deepEqual(staged, before, "staged is not changed");
  assert.deepEqual(items, itemsBefore, "items are not changed");
  assert.deepEqual(pruneStaged(items, { u1: staged.u1 }), { staged: { u1: staged.u1 }, dropped: [] });
});

test("pruneStaged drops a multi pick the re-posted card now locks, and leaves a choice's locked field alone", () => {
  const items = [
    { id: "m1", kind: "multi", options: [{ k: "1", text: "a" }, { k: "2", text: "b", locked: true }] },
    { id: "m2", kind: "multi", options: [{ k: "1", text: "a", locked: true }] },
    { id: "c1", kind: "choice", options: [{ k: "A", text: "a", locked: true }] },
  ];
  const out = pruneStaged(items, {
    m1: { type: "answer", kind: "multi", ks: ["1", "2"] },
    m2: { type: "answer", kind: "multi", ks: ["1"] },
    c1: { type: "answer", kind: "choice", k: "A" },
  });
  assert.deepEqual(out.dropped.sort(), ["m1", "m2"]);
  assert.deepEqual(out.staged.m1.ks, ["1"], "the locked key goes, the other stays");
  assert.equal("m2" in out.staged, false, "a multi left with only a locked pick goes");
  assert.deepEqual(out.staged.c1.k, "A", "only a multi draws locked rows");
});

test("seedStaged stages a multi card's starting ticks once, in option order, never touching its inputs", () => {
  const multi = (id, options, extra = {}) => ({ id, kind: "multi", status: "open", options, ...extra });
  const items = [multi("m1", [{ k: "A", text: "a", ticked: true }, { k: "B", text: "b" }, { k: "C", text: "c", ticked: true }])];
  const staged = {};
  const seeded = {};
  const out = seedStaged(items, staged, seeded);
  assert.equal(out.changed, true);
  assert.deepEqual(out.staged.m1, { type: "answer", kind: "multi", ks: ["A", "C"] });
  assert.deepEqual(out.seeded, { m1: true });
  assert.deepEqual(staged, {});
  assert.deepEqual(seeded, {});

  // Once: after the person clears it, the returned seeded mark keeps it cleared.
  const again = seedStaged(items, {}, out.seeded);
  assert.equal(again.changed, false);
  assert.deepEqual(again.staged, {});
  // Reopened with the same id: still seeded once.
  assert.equal(seedStaged([{ ...items[0], status: "reopened" }], {}, out.seeded).changed, false);
  assert.equal(seedStaged([{ ...items[0], status: "reopened" }], {}, {}).changed, true);

  // Left alone: already staged, already sent, settled, a choice, no ticked row.
  const mine = { m1: { type: "answer", kind: "multi", ks: ["B"] } };
  assert.deepEqual(seedStaged(items, mine, {}).staged, mine);
  assert.equal(seedStaged(items, {}, {}, { m1: { at: 1 } }).changed, false);
  assert.equal(seedStaged([{ ...items[0], status: "answered" }], {}, {}).changed, false);
  assert.equal(seedStaged([{ ...items[0], kind: "choice" }], {}, {}).changed, false);
  assert.equal(seedStaged([multi("m2", [{ k: "A", text: "a" }, { k: "B", text: "b", ticked: false }])], {}, {}).changed, false);

  // A locked row is never seeded, even if it says ticked.
  const locked = seedStaged([multi("m3", [{ k: "A", text: "a", ticked: true, locked: true }, { k: "B", text: "b", ticked: true }])], {}, {});
  assert.deepEqual(locked.staged.m3.ks, ["B"]);
  assert.equal(seedStaged([multi("m4", [{ k: "A", text: "a", ticked: true, locked: true }])], {}, {}).changed, false);
});

test("seedStaged stages an open list card as kept as it is, again after a clear, and follows a repost until the person edits it", () => {
  const rows = [{ id: "a", title: "Read the data", body: "x" }, { id: "b", title: "Write the file", body: "y" }];
  const list = (extra = {}) => ({ id: "l1", kind: "list", status: "open", rows, ...extra });
  const out = seedStaged([list()], {}, {});
  assert.equal(out.changed, true);
  assert.deepEqual(out.staged.l1, { type: "answer", kind: "list", rows });
  assert.notEqual(out.staged.l1.rows, rows, "a copy, never the card's own rows");
  assert.equal(out.seeded.l1, "list");
  assert.equal(listUntouched(list(), out.staged.l1.rows), true);

  // Cleared by Clear: seeded again, unlike a multi.
  assert.deepEqual(seedStaged([list()], {}, out.seeded).staged.l1.rows, rows);

  // The agent reposts the card with new rows: an untouched seed follows them, a note kept.
  const newRows = [{ id: "a", title: "Read the audit log", body: "x" }];
  const noted = { l1: { ...out.staged.l1, text: "no changes" } };
  const moved = seedStaged([list({ rows: newRows })], noted, out.seeded);
  assert.equal(moved.changed, true);
  assert.deepEqual(moved.staged.l1, { type: "answer", kind: "list", rows: newRows, text: "no changes" });
  assert.equal(seedStaged([list()], out.staged, out.seeded).changed, false, "nothing to do when the rows still match");

  // Edited by the person (the seed mark gone): left exactly as they made it.
  const edited = { l1: { type: "answer", kind: "list", rows: [rows[1], rows[0]] } };
  assert.equal(listUntouched(list(), edited.l1.rows), false);
  assert.deepEqual(seedStaged([list({ rows: newRows })], edited, {}).staged, edited);

  // Left alone: sent, settled, skipped, or with no rows.
  assert.equal(seedStaged([list()], {}, {}, { l1: { at: 1 } }).changed, false);
  assert.equal(seedStaged([list({ status: "answered" })], {}, {}).changed, false);
  assert.equal(seedStaged([list({ rows: [] })], {}, {}).changed, false);
  const skipped = { l1: { skipped: true } };
  assert.deepEqual(seedStaged([list()], skipped, out.seeded).staged, skipped);
  // Reopened: seeded like an open one.
  assert.equal(seedStaged([list({ status: "reopened" })], {}, {}).changed, true);
});

test("seedStaged never stages a list whose send is with the agent, and follows a repost that only rewrote a row's text", () => {
  const rows = [{ id: "a", title: "Read the data", body: "x" }];
  const list = (extra = {}) => ({ id: "l1", kind: "list", status: "open", rows, ...extra });
  // The page passes the sends still in flight as `sent` (core.js seedSent),
  // this tab's or the server's: a list among them is left alone.
  const awaiting = list({ submitted: { at: "2026-12-15T10:00:00Z", value: { rows } } });
  assert.equal(seedStaged([awaiting], {}, {}, { l1: true }).changed, false);
  // Taken back or collected, it is no longer in flight: seeded like any open card.
  assert.equal(seedStaged([awaiting], {}, {}, {}).changed, true);

  // Same ids and names, a new body: an untouched seed takes the new text.
  const first = seedStaged([list()], {}, {});
  const newBody = [{ id: "a", title: "Read the data", body: "from the audit log" }];
  const out = seedStaged([list({ rows: newBody })], first.staged, first.seeded);
  assert.equal(out.changed, true);
  assert.equal(out.staged.l1.rows[0].body, "from the audit log");
});

test("undoClearStaged brings Clear's answers back over a list's fresh seed, and keeps anything else staged since", () => {
  const edited = { type: "answer", kind: "list", rows: [{ id: "b" }, { id: "a" }], text: "swap them" };
  const fresh = { type: "answer", kind: "list", rows: [{ id: "a" }, { id: "b" }] };
  const typed = { type: "answer", kind: "text", text: "new" };
  // Before the Clear the person had edited l1 (no seed mark); a frame re-seeded it after.
  const back = undoClearStaged({ l1: edited }, {}, { l1: fresh, q2: typed }, { l1: "list" });
  assert.deepEqual(back.staged, { l1: edited, q2: typed });
  assert.equal("l1" in back.seeded, false, "the edited rows are the person's again");
  // An untouched seed with a note comes back with its mark.
  const noted = { ...fresh, text: "fine" };
  assert.deepEqual(undoClearStaged({ l1: noted }, { l1: "list" }, { l1: fresh }, { l1: "list" }), { staged: { l1: noted }, seeded: { l1: "list" } });
  // A note typed on the fresh seed during the window rides on the restored rows.
  const late = undoClearStaged({ l1: edited }, {}, { l1: { ...fresh, text: "and a late note" } }, { l1: "list" });
  assert.deepEqual(late.staged.l1, { ...edited, text: "and a late note" });
  // A Skip made after the Clear wins, like any answer staged since.
  const skip = { type: "skip", skipped: true };
  assert.deepEqual(undoClearStaged({ l1: edited }, {}, { l1: skip }, { l1: "list" }).staged.l1, skip);
  // Something the person staged after the Clear still wins, as before.
  assert.deepEqual(undoClearStaged({ q2: { type: "answer", kind: "text", text: "old" } }, {}, { q2: typed }, {}).staged, { q2: typed });
});

test("undoClearStaged brings a sort card's picks back over the stage it opened with", () => {
  const mine = { type: "answer", kind: "sort", sorted: [{ id: "a", choice: "personal" }] };
  const opened = { type: "answer", kind: "sort", sorted: [{ id: "a", choice: "leave" }] };
  assert.deepEqual(undoClearStaged({ s: mine }, {}, { s: opened }, { s: "sort" }), { staged: { s: mine }, seeded: {} });
});

test("listUntouched compares ids, order and names, and answerLines says Kept as it is for an untouched list", () => {
  const rows = [{ id: "a", title: "Read the data" }, { id: "b", title: "Write the file" }];
  const item = { id: "l1", kind: "list", rows };
  assert.equal(listUntouched(item, rows.map((r) => ({ ...r }))), true);
  assert.equal(listUntouched(item, [rows[0]]), false, "a row removed");
  assert.equal(listUntouched(item, [{ ...rows[0], title: "Read it" }, rows[1]]), false, "a row renamed");
  assert.equal(listUntouched(item, [...rows, { id: "c", title: "New" }]), false, "a row added");
  assert.deepEqual(answerLines(item, { type: "answer", kind: "list", rows }), ["Kept as it is"]);
  assert.deepEqual(answerLines(item, { type: "answer", kind: "list", rows: [rows[1], rows[0]] }), ["2 steps, in the order you set"]);
});

test("answerLines says None ticked for an empty pick on a card that started ticked, and nothing new for other cards", () => {
  const item = { id: "m1", kind: "multi", options: [{ k: "A", text: "Colors", ticked: true }] };
  assert.deepEqual(answerLines(item, { type: "answer", kind: "multi", ks: [] }), ["None ticked"]);
  // A multi without starting ticks keeps its record as before, note-only picks included.
  const plain = { id: "m2", kind: "multi", options: [{ k: "A", text: "Colors" }] };
  assert.deepEqual(answerLines(plain, { type: "answer", kind: "multi", ks: [], text: "a note" }), []);
  assert.deepEqual(answerLines(item, { type: "answer", kind: "multi", ks: ["A"] }), ["A · Colors"]);
  assert.deepEqual(answerLines(item, { skipped: true, ks: [] }), ["Skipped"]);
  assert.deepEqual(answerLines({ id: "c1", kind: "choice", options: [] }, { ks: [] }), []);
});

test("document helpers: the extension allow-list, the picker's accept, sizes, and the kind of an old entry", () => {
  assert.equal(MAX_ATTACHMENTS, 5);
  assert.equal(MAX_DOC_BYTES, 10 * 1024 * 1024);
  assert.equal(docExt("README.MD"), "md");
  assert.equal(docExt("x.PDF"), "pdf");
  assert.equal(docExt("archive.tar.gz"), null);
  assert.equal(docExt(".env"), null);
  assert.equal(docExt("Dockerfile"), null);
  assert.equal(docExt("trailing."), null);
  assert.equal(docExt("report.docx"), null);
  assert.ok(Object.keys(DOC_TYPES).every((ext) => ext === ext.toLowerCase()));
  const accept = pickerAccept();
  assert.ok(accept.startsWith("image/*,"));
  assert.ok(accept.split(",").includes(".pdf") && accept.split(",").includes(".md"));
  // Formatted in the machine's own locale, so the expected text is too: this
  // pins the unit and the rounding, not one language's spelling of them.
  const unit = (value, u, digits) =>
    new Intl.NumberFormat(undefined, { style: "unit", unit: u, maximumFractionDigits: digits }).format(value);
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(2048), unit(2, "kilobyte", 0));
  assert.equal(formatBytes(1536), unit(2, "kilobyte", 0), "kilobytes round to whole numbers");
  assert.equal(formatBytes(3.5 * 1024 * 1024), unit(3.5, "megabyte", 1));
  assert.equal(attachmentKind({}), "image");
  assert.equal(attachmentKind({ kind: "file" }), "file");
});

test("sortAttachments goes by extension first, refuses by name, and keeps the order given", () => {
  const ts = { name: "a.ts", type: "video/mp2t", size: 10 };
  const md = { name: "n.md", type: "", size: 10 };
  const png = { name: "shot.png", type: "image/png", size: 10 };
  const docx = { name: "r.docx", type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", size: 10 };
  const bigPdf = { name: "big.pdf", type: "application/pdf", size: MAX_DOC_BYTES + 1 };
  const pdf = { name: "ok.pdf", type: "application/pdf", size: MAX_DOC_BYTES };
  const jpg = { name: "b.jpg", type: "image/jpeg", size: 10 };
  const env = { name: ".env", type: "", size: 10 };
  const out = sortAttachments([ts, png, docx, md, bigPdf, pdf, jpg, env]);
  assert.deepEqual(out.docs, [ts, md, pdf], ".ts as video/mp2t and .md with no type are documents");
  assert.deepEqual(out.images, [png, jpg]);
  assert.deepEqual(out.refused, [
    { name: "r.docx", reason: "type" },
    { name: "big.pdf", reason: "too-large" },
    { name: ".env", reason: "type" },
  ]);
  assert.deepEqual(sortAttachments(undefined), { images: [], docs: [], refused: [] });
});

test("checkDocument trusts the bytes, not the name", () => {
  assert.equal(checkDocument(Buffer.from("%PDF-1.4 rest"), "pdf"), null);
  assert.equal(checkDocument(Buffer.from("%PDF"), "pdf"), "type");
  assert.equal(checkDocument(Buffer.from("hello"), "pdf"), "type");
  assert.equal(checkDocument(Buffer.from("# ok — ünïcode\n", "utf8"), "md"), null);
  assert.equal(checkDocument(Buffer.alloc(0), "txt"), null, "an empty text file is fine");
  assert.equal(checkDocument(Buffer.from([0x61, 0x00, 0x62]), "md"), "type");
  assert.equal(checkDocument(Buffer.from([0xc3, 0x28]), "csv"), "type");
  assert.equal(checkDocument(Buffer.from("x"), "docx"), "type");
  assert.equal(checkDocument(Buffer.from("x"), "constructor"), "type");
});

test("chat lines list documents after images, and chatView carries files on sent and pending rows", () => {
  const lines = chatReplyLines([
    {
      kind: "message",
      seq: 7,
      text: "Read these",
      images: [{ path: "/u/a.jpg", name: "a.png" }],
      files: [{ path: "/u/b.md", name: "b.md" }],
    },
  ]);
  assert.equal(lines, "Quick question (7): Read these\n  Image: /u/a.jpg (a.png)\n  File: /u/b.md (b.md)");
  const view = chatView(
    { conversation: 1, messages: [{ from: "person", kind: "message", seq: 1, text: "Read", files: [{ path: "/u/b.md", name: "b.md" }] }] },
    { pendingSends: [{ tempId: "t", text: "More", files: [{ path: "/u/c.pdf", name: "c.pdf" }] }] }
  );
  assert.deepEqual(view.rows[0].files, [{ path: "/u/b.md", name: "b.md" }]);
  assert.deepEqual(view.rows[0].images, []);
  assert.deepEqual(view.rows[1].files, [{ path: "/u/c.pdf", name: "c.pdf" }]);
});

// The soft approval line comes in at 30 s of a working agent's silence. A
// build's quietMinutes stretches it in step with the stale line, at a quarter
// of it, so the soft line always gets its turn before "has not checked in".
test("the approval hint appears after 30 s of a working agent's silence", () => {
  assert.equal(APPROVAL_HINT_MS, 30_000);
  assert.equal(approvalHint({ status: "waiting" }, 10 * 60 * 1000), "");
  assert.equal(approvalHint({ status: "working" }, 29_000), "");
  assert.equal(approvalHint({ status: "working" }, 30_000), APPROVAL_HINT);
  assert.equal(approvalHint({ status: "working", quietMinutes: 5 }, 74_000), "");
  assert.equal(approvalHint({ status: "working", quietMinutes: 5 }, 75_000), APPROVAL_HINT);
  for (const quietMinutes of [undefined, 5, 15, 60]) {
    const agent = { status: "working", quietMinutes };
    const stale = quietLimitMs(agent, STALE_MS);
    const firstHint = [0, 1, 2, 3, 4].map((q) => (stale * q) / 4).find((ms) => approvalHint(agent, ms));
    assert.ok(firstHint < stale, `the soft line comes before the stale message (quietMinutes ${quietMinutes})`);
  }
  assert.equal(approvalHint(null, 60_000), "");
  assert.ok(APPROVAL_TIP.includes("`auto` mode in Claude Code"));
  assert.ok(APPROVAL_TIP.includes("`smart` mode in Devin"));
});

test("the build's session phrases cannot be mistaken for a brief request", () => {
  assert.doesNotMatch(REVIEW_REPLY, /\b(brief|recap|minutes)\b/i);
  assert.doesNotMatch(DONE_REPLY, /\b(brief|recap|minutes)\b/i);
});

test("the stop request cannot be mistaken for a brief request", () => {
  assert.doesNotMatch(STOP_REPLY, /\b(brief|recap|minutes)\b/i);
});

test("handoff helpers: actions carry only the id, replies and copy text are plain, ages round at the boundaries", () => {
  const h = { id: "2026-10-17-1152-handoff", title: "Lunch vote" };
  assert.deepEqual(pickupAction(h), { i: "__pickup", type: "pickup", handoff: h.id });
  assert.deepEqual(pickupAction(h, true), { i: "__pickup", type: "pickup", handoff: h.id, review: true }, "a Review box rides along");
  assert.deepEqual(pickupAction(h, false), { i: "__pickup", type: "pickup", handoff: h.id, review: false });
  assert.deepEqual(deleteHandoffAction(h), { i: "__delete", type: "delete", handoff: h.id });
  assert.equal(pickupReply(h), 'Pick up the handoff "Lunch vote" right here in this session.');
  assert.equal(deleteHandoffReply(h), 'Delete the handoff "Lunch vote" for good, right here in this session.');
  const file = "/home/sam/.plan2code/handoffs/2026-10-17-1152-handoff.md";
  assert.equal(handoffCopyText(file), `Read the handoff at ${file} and carry on with its Next task.`);
  for (const line of [pickupReply(h), deleteHandoffReply(h), handoffCopyText(file)]) {
    assert.ok(!line.includes("—"), "no em dash");
    assert.doesNotMatch(line, /(brief|recap|minutes)/i);
  }
  const now = Date.parse("2026-10-17T12:00:00Z");
  const ago = (ms) => handoffAge(new Date(now - ms).toISOString(), now);
  assert.equal(ago(0), "just now");
  assert.equal(ago(59 * 1000), "just now");
  assert.equal(ago(60 * 1000), "1 min ago");
  assert.equal(ago(59 * 60 * 1000), "59 min ago");
  assert.equal(ago(60 * 60 * 1000), "1 h ago");
  assert.equal(ago(23 * 3600 * 1000), "23 h ago");
  assert.equal(ago(24 * 3600 * 1000), "1 day ago");
  assert.equal(ago(3 * 24 * 3600 * 1000), "3 days ago");
  assert.equal(handoffAge("not a date", now), "");
});

test("the stop-with-a-handoff request is its own plain line, and stopAction sets the flag only when asked", () => {
  assert.notEqual(STOP_HANDOFF_REPLY, STOP_REPLY);
  assert.match(STOP_HANDOFF_REPLY, /handoff/i);
  assert.doesNotMatch(STOP_HANDOFF_REPLY, /\b(brief|recap|minutes)\b/i);
  assert.ok(!STOP_HANDOFF_REPLY.includes("—"), "no em dash in a line that rides to the agent");
  assert.ok(!("handoff" in stopAction({})), "a plain stop carries no handoff key");
  assert.deepEqual(stopAction({}), { i: "__stop", type: "stop" });
  assert.equal(stopAction({ handoff: true }).handoff, true);
  assert.equal(stopAction({ handoff: true }).type, "stop");
});

// The highlight list's own facts. Whether each color reads in a theme is the
// shared theme check's job, run over Default in scripts/test-web-console-themes.mjs.
test("the highlight list fits the picker, holds the default and names each color once", () => {
  // Nineteen a row in the wide Preferences dialog, two rows at most.
  assert.ok(Object.keys(ACCENTS).length >= 32 && Object.keys(ACCENTS).length <= 38);
  assert.ok(ACCENTS[DEFAULT_ACCENT], "the default must be in the list");
  const names = new Set();
  for (const [id, a] of Object.entries(ACCENTS)) {
    assert.ok(!names.has(a.name), `duplicate name ${a.name}`);
    names.add(a.name);
    for (const theme of ["light", "dark"]) {
      for (const c of a[theme]) assert.match(c, /^#[0-9a-f]{6}$/, `${id} ${theme}: ${c}`);
    }
  }
});

test("a retired highlight color keeps its closest twin, an unknown one the default", () => {
  for (const [old, now] of Object.entries(RETIRED_ACCENTS)) {
    assert.ok(!ACCENTS[old], `${old} is retired, so it is not offered`);
    assert.ok(ACCENTS[now], `${old} maps to ${now}, which must exist`);
    assert.equal(accentId(old), now);
  }
  assert.equal(accentId("violet"), "violet");
  assert.equal(accentId("nope"), DEFAULT_ACCENT);
  assert.equal(accentId(undefined), DEFAULT_ACCENT);
});

/* ------------------------------------------------- the spec-aware dashboard */

// The console scans the repo itself, so the states the picker shows have to
// be read off real folder shapes — a fixture per stage, then the matrix that
// turns a stage into lit or grayed cards.
function fakeSpec(root, name, files) {
  const dir = path.join(root, "specs", name);
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  return dir;
}

test("the project scan reads each spec's pipeline stage off its files", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-scan-"));
  try {
    fakeSpec(root, "exploring", {
      "pathfinder/map.md": "**Status:** Working\n",
      "pathfinder/questions/00-a.md": "State: resolved\n",
      "pathfinder/questions/01-b.md": "State: open\n",
    });
    fakeSpec(root, "mapped", {
      "pathfinder/map.md": "**Status:** Cleared\n",
      "pathfinder/questions/00-a.md": "State: resolved\n",
    });
    fakeSpec(root, "planned", { "PLAN-DRAFT-20260923.md": "# draft\n\n**Status:** Complete\n" });
    fakeSpec(root, "draft-mid-plan", {
      "PLAN-DRAFT-20260923.md": "# draft\n\n**Status:** Phase 3 Complete - Resume at Phase 4\n",
      "pathfinder/map.md": "**Status:** Cleared\n",
    });
    // The other Status forms specs.mjs accepts read the same, CRLF included.
    fakeSpec(root, "planned-bold-colon", { "PLAN-DRAFT-20260923.md": "# draft\n\n**Status**: Complete\n" });
    fakeSpec(root, "draft-mid-plan-bold-colon", {
      "PLAN-DRAFT-20260923.md": "# draft\r\n\r\n**Status**: Phase 3 Complete - Resume at Phase 4\r\n",
    });
    fakeSpec(root, "mapped-bold-colon", {
      "pathfinder/map.md": "**Status**: Cleared\n",
      "pathfinder/questions/00-a.md": "State: resolved\n",
    });
    fakeSpec(root, "documented", {
      "overview.md": "# spec\n",
      "phase-1.md": "- [ ] Task one\n- [ ] Task two\n",
      "phase-2.md": "- [ ] Task three\n",
    });
    fakeSpec(root, "building", {
      "overview.md": "# spec\n",
      "phase-1.md": "- [x] Task one\n- [ ] Task two\n",
    });
    fakeSpec(root, "built", {
      "overview.md": "# spec\n",
      "phase-1.md": "- [x] Task one\n- [x] Task two\n",
    });
    fakeSpec(root, "weird", { "DESIGN.md": "# notes\n" });
    fakeSpec(root, "diagnosed", { "DIAGNOSIS-20261016.md": "# Diagnosis: rows go missing\n\n**Status:** Diagnosed\n" });
    // Once planning starts on a diagnosed bug, the usual states win.
    fakeSpec(root, "diagnosed-then-planned", {
      "DIAGNOSIS-20261016.md": "# Diagnosis\n\n**Status:** Diagnosed\n",
      "PLAN-DRAFT-20261017.md": "# draft\n\n**Status:** Complete\n",
    });
    // Quick Task marks the write-up Fixed: a finished bug, not loose files.
    fakeSpec(root, "diagnosed-then-fixed", { "DIAGNOSIS-20261016.md": "# Diagnosis\n\n**Status:** Fixed\n" });
    // A fixed bug someone then started planning around is mid-plan again.
    fakeSpec(root, "fixed-then-conversation", {
      "DIAGNOSIS-20261016.md": "# Diagnosis\n\n**Status:** Fixed\n",
      "PLAN-CONVERSATION-20261017.md": "# conversation\n",
    });
    fs.writeFileSync(path.join(root, "AGENTS.md"), "# agents\n");

    const scan = scanProject(root);
    assert.equal(scan.hasAgents, true);
    const byName = Object.fromEntries(scan.specs.map((s) => [s.name, s]));
    for (const [name, state] of [
      ["exploring", "exploring"],
      ["mapped", "mapped"],
      ["planned", "planned"],
      ["draft-mid-plan", "mapped"],
      ["planned-bold-colon", "planned"],
      ["draft-mid-plan-bold-colon", "mapped"],
      ["mapped-bold-colon", "mapped"],
      ["documented", "documented"],
      ["building", "building"],
      ["built", "built"],
      ["weird", "unrecognized"],
      ["diagnosed", "diagnosed"],
      ["diagnosed-then-planned", "planned"],
      ["diagnosed-then-fixed", "fixed"],
      ["fixed-then-conversation", "mapped"],
    ]) {
      assert.ok(byName[name], `spec ${name} was scanned`);
      assert.equal(byName[name].state, state, `spec ${name}`);
      assert.ok(SPEC_STATES.has(byName[name].state));
      assert.ok(SPEC_STATE_LABELS[byName[name].state], `state ${state} has a picker label`);
    }
    assert.equal(byName.exploring.detail, "1 of 2 decisions made");
    assert.equal(byName.building.detail, "1 of 2 tasks done");
    assert.equal(byName["draft-mid-plan"].detail, "plan draft, resume at Phase 4");
    assert.equal(byName["draft-mid-plan-bold-colon"].detail, "plan draft, resume at Phase 4");
    assert.equal(byName.diagnosed.detail, "bug diagnosed, not fixed");
    assert.equal(byName["diagnosed-then-fixed"].detail, "bug fixed");
    for (const state of SPEC_STATES) assert.ok(SPEC_STATE_LABELS[state], `state ${state} has a picker label`);
    assert.equal(SPEC_STATE_LABELS.diagnosed, "Bug diagnosed");
    assert.equal(SPEC_STATE_LABELS.fixed, "Bug fixed");

    // A pathfinder folder with no map yet is still mid-exploration; a map
    // whose status line is missing or unreadable is too.
    fakeSpec(root, "no-map", { "pathfinder/questions/00-a.md": "State: open\n" });
    const scan2 = scanProject(root);
    assert.equal(scan2.specs.find((s) => s.name === "no-map").state, "exploring");

    // No AGENTS.md reads false, and a repo with no specs scans empty rather
    // than failing.
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-scan-empty-"));
    const scan3 = scanProject(empty);
    assert.equal(scan3.hasAgents, false);
    assert.deepEqual(scan3.specs, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const sliceBrief = (names) =>
  ["# Next slice of canvas", "**Status:** Ready", "## Where the earlier work is", "- a folder", "## What is left", ...names.flatMap((n) => [`### ${n}`, "- FR-2: a group"])].join("\n\n") + "\n";
const OLD_LIST = "Later slices of canvas, left out of the slice finalized on 2026-12-01.\n\n- **Keeping**: FR-2 to FR-4\n- **Sharing**: FR-5\n";

test("the project scan reads a next slice's folder, unless planning has started", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-scan-slice-"));
  try {
    fakeSpec(root, "canvas-slice-2", { "NEXT-SLICE-20261227.md": sliceBrief(["Keeping", "Live project files", "Sharing"]) });
    fakeSpec(root, "one-group", { "NEXT-SLICE-20261227.md": sliceBrief(["Keeping"]) });
    fakeSpec(root, "no-names", { "NEXT-SLICE-20261227.md": "# Next slice of x\n\n## What is left\n" });
    fakeSpec(root, "newest-brief", {
      "NEXT-SLICE-20261101.md": sliceBrief(["Old"]),
      "NEXT-SLICE-20261227.md": sliceBrief(["New", "Two"]),
    });
    fakeSpec(root, "brief-and-draft", {
      "NEXT-SLICE-20261227.md": sliceBrief(["Keeping"]),
      "PLAN-DRAFT-20261228.md": "**Status:** Complete\n",
    });
    fakeSpec(root, "brief-and-conversation", {
      "NEXT-SLICE-20261227.md": sliceBrief(["Keeping"]),
      "PLAN-CONVERSATION-20261228.md": "# conversation\n",
    });
    fakeSpec(root, "brief-and-map", {
      "NEXT-SLICE-20261227.md": sliceBrief(["Keeping"]),
      "pathfinder/map.md": "**Status:** Cleared\n",
    });
    fakeSpec(root, "canvas-next", { "later-slices.md": OLD_LIST });
    const byNumber = "Later slices of canvas, left out of the slice finalized on 2026-12-01.\n\n";
    fakeSpec(root, "numbered-next", { "later-slices.md": `${byNumber}- FR-12 to FR-31\n- NFR-4\n` });
    fakeSpec(root, "prose-next", { "later-slices.md": `${byNumber}FR-12 and NFR-4 wait.\n` });
    fakeSpec(root, "part-named", { "NEXT-SLICE-20261227.md": sliceBrief(["Group 1", "Keeping", "Group 3"]) });
    fakeSpec(root, "planned-next", { "later-slices.md": OLD_LIST, "PLAN-DRAFT-20261228.md": "**Status:** Complete\n" });
    fakeSpec(root, "other-next", { "later-slices.md": "# Ideas for later\n\n- one\n" });
    fakeSpec(root, "deeper-next", { "notes/later-slices.md": OLD_LIST });
    fakeSpec(root, "not-a-next-folder", { "later-slices.md": OLD_LIST });

    const byName = Object.fromEntries(scanProject(root).specs.map((s) => [s.name, s]));
    const got = (name) => [byName[name].state, byName[name].detail];
    assert.deepEqual(got("canvas-slice-2"), ["next-slice", "left: Keeping, Live project files and 1 more"]);
    assert.deepEqual(got("one-group"), ["next-slice", "left: Keeping"]);
    assert.deepEqual(got("no-names"), ["next-slice", "more of the plan is left"]);
    assert.deepEqual(got("newest-brief"), ["next-slice", "left: New, Two"]);
    assert.deepEqual(got("canvas-next"), ["next-slice", "left: Keeping, Sharing"]);
    assert.deepEqual(got("numbered-next"), ["next-slice", "more of the plan is left"]);
    assert.deepEqual(got("prose-next"), ["next-slice", "more of the plan is left"]);
    assert.deepEqual(got("part-named"), ["next-slice", "left: Keeping and 2 more"]);
    assert.equal(byName["brief-and-draft"].state, "planned");
    assert.equal(byName["brief-and-conversation"].state, "mapped");
    assert.equal(byName["brief-and-map"].state, "mapped");
    assert.equal(byName["planned-next"].state, "planned");
    for (const name of ["other-next", "deeper-next", "not-a-next-folder"]) assert.equal(byName[name].state, "unrecognized", name);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the project scan says a sliced spec has more slices to come", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-scan-more-"));
  try {
    const list = "\n## Later slices\n\n- **Keeping**: FR-2\n";
    const phases = { planned: null, documented: "- [ ] Task one\n", building: "- [x] Task one\n- [ ] Task two\n", built: "- [x] Task one\n" };
    for (const [state, phase] of Object.entries(phases)) {
      for (const [suffix, extra] of [["sliced", list], ["whole", ""]]) {
        fakeSpec(root, `${state}-${suffix}`, phase ? { "overview.md": `# spec\n${extra}`, "phase-1.md": phase } : { "PLAN-DRAFT-20261227.md": `**Status:** Complete\n${extra}` });
      }
    }
    // The overview wins over the draft; a -prev draft is not the live one.
    fakeSpec(root, "list-only-in-draft", { "overview.md": "# spec\n", "phase-1.md": "- [ ] Task one\n", "PLAN-DRAFT-20261227.md": list });
    fakeSpec(root, "list-only-in-prev", { "PLAN-DRAFT-20261227.md": "**Status:** Complete\n", "PLAN-DRAFT-20261227-prev.md": list });
    fakeSpec(root, "with-prototype", { "PLAN-DRAFT-20261227.md": `**Status:** Complete\n${list}`, "prototypes/a.html": "<p>a</p>" });

    const byName = Object.fromEntries(scanProject(root).specs.map((s) => [s.name, s]));
    for (const state of Object.keys(phases)) {
      const whole = byName[`${state}-whole`];
      const sliced = byName[`${state}-sliced`];
      assert.equal(whole.state, state);
      assert.equal(sliced.state, state);
      assert.doesNotMatch(whole.detail, /slices/, `${state} with no list`);
      assert.equal(sliced.detail, `${whole.detail} · more slices to come`);
    }
    assert.equal(byName["planned-whole"].detail, "plan drafted");
    assert.equal(byName["list-only-in-draft"].detail, "1 phase, 1 tasks ready");
    assert.equal(byName["list-only-in-prev"].detail, "plan drafted");
    assert.equal(byName["with-prototype"].detail, "plan drafted · more slices to come · 1 prototype");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Deleting a spec from the dashboard: the page offers only folders it can
// name exactly, and the agent's `delete-spec` refuses anything else on disk.
test("isDeletableSpecDir takes exactly specs/<one name>", () => {
  for (const ok of ["specs/lunch-vote", "specs/codebase-health", "specs/a b"]) {
    assert.equal(isDeletableSpecDir(ok), true, ok);
  }
  for (const bad of [
    "specs/../x",
    "specs/..",
    "specs/.",
    "specs/.hidden",
    "specs/a/b",
    "specs/",
    "specs",
    "specs--completed/x",
    "/specs/x",
    "C:/specs/x",
    "specs\\x",
    "other/x",
    "",
    undefined,
    null,
  ]) {
    assert.equal(isDeletableSpecDir(bad), false, String(bad));
  }
});

test("a delete is a session action naming the folder, and its reply says it is for good", () => {
  const spec = { dir: "specs/lunch-vote", name: "lunch-vote", state: "building", detail: "1 of 2 tasks done", files: 3, touched: 1 };
  assert.deepEqual(deleteAction(spec), { i: "__delete", type: "delete", spec: "specs/lunch-vote" });
  const reply = deleteReply(spec);
  assert.match(reply, /specs\/lunch-vote\//);
  assert.match(reply, /for good/);
  assert.doesNotMatch(reply, /\b(brief|recap|minutes)\b/i);
  const sum = deleteSummary(spec);
  assert.equal(sum.folder, "specs/lunch-vote/");
  assert.equal(sum.stage, `${SPEC_STATE_LABELS.building}: 1 of 2 tasks done`);
  assert.equal(sum.files, "3 files");
  assert.equal(sum.touched, 1);
  assert.equal(deleteSummary({ ...spec, files: 1 }).files, "1 file");
  assert.equal(deleteSummary({ ...spec, files: undefined }).files, "");
  assert.equal(deleteSummary({ ...spec, detail: "" }).stage, SPEC_STATE_LABELS.building);
});

test("a fixed bug says so once: on its chip, in the delete dialog and on its grayed cards", () => {
  const fixed = { dir: "specs/old-bug", name: "old-bug", state: "fixed", detail: "bug fixed", files: 1, touched: 1 };
  assert.equal(deleteSummary(fixed).stage, "Bug fixed");
  const building = { dir: "specs/lunch-vote", name: "lunch-vote", state: "building", detail: "1 of 2 tasks done" };
  assert.equal(deleteSummary(building).stage, `${SPEC_STATE_LABELS.building}: 1 of 2 tasks done`);
  assert.equal(chipDetail(fixed), "");
  assert.equal(chipDetail(building), "1 of 2 tasks done");
  assert.equal(chipDetail({ ...building, detail: undefined }), "");
  assert.match(FIXED_REASON, /Delete button/);
  assert.doesNotMatch(FIXED_REASON, /✕/);
});

test("scanProject counts each spec's files", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-scan-files-"));
  try {
    fakeSpec(root, "three", { "overview.md": "# o\n", "phase-1.md": "- [ ] **Task 1.1:** a\n", "pathfinder/map.md": "# m\n" });
    fakeSpec(root, "one", { "DESIGN.md": "# d\n" });
    const byName = Object.fromEntries(scanProject(root).specs.map((s) => [s.name, s]));
    assert.equal(byName.three.files, 3);
    assert.equal(byName.one.files, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("removeSpec deletes one spec folder and refuses everything else", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-remove-spec-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-remove-outside-"));
  try {
    fakeSpec(root, "keep", { "overview.md": "# keep\n" });
    fakeSpec(root, "gone", { "overview.md": "# gone\n", "pathfinder/map.md": "# m\n" });
    fs.mkdirSync(path.join(root, "specs--completed", "old"), { recursive: true });
    fs.writeFileSync(path.join(outside, "precious.md"), "do not touch\n");

    assert.deepEqual(removeSpec(root, "specs/gone"), { ok: true, removed: "specs/gone" });
    assert.equal(fs.existsSync(path.join(root, "specs", "gone")), false);
    assert.equal(fs.existsSync(path.join(root, "specs", "keep", "overview.md")), true);

    for (const bad of ["specs/../specs--completed/old", "specs--completed/old", "specs/keep/pathfinder", "specs/missing", "specs"]) {
      assert.throws(() => removeSpec(root, bad), Error, bad);
    }
    assert.equal(fs.existsSync(path.join(root, "specs--completed", "old")), true);

    // A spec folder that is a link to somewhere else is refused, and what it
    // points at survives.
    fs.symlinkSync(outside, path.join(root, "specs", "linked"), "junction");
    assert.throws(() => removeSpec(root, "specs/linked"), /outside|link/i);
    assert.equal(fs.existsSync(path.join(outside, "precious.md")), true);

    // A file named like a spec is not a spec folder.
    fs.writeFileSync(path.join(root, "specs", "note.md"), "x\n");
    assert.throws(() => removeSpec(root, "specs/note.md"), /folder/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("delete-spec removes a spec from the worktree it runs in, and exits 3 with the reason when it refuses", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-delete-cli-"));
  try {
    fakeSpec(root, "scratch", { "overview.md": "# s\n" });
    const done = cli(["delete-spec", "--spec", "specs/scratch"], { cwd: root });
    assert.equal(done.status, 0, done.stderr);
    assert.equal(done.json.ok, true);
    assert.equal(done.json.removed, "specs/scratch");
    assert.equal(fs.existsSync(path.join(root, "specs", "scratch")), false);

    const refused = cli(["delete-spec", "--spec", "specs/../AGENTS.md"], { cwd: root, expectFail: true });
    assert.equal(refused.status, 3);
    assert.equal(refused.json.ok, false);
    assert.ok(refused.json.message);

    const usage = cli(["delete-spec"], { cwd: root, expectFail: true });
    assert.equal(usage.status, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// The dashboard's Git card offers to start a repository when the folder
// is not one. The scan answers that from the filesystem, never from a git
// process, and a linked worktree (a .git file, not a folder) must count.
test("scanProject reports isGit for a repo, a subfolder, a linked worktree and a plain folder", () => {
  const saved = {};
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"]) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-isgit-"));
  try {
    const repo = path.join(base, "repo");
    fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
    const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    git(repo, "init", "-q");
    git(repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x");
    git(repo, "worktree", "add", "-q", path.join(base, "wt"));
    const plain = path.join(base, "plain");
    fs.mkdirSync(plain);

    assert.equal(scanProject(repo).isGit, true);
    assert.equal(scanProject(path.join(repo, "sub")).isGit, true);
    assert.equal(fs.statSync(path.join(base, "wt", ".git")).isFile(), true, "a linked worktree's .git is a file");
    assert.equal(scanProject(path.join(base, "wt")).isGit, true);
    assert.equal(scanProject(plain).isGit, false);
    assert.equal(insideGitRepo(plain), false);

    // When git is steered by the environment, git decides: count it as a repo.
    process.env.GIT_DIR = path.join(plain, "nowhere");
    assert.equal(insideGitRepo(plain), true);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("the Git card stays clickable outside a repository and says what happens", () => {
  const entry = SKILL_CATALOG.find((e) => e.skill === "plan2code-git");
  const outside = cardAvailability(entry, { hasAgents: true, isGit: false }, null);
  assert.equal(outside.on, true);
  assert.equal(outside.note, GIT_INIT_NOTE);
  for (const scan of [{ hasAgents: true, isGit: true }, { hasAgents: true }, null]) {
    const a = cardAvailability(entry, scan, null);
    assert.equal(a.on, true);
    assert.equal(a.note, undefined);
  }
  const scan = { hasAgents: true, isGit: false, specs: [] };
  assert.equal(cardPresentation(entry, scan, null).detail, GIT_INIT_NOTE);
  // The agent's own detail line still wins over the note.
  const withSpec = { hasAgents: true, isGit: false, specs: [{ dir: "specs/x", name: "x", state: "building" }] };
  const menu = { details: { "plan2code-git": "Two changes ready" } };
  assert.equal(cardPresentation(entry, withSpec, withSpec.specs[0], menu).detail, "Two changes ready");
});

test("the Git card is never grayed", () => {
  const entry = SKILL_CATALOG.find((e) => e.skill === "plan2code-git");
  const clean = cardAvailability(entry, { hasAgents: true, isGit: true, pending: 0 }, null);
  assert.equal(clean.on, true);
  assert.equal(clean.reason, undefined);
  const dirty = cardAvailability(entry, { hasAgents: true, isGit: true, pending: 3 }, null);
  assert.deepEqual(dirty, { on: true, note: "3 files to commit" });
  assert.equal(pendingNote(1), "1 file to commit");
  // Canvas boards are counted apart, and are the person's to commit too.
  const note = (pending, boardsPending) => cardAvailability(entry, { hasAgents: true, isGit: true, pending, boardsPending }, null).note;
  assert.deepEqual([note(2, 1), note(0, 1), note(null, 2), note(3, 0), note(0, 0)], ["2 files and 1 board to commit", "1 board to commit", "2 boards to commit", "3 files to commit", undefined]);
  // git could not say: stay clickable, and no repository still offers git init.
  assert.deepEqual(cardAvailability(entry, { hasAgents: true, isGit: true, pending: null }, null), { on: true });
  assert.equal(cardAvailability(entry, { hasAgents: true, isGit: false, pending: 0 }, null).note, GIT_INIT_NOTE);
});

test("pendingFiles counts changed and untracked paths, and says null outside a repository", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-pending-"));
  const git = (...a) => spawnSync("git", a, { cwd: repo, encoding: "utf8" });
  const repo = path.join(base, "repo");
  const plain = path.join(base, "plain");
  fs.mkdirSync(repo);
  fs.mkdirSync(plain);
  try {
    if (git("init", "-q").status !== 0) return; // no git on this machine
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "T");
    assert.equal(pendingFiles(repo), 0, "an empty repository is clean");
    fs.writeFileSync(path.join(repo, "a.txt"), "a");
    git("add", "a.txt");
    git("commit", "-q", "-m", "first");
    assert.equal(pendingFiles(repo), 0);
    fs.writeFileSync(path.join(repo, "a.txt"), "changed");
    fs.writeFileSync(path.join(repo, "b.txt"), "new");
    assert.equal(pendingFiles(repo), 2, "one modified, one untracked");
    git("add", "b.txt");
    assert.equal(pendingFiles(repo), 2, "staged counts too");
    assert.equal(scanProject(repo).pending, 2);
    assert.equal(scanProject(plain).pending, null, "no repository, no count");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("the commit offer is read from finish.commit and a pause never carries it", () => {
  assert.equal(commitOffer({ headline: "Done", commit: true }), true);
  assert.equal(commitOffer({ headline: "Done", commit: false }), false);
  assert.equal(commitOffer({ headline: "Done" }), false);
  assert.equal(commitOffer({ headline: "Paused here", commit: true }), false);
  assert.equal(commitOffer(null), false);
});

test("the changelog offer is read from finish.changelog and a pause never carries it", () => {
  assert.equal(changelogOffer({ headline: "Done", changelog: true }), true);
  assert.equal(changelogOffer({ headline: "Done", changelog: false }), false);
  assert.equal(changelogOffer({ headline: "Done" }), false);
  assert.equal(changelogOffer({ headline: "Paused here", changelog: true }), false);
  assert.equal(changelogOffer(null), false);
});

test("Continue here is offered for a skill command, with the spec it names, and never for a pause or a non-skill", () => {
  const offer = (command, rest = {}) => continueOffer({ headline: "Done", command, ...rest });
  assert.deepEqual(offer("/plan2code-2-document"), { skill: "plan2code-2-document", workflow: "document", spec: undefined });
  assert.deepEqual(offer("/plan2code-2-document --web"), { skill: "plan2code-2-document", workflow: "document", spec: undefined });
  assert.deepEqual(offer("/plan2code-3-implement specs/lunch-vote/overview.md --web"), {
    skill: "plan2code-3-implement",
    workflow: "implement",
    spec: "specs/lunch-vote",
  });
  assert.deepEqual(offer("/plan2code-2-document specs/lunch-vote/PLAN-DRAFT-20261019.md"), {
    skill: "plan2code-2-document",
    workflow: "document",
    spec: "specs/lunch-vote",
  });
  assert.equal(offer("/plan2code-4-finalize specs--completed/old/overview.md").spec, undefined);
  assert.equal(offer("/plan2code-3-implement specs/lunch-vote/overview.md", { headline: "Paused at Phase 2" }), null);
  assert.equal(offer("/plan2code"), null);
  assert.equal(offer("/plan2code --web"), null);
  assert.equal(offer("git add -A && git commit -m x -m y"), null);
  assert.equal(offer("/not-a-plan2code-skill"), null);
  assert.equal(offer(""), null);
  assert.equal(continueOffer(null), null);
});

test("Plan the next slice is offered for a finish that carries the folder, and never for a pause", () => {
  const offer = nextSliceOffer({ headline: "Done", nextSlice: "specs/canvas-slice-2" });
  assert.deepEqual(offer, { skill: "plan2code-1-plan", workflow: "plan", spec: "specs/canvas-slice-2" });
  assert.equal(continueReply(offer), "Start Plan (/plan2code-1-plan) for specs/canvas-slice-2, right here in this session.");
  assert.equal(nextSliceOffer({ headline: "Paused at Step 2", nextSlice: "specs/canvas-slice-2" }), null);
  assert.equal(nextSliceOffer({ headline: "Done" }), null);
  assert.equal(nextSliceOffer(null), null);
});

test("the Continue here reply names the skill and its spec like a dashboard launch, in plain words", () => {
  const reply = continueReply({ skill: "plan2code-3-implement", workflow: "implement", spec: "specs/lunch-vote" });
  assert.equal(reply, "Start Implement (/plan2code-3-implement) for specs/lunch-vote, right here in this session.");
  assert.equal(
    continueReply({ skill: "plan2code-2-document", workflow: "document" }),
    "Start Document (/plan2code-2-document), right here in this session."
  );
  assert.doesNotMatch(reply, /(brief|recap|minutes)/i);
});

test("one press on a finish locks every offer button, even after the agent collects it", () => {
  // Nothing pressed: live unless a send is still being picked up.
  assert.deepEqual(afterFinishButton(null, "commit", false), { asked: false, disabled: false });
  assert.deepEqual(afterFinishButton(null, "commit", true), { asked: false, disabled: true });
  // Review pressed and collected (pendingResult false): Commit and the
  // dashboard stay locked while the review runs, not just until pickup.
  assert.deepEqual(afterFinishButton("review", "review", false), { asked: true, disabled: true });
  assert.deepEqual(afterFinishButton("review", "commit", false), { asked: false, disabled: true });
  assert.deepEqual(afterFinishButton("review", "dashboard", false), { asked: false, disabled: true });
  assert.deepEqual(afterFinishButton("commit", "review", false), { asked: false, disabled: true });
});

test("a verdict's button text never renders blank", () => {
  assert.equal(verdictText({ id: "approve", label: "Approve it" }), "Approve it");
  assert.equal(verdictText({ id: "approve", text: "Approve it" }), "Approve it");
  assert.equal(verdictText({ id: "approve" }), "approve");
  const item = { verdicts: [{ id: "changes", text: "Needs changes" }] };
  assert.equal(verdictLabel(item, "changes"), "Needs changes");
  assert.equal(verdictLabel({}, "approve"), "Looks good, go ahead");
});

test("validate: a review card marks at most one verdict recommended, and only with true", () => {
  const verdicts = (marks = {}) =>
    [
      { id: "approve", label: "The fixes look right" },
      { id: "again", label: "Review again" },
      { id: "changes", label: "I want changes" },
    ].map((v) => (v.id in marks ? { ...v, recommended: marks[v.id] } : v));
  const one = (list) => validate({ items: [{ id: "checkfixes", kind: "review", title: "Sign off the fixes", status: "open", doc: "review", verdicts: list }] });
  assert.deepEqual(one(verdicts({ again: true })), [], "one recommended verdict passes");
  const two = one(verdicts({ approve: true, again: true }));
  assert.ok(two.some((p) => p.includes("verdicts") && p.includes("at most one")), two.join(" | "));
  for (const value of ["yes", false]) {
    const word = one(verdicts({ approve: value }));
    assert.ok(word.some((p) => p.includes("verdicts") && p.includes("only value is true")), `${value}: ${word.join(" | ")}`);
  }
  const four = [...verdicts({ approve: true }), { id: "fixesonly", label: "Check only the fixes" }];
  assert.deepEqual(one(four), [], "four verdicts with fixesonly pass");
});

test("the dashboard matrix lights only the cards a spec state allows", () => {
  const scan = { hasAgents: true };
  const sel = (state) => ({ dir: "specs/x", name: "x", state });
  const entry = (skill) => {
    const own = SKILL_CATALOG.find((e) => e.skill === skill);
    return own || launchVariant(SKILL_CATALOG.find((e) => e.review === skill), true);
  };
  const on = (skill, sc, s) => cardAvailability(entry(skill), sc, s).on;

  // AGENTS.md gates the setup pair, whatever the picker holds.
  assert.equal(on("plan2code-init", scan, null), false);
  assert.equal(on("plan2code-init-update", scan, null), true);
  assert.equal(on("plan2code-init", { hasAgents: false }, null), true);
  assert.equal(on("plan2code-init-update", { hasAgents: false }, null), false);

  // Utilities are always on.
  for (const s of [null, sel("exploring"), sel("built"), sel("unrecognized")]) {
    for (const u of ["plan2code-quick-task", "plan2code-review", "plan2code-handoff"]) {
      assert.equal(on(u, scan, s), true, `${u} on for ${s && s.state}`);
    }
  }

  // No spec (or an unrecognized one): Pathfinder, Plan and the utilities.
  for (const s of [null, sel("unrecognized")]) {
    for (const skill of ["plan2code-0-pathfinder", "plan2code-1-plan"]) {
      assert.equal(on(skill, scan, s), true, `${skill} on for ${s && s.state}`);
    }
    for (const skill of [
      "plan2code-1b-revise-plan",
      "plan2code-2-document",
      "plan2code-3-implement",
      "plan2code-3-implement-review",
      "plan2code-4-finalize",
    ]) {
      assert.equal(on(skill, scan, s), false, `${skill} off for ${s && s.state}`);
    }
  }

  assert.equal(on("plan2code-0-pathfinder", scan, sel("exploring")), true);
  assert.equal(on("plan2code-1-plan", scan, sel("exploring")), false);
  assert.equal(on("plan2code-0-pathfinder", scan, sel("mapped")), false);
  assert.equal(on("plan2code-1-plan", scan, sel("mapped")), true);
  assert.equal(on("plan2code-2-document", scan, sel("planned")), true);
  for (const s of [sel("documented"), sel("building")]) {
    for (const skill of ["plan2code-3-implement", "plan2code-3-implement-review", "plan2code-1b-revise-plan"]) {
      assert.equal(on(skill, scan, s), true, `${skill} on for ${s.state}`);
    }
  }
  // Revise stays lit on a built spec: a change found in the last manual checks is still a plan change.
  assert.equal(on("plan2code-1b-revise-plan", scan, sel("built")), true);
  assert.equal(on("plan2code-4-finalize", scan, sel("built")), true);

  // A diagnosed bug: Quick Task (its next step) and Plan, never the build steps.
  for (const skill of ["plan2code-quick-task", "plan2code-1-plan", "plan2code-review", "plan2code-diagnose"]) {
    assert.equal(on(skill, scan, sel("diagnosed")), true, `${skill} on for a diagnosed bug`);
  }
  for (const skill of [
    "plan2code-0-pathfinder",
    "plan2code-1b-revise-plan",
    "plan2code-2-document",
    "plan2code-3-implement",
    "plan2code-3-implement-review",
    "plan2code-4-finalize",
  ]) {
    assert.equal(on(skill, scan, sel("diagnosed")), false, `${skill} off for a diagnosed bug`);
  }
  assert.equal(cardAvailability(entry("plan2code-quick-task"), scan, sel("diagnosed")).next, true);
  assert.ok(!cardAvailability(entry("plan2code-1-plan"), scan, sel("diagnosed")).next);
  assert.ok(!cardAvailability(entry("plan2code-quick-task"), scan, sel("building")).next);

  // Quick Task carries the folder only for a diagnosed bug; spec cards always do.
  assert.equal(launchTarget(entry("plan2code-quick-task"), sel("diagnosed")).dir, "specs/x");
  assert.equal(launchTarget(entry("plan2code-quick-task"), sel("building")), null);
  assert.equal(launchTarget(entry("plan2code-1-plan"), sel("diagnosed")).dir, "specs/x");
  assert.equal(launchTarget(entry("plan2code-review"), sel("diagnosed")), null);
  assert.equal(launchTarget(entry("plan2code-1-plan"), null), null);
  // A folder holding only saved prototypes rides along on Quick Task too, as
  // what to build from; a plain folder of files, or a mid-pipeline spec that
  // also has prototypes (Implement builds those), still launches untargeted.
  assert.equal(launchTarget(entry("plan2code-quick-task"), { ...sel("unrecognized"), prototypes: 1 }).dir, "specs/x");
  assert.equal(launchTarget(entry("plan2code-quick-task"), { ...sel("unrecognized"), prototypes: 0 }), null);
  assert.equal(launchTarget(entry("plan2code-quick-task"), sel("unrecognized")), null);
  assert.equal(launchTarget(entry("plan2code-quick-task"), { ...sel("building"), prototypes: 2 }), null);
  assert.equal(launchTarget(entry("plan2code-review"), { ...sel("unrecognized"), prototypes: 1 }), null);

  // A fixed bug is finished: no pipeline card, and Quick Task starts fresh.
  for (const skill of [
    "plan2code-0-pathfinder",
    "plan2code-1-plan",
    "plan2code-1b-revise-plan",
    "plan2code-2-document",
    "plan2code-3-implement",
    "plan2code-3-implement-review",
    "plan2code-4-finalize",
  ]) {
    const av = cardAvailability(entry(skill), scan, sel("fixed"));
    assert.equal(av.on, false, `${skill} off for a fixed bug`);
    assert.ok(av.reason, `${skill} says why it is off for a fixed bug`);
  }
  assert.equal(on("plan2code-quick-task", scan, sel("fixed")), true);
  assert.ok(!cardAvailability(entry("plan2code-quick-task"), scan, sel("fixed")).next);
  assert.equal(launchTarget(entry("plan2code-quick-task"), sel("fixed")), null);

  // A grayed card always says why, and a selected spec's next step is marked.
  assert.ok(cardAvailability(entry("plan2code-3-implement"), scan, sel("exploring")).reason);
  assert.equal(cardAvailability(entry("plan2code-3-implement"), scan, sel("documented")).next, true);
  assert.ok(!cardAvailability(entry("plan2code-1-plan"), scan, sel("documented")).next);
});

test("dashboard card presentation follows the current picker selection", () => {
  const scan = {
    hasAgents: true,
    specs: [
      { dir: "specs/current", name: "current", state: "documented", detail: "2 phases, 8 tasks ready" },
      { dir: "specs/planned", name: "planned", state: "planned", detail: "plan drafted" },
    ],
  };
  const menu = {
    recommend: "plan2code-3-implement",
    details: { "plan2code-3-implement": "Phase 1 of 2 is next" },
  };
  const entry = (skill) => SKILL_CATALOG.find((e) => e.skill === skill);

  const current = cardPresentation(entry("plan2code-3-implement"), scan, scan.specs[0], menu);
  assert.equal(current.recommended, true);
  assert.equal(current.detail, "Phase 1 of 2 is next");

  const stale = cardPresentation(entry("plan2code-3-implement"), scan, null, menu);
  assert.equal(stale.on, false);
  assert.equal(stale.recommended, false);
  assert.equal(stale.detail, "");

  const fresh = cardPresentation(entry("plan2code-0-pathfinder"), scan, null, menu);
  assert.equal(fresh.on, true);
  assert.equal(fresh.recommended, true);

  const planned = cardPresentation(entry("plan2code-2-document"), scan, scan.specs[1], menu);
  assert.equal(planned.on, true);
  assert.equal(planned.recommended, true);
  assert.equal(planned.detail, "plan drafted");
});

test("the picker never opens on a fixed bug", () => {
  const fixed = { dir: "specs/old-bug", name: "old-bug", state: "fixed", detail: "bug fixed" };
  const live = { dir: "specs/lunch-vote", name: "lunch-vote", state: "documented", detail: "2 phases, 8 tasks ready" };
  assert.equal(defaultSpec([fixed, live]), live);
  assert.equal(defaultSpec([live, fixed]), live);
  assert.equal(defaultSpec([fixed]), null);
  assert.equal(defaultSpec([]), null);
  assert.equal(defaultSpec(undefined), null);

  // The agent's recommendation describes the default pick, not the fixed bug
  // the server listed first.
  const entry = (skill) => SKILL_CATALOG.find((e) => e.skill === skill);
  const scan = { hasAgents: true, specs: [fixed, live] };
  const menu = { recommend: "plan2code-3-implement", details: { "plan2code-3-implement": "Phase 1 of 2 is next" } };
  const shown = cardPresentation(entry("plan2code-3-implement"), scan, live, menu);
  assert.equal(shown.recommended, true);
  assert.equal(shown.detail, "Phase 1 of 2 is next");
  // Only fixed bugs on disk: the default is "start from scratch".
  const onlyFixed = { hasAgents: true, specs: [fixed] };
  const fresh = cardPresentation(entry("plan2code-0-pathfinder"), onlyFixed, null, { recommend: "plan2code-0-pathfinder" });
  assert.equal(fresh.recommended, true);
});

test("the launch reply names the picked spec", () => {
  const e = SKILL_CATALOG.find((x) => x.skill === "plan2code-3-implement");
  assert.equal(
    launchReply(e, { dir: "specs/lunch-vote" }),
    "Start Implement (/plan2code-3-implement) for specs/lunch-vote, right here in this session."
  );
  assert.equal(launchReply(e), "Start Implement (/plan2code-3-implement), right here in this session.");
  assert.equal(launchReply(e, null), launchReply(e));
  assert.doesNotMatch(launchReply(e, { dir: "specs/x" }), /\b(brief|recap|minutes)\b/i);
});

/* ------------------------------------------------------ fast start path */

// The roots used to come from two `git rev-parse` processes, 150ms+ each on
// Windows, on every `open`. They are read off the filesystem now, and must
// land on exactly what git says, or sessions stop sharing a handle space.
test("repoRoots matches git for a repo, a subdirectory, a linked worktree and a plain folder", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-roots-"));
  const repo = path.join(base, "repo");
  fs.mkdirSync(path.join(repo, "sub", "deeper"), { recursive: true });
  const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git(repo, "init", "-q");
  git(repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x");
  git(repo, "worktree", "add", "-q", path.join(base, "wt"));
  const plain = path.join(base, "plain");
  fs.mkdirSync(plain);

  const viaGit = (cwd) => {
    const [common, top] = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel").split(/\r?\n/);
    return { project: fs.realpathSync(path.dirname(common)), worktree: fs.realpathSync(top) };
  };
  for (const cwd of [repo, path.join(repo, "sub", "deeper"), path.join(base, "wt")]) {
    const { project, worktree } = repoRoots(cwd);
    assert.deepEqual({ project, worktree }, viaGit(cwd), cwd);
  }
  // The worktree shares the main checkout's project key but scans its own disk.
  assert.equal(repoRoots(path.join(base, "wt")).project, repoRoots(repo).project);
  assert.notEqual(repoRoots(path.join(base, "wt")).worktree, repoRoots(repo).worktree);
  // Not a repository at all: both roots are the folder itself, spelled out in
  // full the way git spells a repo. The temp dir sits outside any checkout,
  // so the walk has nothing to find.
  const full = fs.realpathSync.native(plain);
  assert.deepEqual(repoRoots(plain), { project: full, worktree: full, branch: "" });
  fs.rmSync(base, { recursive: true, force: true });
});

/* ------------------------------------------------- roles and templates */

const ROLE_IDS = ROLES.map((r) => r.id);
const TEMPLATE_SET_SIZE = { pathfinder: 8, plan: 10, "quick-task": 10 };

test("normalizeRole keeps a known role and turns anything else into Not set", () => {
  for (const id of ROLE_IDS) assert.equal(normalizeRole(id), id);
  for (const v of ["none", undefined, null, 42, "ENGINEER", "cto"]) assert.equal(normalizeRole(v), ROLE_NOT_SET);
  assert.equal(ROLE_NOT_SET, "none");
  assert.deepEqual(ROLE_IDS, ["engineer", "pm", "architect", "designer", "qa", "em"]);
});

test("needsRoleNudge: only a missing role key nudges, whatever the value once it is there", () => {
  for (const looks of [null, undefined, {}, { theme: "dark" }]) assert.equal(needsRoleNudge(looks), true);
  for (const looks of [{ role: "none" }, { role: "pm" }, { role: "garbage" }]) assert.equal(needsRoleNudge(looks), false);
});

test("TEMPLATES: nineteen non-empty texts, the six Pathfinder and Plan share held once", () => {
  const ids = Object.keys(TEMPLATES);
  assert.equal(ids.length, 19);
  for (const id of ids) {
    assert.equal(TEMPLATES[id].id, id);
    assert.ok(TEMPLATES[id].text.trim(), `${id} has text`);
    assert.ok(!TEMPLATES[id].text.endsWith("\n"), `${id} has no trailing newline`);
  }
  const shared = TEMPLATE_ORDERS.pathfinder.engineer.filter((id) => TEMPLATE_ORDERS.plan.engineer.includes(id));
  assert.deepEqual(
    [...shared].sort(),
    ["design-decision", "engineering-spec", "integration", "product-requirements", "scoping-rollout", "test-strategy"]
  );
  const labels = Object.values(TEMPLATES).map((t) => t.label);
  assert.equal(new Set(labels).size, labels.length, "no template is held twice under another id");
  const textIn = (wf, id) => templatesFor(wf, "engineer").find((t) => t.id === id).text;
  for (const id of shared) {
    assert.equal(textIn("pathfinder", id), textIn("plan", id), `${id} reads the same in Pathfinder and Plan`);
  }
});

test("TEMPLATES: Markdown sections, a ## heading first and an answer under every heading", () => {
  for (const { id, text } of Object.values(TEMPLATES)) {
    const lines = text.split("\n");
    assert.ok(lines[0].startsWith("## "), `${id} opens on a ## heading`);
    lines.forEach((line, i) => {
      assert.equal(line, line.trimEnd(), `${id} line ${i + 1} has no trailing space`);
      if (!line.startsWith("## ")) return;
      assert.ok(line.slice(3).trim(), `${id} line ${i + 1} names its heading`);
      assert.ok(lines[i + 1]?.trim() && !lines[i + 1].startsWith("#"), `${id}: "${line}" has its answer on the next line`);
      if (i > 0) assert.equal(lines[i - 1], "", `${id}: a blank line comes before "${line}"`);
    });
    for (const l of lines) {
      assert.ok(!/^[A-Z][\w' ]*:\s*\[/.test(l), `${id}: "${l}" is a Markdown section, not a Label: [blank] line`);
      assert.ok(!/\S\s+[A-Z][\w' ]*:\s*\[/.test(l), `${id}: "${l}" puts one answer on a line`);
    }
  }
});

test("TEMPLATE_ORDERS: every role holds exactly its skill's set, and Quick Task never writes to specs/", () => {
  assert.deepEqual([...TEMPLATE_WORKFLOWS], ["pathfinder", "plan", "quick-task"]);
  for (const wf of TEMPLATE_WORKFLOWS) {
    const set = [...TEMPLATE_ORDERS[wf].engineer].sort();
    assert.deepEqual(Object.keys(TEMPLATE_ORDERS[wf]).sort(), [...ROLE_IDS].sort(), `${wf} has one order per role, no "none"`);
    for (const r of ROLE_IDS) {
      const order = TEMPLATE_ORDERS[wf][r];
      assert.equal(order.length, TEMPLATE_SET_SIZE[wf], `${wf}/${r} size`);
      assert.equal(new Set(order).size, order.length, `${wf}/${r} has no duplicates`);
      for (const id of order) assert.ok(TEMPLATES[id], `${wf}/${r}: ${id} exists`);
      assert.deepEqual([...order].sort(), set, `${wf}/${r} holds the same set`);
    }
  }
  for (const id of TEMPLATE_ORDERS["quick-task"].engineer) {
    assert.ok(!TEMPLATES[id].text.includes("specs/"), `${id} must not point at specs/`);
  }
});

test("templatesFor: Blank first, Not set reads as Engineer, and only a chosen role gets For your role", () => {
  for (const wf of TEMPLATE_WORKFLOWS) {
    const none = templatesFor(wf, "none");
    assert.deepEqual(none[0], { id: "blank", label: "Blank", text: "" });
    assert.equal(none.length, TEMPLATE_SET_SIZE[wf] + 1);
    const ids = (row) => row.map((t) => t.id);
    assert.deepEqual(ids(templatesFor(wf, "cto")), ids(none));
    assert.deepEqual(ids(templatesFor(wf, "engineer")), ids(none));
    assert.ok(none.every((t) => !t.forYou), "Not set marks nothing");
    assert.ok(templatesFor(wf, undefined).every((t) => !t.forYou), "an unknown role marks nothing");
    for (const r of ROLE_IDS) {
      const row = templatesFor(wf, r);
      assert.deepEqual(ids(row).slice(1), [...TEMPLATE_ORDERS[wf][r]]);
      assert.deepEqual(row.map((t) => Boolean(t.forYou)), row.map((_, i) => i === 1), `${wf}/${r} marks only the first template`);
    }
  }
  const row = templatesFor("plan", "pm");
  row[1].text = "changed";
  assert.notEqual(TEMPLATES[row[1].id].text, "changed", "fresh objects, never the constants");
  assert.deepEqual(templatesFor("document", "engineer"), []);
});

test("templateSwap: an empty or untouched box swaps silently, anything typed asks first", () => {
  const next = "Next template";
  assert.deepEqual(templateSwap({ selectedText: "A", boxText: "", nextText: next }), { text: next, confirm: false });
  assert.deepEqual(templateSwap({ selectedText: "A", boxText: "A", nextText: next }), { text: next, confirm: false });
  assert.deepEqual(templateSwap({ selectedText: "A", boxText: "   \n", nextText: next }), { text: next, confirm: false });
  assert.deepEqual(templateSwap({ selectedText: "A", boxText: "A and more", nextText: next }), { text: next, confirm: true });
  assert.deepEqual(templateSwap({ boxText: "typed", nextText: next }), { text: next, confirm: true });
  assert.deepEqual(templateSwap({}), { text: "", confirm: false });
});

/* ------------------------------- starters, validation and attachment names */

const CONSOLE_WORKFLOW_LIST = [
  "dashboard",
  "init",
  "init-update",
  "pathfinder",
  "quick-task",
  "plan",
  "revise-plan",
  "document",
  "implement",
  "implement-review",
  "review",
  "finalize",
  "handoff",
  "xray",
  "diagnose",
];

test("STARTER_SETS: 3 to 4 starters a set, one without context at least, known lead roles, unique ids", () => {
  const ids = new Set();
  for (const [setId, set] of Object.entries(STARTER_SETS)) {
    assert.ok(set.length >= 3 && set.length <= 4, `${setId} has 3 to 4 starters`);
    assert.ok(set.some((s) => !s.needsContext), `${setId} works with no context attached`);
    for (const s of set) {
      assert.ok(s.text.trim() && !s.text.includes("🔗"), `${s.id} has clean text`);
      for (const r of s.lead) assert.ok(ROLE_IDS.includes(r), `${s.id} leads for a real role (${r})`);
      assert.ok(!ids.has(s.id), `${s.id} is unique`);
      ids.add(s.id);
    }
  }
  for (const wf of CONSOLE_WORKFLOW_LIST) {
    const setId = Object.hasOwn(STARTER_SET_FOR, wf) ? STARTER_SET_FOR[wf] : "general";
    assert.ok(STARTER_SETS[setId], `${wf} resolves to a set`);
  }
  for (const wf of ["init", "init-update", "revise-plan", "finalize", "handoff"]) {
    assert.ok(!Object.hasOwn(STARTER_SET_FOR, wf), `${wf} uses general`);
  }
  const general = STARTER_SETS.general.map((s) => s.id);
  assert.deepEqual(startersFor("nonsense", "engineer", { hasContext: true }).map((s) => s.id).sort(), [...general].sort());
  assert.deepEqual(startersFor("constructor", "engineer").map((s) => s.id).sort(), [...general].sort());
});

test("startersFor: context starters wait for context, the role's leads come first, written order holds", () => {
  const needs = new Set(Object.values(STARTER_SETS).flat().filter((s) => s.needsContext).map((s) => s.id));
  for (const wf of CONSOLE_WORKFLOW_LIST) {
    for (const r of [...ROLE_IDS, "none"]) {
      assert.ok(startersFor(wf, r, { hasContext: false }).every((s) => !needs.has(s.id)), `${wf}/${r} without context`);
    }
  }
  assert.ok(startersFor("plan", "qa", { hasContext: true }).some((s) => needs.has(s.id)));
  assert.equal(startersFor("plan", "qa", { hasContext: true })[0].text, "How would we test this?");
  assert.deepEqual(startersFor("plan", "none", { hasContext: true }), startersFor("plan", "engineer", { hasContext: true }));
  assert.deepEqual(startersFor("plan", undefined), startersFor("plan", "engineer"));
  assert.deepEqual(
    startersFor("plan", "engineer", { hasContext: true }).map((s) => s.id),
    ["plan-files", "plan-test", "plan-risks", "plan-plain"],
    "Engineer leads for files and test, in written order"
  );
  assert.deepEqual(
    startersFor("plan", "em", { hasContext: true }).map((s) => s.id),
    ["plan-risks", "plan-plain", "plan-files", "plan-test"],
    "each group keeps written order"
  );
  const one = startersFor("build", "qa", { hasContext: true })[0];
  assert.deepEqual(Object.keys(one).sort(), ["id", "text"], "no lead or needsContext leaks out");
});

test("no starter steers the workflow: approve, skip, commit, run, execute, delete or answering a card", () => {
  const steering = /\b(approve|skip|commit|run|execute|delete|answer (the|this) card)\b/i;
  for (const s of Object.values(STARTER_SETS).flat()) assert.ok(!steering.test(s.text), `${s.id}: ${s.text}`);
});

test("validate: templates only as \"idea\", only on a text item", () => {
  const item = (extra) => ({ items: [{ id: "idea", kind: "text", title: "What's the idea?", ...extra }] });
  const message = 'item "idea" templates: only a text item can carry it, and its only value is "idea".';
  assert.deepEqual(validate(item({ templates: "idea" })), []);
  assert.deepEqual(validate(item({})), []);
  assert.ok(validate(item({ kind: "choice", options: [{ k: "A", text: "a" }], templates: "idea" })).some((p) => p.startsWith(message)));
  assert.ok(validate(item({ templates: "yes" })).some((p) => p.startsWith(message)));
});

test("validate: fill only as \"note\", only on a text item", () => {
  const item = (extra) => ({ items: [{ id: "idea", kind: "text", title: "What's the idea?", ...extra }] });
  const message = 'item "idea" fill: only a text item can carry it, and its only value is "note".';
  assert.deepEqual(validate(item({ fill: "note" })), []);
  assert.deepEqual(validate(item({ fill: "note", templates: "idea" })), []);
  assert.ok(validate(item({ kind: "choice", options: [{ k: "A", text: "a" }], fill: "note" })).some((p) => p.startsWith(message)));
  assert.ok(validate(item({ kind: "confirm", fill: "note" })).some((p) => p.startsWith(message)));
  assert.ok(validate(item({ fill: "idea" })).some((p) => p.startsWith(message)));
  assert.ok(validate(item({ fill: true })).some((p) => p.startsWith(message)));
});

test("validate: attach only as true, only on a text item", () => {
  const item = (extra) => ({ items: [{ id: "pic", kind: "text", title: "Your picture", ...extra }] });
  const message = 'item "pic" attach: only a text item can carry it, and its only value is true.';
  assert.deepEqual(validate(item({ attach: true })), []);
  assert.deepEqual(validate(item({ attach: true, fill: "note" })), []);
  assert.ok(validate(item({ kind: "confirm", attach: true })).some((p) => p.startsWith(message)));
  assert.ok(validate(item({ attach: "yes" })).some((p) => p.startsWith(message)));
  assert.ok(validate(item({ attach: false })).some((p) => p.startsWith(message)));
  assert.ok(
    validate(item({ attach: true, pattern: "^[a-z]+$" })).some((p) => p.startsWith('item "pic" attach: cannot be combined with pattern')),
    "a pattern's one-line box takes no files, so the pair is refused"
  );
});

test("validate: a lessons item takes rows each with a type and its own choices, and nothing chosen", () => {
  const row = (extra = {}) => ({ id: "w1", type: "lesson", text: "Run a page test alone first.", choices: ["Keep", "Reword", "Drop"], ...extra });
  const item = (extra) => ({ id: "lessons", kind: "lessons", title: "Lessons to keep", status: "open", ...extra });
  const one = (extra) => validate({ items: [item(extra)] });
  assert.deepEqual(one({ opening: "You are on main: kept lessons will be uncommitted changes here.", rows: [row({ why: "A full run hides it.", origin: "You said this.", note: "", flags: [], refused: null, area: "General", areas: ["General"] })] }), []);
  assert.deepEqual(
    one({ rows: ["lesson", "doubt", "gone", "agents-fix", "tidy", "log-line", "area"].map((type, i) => row({ id: `w${i}`, type })) }),
    [],
    "every row type the list gives"
  );
  const firstAsk = { lesson: { id: "w1", text: "x" }, sentences: ["a", "b", "c"], yes: "Switch Learning on", no: "Not for this project", later: "Later." };
  assert.deepEqual(one({ firstAsk }), [], "a first ask needs no rows");

  const refused = (extra, field) => {
    const problems = one(extra);
    assert.ok(problems.some((p) => p.includes(field)), `${field}: ${problems.join(" | ")}`);
  };
  refused({}, "rows: is empty");
  refused({ rows: [] }, "rows: is empty");
  refused({ rows: [row({ choices: [] })] }, 'row "w1" choices');
  refused({ rows: [row({ choices: undefined })] }, 'row "w1" choices');
  refused({ rows: [row({ type: "rule" })] }, 'row "w1" type');
  refused({ rows: [row({ choice: "Keep" })] }, 'row "w1" choice: is not allowed');
  refused({ rows: [row({ selected: true })] }, 'row "w1" selected: is not allowed');
  refused({ firstAsk: { ...firstAsk, sentences: ["a", "b"] } }, "firstAsk");

  // Suggestions: one of each row's own words, for rows the card has; never a choice.
  assert.deepEqual(one({ rows: [row(), row({ id: "w2" })], suggested: { w1: "Keep", w2: "Drop" } }), [], "a suggestion per row");
  assert.deepEqual(one({ rows: [row()], suggested: null }), [], "cleared");
  refused({ rows: [row()], suggested: ["Keep"] }, "suggested: must be");
  refused({ rows: [row()], suggested: { w9: "Keep" } }, 'suggested "w9"');
  refused({ rows: [row()], suggested: { w1: "Apply" } }, 'suggested "w1"');
  // A Reword suggestion may carry the words its boxes start on.
  assert.deepEqual(one({ rows: [row()], suggested: { w1: { choice: "Reword", text: "New words.", why: "A reason." } } }), [], "words with a Reword");
  assert.deepEqual(one({ rows: [row()], suggested: { w1: { choice: "Keep" } } }), [], "the object form without words");
  refused({ rows: [row()], suggested: { w1: { choice: "Keep", why: "A reason." } } }, 'suggested "w1" why');
  refused({ rows: [row()], suggested: { w1: { choice: "Reword", why: "" } } }, 'suggested "w1" why');
  refused({ rows: [row()], suggested: { w1: { choice: "Reword", text: 3 } } }, 'suggested "w1" text');
  refused({ rows: [row()], suggested: { w1: { choice: "Reword", note: "x" } } }, 'suggested "w1" note');
  refused({ rows: [row()], suggested: { w1: { text: "New words." } } }, 'suggested "w1"');

  const two = validate({ items: [item({ rows: [row()] }), item({ id: "lessons-2", rows: [row()] })] });
  assert.ok(two.some((p) => p.includes("2 lessons cards are open at once")), two.join(" | "));
  const answered = validate({ items: [item({ rows: [row()], status: "answered" }), item({ id: "lessons-2", rows: [row()] })] });
  assert.deepEqual(answered, [], "an answered card does not count");
});

test("validate: a sort card takes groups, spots and rows, and refuses a bad shape", () => {
  const group = (extra = {}) => ({ id: "g1", title: "Repeats of a rule", bulk: "Select the suggested", ...extra });
  const row = (extra = {}) => ({
    id: "s1",
    group: "g1",
    text: "Run a page test alone first.",
    agent: "AGENTS.md",
    file: "AGENTS.md",
    evidence: "A note from the last run.",
    suggested: "leave",
    choices: ["repo", "personal", "leave", "delete"],
    ...extra,
  });
  const card = (extra = {}) => ({
    id: "sort",
    kind: "sort",
    title: "Notes to sort",
    status: "open",
    groups: [group()],
    spots: ["AGENTS.md", "Failure log", ".plan2code/lessons/general.md"],
    rows: [row()],
    ...extra,
  });
  const one = (extra) => validate({ items: [card(extra)] });
  const refused = (extra, field) => {
    const problems = one(extra);
    assert.ok(problems.some((p) => p.includes(field)), `${field}: ${problems.join(" | ")}`);
  };

  // A valid card with all four note groups and a hard-line group.
  const groups = [group({ id: "g1" }), group({ id: "g2", title: "Stale" }), group({ id: "g3", title: "Personal" }), group({ id: "g4", title: "Keep" }), group({ id: "hard", title: "Hard lines", bulk: "Keep hard" })];
  const spot = { suggested: "repo", spot: "AGENTS.md", choices: ["repo", "leave", "delete"] };
  const valid = [
    row({ id: "s1", group: "g1", ...spot }),
    row({ id: "s2", group: "g2", suggested: "delete", choices: ["delete", "leave"], noCloseFit: true }),
    row({ id: "s3", group: "g3", suggested: "personal", choices: ["personal", "leave"], flag: { kind: "private", reason: "Names a person." } }),
    row({ id: "s4", group: "g4", suggested: "keep", choices: ["keep", "soften", "leave-for-now"], more: "The rest of the note.", evidence: "" }),
    row({ id: "s5", group: "hard", suggested: "keep", choices: ["keep", "reword"], proposal: "Keep it as written.", reason: "A hard line." }),
    row({ id: "s6", group: "g1", suggested: "reword", choices: ["reword", "leave"], secret: { kind: "aws-access-key", part: "AKIA" } }),
  ];
  assert.deepEqual(one({ groups, rows: valid }), [], "a full card with all four groups and a hard-line group");
  assert.deepEqual(one({ rows: [row({ id: "s1", group: "g1", suggested: "repo", spot: "Failure log", choices: ["repo", "leave"] })] }), [], "the Failure log spot");

  refused({ groups: [] }, "groups: must be a non-empty array");
  refused({ rows: [row({ group: "g9" })] }, 'row "s1" group: must name a listed group');
  refused({ rows: [row({ suggested: "keep" })] }, 'row "s1" suggested: must be one of that row');
  refused({ rows: [row({ suggested: "repo", spot: undefined })] }, 'row "s1" spot: is needed');
  refused({ rows: [row({ suggested: "repo", spot: "Other.md" })] }, 'row "s1" spot: must be one of the card');
  refused({ rows: [row({ id: "s1" }), row({ id: "s1" })] }, 'row "s1": is used twice');
  refused({ rows: [row({ choices: ["repo", "shelve"] })] }, 'row "s1" choices');
  refused({ rows: [row({ flag: { kind: "private" } })] }, 'row "s1" flag');
  refused({ rows: [row({ flag: { kind: "private", reason: "x", extra: "y" } })] }, 'row "s1" flag');
  refused({ rows: [row({ secret: { kind: "aws-access-key", part: "AKIA1234567890" }, choices: ["reword", "leave"], suggested: "leave" })] }, 'row "s1" secret part');
  refused({ rows: [row({ secret: { kind: "aws-access-key", part: "AKIA" }, choices: ["repo", "leave"], suggested: "leave" })] }, 'row "s1" choices: a secret row cannot offer "repo"');

  // The spot list: project-relative paths or the literal Failure log only.
  refused({ spots: ["/etc/hosts"] }, "spots[0]");
  refused({ spots: ["..\\outside.md"] }, "spots[0]");
  refused({ spots: ["notes/../../x.md"] }, "spots[0]");
  refused({ spots: ["C:/x.md"] }, "spots[0]");
  refused({ spots: [""] }, "spots[0]");
  refused({ spots: undefined }, "spots: must be an array");

  refused({ rows: [] }, "rows: must be a non-empty array");

  // A row quoting internal vocabulary passes: its text, more, proposal and evidence are the notes' own words.
  const quoting = row({
    id: "s7",
    group: "g1",
    text: "Grilling the Risk 3 wording was a Locked: note.",
    more: "Blocked by: the durable store. Requirements 12.",
    proposal: "Drop the frontier line, Integration 4.",
    evidence: "AFK fog HITL " + "TASK_" + "COMPLETE",
    suggested: "leave",
    choices: ["leave", "delete"],
  });
  assert.deepEqual(one({ rows: [quoting] }), [], "a row quoting internal vocabulary passes the scan");
  refused({ rows: [row({ file: "Risk 3" })] }, "rows[0].file");
  assert.ok(one({ title: "Grilling notes", rows: [row()] }).some((p) => p.includes("internal vocabulary")), "the card title is still scanned");
});

test("previewWanted: the pick on an open card, until the session finishes or the person leaves it", () => {
  const card = { id: "q1", kind: "choice", status: "open", options: [{ k: "A", preview: "draft-1.json" }, { k: "B", preview: "current" }, { k: "C" }] };
  const wanted = (pick, extra = {}, item = card) => previewWanted([item], { answerOf: () => pick, ...extra });
  assert.deepEqual(wanted({ k: "A" }), { id: "q1", name: "draft-1.json" });
  assert.deepEqual(wanted({ k: "B" }), { id: "q1", name: "current" });
  assert.equal(wanted({ k: "C" }), null, "a plain row");
  assert.equal(wanted({ text: "something else" }), null, "their own words");
  assert.equal(wanted(undefined), null, "nothing picked");
  assert.equal(wanted({ k: "A" }, { finished: true }), null, "a finished session");
  assert.equal(wanted({ k: "A" }, { muted: "q1:draft-1.json" }), null, "left for a theme picked elsewhere");
  assert.deepEqual(wanted({ k: "A" }, { muted: "q1:draft-2.json" }), { id: "q1", name: "draft-1.json" });
  assert.equal(wanted({ k: "A" }, {}, { ...card, status: "answered" }), null, "an answered card");
});

test("validate: a choice option may name a draft to preview, or current", () => {
  const ask = (preview, kind = "choice") => validate({ items: [{ id: "q1", kind, title: "This one", body: "Which?", status: "open", options: [{ k: "A", text: "Draft 1", preview }, { k: "B", text: "Other" }], thread: [] }] });
  assert.deepEqual(ask("draft-1.json"), []);
  assert.deepEqual(ask("current"), []);
  for (const preview of ["state.json", "../draft-1.json", "draft.json", "", 5]) {
    assert.ok(ask(preview).some((p) => p.includes('"preview"')), JSON.stringify(preview));
  }
  assert.ok(ask("draft-1.json", "multi").some((p) => p.includes('"preview"')), "choice cards only");
});

test("validate: a theme patch takes a reset (an ISO time) and a draft (null or a bare .json name)", () => {
  assert.deepEqual(validate({ items: [], theme: { reset: "2026-12-06T10:00:00.000Z" } }), []);
  assert.deepEqual(validate({ items: [], theme: { draft: "draft-1.json" } }), []);
  assert.deepEqual(validate({ items: [], theme: { draft: null } }), []);
  assert.deepEqual(validate({ items: [], theme: { reset: "2026-12-06T10:00:00.000Z", draft: "draft-my.theme_2.json" } }), []);
  for (const draft of ["draft.json", "state.json", "my-theme.json", "draft-../x.json", "../x.json", "a/b.json", "a\b.json", ".hidden.json", "draft.txt", "x..json", "", 5, true]) {
    assert.ok(validate({ items: [], theme: { draft } }).some((p) => p.startsWith("theme.draft")), JSON.stringify(draft));
  }
  const refused = (theme) => assert.ok(validate({ items: [], theme }).some((p) => p.startsWith("theme")), JSON.stringify(theme));
  refused({ x: 1 });
  refused({ reset: "2026-12-06T10:00:00.000Z", x: 1 });
  refused({ reset: "yesterday" });
  refused({ reset: 5 });
  refused({});
  refused("default");
});

test("theme default saves the Default look beside the other looks and stamps theme.reset into the session", () => {
  const looksFile = path.join(HOME, "looks.json");
  const saved = fs.existsSync(looksFile) ? fs.readFileSync(looksFile, "utf8") : null;
  const sid = "theme-cmd-test";
  const dir = path.join(HOME, "sessions", sid);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ sid, project: ROOT, workflow: "dashboard", items: [] }));
    fs.writeFileSync(looksFile, JSON.stringify({ at: "2026-01-01T00:00:00.000Z", looks: { themeId: "yours/other", welcomeSeen: true } }));
    const done = cli(["theme", "default", "--session", sid]);
    assert.equal(done.json.ok, true);
    assert.equal(done.json.sessions, 1);
    const looks = JSON.parse(fs.readFileSync(looksFile, "utf8")).looks;
    assert.equal(looks.themeId, "builtin/default");
    assert.equal(looks.welcomeSeen, true, "the other saved looks stay");
    const state = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
    assert.deepEqual(Object.keys(state.theme), ["reset"]);
    assert.ok(Number.isFinite(Date.parse(state.theme.reset)));
    assert.equal(cli(["theme", "other"], { expectFail: true }).status, 2);
    assert.equal(cli(["theme"], { expectFail: true }).status, 2);
    // The way back reaches a session with something else pending: an
    // unanswered note fails the whole-state check, never this write.
    const note = { id: "q1", kind: "text", title: "Name", body: "?", status: "open", thread: [{ who: "user", text: "Wait, why?" }] };
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ sid, project: ROOT, workflow: "plan", items: [note] }));
    const pending = cli(["theme", "default", "--session", sid]);
    assert.equal(pending.status, 0, pending.stderr);
    assert.equal(pending.json.sessions, 1);
    const after = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
    assert.ok(Number.isFinite(Date.parse(after.theme.reset)), "the reset is written beside the open note");
    const last = after.items[0].thread.at(-1);
    assert.equal(last.who, "user", "the note is still the last word");
    assert.equal(last.text, "Wait, why?");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    if (saved === null) fs.rmSync(looksFile, { force: true });
    else fs.writeFileSync(looksFile, saved);
  }
});

test("themes: Built-in keeps the server's order and Yours goes A to Z", () => {
  const list = [
    { id: "builtin/default", group: "builtin", name: "Default" },
    { id: "builtin/pixel-garden", group: "builtin", name: "Pixel Garden" },
    { id: "yours/zebra.json", group: "yours", name: "zebra" },
    { id: "builtin/campfire", group: "builtin", name: "Campfire" },
    { id: "yours/apple.json", group: "yours", name: "Apple" },
    { id: "yours/moss.json", group: "yours", name: "Moss" },
  ];
  const { builtin, yours } = groupThemes(list);
  assert.deepEqual(builtin.map((t) => t.name), ["Default", "Pixel Garden", "Campfire"]);
  assert.deepEqual(yours.map((t) => t.name), ["Apple", "Moss", "zebra"]);
  assert.deepEqual(groupThemes(null), { builtin: [], yours: [] });
});

test("themes: a card draws the current mode's half, or the only one, and a broken theme draws none", () => {
  const colors = (bg) => ({ bg, panel: "#ffffff", ink: "#111111", rule: "#dddddd", accent: "#3366cc" });
  const both = { id: "yours/a.json", card: { light: colors("#f0f0f0"), dark: colors("#101010"), corners: "round", headingFont: "Fraunces", headingFace: { file: "fonts/fraunces.woff2", weight: "100 900" } } };
  assert.equal(cardModel(both, "dark").bg, "#101010");
  assert.equal(cardModel(both, "light").radius, "18px");
  assert.equal(cardModel(both, "light").headingFont, '"Fraunces", serif');
  assert.deepEqual(cardModel(both, "light").headingFace, { family: "Fraunces", file: "fonts/fraunces.woff2", weight: "100 900" });
  const darkOnly = { id: "yours/b.json", card: { dark: colors("#000000"), corners: "soft", headingFont: "Georgia, serif", headingFace: null } };
  assert.equal(cardModel(darkOnly, "light").half, "dark");
  assert.equal(cardModel(darkOnly, "light").headingFont, "Georgia, serif");
  assert.equal(cardModel({ id: "yours/c.json", broken: "Body text is unreadable", card: null }, "light"), null);
});

test("themes: the way back's key is Ctrl+Shift+D, Cmd+Shift+D on a Mac, never with Alt", () => {
  const key = (extra) => ({ key: "D", shiftKey: true, ctrlKey: false, metaKey: false, altKey: false, ...extra });
  assert.equal(isDefaultThemeKey(key({ ctrlKey: true }), false), true);
  assert.equal(isDefaultThemeKey(key({ metaKey: true }), true), true);
  assert.equal(isDefaultThemeKey(key({ ctrlKey: true, altKey: true }), false), false);
  assert.equal(isDefaultThemeKey(key({ ctrlKey: true, shiftKey: false, key: "d" }), false), false);
  assert.equal(isDefaultThemeKey(key({ metaKey: true }), false), false, "Cmd is not the chord off a Mac");
  assert.equal(isDefaultThemeKey(key({ ctrlKey: true, key: "e" }), false), false);
});

test("validate: a lessons row takes the check's verdicts and a tag, and the card how it was checked", () => {
  const check = { fails: [{ test: "Search", reason: "It matches 3 files." }], doubts: [{ test: "Why", reason: "No reason given." }], passed: 2, suggestion: "A shorter wording." };
  const row = (extra = {}) => ({ id: "w1", type: "lesson", text: "A lesson.", choices: ["Keep", "Reword", "Drop"], ...extra });
  const item = (extra) => ({ id: "lessons", kind: "lessons", title: "Lessons to keep", status: "open", rows: [row()], ...extra });
  const one = (extra) => validate({ items: [item(extra)] });
  const refused = (extra, field) => {
    const problems = one(extra);
    assert.ok(problems.some((p) => p.includes(field)), `${field}: ${problems.join(" | ")}`);
  };
  assert.deepEqual(one({ rows: [row({ check, tag: "Checked in an earlier run" })], checked: { how: "helper", count: 6, seconds: 40 } }), [], "a good check, tag and how");
  assert.deepEqual(one({ rows: [row({ check: { fails: [], doubts: [], passed: 4 }, tag: "Not checked yet" })], checked: { how: "same-agent", count: 1, seconds: 0 } }), []);
  assert.deepEqual(one({ checked: { failed: "The checker answered with nothing usable." } }), [], "a check that could not run");
  refused({ rows: [row({ check: { ...check, extra: 1 } })] }, 'row "w1" check "extra"');
  refused({ rows: [row({ check: { ...check, passed: 5 } })] }, 'row "w1" check passed');
  refused({ rows: [row({ check: { ...check, fails: [{ test: "Search", reason: 7 }] } })] }, 'row "w1" check fails[0]');
  refused({ rows: [row({ check: { ...check, doubts: Array.from({ length: 5 }, () => ({ test: "a", reason: "b" })) } })] }, 'row "w1" check doubts');
  refused({ rows: [row({ check: { ...check, suggestion: "x".repeat(201) } })] }, 'row "w1" check suggestion');
  refused({ rows: [row({ tag: "Old" })] }, 'row "w1" tag');
  refused({ checked: { how: "robot", count: 1, seconds: 1 } }, "checked");
  refused({ checked: { how: "helper", count: -1, seconds: 1 } }, "checked");
  refused({ checked: { failed: "x".repeat(201) } }, "checked");
});

test("learning busy: a Review or Tidy up the agent is still working on outlasts LEARNING_BUSY_MS, a switch never does", () => {
  const saved = { S: page.S, learningBusy: page.learningBusy, pendingResult: page.pendingResult };
  try {
    page.pendingResult = null;
    const at = (what, agoMs, status) => {
      page.S = { agent: { status }, items: [] };
      page.learningBusy = { what, from: "on", at: Date.now() - agoMs, seen: true };
      return learningBusyNow("on");
    };
    page.S = { agent: { status: "working" }, items: [] };
    assert.equal(learningBusyLimit({ what: "review" }), LEARNING_CHECK_MS);
    assert.equal(learningBusyLimit({ what: "tidy" }), LEARNING_CHECK_MS);
    assert.equal(learningBusyLimit({ what: "switch-on" }), LEARNING_BUSY_MS, "a switch keeps the short limit");
    assert.ok(at("review", LEARNING_BUSY_MS + 10000, "working"), "a Review still being checked stays busy past 30 seconds");
    assert.ok(at("tidy", LEARNING_BUSY_MS + 10000, "working"), "so does a Tidy up");
    assert.equal(at("review", LEARNING_CHECK_MS + 1000, "working"), null, "but not past the check limit");
    assert.equal(at("review", LEARNING_BUSY_MS + 10000, "waiting"), null, "an agent back to waiting ends it at the short limit");
    page.pendingResult = { id: "x" };
    assert.equal(learningBusyLimit({ what: "review" }), LEARNING_CHECK_MS, "a send not yet picked up counts as working");
  } finally {
    Object.assign(page, saved);
  }
});

test("validate: a lesson's own words never get the lessons card refused, but the card's own text still can", () => {
  const marker = "TASK_" + "COMPLETE";
  const words = ["Requirements 12 and 13 are checked by check-versions.mjs.", "Risk 3 is the slow blame on Windows.", `Never print ${marker} in a spec file.`, "The grill step reads the map first."];
  const rows = words.map((text, i) => ({ id: `w${i}`, type: "lesson", text, why: text, origin: "You said this.", choices: ["Keep", "Reword", "Drop"] }));
  rows.push({ id: "log1", type: "log-line", text: words[0], lessons: [words[1]], choices: ["Move", "Reword and move", "Leave"] });
  rows.push({ id: "fix1", type: "agents-fix", text: words[2], before: words[1], after: words[2], file: "AGENTS.md", choices: ["Apply", "Reword", "Drop"] });
  const item = (extra) => ({ id: "lessons", kind: "lessons", title: "Lessons to keep", status: "open", rows, ...extra });
  assert.deepEqual(validate({ items: [item()] }), [], "rows are the project's words");
  const firstAsk = { lesson: { id: "w1", text: words[1], why: words[0] }, sentences: ["a", "b", "c"], yes: "Switch Learning on", no: "Not for this project", later: "Later." };
  assert.deepEqual(validate({ items: [item({ rows: undefined, firstAsk })] }), [], "so is the first ask's lesson");
  // What the agent wrote around them is still held to the rules.
  assert.ok(validate({ items: [item({ body: words[1] })] }).some((p) => p.includes("Risk 3")), "the body");
  assert.ok(validate({ items: [item({ rows: undefined, firstAsk: { ...firstAsk, sentences: ["a", "b", words[0]] } })] }).some((p) => p.includes("Requirements 12")), "a first-ask sentence");
  // Any other kind of card with the same words is refused as before.
  assert.ok(validate({ items: [{ id: "q1", kind: "notice", title: "A note", body: words[1], status: "open" }] }).length > 0);
});

test("validate: the dashboard refuses question cards but draws the lessons card", () => {
  const rows = [{ id: "w1", type: "lesson", text: "x", choices: ["Keep", "Reword", "Drop"] }];
  assert.deepEqual(validate({ workflow: "dashboard", items: [{ id: "lessons", kind: "lessons", title: "Lessons to keep", status: "open", rows }] }), []);
  assert.ok(validate({ workflow: "dashboard", items: [{ id: "q1", kind: "text", title: "Name", status: "open" }] }).some((p) => p.includes("the dashboard draws no question cards")));
});

test("validate: a multi's pick-list fields are checked only when present, each refusal naming the field", () => {
  const opt = (k, extra = {}) => ({ k, text: `pkg ${k}`, ...extra });
  const multi = (options, extra = {}) => validate({ items: [{ id: "picks", kind: "multi", title: "Updates to apply", status: "open", options, ...extra }] });
  const refused = (problems, ...parts) => {
    assert.ok(
      problems.some((p) => p.startsWith('item "picks"') && parts.every((part) => p.includes(part))),
      `${parts.join(" + ")}: ${problems.join(" | ")}`
    );
  };

  // Accepted: none of the fields (Dead Code's shape), then every field at its edge.
  assert.deepEqual(multi([opt("A"), opt("B")], { presets: [{ label: "Both", ks: ["A", "B"] }] }), []);
  assert.deepEqual(
    multi(
      [
        opt("A", { group: "Safe", batch: "npm-root", more: "x".repeat(4096) }),
        opt("B", { group: "S".repeat(40), batch: "npm-root", locked: false }),
        opt("C", { locked: true, more: "Needs Node 22." }),
      ],
      { counter: { rounds: "check rounds" }, presets: [{ label: "All safe", ks: ["A", "B"] }] }
    ),
    []
  );

  // Refused: each field out of shape.
  refused(multi([opt("A", { group: "" })]), "options:", 'option "A"', '"group"', "1 to 40");
  refused(multi([opt("A", { group: "G".repeat(41) })]), 'option "A"', '"group"');
  refused(multi([opt("A", { group: 3 })]), 'option "A"', '"group"');
  refused(multi([opt("A", { more: "x".repeat(4097) })]), 'option "A"', '"more"', "4 KB");
  refused(multi([opt("A", { more: "é".repeat(2049) })]), 'option "A"', '"more"'); // 4098 bytes, 2049 characters
  refused(multi([opt("A", { more: ["x"] })]), 'option "A"', '"more"');
  refused(multi([opt("A", { batch: 7 })]), 'option "A"', '"batch"');
  refused(multi([opt("A", { batch: "" })]), 'option "A"', '"batch"');
  refused(multi([opt("A", { locked: "yes" })]), 'option "A"', '"locked"');
  refused(multi([opt("A")], { counter: { rounds: 2 } }), "counter:", '"rounds"');
  refused(multi([opt("A")], { counter: "check rounds" }), "counter:", '"rounds"');
  refused(multi([opt("A")], { counter: {} }), "counter:");
  refused(
    multi([opt("A"), opt("B", { locked: true })], { presets: [{ label: "Everything", ks: ["A", "B"] }] }),
    "presets:",
    'preset "Everything"',
    '"B"',
    "locked"
  );
  const notMulti = validate({ items: [{ id: "picks", kind: "choice", title: "Updates to apply", status: "open", options: [opt("A")], counter: { rounds: "check rounds" } }] });
  refused(notMulti, "counter:", "only a multi");
  // Every refusal carries the field done right, as the other rules do.
  for (const p of multi([opt("A", { group: "" })])) assert.match(p, /\{/);

  // Starting ticks and row pills: accepted in shape, refused out of it.
  assert.deepEqual(multi([opt("A", { ticked: true, tag: "Keep" }), opt("B", { ticked: false, tag: "Free up" }), opt("C", { tag: "T".repeat(16) })]), []);
  assert.deepEqual(multi([opt("A", { ticked: true }), opt("B", { locked: true, ticked: false })]), []);
  refused(multi([opt("A", { ticked: "yes" })]), "options:", 'option "A"', '"ticked"', "true or false");
  refused(multi([opt("A", { ticked: true, locked: true })]), 'option "A"', "locked and ticked", 'Drop "ticked"');
  refused(multi([opt("A", { tag: "" })]), 'option "A"', '"tag"', "1 to 16");
  refused(multi([opt("A", { tag: "   " })]), 'option "A"', '"tag"');
  refused(multi([opt("A", { tag: "T".repeat(17) })]), 'option "A"', '"tag"');
  refused(multi([opt("A", { tag: 5 })]), 'option "A"', '"tag"');
  for (const p of multi([opt("A", { ticked: "yes" })])) assert.match(p, /\{/);
  const onChoice = (extra) => validate({ items: [{ id: "picks", kind: "choice", title: "Pick one", status: "open", options: [opt("A", extra), opt("B")] }] });
  refused(onChoice({ ticked: true }), 'option "A"', '"ticked"', "only goes on a multi");
  refused(onChoice({ tag: "Keep" }), 'option "A"', '"tag"', "only goes on a multi");
  assert.deepEqual(onChoice({}), []);
});

test("lessons answers: a line per decision, what was left waiting, and the decisions file's JSON", () => {
  const item = {
    id: "lessons",
    kind: "lessons",
    title: "Lessons to keep",
    rows: [
      { id: "a", type: "lesson", text: "Old words", why: "Because", area: "General", choices: ["Keep", "Reword", "Drop"] },
      { id: "b", type: "agents-fix", text: "new", file: ".agents-docs/x.md", before: "old", after: "new", choices: ["Apply", "Reword", "Drop"] },
      { id: "c", type: "doubt", text: "Saved", choices: ["Keep", "Reword", "Retire"] },
      { id: "d", type: "log-line", text: "A log line", choices: ["Move", "Reword and move", "Leave in the log"] },
    ],
  };
  const decisions = [
    lessonDecision(item.rows[0], "Reword", { text: " New words ", why: "Because", area: "Web console" }),
    lessonDecision(item.rows[1], "Apply"),
    lessonDecision(item.rows[2], "Retire"),
  ];
  assert.deepEqual(decisions, [
    { id: "a", choice: "Reword", text: "New words", why: "Because", area: "Web console" },
    { id: "b", choice: "Apply" },
    { id: "c", choice: "Retire" },
  ]);
  const v = { decisions };
  assert.deepEqual(lessonLines(item, v), ["Reword: New words", "Apply: .agents-docs/x.md", "Retire: Saved", "1 left waiting"]);
  assert.deepEqual(answerLines(item, v), lessonLines(item, v));
  const reply = lessonsReply(item, v).split("\n");
  assert.equal(reply[0], "3 decided, 1 left waiting");
  assert.equal(reply[1], "Reword: New words");
  assert.deepEqual(JSON.parse(reply.find((l) => l.startsWith("Decisions: ")).slice("Decisions: ".length)), decisions);
  assert.deepEqual(lessonLines(item, { decisions: [] }), ["4 left waiting"], "nothing chosen leaves everything waiting");
  assert.deepEqual(lessonLines(item, { firstAsk: "yes" }), ["Switch Learning on"]);
  assert.deepEqual(lessonLines(item, { firstAsk: "no" }), ["Not for this project"]);

  // A refused row kept after its words changed goes as a Reword; unchanged, Keep stays Keep.
  const bad = { id: "r", type: "lesson", text: "key AKIA...", refused: { pattern: "aws-access-key", part: "AKIA" }, choices: ["Reword", "Drop"] };
  assert.deepEqual(lessonDecision(bad, "Keep", { text: "Keys live in the vault." }), { id: "r", choice: "Reword", text: "Keys live in the vault." });
  assert.deepEqual(lessonDecision(bad, "Keep", { text: bad.text }), { id: "r", choice: "Keep" });
  // An emptied Why goes as "", so decide does not keep the old one.
  assert.deepEqual(lessonDecision(item.rows[0], "Reword", { text: "Old words", why: "" }), { id: "a", choice: "Reword", text: "Old words", why: "" });
  // A log line's Reword and move goes as the lessons decide takes, one per lesson it becomes.
  const log = { id: "log:1", type: "log-line", text: "A log line", lessons: ["First.", "Second."], choices: ["Move", "Reword and move", "Leave in the log"] };
  assert.deepEqual(lessonEditStart(log).lessons, ["First.", "Second."], "the edit starts from the lessons, not the line");
  assert.deepEqual(lessonDecision(log, "Reword and move", { lessons: ["First, reworded.", "Second."], why: "Seen twice." }), {
    id: "log:1",
    choice: "Reword and move",
    lessons: [
      { text: "First, reworded.", why: "Seen twice." },
      { text: "Second.", why: "Seen twice." },
    ],
  });
  assert.equal(lessonMissing(log, lessonDecision(log, "Reword and move", { lessons: ["", "Second."] })), "The lesson");
  assert.equal(lessonReworded(log, lessonEditStart(log)), false, "the seed is never a reword");
  const fix = { id: "f", type: "agents-fix", text: "new", refused: { pattern: "x", part: "x" }, choices: ["Reword", "Drop"] };
  assert.equal(lessonReworded(fix, lessonEditStart(fix)), false, "a fix with no after: the seed matches its words");
  // A reword left empty names the missing field.
  assert.equal(lessonMissing(item.rows[0], lessonDecision(item.rows[0], "Reword", { text: "  " })), "The lesson");
  assert.equal(lessonMissing(item.rows[0], lessonDecision(item.rows[0], "Keep")), "");
});

test("the loop stop card's lessons line shows only while lessons wait and Learning is on or not set up", () => {
  assert.equal(loopLessonsLine({ state: "on", waiting: 2 }), "2 lessons are waiting for your review. Open the dashboard to review them.");
  assert.equal(loopLessonsLine({ state: "not-set-up", waiting: 1 }), "1 lesson is waiting for your review. Open the dashboard to review them.");
  for (const l of [null, {}, { state: "on", waiting: 0 }, { state: "off", waiting: 3 }, { state: "paused", waiting: 3 }]) assert.equal(loopLessonsLine(l), "");
});

test("attachmentName: slug of the original name, 8 characters of the upload id, the upload's own extension", () => {
  const up = (uuid, ext) => path.join(HOME, "sessions", "x", "uploads", `${uuid}${ext}`);
  const a = up("3f2b9c1e-8a4d-4f6e-9b7a-2c5d1e0f4a6b", ".jpg");
  assert.equal(attachmentName({ upload: a, name: "Header Shot.png" }), "header-shot-3f2b9c1e.jpg");
  assert.equal(attachmentName({ upload: up("7c1d0a4e-5b2f", ".PDF"), name: "" }), "attachment-7c1d0a4e.pdf");
  assert.equal(attachmentName({ upload: up("7c1d0a4e-5b2f", ".pdf"), name: "!!!.pdf" }), "attachment-7c1d0a4e.pdf");
  const long = attachmentName({ upload: a, name: `${"abcdefghi ".repeat(6)}.txt` });
  const slug = long.slice(0, -"-3f2b9c1e.jpg".length);
  assert.ok(slug.length <= 40, "cut to 40");
  assert.ok(!slug.endsWith("-"), "no trailing dash after the cut");
  assert.equal(slug, "abcdefghi-abcdefghi-abcdefghi-abcdefghi");
  const b = up("9a8b7c6d-0000-4000-8000-000000000000", ".jpg");
  assert.notEqual(attachmentName({ upload: a, name: "shot.png" }), attachmentName({ upload: b, name: "shot.png" }));
  assert.equal(attachmentName({ upload: a, name: "shot.png" }), attachmentName({ upload: a, name: "shot.png" }));
});

test("keep copies a cited upload into specs/<idea>/attachments/, reuses it, links from --from, and refuses what it should", () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-keep-project-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-keep-outside-"));
  const keepSid = "20260927-120000-abcdef";
  const session = path.join(HOME, "sessions", keepSid);
  const uploads = path.join(session, "uploads");
  fs.mkdirSync(uploads, { recursive: true });
  fs.writeFileSync(path.join(session, "state.json"), JSON.stringify({ sid: keepSid, project }));
  const jpg = path.join(uploads, "3f2b9c1e-8a4d-4f6e-9b7a-2c5d1e0f4a6b.jpg");
  const pdf = path.join(uploads, "7c1d0a4e-5b2f-4e8a-9d3c-1f6e2b8a0c5d.pdf");
  fs.writeFileSync(jpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
  fs.writeFileSync(pdf, "%PDF-1.4 test");
  const keep = (extra) => cli(["keep", "--session", keepSid, ...extra], { expectFail: true });
  const attachments = path.join(project, "specs", "idea", "attachments");
  const walk = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      return entry.isDirectory() ? [full, ...walk(full)] : [full];
    });
  const listing = () => [project, outside].flatMap(walk).sort();

  try {
    const first = keep(["--upload", jpg, "--name", "Header Shot.png", "--spec", "specs/idea"]);
    assert.equal(first.status, 0, first.stderr);
    const target = path.join(attachments, "header-shot-3f2b9c1e.jpg");
    assert.deepEqual(first.json, {
      ok: true,
      path: "specs/idea/attachments/header-shot-3f2b9c1e.jpg",
      link: "attachments/header-shot-3f2b9c1e.jpg",
      image: true,
      reused: false,
    });
    assert.deepEqual(fs.readFileSync(target), fs.readFileSync(jpg));

    const again = keep(["--upload", jpg, "--name", "Header Shot.png", "--spec", "specs/idea"]);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(again.json.reused, true);
    assert.deepEqual(fs.readdirSync(attachments), ["header-shot-3f2b9c1e.jpg"]);

    const from = "specs/idea/pathfinder/questions/04-x.md";
    const nested = keep(["--upload", jpg, "--name", "Header Shot.png", "--spec", "specs/idea", "--from", from]);
    assert.equal(nested.json.link, "../../attachments/header-shot-3f2b9c1e.jpg");
    assert.equal(path.resolve(path.dirname(path.join(project, from)), nested.json.link), target);

    const doc = keep(["--upload", pdf, "--name", "api-spec.pdf", "--spec", "specs/idea"]);
    assert.equal(doc.status, 0, doc.stderr);
    assert.equal(doc.json.image, false);
    assert.equal(path.extname(doc.json.path), ".pdf");
    assert.ok(fs.existsSync(path.join(attachments, "api-spec-7c1d0a4e.pdf")));

    const events = fs.readFileSync(path.join(session, "events.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(events.some((e) => e.type === "keep" && e.id === "3f2b9c1e-8a4d-4f6e-9b7a-2c5d1e0f4a6b" && e.path === first.json.path));

    const stray = path.join(outside, "stray.jpg");
    fs.writeFileSync(stray, "not an upload");
    const before = listing();
    const refusals = [
      [["--upload", stray, "--name", "s.jpg", "--spec", "specs/idea"], "upload is not in this session's uploads folder"],
      [["--upload", jpg, "--name", "s.jpg", "--spec", "../x"], "spec folder is outside the project"],
      [["--upload", jpg, "--name", "s.jpg", "--spec", path.join(outside, "specs", "idea")], "spec folder is outside the project"],
      [["--upload", path.join(uploads, "00000000-0000-4000-8000-000000000000.jpg"), "--name", "s.jpg", "--spec", "specs/idea"], "no such upload"],
    ];
    for (const [extra, message] of refusals) {
      const res = keep(extra);
      assert.equal(res.status, 3, `${extra.join(" ")}: ${res.stderr}`);
      assert.equal(res.stderr.trim(), `console: ${message}`);
    }
    assert.deepEqual(listing(), before, "no file written on a refusal");

    fs.mkdirSync(path.join(outside, "linked"));
    fs.symlinkSync(path.join(outside, "linked"), path.join(project, "specs", "linked"), "junction");
    const linked = keep(["--upload", jpg, "--name", "s.jpg", "--spec", "specs/linked/idea"]);
    assert.equal(linked.status, 3, linked.stderr);
    assert.equal(linked.stderr.trim(), "console: spec folder is outside the project");
    assert.deepEqual(fs.readdirSync(path.join(outside, "linked")), [], "nothing written through the link");

    assert.equal(keep(["--upload", jpg, "--spec", "specs/idea"]).status, 2);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(session, { recursive: true, force: true });
  }
});

/* ------------------------------------------ workspace, meter, mentions */

test("meter: levels, ring, fold and tooltip wording", () => {
  for (const p of [0, 4]) assert.equal(levelFor(p), "green", `${p} points`);
  for (const p of [5, 9]) assert.equal(levelFor(p), "yellow", `${p} points`);
  for (const p of [10, 15]) assert.equal(levelFor(p), "red", `${p} points`);
  assert.deepEqual([0, 6, 15, 20].map(ringFraction), [0, 0.4, 1, 1]);
  assert.equal(ringFraction(-3), 0);

  assert.equal(pointsFrom([{ kind: "launch", id: "L1", workflow: "plan" }]), 2);
  assert.equal(pointsFrom([{ kind: "launch", id: "L1", workflow: "pathfinder" }]), 0);
  assert.equal(pointsFrom([{ kind: "launch", id: "L1", workflow: "dashboard" }]), 0);
  assert.equal(pointsFrom([{ kind: "run", id: "L1:p1", event: "implement-review-phase" }]), 3);
  assert.equal(pointsFrom([{ kind: "run", id: "L1:review", event: "review" }]), 2, "a review run on the page after a build");
  assert.equal(
    pointsFrom([
      { kind: "run", id: "L1:p1", event: "implement-phase" },
      { kind: "run", id: "L1:p1", event: "implement-phase" },
    ]),
    2,
    "a duplicated id counts once"
  );
  assert.equal(pointsFrom([{ kind: "folder-issue", id: "L1:api", name: "api", reason: "denied" }]), 0);

  assert.equal(tooltipFor(1), "This conversation is fresh (1 point).");
  assert.match(tooltipFor(5), /getting long \(5 points\)/);
  assert.match(tooltipFor(10), /done a lot \(10 points\)/);
  assert.deepEqual(meterView([{ kind: "launch", id: "L1", workflow: "document" }]), {
    points: 2,
    level: "green",
    fraction: 2 / 15,
    words: "Conversation: fresh",
    tooltip: "This conversation is fresh (2 points).",
    items: [{ label: "Document started", points: 2 }],
  });
});

test("meter: the breakdown lists each scoring entry once and sums to the total", () => {
  const entries = [
    { kind: "launch", id: "L1", workflow: "dashboard" },
    { kind: "launch", id: "L2", workflow: "quick-task" },
    { kind: "run", id: "L2:phase-2", event: "implement-phase" },
    { kind: "run", id: "L2:phase-2", event: "implement-phase" },
    { kind: "run", id: "L2:handoff", event: "handoff" },
    { kind: "folder-issue", id: "L2:api", name: "api", reason: "denied" },
  ];
  assert.deepEqual(breakdownFrom(entries), [
    { label: "Quick task started", points: 1 },
    { label: "Implement phase built: phase-2", points: 2 },
  ]);
  assert.equal(pointsFrom(entries), breakdownFrom(entries).reduce((n, r) => n + r.points, 0));
  assert.deepEqual(breakdownFrom(null), []);
});

test("meter: a built phase scores by the tasks it completed", () => {
  // One point per 3 tasks, rounded up; Implement + Review adds 1 for the review.
  assert.deepEqual([1, 3, 4, 6, 9, 12, 18].map((n) => runPoints("implement-phase", n)), [1, 1, 2, 2, 3, 4, 6]);
  assert.deepEqual([1, 6, 12].map((n) => runPoints("implement-review-phase", n)), [2, 3, 5]);
  // No count, or a bad one, falls back to the flat weight.
  for (const bad of [undefined, 0, -2, 2.5, "9", 1000]) {
    assert.equal(runPoints("implement-phase", bad), WEIGHTS["implement-phase"], `tasks ${bad}`);
  }
  assert.equal(runPoints("review", 30), WEIGHTS.review, "tasks only scales a built phase");

  const entries = [
    { kind: "run", id: "L1:phase-1", event: "implement-phase", tasks: 3 },
    { kind: "run", id: "L2:phase-2", event: "implement-phase", tasks: 14 },
    { kind: "run", id: "L3:phase-3", event: "implement-review-phase", tasks: 1 },
  ];
  assert.deepEqual(breakdownFrom(entries), [
    { label: "Implement phase built: phase-1 (3 tasks)", points: 1 },
    { label: "Implement phase built: phase-2 (14 tasks)", points: 5 },
    { label: "Implement + Review phase built: phase-3 (1 task)", points: 2 },
  ]);
  assert.equal(levelFor(pointsFrom(entries)), "yellow", "one big phase can yellow a session alone");
});

test("meter: a build scores its tasks as it goes, and the approved phase takes the row over", () => {
  const run = (event, id, extra = {}) => ({ kind: "run", id: `L1:${id}`, event, workflow: "implement-review", ...extra });
  const ledger = [{ kind: "launch", id: "L1", workflow: "implement-review" }];
  const tick = (cleared) => {
    const e = progressEntry(ledger, "L1", "implement-review", cleared);
    if (e) ledger.push(e);
    return e;
  };
  assert.equal(tick(0), null, "the first build needs no reset");
  for (let n = 1; n <= 17; n++) tick(n);
  assert.equal(tick(17), null, "the same count posted again adds nothing");
  assert.equal(tick(9), null, "a lower count adds nothing");
  assert.deepEqual(breakdownFrom(ledger), [{ label: "Implement + Review: 17 tasks built so far", points: 6 }]);

  ledger.push(run("review", "review"));
  ledger.push(run("review", "review-again"));
  assert.equal(pointsFrom(ledger), 7, "the built-in review scores its 1 once, not a Review's 2");
  ledger.push(run("implement-review-phase", "phase-6", { tasks: 17 }));
  assert.deepEqual(breakdownFrom(ledger), [
    { label: "Implement + Review phase built: phase-6 (17 tasks)", points: 6 },
    { label: "Implement + Review: code review run", points: 1 },
  ], "the phase took its build's row over and left the review's point out");
  assert.equal(pointsFrom(ledger), 7);

  assert.equal(tick(17), null, "the finished phase's count posted again opens nothing");
  assert.equal(tick(2), null, "nor does a count before the next phase resets to 0");
  assert.equal(tick(0).tasks, 0);
  tick(2);
  assert.equal(pointsFrom(ledger), 8, "the next phase in the same run counts afresh");

  assert.equal(progressEntry([], "L1", "plan", 3), null, "only builds count progress");
  assert.equal(progressEntry([], "L1", "implement", 2.5), null);
  assert.equal(progressEntry([], "L1", "implement", 1000), null);
  // A phase that ends below its progress (blocked tasks) never takes points back.
  assert.equal(pointsFrom([
    { kind: "progress", id: "L1:b0:9", build: "L1:b0", workflow: "implement", tasks: 9 },
    { kind: "run", id: "L1:phase-1", event: "implement-phase", workflow: "implement", tasks: 5 },
  ]), 3);
  // Implement's own review verdict is an extra review and still scores 2.
  assert.equal(pointsFrom([{ kind: "run", id: "L1:review", event: "review", workflow: "implement" }]), 2);
});

test("meter: a build post's headline.cleared reaches the ledger as progress", () => {
  const res = cli(["open", "--workflow", "implement", "--title", "Meter: Phase 1", "--no-open"]);
  const s = { sid: res.json.sid, session: res.json.session };
  try {
    const points = () => meterView(readLedger(s.session)).points;
    assert.equal(postPatch(s, { headline: { stage: "Phase 1", cleared: 0, total: 7 } }).status, 0);
    assert.equal(postPatch(s, { headline: { cleared: 4 } }).status, 0);
    assert.equal(points(), 2, "4 tasks built so far");
    assert.equal(postPatch(s, { headline: { cleared: 4 } }).status, 0);
    assert.equal(readLedger(s.session).filter((e) => e.kind === "progress").length, 1, "a repeat writes nothing");
    assert.equal(postPatch(s, { headline: { cleared: 7 }, run: { event: "implement-phase", id: "phase-1", tasks: 7 } }).status, 0);
    assert.equal(points(), 3, "the phase's run took over: 7 tasks score 3, not 3 + 3");
  } finally {
    cli(["stop", "--session", s.sid, "--force"]);
  }
});

test("meter: answers score per skill run, one point per two, rounded down", () => {
  assert.equal(ANSWERS_PER_POINT, 2);
  const answer = (launch, i, workflow) => ({ kind: "answer", id: `${launch}:answer:t:${i}`, workflow });
  const entries = [
    { kind: "launch", id: "L1", workflow: "pathfinder" },
    ...["q1", "q2", "q3", "q4", "q5"].map((i) => answer("L1", i, "pathfinder")),
    { kind: "run", id: "L1:map", event: "pathfinder-chart" },
    { kind: "run", id: "L1:q1", event: "pathfinder-question" },
    { kind: "run", id: "L1:q6", event: "pathfinder-research" },
    { kind: "run", id: "L1:q6", event: "pathfinder-research" },
    { kind: "launch", id: "L2", workflow: "quick-task" },
    answer("L2", "c1", "quick-task"),
    answer("L2", "c1", "quick-task"),
    { kind: "launch", id: "L3", workflow: "plan" },
    answer("L3", "p1", "plan"),
  ];
  assert.deepEqual(breakdownFrom(entries), [
    { label: "5 answers in Pathfinder", points: 2 },
    { label: "Pathfinder map written: map", points: 2 },
    { label: "Pathfinder research done: q6", points: 1 },
    { label: "Quick task started", points: 1 },
    { label: "Plan started", points: 2 },
  ], "a duplicate id counts once, a lone answer scores nothing, a settled question scores nothing");
  const more = [...entries, answer("L3", "p2", "plan"), answer("L3", "p1-again", "plan")];
  assert.deepEqual(breakdownFrom(more).at(-1), { label: "3 answers in Plan", points: 1 });
  assert.equal(pointsFrom(more), 9);
});

test("workspace: default names, name rules and the free-name suggestion", () => {
  assert.equal(defaultName("C:\\git\\My Repo_v2"), "my-repo-v2");
  assert.equal(defaultName("/home/sam/api/"), "api");
  assert.equal(defaultName("!!!"), "folder");
  assert.equal(defaultName("x".repeat(60)).length, NAME_MAX);

  assert.equal(nameProblem("api-2"), null);
  for (const bad of ["Bad", "a--b", "", "a".repeat(41)]) assert.equal(nameProblem(bad), "bad-name", JSON.stringify(bad));

  assert.equal(freeName("api", new Set(["web"])), "api");
  assert.equal(freeName("api", new Set(["api", "api-2"])), "api-3");
  const long = "a".repeat(NAME_MAX);
  const suggested = freeName(long, new Set([long]));
  assert.equal(suggested.length, NAME_MAX);
  assert.ok(suggested.endsWith("-2"));
});

test("workspace: footer label tiers and change lines", () => {
  const one = { folders: [{ name: "plan2code" }], branch: "main" };
  assert.equal(FOOTER_TIERS, 4);
  assert.deepEqual(
    [0, 1, 2, 3].map((t) => footerLabel(one, t)),
    ["plan2code · main", "plan2code", "plan2code", "plan2code"]
  );
  const three = { folders: [{ name: "plan2code" }, { name: "api" }, { name: "web" }], branch: "main" };
  assert.deepEqual(
    [0, 1, 2, 3].map((t) => footerLabel(three, t)),
    ["plan2code + 2 folders · main", "plan2code + 2 folders", "plan2code +2", "plan2code"]
  );
  assert.equal(footerLabel({ folders: [{ name: "a" }, { name: "b" }], branch: "" }), "a + 1 folder");

  const p = "C:\\git\\api";
  assert.equal(changeLine({ kind: "added", name: "api", path: p }), `Workspace: added @api — ${p}`);
  assert.equal(
    changeLine({ kind: "added", name: "api", path: p, description: "the backend" }),
    `Workspace: added @api — ${p} (the backend)`
  );
  assert.equal(changeLine({ kind: "renamed", from: "api", name: "backend", path: p }), `Workspace: renamed @api to @backend — ${p}`);
  assert.equal(
    changeLine({ kind: "described", name: "api", path: p, description: "the backend" }),
    'Workspace: @api is now described as "the backend"'
  );
  assert.equal(changeLine({ kind: "described", name: "api", path: p, description: "" }), "Workspace: @api description cleared");
  assert.equal(changeLine({ kind: "removed", name: "api", path: p }), `Workspace: removed @api — ${p}`);
  assert.equal(changeLine({ kind: "missing", name: "api", path: p }), `Workspace: @api is missing — ${p} no longer exists`);
  assert.equal(changeLine({ kind: "found", name: "api", path: p }), `Workspace: @api is back — ${p}`);
});

test("mentions: find the @partial, rank names, splice a pick in", () => {
  assert.deepEqual(mentionAt("see @pay", 8), { start: 4, query: "pay" });
  assert.deepEqual(mentionAt("@", 1), { start: 0, query: "" });
  assert.deepEqual(mentionAt("(@we", 4), { start: 1, query: "we" });
  assert.equal(mentionAt("me@pay", 6), null);
  assert.equal(mentionAt("no mention", 10), null);

  const names = ["api", "web-api", "payments", "apex", "a1", "a2", "a3", "a4"];
  assert.deepEqual(matchNames(names, "api"), ["api", "web-api"]);
  const ranked = matchNames(names, "a");
  assert.equal(ranked.length, 6);
  assert.deepEqual(ranked.slice(0, 2), ["api", "apex"], "prefix matches first, in given order");

  const text = "look at @pa please";
  const out = applyMention(text, 11, mentionAt(text, 11), "payments");
  assert.equal(out.text, "look at @payments  please");
  assert.equal(out.caret, "look at @payments ".length);
});

/* ------------------------------------------------------ phase 3: the page */

test("skip: the last open card goes to Send, a middle one to the next unstaged, wrapping", () => {
  const open = ["q1", "q2", "q3", "q4"];
  // Skipping q2 with q3 still unanswered: on to q3.
  assert.equal(lastOpenCard(open, { q1: { k: "A" }, q2: { skipped: true } }, {}, "q2"), false);
  assert.equal(nextOpenAfter(open, { q1: { k: "A" }, q2: { skipped: true } }, {}, "q2"), "q3");
  // Skipping q4 with q1 still unanswered: wraps round to q1.
  assert.equal(nextOpenAfter(open, { q2: {}, q3: {}, q4: { skipped: true } }, {}, "q4"), "q1");
  // Everything else staged: q3 was the last, so Send.
  const rest = { q1: {}, q2: {}, q4: {}, q3: { skipped: true } };
  assert.equal(lastOpenCard(open, rest, {}, "q3"), true);
  assert.equal(nextOpenAfter(open, rest, {}, "q3"), null);
  // A sent card is waiting on the agent, not on the person.
  assert.equal(lastOpenCard(open, { q1: {}, q2: {} }, { q4: true }, "q3"), true);
  assert.equal(nextOpenAfter(open, { q1: {} }, { q2: true }, "q1"), "q3");
  // One card only.
  assert.equal(lastOpenCard(["q1"], {}, {}, "q1"), true);
  assert.equal(nextOpenAfter(["q1"], {}, {}, "q1"), null);
  // A current card no longer in the list starts from the top.
  assert.equal(nextOpenAfter(open, { q1: {} }, {}, "gone"), "q2");
});

test("arrivals: the page lands on the next waiting question in the rail's order", () => {
  // Grouped by topic, groups in the order their first item came.
  const items = [
    { id: "a1", topic: "a" },
    { id: "b1", topic: "b" },
    { id: "a2", topic: "a" },
    { id: "u1" },
  ];
  assert.deepEqual(railOrder(items), ["a1", "a2", "b1", "u1"]);
  assert.deepEqual([...groupByTopic(items).keys()], ["a", "b", "_"], "the rail's groups, in first-seen order");
  const order = ["q1", "q2", "q3", "q4"];
  // q1 was just sent; q2 waited since before; q4 just arrived: q2 first.
  assert.equal(landingAfter(order, ["q2", "q3", "q4"], "q1"), "q2");
  // Counted from the spot itself: a waiting card there is the answer.
  assert.equal(landingAfter(order, ["q2", "q4"], "q2"), "q2");
  // Wraps to an earlier one left unanswered.
  assert.equal(landingAfter(order, ["q1"], "q3"), "q1");
  // From nowhere in the list: the first waiting one.
  assert.equal(landingAfter(order, ["q3", "q4"], null), "q3");
  assert.equal(landingAfter(order, ["q3"], undefined), "q3");
  assert.equal(landingAfter(order, [], "q1"), null);

  // The whole rule, as adopt() asks it.
  const land = (o) => arrivalLanding({ order, staged: {}, ...o }).land;
  // The report: q1 sent and settled, q2 and q3 waiting, q4 new: q2.
  assert.equal(land({ mine: ["q2", "q3", "q4"], arrived: ["q4"], selected: "q1" }), "q2");
  // Still on an unanswered card: the new one is shown.
  assert.equal(land({ mine: ["q2", "q3", "q4"], arrived: ["q4"], selected: "q2" }), "q4");
  // The card they were on is re-asked, its old answer put back: they stay.
  assert.equal(land({ mine: ["q1", "q2", "q3", "q4"], staged: { q1: { k: "A" } }, arrived: ["q1", "q4"], selected: "q1" }), "q1");
  // Re-asked beside the settled card they were on: that one, not a wrap to q1.
  assert.equal(land({ mine: ["q1", "q3"], staged: { q3: { k: "A" } }, arrived: ["q3"], selected: "q2" }), "q3");
  // Everything else answered on the form: the first arrival.
  assert.equal(land({ mine: ["q2", "q4"], staged: { q2: { k: "A" } }, arrived: ["q4"], selected: "q2" }), "q4");
  // Brought into view only when the rail already had it: an older waiting
  // card or a re-asked one, never the first of several new ones.
  const known = new Set(["q1", "q2", "q3"]);
  assert.equal(arrivalLanding({ order, staged: {}, mine: ["q2", "q3", "q4"], arrived: ["q4"], selected: "q1", known }).inView, true);
  assert.equal(arrivalLanding({ order, staged: { q1: { k: "A" } }, mine: ["q1", "q4"], arrived: ["q1", "q4"], selected: "q1", known }).inView, true);
  const five = ["q1", "q2", "q3", "q4", "q5"];
  const many = arrivalLanding({ order: five, staged: {}, mine: ["q2", "q4", "q5"], arrived: ["q4", "q5"], selected: "q2", known });
  assert.deepEqual([many.land, many.inView], ["q4", false]);
  // What the overlay counts: staged cards left out, a re-asked one kept.
  assert.deepEqual(
    arrivalLanding({ order, mine: ["q1", "q2", "q3"], staged: { q1: { k: "A" }, q3: { k: "B" } }, arrived: ["q3"], selected: "q4" }).waiting,
    ["q2", "q3"]
  );
});

test("page: the Workspace dialog, meter pill and new modules are in the page, with no inline styles or scripts", () => {
  const dir = path.join(ROOT, "src", "web-console", "public");
  const html = fs.readFileSync(path.join(dir, "index.html"), "utf8");
  for (const id of [
    "workspace-modal",
    "workspace-title",
    "workspace-list",
    "workspace-path",
    "workspace-browse",
    "workspace-add",
    "workspace-add-msg",
    "workspace-help",
    "workspace-done",
    "meter-pill",
    "meter-fill",
    "meter-words",
    "meter-pop",
    "meter-list",
    "meter-help",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html must carry #${id}`);
  }
  assert.ok(html.includes("The folders the agent uses as context this session."), "the dialog explains itself");
  assert.match(html, /<button[^>]*class="meter-pill"[^>]*id="meter-pill"[^>]*\bhidden\b/, "the pill starts hidden");
  const pill = html.match(/<span class="meter-slot">[\s\S]*?<\/span>\s*<\/div>/);
  assert.ok(pill, "the pill sits in .ident");
  assert.ok(pill[0].includes('class="meter-track"') && pill[0].includes('class="meter-fill"'));
  for (const m of ["workspace.js", "meter.js", "mentions.js", "favicon.js"]) {
    assert.ok(html.includes(`rel="modulepreload" href="${m}"`), `the page preloads ${m}`);
  }
  // The CSP refuses style attributes and inline script: the new markup has neither.
  const added = [
    html.match(/<dialog class="modal workspace"[\s\S]*?<\/dialog>/)[0],
    pill[0],
  ];
  for (const block of added) {
    assert.doesNotMatch(block, /\sstyle=/);
    assert.doesNotMatch(block, /<script/i);
    assert.doesNotMatch(block, /\son[a-z]+=/i, "no inline event handlers");
  }
});

test("page: the footer label opens the workspace instead of copying", () => {
  // The dashboard keeps the footer for the workspace label, minus the summary and Send.
  const css = joinedCss();
  assert.match(css, /\.footer\.is-dash \.footer-summary,\s*\.footer\.is-dash \.footer-actions \{ display: none; \}/);
  assert.match(css, /\.footer\.is-dash \.footer-where:not\(\[hidden\]\) \{ display: block;/, "narrow screens keep the label on the dashboard");
  // Every typing place offers @name suggestions: the Ask pane and the notes panel
  // (screens/ask.js) and the card note and text answer (screens/cards.js).
  const read = (f) => fs.readFileSync(path.join(ROOT, "src", "web-console", "public", "screens", f), "utf8");
  const count = (text) => (text.match(/attachMentions\((ta|input)\);/g) || []).length;
  assert.equal(count(read("ask.js")) + count(read("cards.js")), 4, "Ask, card note, notes panel, text answer");
});

// The quoted flags between -NoProfile and -EncodedCommand, whichever quote style.
function pickerFlags(text) {
  const m = /["']-NoProfile["'][\s\S]*?["']-EncodedCommand["']/.exec(text);
  return m ? [...m[0].matchAll(/["']([^"']+)["']/g)].map((x) => x[1]) : null;
}

test("picker: the workspace picker cannot drift from the launcher's", () => {
  const launcher = fs.readFileSync(path.join(ROOT, "src", "launcher", "plan2code.js"), "utf8");
  const picker = fs.readFileSync(path.join(ROOT, "src", "web-console", "picker.mjs"), "utf8");
  assert.ok(WINDOWS_PICKER_SOURCE.includes("Plan2CodeFolderPicker"));
  assert.ok(launcher.includes(WINDOWS_PICKER_SOURCE), "WINDOWS_PICKER_SOURCE is verbatim in the launcher");
  assert.deepEqual(pickerFlags(picker), pickerFlags(launcher));
  assert.deepEqual(pickerFlags(launcher), ["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-EncodedCommand"]);
  for (const fragment of ["choose folder with prompt", "--file-selection", "--directory", "--getexistingdirectory"]) {
    assert.ok(launcher.includes(fragment), `launcher has ${fragment}`);
    assert.ok(picker.includes(fragment), `picker has ${fragment}`);
  }
  const scriptLines = (text) => {
    const block = /const script = \[([\s\S]*?)\]\.join/.exec(text);
    assert.ok(block, "a PowerShell script array");
    return [...block[1].matchAll(/^\s*(["'])(.*)\1,\s*$/gm)].map((m) => m[2]);
  };
  const launcherScript = scriptLines(launcher);
  assert.ok(launcherScript.length > 10, "the launcher's script lines were found");
  assert.deepEqual(scriptLines(picker), launcherScript, "the PowerShell script is the launcher's, line for line");
  assert.equal(WORKSPACE_PICKER_PROMPT, "Choose a folder to add to the workspace");
});

test("picker: the launcher and the workspace read a picker's exit the same way", () => {
  // One rule in two places (macOS: only osascript's (-128) is a cancel); this
  // keeps an edit to one from leaving the other behind.
  const { pickerCancelled } = createRequire(import.meta.url)(path.join(ROOT, "src", "launcher", "plan2code.js"));
  const errors = ["", "0:17: execution error: User canceled. (-128)", "execution error: Not authorized to send Apple events. (-1743)", "(-1280)", "Gtk-WARNING\n"];
  for (const platform of ["darwin", "linux", "win32"]) {
    for (const code of [0, 1, 2]) {
      for (const stdout of ["", "/some/folder\n"]) {
        for (const stderr of errors) {
          const workspace = "cancelled" in pickerOutcome(code, stdout, stderr, platform);
          assert.equal(pickerCancelled(code, stdout, stderr, platform), workspace, JSON.stringify({ platform, code, stdout, stderr }));
        }
      }
    }
  }
});

test("picker: stderr is read only on macOS, where it tells a cancel from a failure", { skip: process.platform === "win32" ? "pickerCommand needs a POSIX picker here" : false }, async () => {
  for (const [platform, expected] of [["darwin", "pipe"], ["linux", "ignore"], ["win32", "ignore"]]) {
    // Linux's picker is zenity or kdialog, found on PATH: none on this machine, nothing to start.
    if (!pickerCommand(os.tmpdir(), "p", { platform })) continue;
    let stdio = null;
    const spy = (command, args, options) => {
      stdio = options.stdio;
      return fakeSpawn(0, "", "", platform)(command, args, options);
    };
    await pickFolder(os.tmpdir(), "p", { platform, spawnImpl: spy });
    assert.ok(stdio, `${platform}: the picker was started`);
    assert.equal(stdio[2], expected, platform);
  }
});

function fakeSpawn(code, output, errorText = "", platform = process.platform) {
  return (command, args, options) => {
    assert.equal(options.windowsHide, true);
    assert.equal(options.stdio[2], platform === "darwin" ? "pipe" : "ignore", "stderr is piped on macOS only, where a cancel is told from a failure");
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    setImmediate(() => {
      if (output) child.stdout.write(output);
      if (errorText) child.stderr.write(errorText);
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit("close", code));
    });
    return child;
  };
}

// What osascript prints on a cancel, and on a failure (a bad script here; a
// missing default folder or a refused permission also exit 1).
const MAC_CANCEL = "0:17: execution error: User canceled. (-128)\n";
const MAC_FAILURE = "0:4: execution error: The variable this is not defined. (-2753)\n";

test(
  "picker: pickFolder reads a pick, a cancel and a failure off the picker's exit",
  { skip: pickerCommand(os.tmpdir(), WORKSPACE_PICKER_PROMPT) ? false : "no folder picker on this machine" },
  async () => {
    const picked = path.join(os.tmpdir(), "picked");
    assert.deepEqual(await pickFolder(os.tmpdir(), "p", { spawnImpl: fakeSpawn(0, picked + "\n") }), { path: path.resolve(picked) });
    assert.deepEqual(await pickFolder(os.tmpdir(), "p", { spawnImpl: fakeSpawn(1, "", MAC_CANCEL) }), { cancelled: true });
    assert.deepEqual(await pickFolder(os.tmpdir(), "p", { spawnImpl: fakeSpawn(2, "") }), { error: "picker-failed" });
  }
);

test("picker: on macOS only osascript's (-128) makes an exit 1 a cancel; any other exit 1 with no folder is a failure", async () => {
  const pick = (code, output, errorText) => pickFolder(os.tmpdir(), "p", { platform: "darwin", spawnImpl: fakeSpawn(code, output, errorText, "darwin") });
  assert.equal(pickerCommand(os.tmpdir(), "p", { platform: "darwin" }).command, "osascript");
  assert.deepEqual(await pick(1, "", MAC_CANCEL), { cancelled: true });
  assert.deepEqual(await pick(1, "", MAC_FAILURE), { error: "picker-failed" });
  assert.deepEqual(await pick(1, "", ""), { error: "picker-failed" }, "no stderr at all is no proof of a cancel");
  const picked = path.join(os.tmpdir(), "picked");
  assert.deepEqual(await pick(0, picked + "\n", ""), { path: path.resolve(picked) });
});

test("picker: on Windows and Linux an exit 1 with no folder stays a cancel, whatever stderr says", async () => {
  assert.equal(pickerCommand(os.tmpdir(), "p", { platform: "win32" }).command, "powershell.exe");
  for (const errorText of ["", "Gtk-WARNING: some noise\n"]) {
    assert.deepEqual(await pickFolder(os.tmpdir(), "p", { platform: "win32", spawnImpl: fakeSpawn(1, "", errorText, "win32") }), { cancelled: true });
  }
  // Linux's picker needs a display and zenity or kdialog on this host, so its
  // rule is checked on the outcome itself.
  for (const platform of ["linux", "win32"]) {
    assert.deepEqual(pickerOutcome(1, "", "", platform), { cancelled: true }, platform);
    assert.deepEqual(pickerOutcome(1, "", "(-2753)", platform), { cancelled: true }, platform);
    assert.deepEqual(pickerOutcome(0, "", "", platform), { cancelled: true }, platform);
    assert.deepEqual(pickerOutcome(3, "", "", platform), { error: "picker-failed" }, platform);
  }
  assert.deepEqual(pickerOutcome(1, "", MAC_CANCEL, "darwin"), { cancelled: true });
  assert.deepEqual(pickerOutcome(1, "", MAC_FAILURE, "darwin"), { error: "picker-failed" });
});

test("picker: a picker that writes a lot to stderr still finishes, and its last words decide", async () => {
  // A real child writing far past a pipe's buffer: unread, it would block before exiting.
  const chatty = (command, args, options) =>
    spawn(process.execPath, ["-e", "process.stderr.write('Gtk-WARNING\\n'.repeat(100000)); process.stderr.write('User canceled. (-128)'); process.exitCode = 1"], options);
  assert.deepEqual(await pickFolder(os.tmpdir(), "p", { platform: "darwin", spawnImpl: chatty }), { cancelled: true });
});

test("ledger: a torn trailing line is skipped, then read once completed; an append after a fragment starts a new line", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-ledger-"));
  try {
    const file = path.join(dir, "ledger.ndjson");
    assert.deepEqual(readLedger(dir), []);
    appendLedger(dir, { kind: "launch", id: "L1", workflow: "plan" });
    const line = JSON.stringify({ kind: "run", id: "L1:p1", event: "plan" });
    fs.appendFileSync(file, line.slice(0, 15));
    assert.deepEqual(readLedger(dir).map((e) => e.id), ["L1"], "a half-written line is not parsed");
    fs.appendFileSync(file, line.slice(15) + "\n");
    assert.deepEqual(readLedger(dir).map((e) => e.id), ["L1", "L1:p1"]);

    fs.appendFileSync(file, '{"kind":"run","id":"torn');
    const stored = appendLedger(dir, { kind: "launch", id: "L2", workflow: "document" });
    assert.ok(stored.at, "appendLedger stamps at");
    assert.deepEqual(readLedger(dir).map((e) => e.id), ["L1", "L1:p1", "L2"], "the fragment never swallows the next entry");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("workspace cursor never moves backwards, and only changes past it are pending", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-wscursor-"));
  try {
    assert.equal(readWorkspaceCursor(dir), 0);
    assert.deepEqual(pendingWorkspaceChanges(dir), [], "no workspace.json yet");
    const ws = initialWorkspace(dir);
    ws.version = 3;
    ws.changes = [1, 2, 3].map((version) => ({ kind: "added", name: `f${version}`, path: dir, version }));
    fs.writeFileSync(path.join(dir, WORKSPACE_FILE), JSON.stringify(ws));
    assert.deepEqual(pendingWorkspaceChanges(dir).map((c) => c.version), [1, 2, 3]);
    writeWorkspaceCursor(dir, 2);
    assert.deepEqual(pendingWorkspaceChanges(dir).map((c) => c.version), [3]);
    writeWorkspaceCursor(dir, 1);
    assert.equal(readWorkspaceCursor(dir), 2, "never backwards");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("subagents: only the seventeen opted-in workflows offer the switch", () => {
  for (const w of ["init", "init-update", "pathfinder", "plan", "revise-plan", "document", "implement", "implement-review", "quick-task", "review", "finalize", "xray", "diagnose", "pr-prep", "test", "dead-code", "deps"]) {
    assert.equal(offered(w), true, w);
    assert.ok(defaultInstruction(w).length > 0, `${w} has a default instruction`);
  }
  for (const w of ["dashboard", "changelog", "git", "handoff", "ui-prototype", "constructor", "toString", undefined]) {
    assert.equal(offered(w), false, String(w));
    assert.equal(defaultInstruction(w), "");
  }
  assert.equal(Object.keys(SUBAGENT_WORKFLOWS).length, 17);
  assert.deepEqual(defaultSetting("review"), { workflow: "review", on: true, instruction: null, max: 3, strength: "balanced" });
  assert.equal(defaultSetting("changelog").on, false, "a skill without the switch is never on");
  assert.equal(effectiveInstruction({ workflow: "review", instruction: "  " }), defaultInstruction("review"));
  assert.equal(effectiveInstruction({ workflow: "review", instruction: " Mine " }), "Mine");
});

test("subagents: blockFor walks every switch transition, and never says off to an agent not told on", () => {
  const setting = (on, revision, extra = {}) => ({ workflow: "implement", on, instruction: null, max: 3, revision, ...extra });
  const none = { revision: 0, state: "none" };

  assert.equal(blockFor(setting(false, 1), none), null, "never on: nothing");
  assert.equal(blockFor(null, none), null, "no setting: nothing");

  const line = (word, max) => `Subagents: on, ${word} strength, at most ${max} helpers at once (a console setting, not typed by the person).`;
  const on = blockFor(setting(true, 2), none);
  assert.equal(on.lines[0], line("balanced", 3));
  assert.deepEqual(on.field, { state: "on", revision: 2, max: 3, instruction: defaultInstruction("implement"), strength: "balanced" });
  assert.deepEqual(on.cursor, { revision: 2, state: "on" });
  for (const frame of FRAME_LINES) assert.ok(!on.lines.some((l) => l.includes(frame)), "the frame sentences live in console-subagents.md, not in the block");

  const edit = blockFor(setting(true, 5, { instruction: "First line\n\nSecond line", max: 7 }), { revision: 4, state: "on" });
  assert.equal(edit.lines[0], line("balanced", 7));
  assert.ok(edit.lines.includes("  First line") && edit.lines.includes("  Second line"), "the instruction's own lines are indented");
  assert.ok(!edit.lines.some((l) => !l.trim()), "blank instruction lines are dropped");
  const nested = blockFor(setting(true, 2, { instruction: "- a\r\n  - b\n   \n" }), none);
  assert.deepEqual(nested.lines.slice(-2), ["  - a", "    - b"], "the person's own indentation survives, CRLF and blank lines do not");
  assert.equal(edit.field.max, 7);
  for (const l of edit.lines.slice(1)) assert.match(l, /^ {2}\S/, "only the first line starts at column 0");

  const off = blockFor(setting(false, 6), { revision: 5, state: "on" });
  assert.deepEqual(off.lines, [offLine(6)]);
  assert.equal(off.lines[0], "Subagents: off. Start no new helpers for the rest of this session.");
  assert.deepEqual(off.cursor, { revision: 6, state: "off" });
  assert.equal(off.field.state, "off");

  assert.equal(blockFor(setting(false, 6), { revision: 6, state: "off" }), null, "same revision again: nothing");
  assert.equal(blockFor(setting(true, 6), { revision: 6, state: "on" }), null, "same revision while on: nothing");
  assert.equal(blockFor(setting(false, 3), { revision: 2, state: "off" }), null, "off after off: nothing");

  assert.equal(blockFor(setting(true, 6), none).lines[0], line("balanced", 3), "a reset cursor re-states on");
  assert.equal(blockFor(setting(false, 6), none), null, "a reset cursor with it off: nothing");
  assert.equal(blockFor({ ...setting(true, 9), workflow: "changelog" }, none), null, "a workflow that does not offer it: nothing");
});

test("subagents: the injected wording names no harness tool", () => {
  const texts = [...FRAME_LINES, ...Object.keys(SUBAGENT_WORKFLOWS).map(defaultInstruction), offLine(1)];
  for (const text of texts) {
    for (const tool of ["run_subagent", "subagent_type", "Task(", "spawn_agent", "/agents", "Agent tool"]) {
      assert.ok(!text.includes(tool), `"${text}" names ${tool}`);
    }
  }
});

// Guards NFR-1: the strength guidance and the wording the console injects speak
// in strength words only, never a model or vendor name, so they stay right on
// every harness and every model line-up.
const MODEL_NAMES = /\b(haiku|sonnet|opus|fable|gpt|o\d|codex|gemini|flash|pro|claude|anthropic|openai|google|swe-\d)\b/i;

test("subagents: the strength guidance and the injected wording name no model or vendor", () => {
  const texts = [
    fs.readFileSync(path.join(ROOT, "src", "shared-references", "helper-strength.md"), "utf8"),
    ...FRAME_LINES,
    ...Object.keys(SUBAGENT_WORKFLOWS).map(defaultInstruction),
  ];
  for (const text of texts) assert.doesNotMatch(text, MODEL_NAMES);
  assert.match("Start it on Sonnet at high effort.", MODEL_NAMES, "the check catches a model name");
});

test("subagents: cleanSetting accepts a good setting and names the field that fails", () => {
  assert.deepEqual(cleanSetting({ on: true, instruction: null, max: 3 }), { on: true, instruction: null, max: 3, strength: "balanced" });
  assert.deepEqual(cleanSetting({ on: false, instruction: "  Do it  ", max: 20, strength: "best" }), { on: false, instruction: "Do it", max: 20, strength: "best" });
  assert.equal(cleanSetting({ on: true, instruction: null, max: 3, strength: null }).strength, "balanced", "a null strength is the default");
  for (const strength of ["fast", "Balanced", 1, ""]) assert.deepEqual(cleanSetting({ on: true, instruction: null, max: 3, strength }), { error: "strength" }, String(strength));
  assert.equal(cleanSetting({ on: true, instruction: "", max: 1 }).instruction, null, "an empty instruction is the default");
  for (const max of [0, 21, 2.5, "3"]) assert.deepEqual(cleanSetting({ on: true, instruction: null, max }), { error: "max" }, String(max));
  assert.deepEqual(cleanSetting({ on: true, instruction: "x".repeat(2001), max: 3 }), { error: "too-long" });
  assert.deepEqual(cleanSetting({ on: "yes", instruction: null, max: 3 }), { error: "bad" });
  assert.deepEqual(cleanSetting({ on: true, instruction: 7, max: 3 }), { error: "bad" });
  assert.deepEqual(cleanSetting(null), { error: "bad" });
});

test("subagents: checkHelper and checkHelpers name the helper behind every problem", () => {
  const running = { id: "h1", title: "Read the store", ask: "Find the lock helpers", state: "running" };
  const done = { id: "h2", title: "Tests", ask: "Run the suite", state: "done", result: "All green" };
  assert.deepEqual(checkHelper(running), []);
  assert.deepEqual(checkHelper(done), []);
  assert.deepEqual(checkHelper({ id: "alone", alone: true }), []);
  assert.deepEqual(checkHelpers([running, done, { id: "alone", alone: true }]), []);

  const one = (entry) => {
    const problems = checkHelper(entry);
    assert.equal(problems.length, 1, JSON.stringify(problems));
    assert.match(problems[0], new RegExp(`helper "${entry.id}"`));
    return problems[0];
  };
  one({ ...running, title: undefined });
  assert.match(one({ ...running, state: "paused" }), /state must be running, done or failed/);
  one({ ...running, title: "t".repeat(81) });
  one({ ...running, ask: "a".repeat(401) });
  one({ ...done, result: "r".repeat(201) });

  const dupes = checkHelpers([running, { ...done, id: "h1" }]);
  assert.ok(dupes.some((p) => p === 'helper "h1": duplicate id'), dupes.join("; "));
  const alones = checkHelpers([{ id: "alone", alone: true }, { id: "alone", alone: true }]);
  assert.ok(alones.some((p) => /helper "alone": only one working-alone entry/.test(p)), alones.join("; "));
  assert.deepEqual(checkHelpers("nope"), ["helpers must be an array"]);
});

test("subagents: the tab shows from the start, only when offered and supported, and says what the skill is set to", () => {
  assert.equal(showTab(null), false);
  assert.equal(showTab({ offered: false, supported: true, on: true }), false);
  assert.equal(showTab({ offered: true, supported: false, on: true }), false);
  assert.equal(showTab({ offered: true, supported: true, on: true }), true);
  assert.equal(showTab({ offered: true, supported: true, on: false }), true, "off too: Pathfinder's research helpers still show");

  assert.equal(statusLine({ on: true, strength: "balanced", max: 3 }), "Subagents: on, Balanced, at most 3 at once.");
  assert.equal(statusLine({ on: true, strength: "session", max: 1 }), "Subagents: on, Match my session, at most 1 at once.");
  assert.equal(statusLine({ on: true, max: 5 }), "Subagents: on, Balanced, at most 5 at once.", "a missing strength is Balanced");
  assert.equal(statusLine({ on: false, strength: "best", max: 3 }), "Subagents: off.");
  assert.equal(statusLine(null), "Subagents: off.");
  assert.ok(CHECKIN_LINE.includes("checks in, not live"));
});

test("subagents: helperRows labels each state, shows a result only once a helper ended, and collapses to working alone", () => {
  assert.deepEqual(helperRows([{ id: "alone", alone: true }]), { alone: true, rows: [] });
  assert.deepEqual(helperRows(undefined), { alone: false, rows: [] });
  // A stale working-alone entry must never hide a real helper (it can survive
  // in sessions written before the merge started dropping it).
  const mixed = helperRows([{ id: "alone", alone: true }, { id: "h9", title: "Late", ask: "a", state: "done", result: "ok" }]);
  assert.equal(mixed.alone, false);
  assert.deepEqual(mixed.rows.map((r) => r.id), ["h9"]);
  const { alone, rows } = helperRows([
    { id: "h1", title: "One", ask: "a", state: "running", result: "not yet" },
    { id: "h2", title: "Two", ask: "b", state: "done", result: "Found 2 call sites" },
    { id: "h3", title: "Three", ask: "c", state: "failed", result: "Timed out" },
  ]);
  assert.equal(alone, false);
  assert.deepEqual(rows.map((r) => [r.id, r.stateLabel]), [["h1", "Running"], ["h2", "Done"], ["h3", "Failed"]]);
  assert.equal("result" in rows[0], false, "a running helper has no result in its row");
  assert.equal(rows[1].result, "Found 2 call sites");
  assert.equal(rows[2].result, "Timed out");
});

test("subagents: helperRows turns a reported strength and effort into one line, and leaves it out when neither was reported", () => {
  const line = (extra) => helperRows([{ id: "h1", title: "One", ask: "a", state: "running", ...extra }]).rows[0];
  const cases = [
    [{ strength: "standard", effort: "medium" }, "Standard, medium effort"],
    [{ strength: "light" }, "Light"],
    [{ strength: "strongest", effort: "high" }, "Strongest, high effort"],
    [{ strength: "inherit", effort: "high" }, "Session model, high effort"],
    [{ strength: "inherit" }, "Session model"],
    [{ effort: "low" }, "Low effort"],
  ];
  for (const [extra, want] of cases) {
    const row = line(extra);
    assert.equal(row.strengthLine, want, JSON.stringify(extra));
    assert.equal(row.strength, extra.strength);
    assert.equal(row.effort, extra.effort);
  }
  for (const extra of [{}, { strength: "huge", effort: "max" }]) {
    const row = line(extra);
    for (const key of ["strengthLine", "badges", "strength", "effort"]) assert.equal(key in row, false, `${JSON.stringify(extra)}: no ${key}`);
  }
});

test("subagents: helperRows gives each reported strength and effort a badge ranked 1-3, and the session's own model rank 0", () => {
  const badges = (extra) => helperRows([{ id: "h1", title: "One", ask: "a", state: "running", ...extra }]).rows[0].badges;
  assert.deepEqual(badges({ strength: "standard", effort: "high" }), [
    { kind: "strength", label: "Standard", level: 2 },
    { kind: "effort", label: "High effort", level: 3 },
  ]);
  assert.deepEqual(badges({ strength: "light" }), [{ kind: "strength", label: "Light", level: 1 }]);
  assert.deepEqual(badges({ strength: "strongest", effort: "low" }).map((b) => b.level), [3, 1]);
  assert.deepEqual(badges({ strength: "inherit", effort: "medium" }), [
    { kind: "strength", label: "Session model", level: 0 },
    { kind: "effort", label: "Medium effort", level: 2 },
  ]);
});

test("page: the top bar holds no Subagents button, Visual overview sits in the tab strip, and the Subagents row fields are a template with no inline styles or scripts", () => {
  const html = fs.readFileSync(path.join(ROOT, "src", "web-console", "public", "index.html"), "utf8");
  const row = html.match(/<div class="row-left">([\s\S]*?)<\/div>\s*<div class="views-group">/);
  assert.ok(row, "index.html has the second row's left cluster");
  const ids = [...row[1].matchAll(/<button[^>]*\bid="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(ids, ["btn-home", "btn-stop", "btn-brief", "btn-canvas", "btn-notepad"], "Dashboard, Stop, Write a brief, Canvas, Notebook");
  // Visual overview and its popover live in the tab strip, where renderViews()
  // puts every tab but Ask before the slot.
  const nav = html.match(/<nav class="views" id="views"[^>]*>([\s\S]*?)<\/nav>/);
  assert.ok(nav, "index.html has the tab strip");
  assert.match(nav[1], /<span class="overview-slot">\s*<button[^>]*id="btn-overview"/, "the slot holds the button");
  assert.ok(nav[1].includes('id="overview-pop"'), "and its popover");
  for (const gone of ["btn-subagents", "subagents-modal"]) assert.ok(!html.includes(gone), `no #${gone} is left`);
  const fields = html.match(/<template id="subagents-row-fields">([\s\S]*?)<\/template>/);
  assert.ok(fields, "index.html has the row's fields");
  for (const part of ["max", "strengths", "strength-help", "instruction-slot", "default", "checkin", "research", "actions", "cancel", "save"]) {
    assert.match(fields[1], new RegExp(`class="[^"]*\\bsubagents-${part}(?![\\w-])`), `the fields carry .subagents-${part}`);
  }
  assert.doesNotMatch(fields[1], /\sid=/, "cloned, so no ids");
  assert.doesNotMatch(fields[1], /\sstyle=/);
  assert.doesNotMatch(fields[1], /<script/i);
});

test("subagents: the store round-trips per project and workflow under the console home", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-subagents-home-"));
  try {
    const project = path.join(home, "My Repo");
    const script = `
      const lib = await import(${JSON.stringify(new URL("../src/web-console/settings.mjs", import.meta.url).href)});
      const project = ${JSON.stringify(project)};
      lib.saveSubagentStoreEntry(project, "implement", { on: true, instruction: "Mine", max: 5, strength: "best" });
      const flipped = project.replace(/My Repo$/, "MY REPO");
      console.log(JSON.stringify({
        file: lib.SUBAGENTS_FILE,
        saved: lib.subagentStoreEntry(project, "implement"),
        otherCase: lib.subagentStoreEntry(flipped, "implement"),
        unsaved: lib.subagentStoreEntry(project, "review"),
      }));
    `;
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, PLAN2CODE_CONSOLE_HOME: home },
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.file, path.join(home, "subagents.json"), "the store follows PLAN2CODE_CONSOLE_HOME");
    assert.deepEqual(out.saved, { on: true, instruction: "Mine", max: 5, strength: "best" });
    if (process.platform === "win32" || process.platform === "darwin") {
      assert.deepEqual(out.otherCase, out.saved, "a different-case path reads the same entry");
    }
    assert.deepEqual(out.unsaved, { on: true, instruction: null, max: 3, strength: "balanced" }, "nothing saved means on, at balanced");
    assert.ok(!fs.existsSync(path.join(home, "subagents.json.lock")), "the lock is released");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("subagents: the session setting and the cursor never go backwards, except a reset", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-subagents-"));
  try {
    assert.equal(readSubagentSetting(dir), null);
    writeSubagentSetting(dir, { workflow: "implement", on: true, instruction: null, max: 3, revision: 5 });
    writeSubagentSetting(dir, { workflow: "implement", on: false, instruction: null, max: 3, revision: 3 });
    assert.equal(readSubagentSetting(dir).revision, 5);
    assert.equal(readSubagentSetting(dir).on, false, "the rest of the setting is still written");
    fs.writeFileSync(path.join(dir, "subagents-setting.json"), JSON.stringify({ workflow: "implement", on: "yes", max: 3, revision: 1 }));
    assert.equal(readSubagentSetting(dir), null, "malformed reads null");

    assert.deepEqual(readSubagentCursor(dir), { revision: 0, state: "none" });
    writeSubagentCursor(dir, { revision: 4, state: "on" });
    writeSubagentCursor(dir, { revision: 2, state: "off" });
    assert.deepEqual(readSubagentCursor(dir), { revision: 4, state: "on" });
    resetSubagentCursor(dir);
    assert.deepEqual(readSubagentCursor(dir), { revision: 0, state: "none" });
    fs.writeFileSync(path.join(dir, "subagents-cursor.json"), JSON.stringify({ revision: 2, state: "maybe" }));
    assert.deepEqual(readSubagentCursor(dir), { revision: 0, state: "none" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("subagents: latestOpenCaps reads the last open event, skipping a torn line", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-caps-"));
  const events = path.join(dir, "events.ndjson");
  try {
    assert.deepEqual(latestOpenCaps(dir), [], "no events yet");
    fs.writeFileSync(events, [{ type: "open", caps: ["subagents"] }, { type: "open" }].map((e) => JSON.stringify(e)).join("\n") + "\n");
    assert.deepEqual(latestOpenCaps(dir), [], "the latest open has no caps");
    fs.appendFileSync(events, JSON.stringify({ type: "post" }) + "\n" + JSON.stringify({ type: "open", caps: ["subagents"] }) + "\n");
    assert.deepEqual(latestOpenCaps(dir), ["subagents"]);
    fs.appendFileSync(events, '{"type":"open","ca');
    assert.deepEqual(latestOpenCaps(dir), ["subagents"], "a torn final line is ignored");
    assert.ok(PROTECTED_CONSOLE_FILES.has("subagents.json"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("initialWorkspace names the original folder after itself and marks it original", () => {
  const ws = initialWorkspace(path.join("C:", "git", "My Repo"));
  assert.equal(ws.version, 0);
  assert.equal(ws.folders.length, 1);
  assert.deepEqual(ws.folders[0], { id: "f0", path: path.join("C:", "git", "My Repo"), name: "my-repo", description: "", original: true });
  assert.deepEqual([ws.missing, ws.changes, ws.remote], [[], [], ""]);
});

// A start deleted on disk must not read as "Browse is not available here".
test("pickerStart opens beside the last folder added, or at its nearest folder still on disk", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-picker-start-"));
  try {
    const project = path.join(root, "project");
    const kept = path.join(root, "kept");
    fs.mkdirSync(project);
    fs.mkdirSync(path.join(kept, "inner"), { recursive: true });
    assert.equal(pickerStart(initialWorkspace(project), project), project, "the original folder when nothing was added");
    const ws = initialWorkspace(project);
    ws.folders.push({ id: "f1", path: path.join(kept, "inner"), name: "inner", description: "" });
    assert.equal(pickerStart(ws, project), kept, "beside the last folder added");
    fs.rmSync(kept, { recursive: true, force: true });
    assert.equal(pickerStart(ws, project), root, "the nearest folder still on disk");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// The meter's tables are built from skills.js plus the events that are not a
// skill's own. Held to their values when they were written by hand.
test("meter: the weights and labels built from the skill list are the ones written by hand before", () => {
  assert.deepEqual({ ...WEIGHTS }, {
    "pathfinder-chart": 2, "pathfinder-question": 0, "pathfinder-research": 1,
    plan: 2, "revise-plan": 1, document: 2, "implement-phase": 2, "implement-review-phase": 3,
    review: 2, "quick-task": 1, init: 2, "init-update": 2, finalize: 1, handoff: 0, git: 1,
    "git-commits": 0, "git-conflict": 1, changelog: 1, xray: 1, diagnose: 1, "pr-prep": 1, test: 1, "dead-code": 1, deps: 1,
    "ui-prototype-round": 1, themes: 1,
  });
  assert.deepEqual({ ...LAUNCH_LABELS }, {
    plan: "Plan started", "revise-plan": "Revise plan started", document: "Document started",
    review: "Review started", "quick-task": "Quick task started", init: "Init started",
    "init-update": "Init update started", finalize: "Finalize started", git: "Git started",
    changelog: "Changelog started", xray: "X-ray started", diagnose: "Diagnose started",
    "pr-prep": "PR Prep started", test: "Test started", "dead-code": "Dead Code started",
    deps: "Update Dependencies started", themes: "Themes started",
  });
  assert.deepEqual({ ...RUN_LABELS }, {
    "pathfinder-chart": "Pathfinder map written", "pathfinder-question": "Pathfinder question settled",
    "pathfinder-research": "Pathfinder research done", plan: "Plan drafted", "revise-plan": "Plan revised",
    document: "Spec documented", "implement-phase": "Implement phase built",
    "implement-review-phase": "Implement + Review phase built", review: "Code review run",
    "quick-task": "Quick task built", init: "Init run", "init-update": "Init update run",
    finalize: "Finalize run", handoff: "Handoff written", git: "Git run", "git-commits": "Commits in Git",
    "git-conflict": "Git conflict help", changelog: "Changelog run", xray: "X-ray run", diagnose: "Diagnose run",
    "pr-prep": "PR Prep run", test: "Test run", "dead-code": "Dead Code run", deps: "Update Dependencies run",
    "ui-prototype-round": "Prototype round drawn", themes: "Themes run",
  });
  for (const t of [WEIGHTS, LAUNCH_LABELS, RUN_LABELS]) assert.ok(Object.isFrozen(t));
});

test("noteSwitchShows: Pathfinder and Plan on Start fresh, Quick Task unless on a prototype folder, Revise plan on a picked spec with no brief waiting", () => {
  const entry = (skill) => SKILL_CATALOG.find((e) => e.skill === skill);
  const scan = { hasAgents: true, isGit: true, pending: 0, specs: [] };
  const sel = (state, extra = {}) => ({ dir: "specs/x", name: "x", state, ...extra });
  const fresh = ["plan2code-0-pathfinder", "plan2code-1-plan"];
  for (const skill of fresh) {
    assert.equal(noteSwitchShows(entry(skill), scan, null), true, `${skill} on Start fresh`);
    assert.equal(noteSwitchShows(entry(skill), scan, sel("exploring")), false, `${skill} on a picked spec`);
    assert.equal(noteSwitchShows(entry(skill), scan, sel("exploring", { planChange: true })), false, `${skill} on a picked spec with a brief`);
  }
  // Quick Task opens on its idea box on every launch but a folder of saved
  // prototypes (a recap there), whether it ignores the picked spec or reads it.
  const quick = entry("plan2code-quick-task");
  assert.equal(noteSwitchShows(quick, scan, null), true, "Quick Task on Start fresh");
  for (const state of ["exploring", "documented", "building", "built", "diagnosed", "upgrade", "fixed"]) {
    assert.equal(noteSwitchShows(quick, scan, sel(state)), true, `Quick Task on a ${state} spec`);
  }
  assert.equal(noteSwitchShows(quick, scan, sel("unrecognized")), true, "Quick Task on files on disk with no prototypes (launches untargeted)");
  assert.equal(noteSwitchShows(quick, scan, sel("unrecognized", { prototypes: 2 })), false, "Quick Task on a folder of saved prototypes opens on a recap");
  const diagnose = entry("plan2code-diagnose");
  assert.equal(noteSwitchShows(diagnose, scan, null), true, "Diagnose on Start fresh");
  assert.equal(noteSwitchShows(diagnose, scan, sel("documented")), true, "Diagnose launches untargeted, so a picked spec does not hide it");
  const prototype = entry("plan2code-ui-prototype");
  assert.equal(noteSwitchShows(prototype, scan, null), true, "UI Prototype on Start fresh");
  assert.equal(noteSwitchShows(prototype, scan, sel("documented")), false, "UI Prototype on a picked spec");
  const revise = entry("plan2code-1b-revise-plan");
  assert.equal(noteSwitchShows(revise, scan, null), false, "Revise plan is grayed on Start fresh");
  for (const state of ["documented", "building", "built"]) {
    assert.equal(noteSwitchShows(revise, scan, sel(state)), true, `Revise plan on ${state}`);
    assert.equal(noteSwitchShows(revise, scan, sel(state, { planChange: true })), false, `Revise plan on ${state} with a brief waiting`);
  }
  assert.equal(noteSwitchShows(revise, scan, sel("exploring")), false, "never on a grayed card");
  for (const skill of ["plan2code-3-implement", "plan2code-2-document", "plan2code-git", "plan2code-xray"]) {
    assert.equal(noteSwitchShows(entry(skill), scan, null), false, `${skill} on Start fresh`);
    assert.equal(noteSwitchShows(entry(skill), scan, sel("documented")), false, `${skill} on a picked spec`);
  }
  assert.equal(noteSwitchShows(null, scan, null), false);
});

test("Notebook pick rules: an empty tab, the first five pictures ticked, and no sixth tick", () => {
  assert.equal(noteTabEmpty({ text: "", images: [] }), true);
  assert.equal(noteTabEmpty({ text: "  \n", images: [] }), true, "whitespace is nothing to send");
  assert.equal(noteTabEmpty({ text: "", images: [{ id: "a" }] }), false);
  assert.equal(noteTabEmpty({ text: "idea", images: [] }), false);
  assert.equal(noteTabEmpty(null), true);
  const imgs = ["a", "b", "c", "d", "e", "f", "g"].map((id) => ({ id }));
  assert.deepEqual(defaultNoteTicks(imgs), ["a", "b", "c", "d", "e"]);
  assert.deepEqual(defaultNoteTicks(imgs.slice(0, 2)), ["a", "b"]);
  assert.deepEqual(defaultNoteTicks(undefined), []);
  const five = defaultNoteTicks(imgs);
  assert.deepEqual(toggleNoteTick(five, "f"), five, "a sixth tick changes nothing");
  const four = toggleNoteTick(five, "c");
  assert.deepEqual(four, ["a", "b", "d", "e"]);
  assert.deepEqual(toggleNoteTick(four, "f"), ["a", "b", "d", "e", "f"], "untick one to tick another");
  assert.equal(NOTE_LONG_BYTES, 51200);
});

/* ------------------------------------- the wire: defaults, patch reading, errors */

import { applyPatch, blankState } from "../src/web-console/patches.mjs";
import { readPatch } from "../src/web-console/cmd-post-wait.mjs";
import { openSession } from "./web-console-test-helpers.mjs";

const wireState = () => blankState({ sid: "x", project: "p", workflow: "plan" });
const wireItem = (kind, options) => ({ id: "q1", kind, title: "Pick one", body: "Which?", ...(options ? { options } : {}) });

test("defaults: options with no k are lettered A, B, C on choice, multi and menu", () => {
  for (const kind of ["choice", "multi", "menu"]) {
    const next = applyPatch(wireState(), { items: [wireItem(kind, [{ text: "CSV" }, { text: "Excel" }, { text: "JSON" }])] });
    assert.deepEqual(next.items[0].options.map((o) => o.k), ["A", "B", "C"], kind);
    assert.deepEqual(validate(next), [], kind);
  }
});

test("defaults: options that all carry a k keep it, and a mix is refused naming the item and options", () => {
  const next = applyPatch(wireState(), { items: [wireItem("choice", [{ k: "1", text: "CSV" }, { k: "9", text: "Excel" }])] });
  assert.deepEqual(next.items[0].options.map((o) => o.k), ["1", "9"]);
  assert.throws(
    () => applyPatch(wireState(), { items: [wireItem("choice", [{ k: "A", text: "CSV" }, { text: "Excel" }])] }),
    (e) => /item "q1" options:/.test(e.message) && /Like this:/.test(e.message)
  );
});

test("defaults: a new item gets status, required and allowOther filled, and a given value is kept", () => {
  const next = applyPatch(wireState(), { items: [wireItem("choice", [{ text: "CSV" }]), { ...wireItem("text"), id: "q2", required: false, allowOther: false }] });
  const [a, b] = next.items;
  assert.equal(a.status, "open");
  assert.equal(a.required, true);
  assert.equal(a.allowOther, true);
  assert.deepEqual(a.thread, []);
  assert.equal(b.required, false);
  assert.equal(b.allowOther, false);
});

// An agent re-posted a lessons card under the id of one the person had
// already answered. Same kind, same title, new rows: it merged into the
// answered card, the post came back { ok, open: 0 } and the page showed
// nothing, while the agent waited for an answer that could never come.
const answeredLessons = () => ({
  ...wireState(),
  items: [{
    id: "lessons", kind: "lessons", title: "Keep lessons?", body: "Pick what to keep.", status: "answered",
    rows: [{ id: "w1", type: "lesson", text: "Run one page test alone.", choices: ["Keep", "Drop"] }],
    answer: { decisions: [{ id: "w1", choice: "Keep" }] }, submitted: { at: "t1", decisions: [{ id: "w1", choice: "Keep" }] },
    thread: [], options: [], required: true, allowOther: true,
  }],
});
const newRows = [{ id: "w2", type: "lesson", text: "Stub a route with a regex.", choices: ["Keep", "Drop"] }];

test("an answered card given new things to answer under its id is refused, naming the item and the fix", () => {
  const refused = (entry, why) =>
    assert.throws(
      () => applyPatch(answeredLessons(), { items: [{ id: "lessons", ...entry }] }),
      (e) => /item "lessons"/.test(e.message) && /new id/.test(e.message) && /"reopened"/.test(e.message),
      why,
    );
  refused({ kind: "lessons", title: "Keep lessons?", rows: newRows }, "new rows, same title");
  refused({ rows: newRows }, "new rows alone");
  refused({ options: [{ text: "Yes" }, { text: "No" }] }, "new options");
  refused({ firstAsk: { lesson: { text: "x" } } }, "a new first ask");
  refused({ steps: ["Do it"] }, "new steps");
  refused({ doc: "report" }, "a new doc to review");
  refused({ verdicts: [{ id: "ok", label: "OK" }] }, "new verdicts");
  refused({ summary: "- new" }, "a new summary");
  refused({ title: "Something else", body: "A different question" }, "a new title and body, as before");
  refused({ status: "answered", rows: newRows }, "a copied answered status does not let new rows through");
  refused({ status: "skipped", rows: newRows }, "nor does a copied skipped status");
  const skipped = answeredLessons();
  skipped.items[0].status = "skipped";
  assert.throws(() => applyPatch(skipped, { items: [{ id: "lessons", rows: newRows }] }), /item "lessons"/, "a skipped card too");
});

test("an answered card still takes the updates that ask nothing new", () => {
  // Applies the patch, checks the card's status and returns it.
  const ok = (patch, why, status = "answered", state = answeredLessons()) => {
    const item = applyPatch(state, patch).items.find((i) => i.id === "lessons");
    assert.equal(item?.status, status, why);
    return item;
  };
  const same = answeredLessons().items[0];
  ok({ items: [{ id: "lessons", thread: [{ who: "agent", text: "Saved." }] }] }, "thread reply");
  ok({ items: [{ id: "lessons", answer: { decisions: [] } }] }, "recording an answer");
  ok({ items: [{ id: "lessons", status: "answered", answer: { decisions: [] } }] }, "settling it");
  // A settle in the same post as a send on another card leaves this one as it was.
  const withSent = answeredLessons();
  withSent.items.push({ id: "q2", kind: "text", title: "Name", status: "open", submitted: { at: "t2", text: "Ada" }, thread: [], options: [] });
  const settled = applyPatch(withSent, { settle: ["q2"], items: [{ id: "lessons", thread: [{ who: "agent", text: "Noted." }] }] });
  assert.equal(settled.items.find((i) => i.id === "q2").status, "answered", "settle reached the sent card");
  ok({ settle: ["q2"], items: [{ id: "lessons", thread: [{ who: "agent", text: "Noted." }] }] }, "settle beside an answered card", "answered", withSent);
  ok({ items: [{ id: "lessons", stands: true }] }, "stands");
  assert.equal(applyPatch(answeredLessons(), { items: [{ id: "lessons", _delete: true }] }).items.length, 0, "_delete");
  ok({ items: [{ id: "lessons", kind: same.kind, title: same.title, body: same.body, rows: same.rows }] }, "an identical re-send");
  ok({ items: [{ id: "lessons", body: "Pick which to keep." }] }, "a body typo fix");
  assert.deepEqual(ok({ items: [{ id: "lessons", status: "reopened", rows: newRows }] }, "an explicit reopen", "reopened").rows, newRows);
  ok({ items: [{ id: "lessons", status: "open", rows: newRows }] }, "status open", "open");
  ok({ items: [{ id: "lessons", kind: "confirm", title: "Go on?", body: "Continue?" }] }, "a change of kind reopens on its own, so nothing is hidden", "open");
  // An identical re-send of lettered options: the stored keys came from letterOptions().
  const choice = applyPatch(wireState(), { items: [wireItem("choice", [{ text: "CSV" }, { text: "Excel" }])] });
  choice.items[0].status = "answered";
  choice.items[0].answer = { k: "A" };
  assert.equal(applyPatch(choice, { items: [wireItem("choice", [{ text: "CSV" }, { text: "Excel" }])] }).items[0].status, "answered");
});

test("readPatch: indented, minified, BOM and UTF-16 patches all read the same", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-readpatch-"));
  try {
    const patch = { title: "Café – résumé", items: [{ id: "q1", kind: "text", title: "Name" }] };
    const json = JSON.stringify(patch);
    const write = (name, buf) => {
      const p = path.join(dir, name);
      fs.writeFileSync(p, buf);
      return p;
    };
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(json, "utf16le")]);
    const be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(json, "utf16le").swap16()]);
    for (const [name, buf] of [
      ["minified.json", json],
      ["indented.json", JSON.stringify(patch, null, 4)],
      ["bom.json", "﻿" + json],
      ["le.json", le],
      ["be.json", be],
    ]) {
      assert.deepEqual(readPatch(write(name, buf)), { patch }, name);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("readPatch: a cut-off, a trailing comma and a missing brace name the line and column, show the spot and a caret", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-readpatch-"));
  try {
    const read = (text) => {
      const p = path.join(dir, "p.json");
      fs.writeFileSync(p, text);
      return readPatch(p);
    };
    const cases = {
      "a cut-off write": '{"title":"Audit export","items":[{"id":"q1","kind":"te',
      "a trailing comma": '{"title":"Audit",\n"items":[],\n}',
      "a missing brace": '{"title":"Audit","agent":{"status":"waiting"}',
    };
    for (const [what, text] of Object.entries(cases)) {
      const { error, patch } = read(text);
      assert.equal(patch, undefined, what);
      const lines = error.split("\n");
      assert.match(lines[0], /^line \d+, column \d+: \S/, `${what}: ${error}`);
      assert.equal(lines.length, 3, `${what}: the message, the excerpt, the caret`);
      assert.match(lines[2], /^ *\^$/, `${what}: a caret under the spot`);
      assert.ok(lines[1].length > 0 && lines[1].length <= 61, `${what}: an excerpt around the spot`);
    }
    const comma = read(cases["a trailing comma"]).error;
    assert.match(comma, /^line 3, column 1:/, "the trailing comma is reported on the closing brace's line");
    const cut = read(cases["a cut-off write"]).error;
    assert.match(cut, /^line 1, column \d+:/);
    assert.ok(cut.split("\n")[1].includes('"kind":"te'), "the excerpt shows where the write stopped");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("readPatch: empty input and a JSON array each get their own message", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-readpatch-"));
  try {
    const read = (text) => {
      const p = path.join(dir, "p.json");
      fs.writeFileSync(p, text);
      return readPatch(p).error;
    };
    const empty = read("  \n");
    const array = read("[1,2]");
    const nul = read("null");
    assert.match(empty, /empty/);
    assert.match(array, /one JSON object/);
    assert.match(array, /an array/);
    assert.match(nul, /null/);
    assert.notEqual(empty, array);
    assert.match(readPatch(path.join(dir, "missing.json")).error, /no such file/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Each rule break names the item id, the field and a "Like this:" fragment.
// The fragment is applied to the patch by `fix`, and the result must pass.
test("rule breaks name the item and field, and their Like this: passes validate() when applied", () => {
  const withFragment = (problem) => {
    const at = problem.indexOf("Like this: ");
    assert.ok(at > 0, `a Like this: in ${problem}`);
    return JSON.parse(problem.slice(at + "Like this: ".length));
  };
  const cases = [
    {
      what: "an unknown kind",
      patch: { items: [{ id: "q1", kind: "nope", title: "Pick one", body: "Which?" }] },
      start: /^item "q1" kind:/,
      fix: (p, like) => Object.assign(p.items[0], like),
    },
    {
      what: "an option with label",
      patch: { items: [{ id: "q1", kind: "choice", title: "Pick one", body: "Which?", options: [{ label: "CSV" }, { text: "Excel" }] }] },
      start: /^item "q1" options:/,
      fix: (p, like) => (p.items[0].options[0] = like),
    },
    {
      what: "two recommended options",
      patch: { items: [{ id: "q1", kind: "choice", title: "Pick one", body: "Which?", options: [{ text: "CSV", recommended: true }, { text: "Excel", recommended: true }] }] },
      start: /^item "q1" options:/,
      fix: (p, like) => (p.items[0].options = like),
    },
    {
      what: "a finish with a placeholder",
      patch: { finish: { headline: "Done", command: "/plan2code-<x>" } },
      start: /^finish\.command:/,
      fix: (p, like) => Object.assign(p.finish, like.finish),
    },
  ];
  for (const { what, patch, start, fix } of cases) {
    const problems = validate(applyPatch(wireState(), structuredClone(patch)));
    assert.equal(problems.length, 1, `${what}: ${JSON.stringify(problems)}`);
    assert.match(problems[0], start, what);
    const fixed = structuredClone(patch);
    fix(fixed, withFragment(problems[0]));
    assert.deepEqual(validate(applyPatch(wireState(), fixed)), [], `${what}: the Like this: passes`);
  }

  // An unanswered note: the person wrote in a thread and the patch settles without replying.
  const note = { ...wireItem("choice", [{ k: "A", text: "CSV" }]), thread: [{ who: "user", text: "Why?" }], submitted: { k: "A", at: "2026-01-01T00:00:00.000Z" } };
  const base = { ...wireState(), items: [note] };
  const stuck = validate(applyPatch(base, { settle: ["q1"] }));
  assert.equal(stuck.length, 1);
  assert.match(stuck[0], /^item "q1" thread:/);
  const like = withFragment(stuck[0]);
  assert.deepEqual(validate(applyPatch(base, { settle: ["q1"], items: [{ id: "q1", thread: like.thread.map((t) => ({ ...t, text: "Because." })) }] })), []);
});

test("a refused patch leaves state.json byte for byte as it was", () => {
  const s = openSession();
  try {
    const file = path.join(s.session, "state.json");
    const before = fs.readFileSync(file);
    const refused = [
      { items: [{ id: "q9", kind: "nope", title: "Pick one", body: "Which?" }] },
      { items: [{ id: "q9", kind: "choice", title: "Pick one", body: "Which?", options: [{ k: "A", text: "x" }, { text: "y" }] }] },
      { finish: { headline: "Done", command: "/plan2code-<x>" } },
    ];
    for (const patch of refused) {
      const res = postPatch(s, patch, { expectFail: true });
      assert.equal(res.status, 3, JSON.stringify(patch));
      assert.match(res.stderr, /Like this:/);
      assert.ok(fs.readFileSync(file).equals(before), "state.json is untouched");
    }
  } finally {
    cli(["stop", "--session", s.sid, "--force"]);
  }
});

test("whenWords writes how long ago, then the short date and time, against a fixed now", () => {
  const now = Date.parse("2026-11-15T21:42:00Z");
  const at = (offsetMs) => new Date(now - offsetMs).toISOString();
  const H = 3_600_000;
  const stamp = (ms) => new Date(now - ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  assert.equal(whenWords(at(6 * H), now), `6 h ago · ${stamp(6 * H)}`);
  assert.equal(whenWords(at(30_000), now).split(" · ")[0], "just now");
  assert.equal(whenWords(at(5 * 60_000), now).split(" · ")[0], "5 min ago");
  assert.equal(whenWords(at(26 * H), now).split(" · ")[0], "1 day ago");
  assert.equal(whenWords(at(5 * 24 * H), now).split(" · ")[0], "5 days ago");
  assert.equal(whenWords(at(42 * 24 * H), now).split(" · ")[0], "6 weeks ago");
  assert.equal(whenWords(at(120 * 24 * H), now).split(" · ")[0], "4 months ago");
  assert.equal(whenWords(at(800 * 24 * H), now).split(" · ")[0], "2 years ago");
  // A time ahead of the clock is just now, and nothing readable gives nothing.
  assert.equal(whenWords(at(-H), now).split(" · ")[0], "just now");
  for (const bad of ["", null, undefined, "not a date"]) assert.equal(whenWords(bad, now), "");
  // A different year names the year, and the full stamp is the title's.
  assert.match(whenWords(at(800 * 24 * H), now), /[0-9]{4}/);
  assert.equal(whenTitle(at(H)), new Date(now - H).toLocaleString());
  assert.equal(whenTitle("nope"), "");
  assert.equal(agoWords(59 * 60_000), "59 min ago");
});

/* ---------------------------------------------------------- What's New */

test("what's new: versions compare by number, not as text", () => {
  assert.equal(compareVersions("3.10.0", "3.9.9"), 1);
  assert.equal(compareVersions("3.3.0", "3.3.0"), 0);
  assert.equal(compareVersions("2.99.99", "3.0.0"), -1);
  assert.equal(isVersion("3.3.0"), true);
  for (const bad of ["3.3", "v3.3.0", "", null, 3, "3.3.0-beta"]) assert.equal(isVersion(bad), false, String(bad));
});

test("what's new: the plan shows each release since the one seen, marks quietly when none has notes, and leaves new people to the Welcome", () => {
  const list = [
    { version: "3.5.0", title: "Five", items: [] },
    { version: "3.3.0", title: "Three", items: [] },
    { version: "3.4.0", title: "Four", items: [] },
    { version: "9.0.0", title: "Future", items: [] },
  ];
  const plan = (seen, welcomeSeen, current) => whatsNewPlan({ seen, welcomeSeen, current, list });
  // Updated past two releases with notes: both, newest first, never a future one.
  assert.deepEqual(plan("3.3.0", true, "3.5.1").show.map((e) => e.version), ["3.5.0", "3.4.0"]);
  // Seen this version, or a newer one after a downgrade: nothing.
  assert.deepEqual(plan("3.5.1", true, "3.5.1"), {});
  assert.deepEqual(plan("3.6.0", true, "3.5.1"), {});
  // A patch with no notes since the one seen: marked without a word.
  assert.deepEqual(plan("3.5.0", true, "3.5.2"), { mark: true });
  // Never seen any: a new person (Welcome not yet seen) gets nothing here...
  assert.deepEqual(plan(undefined, false, "3.5.1"), {});
  // ...and someone updating from before What's New gets the latest note only.
  assert.deepEqual(plan(undefined, true, "3.5.1").show.map((e) => e.version), ["3.5.0"]);
  assert.deepEqual(plan("", true, "3.2.0"), { mark: true }, "nothing up to this version: a quiet mark");
  // No version known: nothing at all.
  assert.deepEqual(plan("3.3.0", true, null), {});
  assert.deepEqual(latestNotes("3.4.9", list).map((e) => e.version), ["3.4.0"]);
});

test("what's new: a patch's note travels with its minor release's for anyone who missed the minor one", () => {
  const list = [
    { version: "3.4.1", title: "Patch", items: [] },
    { version: "3.4.0", title: "Minor", items: [] },
    { version: "3.3.0", title: "Older", items: [] },
  ];
  const plan = (seen, current) => whatsNewPlan({ seen, welcomeSeen: true, current, list });
  // Updated from before What's New: the whole 3.4 line, newest first, not 3.3.
  assert.deepEqual(plan(undefined, "3.4.1").show.map((e) => e.version), ["3.4.1", "3.4.0"]);
  // Updated from 3.3.x: both 3.4 notes, as releases since the one seen.
  assert.deepEqual(plan("3.3.0", "3.4.1").show.map((e) => e.version), ["3.4.1", "3.4.0"]);
  // Already saw 3.4.0: only the patch's note.
  assert.deepEqual(plan("3.4.0", "3.4.1").show.map((e) => e.version), ["3.4.1"]);
  // Help's See what's new: the current line, and only up to the running version.
  assert.deepEqual(latestNotes("3.4.1", list).map((e) => e.version), ["3.4.1", "3.4.0"]);
  assert.deepEqual(latestNotes("3.4.0", list).map((e) => e.version), ["3.4.0"]);
  assert.deepEqual(latestNotes("3.3.5", list).map((e) => e.version), ["3.3.0"]);
});

test("what's new: every release note is well formed, newest first, and none is ahead of version.json", () => {
  const current = JSON.parse(fs.readFileSync(path.join(ROOT, "version.json"), "utf8")).version;
  const versions = WHATS_NEW.map((e) => e.version);
  assert.ok(versions.length > 0, "at least one release note");
  assert.deepEqual(versions, [...versions].sort((a, b) => compareVersions(b, a)), "newest first");
  assert.equal(new Set(versions).size, versions.length, "one note per version");
  assert.ok(compareVersions(versions[0], current) <= 0, `the newest note (${versions[0]}) is not ahead of version.json (${current})`);
  for (const entry of WHATS_NEW) {
    assert.ok(isVersion(entry.version), entry.version);
    assert.ok(typeof entry.title === "string" && entry.title.length > 0 && entry.title.length <= 60, `${entry.version} title`);
    assert.ok(Array.isArray(entry.items) && entry.items.length >= 1 && entry.items.length <= 6, `${entry.version}: one to six items`);
    for (const item of entry.items) {
      assert.ok(item.title && item.title.length <= 60, `${entry.version}: "${item.title}" is a short title`);
      assert.ok(item.text && item.text.length <= 260, `${entry.version}: "${item.title}" is a sentence or two`);
      assert.ok(item.action === undefined || Object.hasOwn(WHATS_NEW_ACTIONS, item.action), `${entry.version}: "${item.title}" names a known action`);
      assert.doesNotMatch(item.title + item.text, /\u2014/, "no em dashes in the page's voice");
    }
  }
});

// A minor release always has news to tell: without a note, everyone updating
// to it sees nothing. 3.4.0 was nearly released without one.
test("what's new: a minor release (x.y.0) in version.json has a release note", () => {
  const current = JSON.parse(fs.readFileSync(path.join(ROOT, "version.json"), "utf8")).version;
  if (!/^\d+\.\d+\.0$/.test(current)) return;
  assert.ok(
    WHATS_NEW.some((e) => e.version === current),
    `version.json is ${current}, a minor release, but WHATS_NEW in src/web-console/public/whats-new.js has no entry for it: add one from the CHANGELOG's Highlights`,
  );
});

test("cardModel layers a pattern over the background, takes only data: art and keeps generic fonts unquoted", () => {
  const art = (name) => `data:image/svg+xml;charset=utf-8,${name}`;
  const entry = {
    id: "yours/art.json",
    card: {
      light: { bg: "#ffffff", pattern: art("dots"), background: art("hills"), corner: "https://x.test/a.svg" },
      headingFont: "monospace",
      textFont: "system-ui",
      textFace: null,
    },
  };
  const model = cardModel(entry, "light");
  assert.equal(model.art.image, `url("${art("dots")}"), url("${art("hills")}")`);
  assert.equal(model.art.size, "auto, cover");
  assert.equal(model.art.repeat, "repeat, no-repeat");
  assert.equal(model.art.position, "0 0, center");
  assert.equal(model.corner, "none");
  assert.equal(model.bgImage, "none");
  assert.equal(model.headingFont, "monospace");
  assert.equal(model.textFont, "system-ui");
});

test("sort card: staged picks that no longer fit a re-posted card are dropped, the note kept", () => {
  const item = { id: "s", kind: "sort", spots: ["AGENTS.md"], rows: [{ id: "a", choices: ["leave", "delete"] }] };
  const staged = (sorted) => ({ s: { type: "answer", kind: "sort", sorted, text: "note" } });
  assert.deepEqual(pruneStaged([item], staged([{ id: "a", choice: "leave" }])).dropped, []);
  for (const sorted of [[{ id: "a", choice: "repo" }], [{ id: "b", choice: "leave" }], [{ id: "a", choice: "leave", spot: "x.md" }]]) {
    const out = pruneStaged([item], staged(sorted));
    assert.deepEqual(out.dropped, ["s"]);
    assert.deepEqual(out.staged.s, { type: "answer", kind: "sort", text: "note" });
  }
});
