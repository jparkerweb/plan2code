// Web console tests, favicon, update check, help and page-source pins.
// Run with: node --test scripts/test-web-console-source.mjs
//
// Shared setup (a per-process console home, the CLI runner, fixtures) lives in
// web-console-test-helpers.mjs; see the comment at its top.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// The page's pure answer-shaping logic. app.js itself cannot be imported here
// (it touches `document` at module scope and starts a session on import), which
// is exactly why this lives in its own file.
import { cardAvailability, SKILL_CATALOG } from "../src/web-console/public/answers.js";
import { SKILLS } from "../src/web-console/public/skills.js";
import { HELP_TABS } from "../src/web-console/public/help.js";
import { PREFS_TABS } from "../src/web-console/public/prefs.js";
import { SERVABLE } from "../src/web-console/static.mjs";
import { FAVICON_BODY, FAVICON_COLORS, faviconState, faviconSvg } from "../src/web-console/public/favicon.js";
import {
  CACHE_MS,
  RELEASES_URL,
  REPO_URL,
  checkForUpdate,
  compareVersions,
  latestTag,
} from "../src/web-console/update-check.mjs";
import { runHint } from "../src/web-console/public/render.js";
import { applyPatch } from "../src/web-console/patches.mjs";
import { ROOT, cli, helpTemplate, sessionUrl } from "./web-console-test-helpers.mjs";
import { joinedCss } from "./css-helpers.mjs";

test("favicon: the dot follows the status line -- busy, ready, attention, plain", () => {
  // Anything with the spinning ring is busy, even a finished screen opening the dashboard.
  assert.equal(faviconState({ mood: "work", spin: true }), "busy");
  // Pointing is the person's move, a finished screen with a press on offer too.
  assert.equal(faviconState({ mood: "point" }), "ready");
  // A working mood without the ring is the stale line; adrift (a finished
  // screen's stranded press among them) and gone need a look too.
  assert.equal(faviconState({ mood: "work" }), "attention");
  assert.equal(faviconState({ mood: "adrift" }), "attention");
  assert.equal(faviconState({ mood: "gone" }), "attention");
  assert.equal(faviconState({ mood: "happy" }), "plain");
  // All done or paused, nothing left to press.
  assert.equal(faviconState({ mood: "done" }), "plain");
  assert.equal(faviconState(), "plain");
});

test("favicon: every variant is the served Planny plus a bottom bar, busy dashed and the rest solid", () => {
  const served = fs.readFileSync(path.join(ROOT, "src", "web-console", "public", "favicon.svg"), "utf8");
  const squash = (s) => s.replace(/\s+/g, " ").trim();
  assert.ok(squash(served).includes(squash(FAVICON_BODY)), "FAVICON_BODY is the drawing in public/favicon.svg");
  assert.equal(squash(faviconSvg("plain")), squash(served), "plain is the served file");
  for (const [state, color] of Object.entries(FAVICON_COLORS)) {
    const svg = faviconSvg(state);
    assert.ok(squash(svg).includes(squash(FAVICON_BODY)), state);
    assert.ok(svg.includes('y="27"'), `${state} has the bottom bar`);
    if (state === "busy") {
      // Dashed, not solid: pattern carries the difference as well as color.
      assert.ok(svg.includes(`stroke="${color}"`) && svg.includes("stroke-dasharray"), "busy is a dashed bar");
      assert.ok(!svg.includes(`fill="${color}"`), "busy is never a solid bar");
    } else {
      assert.ok(svg.includes(`fill="${color}"`), `${state} bar is solid ${color}`);
      assert.ok(!svg.includes("stroke-dasharray"), `${state} is not dashed`);
    }
  }
  assert.equal(new Set(Object.values(FAVICON_COLORS)).size, 3, "three distinct colors");
});

test("runHint: command words (git included) get the hint, the rest nothing", () => {
  assert.equal(runHint("git add -A && git commit -m \"x\""), "hint");
  assert.equal(runHint("\n\ngit status\n"), "hint");
  assert.equal(runHint("git"), "hint");
  assert.equal(runHint("node install.js --build-skills"), "hint");
  assert.equal(runHint("docker compose up"), "hint");
  assert.equal(runHint("#!/bin/bash\necho hi"), "hint");
  assert.equal(runHint("pws run.ps1"), null);
  assert.equal(runHint("/plan2code-3-implement specs/x/overview.md"), null);
  assert.equal(runHint("/plan2code"), null);
  assert.equal(runHint('{"a": 1}'), null);
  assert.equal(runHint("some prose, not a command"), null);
  assert.equal(runHint(""), null);
  assert.equal(runHint(null), null);
  // The first non-empty line decides: a git line after a blank one hints.
  assert.equal(runHint("   \ngit commit -m \"x\"\n"), "hint");
});

test("a reused item id does not inherit the previous answer's submitted record", async () => {
  const { applyPatch } = await import("../src/web-console/patches.mjs");
  const before = { items: [{ id: "q7", kind: "choice", title: "A", body: "old", status: "open", submitted: { at: "t", text: "old answer" } }] };
  const reworded = applyPatch(before, { items: [{ id: "q7", kind: "choice", title: "B", body: "new", status: "open" }] });
  assert.equal(reworded.items[0].submitted, undefined);
  assert.equal(reworded.items[0].status, "open");
  // Settling or threading the same question keeps the record.
  assert.ok(applyPatch(before, { items: [{ id: "q7", status: "answered", answer: { k: "A" } }] }).items[0].submitted);
  // A settled question with a typo fixed stays settled.
  const settled = { items: [{ id: "q7", kind: "choice", title: "A", body: "old", status: "answered", answer: { k: "A" }, submitted: { at: "t", k: "A" } }] };
  const edited = applyPatch(settled, { items: [{ id: "q7", body: "old, fixed" }] }).items[0];
  assert.deepEqual([edited.status, edited.answer, !!edited.submitted], ["answered", { k: "A" }, true]);
  assert.ok(applyPatch(before, { items: [{ id: "q7", thread: [{ who: "agent", text: "hi" }] }] }).items[0].submitted);
  // A settled id reused for a different kind of question opens as a new one, even with no status in the patch.
  const swapped = applyPatch(settled, { items: [{ id: "q7", kind: "confirm", title: "C", body: "new" }] }).items[0];
  assert.deepEqual([swapped.status, swapped.answer, swapped.submitted], ["open", undefined, undefined]);
});

test("unansweredChat lists delivered Quick questions that still have no reply", async () => {
  const { unansweredChat, appendChat, writeCursor } = await import("../src/web-console/inbox.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-chat-"));
  appendChat(dir, { kind: "reset", conversation: 1, workflow: "dashboard", reason: "start" });
  appendChat(dir, { kind: "message", conversation: 1, text: "run it" });
  assert.deepEqual(unansweredChat(dir, {}), [], "not handed over yet, so not owed");
  writeCursor(dir, 2);
  assert.deepEqual(unansweredChat(dir, {}), [2]);
  assert.deepEqual(unansweredChat(dir, { chat: { replies: [{ id: "r2", re: 2, conversation: 1, md: "done" }] } }), []);
});

/* ------------------------------------------------------- update check */

const REPO_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "version.json"), "utf8")).version;

test("update check: compareVersions orders X.Y.Z numerically and refuses anything else", () => {
  assert.equal(compareVersions("2.4.3", "2.4.3"), 0);
  assert.equal(compareVersions("2.4.3", "2.5.0"), -1);
  assert.equal(compareVersions("3.0.0", "2.99.99"), 1);
  assert.equal(compareVersions("2.10.0", "2.9.9"), 1, "numeric, not string, order");
  for (const bad of ["2.4", "v2.4.3", "", undefined, "2.4.3-rc1"]) {
    assert.equal(compareVersions(bad, "2.4.3"), null, String(bad));
    assert.equal(compareVersions("2.4.3", bad), null, String(bad));
  }
});

test("update check: latestTag picks the highest vX.Y.Z, skipping peeled and non-release tags", () => {
  const out = [
    "aaa\trefs/tags/v2.4.3",
    "bbb\trefs/tags/v2.4.3^{}",
    "ccc\trefs/tags/v2.10.0",
    "ddd\trefs/tags/v2.10.0^{}",
    "eee\trefs/tags/v2.9.9",
    "fff\trefs/tags/v3.0.0-rc1",
    "ggg\trefs/tags/release-4",
    "hhh\trefs/tags/v9.0.0^{}",
  ].join("\n");
  assert.equal(latestTag(out), "2.10.0");
  assert.equal(latestTag(out.replace(/\n/g, "\r\n")), "2.10.0", "CRLF output");
  assert.equal(latestTag("fff\trefs/tags/v3.0.0-rc1\nggg\trefs/tags/release-4"), null);
  assert.equal(latestTag(""), null);
  assert.equal(latestTag(null), null);
  assert.equal(latestTag(42), null);
});

test("update check: the cache is reused for an hour, failures included, and rebuilt when stale or corrupt", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-update-"));
  const cacheFile = path.join(dir, "nested", "update-check.json");
  const now = 1_800_000_000_000;
  let calls = 0;
  const tags = (v) => async () => {
    calls++;
    return `abc\trefs/tags/v${v}\n`;
  };
  const read = () => JSON.parse(fs.readFileSync(cacheFile, "utf8"));
  try {
    // No cache: asks, and writes what it found.
    assert.deepEqual(await checkForUpdate({ installed: "2.4.3", cacheFile, now, run: tags("2.5.0") }), {
      installed: "2.4.3",
      latest: "2.5.0",
      updateAvailable: true,
    });
    assert.equal(calls, 1);
    assert.deepEqual(read(), { checkedAt: now, latest: "2.5.0" });

    // Fresh: the runner is not called.
    const fresh = await checkForUpdate({ installed: "2.4.3", cacheFile, now: now + CACHE_MS - 1, run: tags("9.9.9") });
    assert.equal(fresh.latest, "2.5.0");
    assert.equal(calls, 1);

    // Equal or newer installed: no update.
    assert.equal((await checkForUpdate({ installed: "2.5.0", cacheFile, now, run: tags("9.9.9") })).updateAvailable, false);
    assert.equal((await checkForUpdate({ installed: "2.6.0", cacheFile, now, run: tags("9.9.9") })).updateAvailable, false);
    assert.equal(calls, 1);

    // Stale: asks again and rewrites.
    const stale = await checkForUpdate({ installed: "2.4.3", cacheFile, now: now + CACHE_MS, run: tags("2.6.0") });
    assert.equal(stale.latest, "2.6.0");
    assert.equal(calls, 2);
    assert.equal(read().checkedAt, now + CACHE_MS);

    // Corrupt: treated as stale.
    fs.writeFileSync(cacheFile, "{not json");
    assert.equal((await checkForUpdate({ installed: "2.4.3", cacheFile, now, run: tags("2.7.0") })).latest, "2.7.0");
    assert.equal(calls, 3);

    // A failed lookup is cached as null, and not retried within the hour.
    fs.rmSync(cacheFile);
    const failed = async () => {
      calls++;
      return null;
    };
    assert.equal(await checkForUpdate({ installed: "2.4.3", cacheFile, now, run: failed }), null);
    assert.equal(calls, 4);
    assert.deepEqual(read(), { checkedAt: now, latest: null });
    assert.equal(await checkForUpdate({ installed: "2.4.3", cacheFile, now: now + 1000, run: tags("9.9.9") }), null);
    assert.equal(calls, 4, "the cached failure is reused");

    // A runner that throws, or an unknown installed version, is null, never a throw.
    fs.rmSync(cacheFile);
    const boom = async () => {
      throw new Error("boom");
    };
    assert.equal(await checkForUpdate({ installed: "2.4.3", cacheFile, now, run: boom }), null);
    assert.equal(await checkForUpdate({ installed: "dev", cacheFile, now: now + CACHE_MS * 2, run: tags("2.5.0") }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("update check: the repo and Releases URLs are the plan2code repo's", () => {
  assert.equal(REPO_URL, "https://github.com/jparkerweb/plan2code.git");
  assert.equal(RELEASES_URL, "https://github.com/jparkerweb/plan2code/releases/");
});

test("update check: the frame carries update only when a newer release is cached, and /version names latest", async () => {
  const newer = `${Number(REPO_VERSION.split(".")[0]) + 1}.0.0`;
  for (const [latest, expectUpdate] of [
    [newer, true],
    [REPO_VERSION, false],
  ]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-update-frame-"));
    const env = { PLAN2CODE_CONSOLE_HOME: home, PLAN2CODE_MODELS_DIR: path.join(home, "plan2code") };
    fs.writeFileSync(path.join(home, "update-check.json"), JSON.stringify({ checkedAt: Date.now(), latest }));
    const res = cli(["open", "--no-open", "--workflow", "dashboard"], { env });
    const s = sessionUrl(res.json.url);
    const get = async (pathname) =>
      (await fetch(`${s.base}${pathname}`, { headers: { cookie: s.cookie, connection: "close" } })).json();
    try {
      // The check answers just after boot; give it a moment either way.
      let frame;
      for (let i = 0; i < 20; i++) {
        frame = await get("/state");
        if (frame.update) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      if (expectUpdate) {
        assert.deepEqual(frame.update, { installed: REPO_VERSION, latest: newer });
      } else {
        assert.equal("update" in frame, false, "no update key when the installed version is current");
      }
      assert.deepEqual(await get("/version"), { version: REPO_VERSION, latest });
    } finally {
      cli(["stop", "--session", res.json.sid, "--force"], { env });
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
});

test("stop modal: handoff choice first, plain stop second, Keep going last, styled and wired", () => {
  const web = (f) => fs.readFileSync(path.join(ROOT, "src", "web-console", "public", f), "utf8");
  const html = web("index.html");
  const css = joinedCss();
  const dialog = html.match(/<dialog class="modal" id="stop-modal"[^>]*>([\s\S]*?)<\/dialog>/);
  assert.ok(dialog, "index.html has the stop modal");
  const body = dialog[1];
  const at = (id) => body.indexOf(`id="${id}"`);
  assert.ok(at("stop-handoff") >= 0 && at("stop-handoff") < at("stop-go") && at("stop-go") < at("stop-cancel"), "handoff, plain stop, Keep going, in that order");
  assert.ok(body.includes("Stop with a handoff") && body.includes("Just stop and save"));
  assert.doesNotMatch(body, /\sstyle=|<script/i);
  assert.match(css, /\.stop-choice/, "app.css styles the choices");
  assert.match(css, /\.stop-choice:focus-visible/, "and gives them a focus outline");
  const help = helpTemplate().match(/<section class="help-panel" data-tab="finishing">([\s\S]*?)<\/section>/);
  assert.ok(help && help[1].includes("Stop with a handoff") && help[1].includes("Just stop and save") && help[1].includes("~/.plan2code/handoffs/"), "Help names both choices and where handoffs land");
});

// The dashboard's handoff chips, preview and their four actions. What they
// do on the page is held by the page tests in test-web-console-page-dashboard.mjs;
// this keeps the style, the modal markup and the Help.
test("dashboard handoffs: the style, the read dialog and the delete warning ship, and Help explains the chips", () => {
  const web = (f) => fs.readFileSync(path.join(ROOT, "src", "web-console", "public", f), "utf8");
  const css = joinedCss();
  const html = web("index.html");

  assert.match(css, /\.spec-chip\.is-handoff/, "app.css styles handoff chips");
  assert.match(css, /\.handoff-preview\b/, "and the preview panel");

  const modal = html.match(/<dialog class="modal handoff-read" id="handoff-modal"[^>]*>([\s\S]*?)<\/dialog>/);
  assert.ok(modal, "index.html has #handoff-modal");
  assert.doesNotMatch(modal[1], /\sstyle=|<script/i);
  assert.ok(html.includes('id="delete-warn-handoff"'), "the delete dialog carries the handoff warning");

  const panel = helpTemplate().match(/<section class="help-panel" data-tab="dashboard">([\s\S]*?)<\/section>/);
  assert.ok(panel && panel[1].includes("Pick it up here") && panel[1].includes("30-day sweep"), "Help explains handoff chips");
});

// The sign-off card: Approve comes before Show me it working, and an unpicked
// approve verdict is outlined in the accent.
test("sign-off: approve leads show, and the approve button wears the accent", () => {
  const doc = (f) => fs.readFileSync(path.join(ROOT, "src", "web-console", f), "utf8");
  for (const f of ["notes/implement.md", "building-review.md"]) {
    const text = doc(f);
    const approve = text.indexOf('{"id":"approve","label":"Approve this phase"}');
    const show = text.indexOf('{"id":"show","label":"Show me it working"}');
    assert.ok(approve > 0 && show > approve, `${f} lists Approve this phase before Show me it working`);
  }
  assert.match(joinedCss(), /\.btn\.is-approve\s*\{[^}]*border-color:\s*var\(--accent\)/, "is-approve borders in the accent");
});

// A fixed bug's chip: a visible Delete, one confirm, and "bug fixed" said once.
// What the fixed bug's chip and Delete do on the page is held by the page tests
// in test-web-console-page-dashboard.mjs; this keeps the style and the Help.
test("bug fixed delete: the Delete button is styled and Help explains the one confirm", () => {
  const web = (f) => fs.readFileSync(path.join(ROOT, "src", "web-console", "public", f), "utf8");
  const css = joinedCss();
  assert.match(css, /\.spec-chip-del-label\s*\{/, "app.css styles the Delete button");
  assert.match(css, /\.spec-chip-del-label:focus-visible/, "and gives it a focus outline");

  const panel = helpTemplate().match(/<section class="help-panel" data-tab="dashboard">([\s\S]*?)<\/section>/);
  assert.ok(panel && /fixed\s+bug[\s\S]*?Delete[\s\S]*?one\s+confirm/i.test(panel[1]), "Help says a fixed bug has its own Delete and needs one confirm");
});

test("update banner: the modal is in the page, with the exact command and no inline styles or scripts", () => {
  const html = fs.readFileSync(path.join(ROOT, "src", "web-console", "public", "index.html"), "utf8");
  const dash = fs.readFileSync(path.join(ROOT, "src", "web-console", "public", "screens", "dashboard.js"), "utf8");
  const dialog = html.match(/<dialog class="modal" id="update-modal" aria-labelledby="update-title">([\s\S]*?)<\/dialog>/);
  assert.ok(dialog, "index.html has the update modal");
  assert.doesNotMatch(dialog[1], /\sstyle=/);
  assert.doesNotMatch(dialog[1], /<script/i);
  const panel = helpTemplate().match(/<section class="help-panel" data-tab="dashboard">([\s\S]*?)<\/section>/);
  assert.ok(panel, "the help has a dashboard topic");
  assert.match(panel[1], /Update available/, "the dashboard topic explains the banner");
  assert.doesNotMatch(panel[1], /\sstyle=/);
  assert.doesNotMatch(panel[1], /<script/i);
  assert.ok(dash.includes('"npx --allow-git=all git+https://github.com/jparkerweb/plan2code.git#release"'), "the dashboard copies the exact command");
  // One sentence and the command up front; the rest sits in a closed details element.
  assert.match(dialog[1], /<details class="update-more" id="update-more">\s*<summary>Command not found, or nothing happened\?<\/summary>/);
  assert.ok(dialog[1].indexOf("update-command") < dialog[1].indexOf("<details"), "the command comes before the disclosure");
  assert.ok(dialog[1].indexOf("git ls-remote") > dialog[1].indexOf("<details"), "the ls-remote note is inside the disclosure");
});

test("update banner: built only on the dashboard, dismissed per session, and Help's version links to Releases", () => {
  const dash = fs.readFileSync(path.join(ROOT, "src", "web-console", "public", "screens", "dashboard.js"), "utf8");
  const render = fs.readFileSync(path.join(ROOT, "src", "web-console", "public", "render.js"), "utf8");
  assert.match(dash, /"p2c-update-dismissed:" \+ page\.S\.sid/, "the dismissal is keyed by the session id");
  assert.match(render, /const RELEASES_URL = "https:\/\/github\.com\/jparkerweb\/plan2code\/releases\/";/);
  assert.match(render, /\.rel = "noopener noreferrer";/);
});

// The Changelog card sits left of Git, which sits left of Handoff, the last
// card. It is always clickable, and a launch from it resumes the session under
// its own workflow.
test("the Changelog card comes just before Git, Handoff is second to last, Themes is last, and Changelog is always on", () => {
  // The card order is skills.js's order.
  const skills = SKILLS.filter((s) => s.card).map((s) => s.skill);
  assert.equal(skills.indexOf("plan2code-changelog") + 1, skills.indexOf("plan2code-git"), "Changelog sits just before Git");
  assert.equal(skills.indexOf("plan2code-git") + 1, skills.indexOf("plan2code-handoff"), "Git sits just before Handoff");
  assert.equal(skills.at(-2), "plan2code-handoff", "Handoff is second to last");
  assert.equal(skills.at(-1), "plan2code-themes", "Themes is last");
  const entry = SKILL_CATALOG.find((e) => e.skill === "plan2code-changelog");
  assert.equal(entry.workflow, "changelog");
  assert.equal(entry.command, "/plan2code-changelog");
  for (const scan of [{ hasAgents: true, isGit: false }, { hasAgents: false }, null]) {
    assert.equal(cardAvailability(entry, scan, null).on, true);
  }
});

/* ------------------------------------------- getting started: stuck help and the finished screen */

const EM = String.fromCharCode(0x2014);
const publicSource = (name) => fs.readFileSync(path.join(ROOT, "src", "web-console", "public", name), "utf8");

test("help: the stuck tab is second, with a callout and four symptom rows before the diagram", () => {
  assert.equal(HELP_TABS[0].id, "about");
  assert.equal(HELP_TABS[1].id, "stuck");
  const tpl = helpTemplate();
  const panel = tpl.match(/<section class="help-panel" data-tab="stuck">([\s\S]*?)<\/section>/)[1];
  assert.match(panel, /<div class="callout is-stage help-callout" role="note">/);
  assert.match(panel, /Check this first/);
  assert.match(panel, /look at your terminal/);
  assert.equal((panel.match(/class="help-row"/g) || []).length, 4, "four symptom rows");
  for (const part of ["You see", "Likely cause", "Do this"]) {
    assert.equal((panel.match(new RegExp(`<dt>${part}</dt>`, "g")) || []).length, 4, `each row has "${part}"`);
  }
  assert.ok(panel.indexOf("help-rows") < panel.indexOf("help-figure"), "the rows come before the diagram");
  assert.match(panel, /<svg class="help-callout-icon"[^>]*aria-hidden="true"/, "the icon is decoration");
});

test("help: privacy names the handoffs folder and preferences says Cleanup never offers it", () => {
  const tpl = helpTemplate();
  const privacy = tpl.match(/<section class="help-panel" data-tab="privacy">([\s\S]*?)<\/section>/)[1];
  const kept = privacy.slice(privacy.indexOf("<h4>What is kept, and where</h4>"));
  assert.match(kept, /(<code>)?~\/\.plan2code\/handoffs\/(<\/code>)?/, "privacy lists ~/.plan2code/handoffs/");
  assert.doesNotMatch(
    kept,
    /Everything lives under\s+<code>~\/\.plan2code\/console\/<\/code>/,
    "the lead no longer says everything lives under the console folder"
  );
  const prefs = tpl.match(/<section class="help-panel" data-tab="prefs">([\s\S]*?)<\/section>/)[1];
  const cleanup = prefs.slice(prefs.indexOf("<strong>Cleanup</strong>"), prefs.indexOf("<strong>Reset this tab</strong>"));
  assert.match(cleanup, /handoffs/, "the Cleanup text names the handoffs folder");
  assert.match(cleanup, /never\s+offered/, "the Cleanup text says the handoffs folder is never offered for removal");
});

test("help: the stuck tab is second, and openHelpOn only opens a tab that exists", () => {
  const app = publicSource("screens/help-dialog.js");
  assert.equal(HELP_TABS.findIndex((t) => t.id === "stuck"), 1, "the stuck tab is second");
  const opener = app.match(/function openHelpOn\(id\) \{([\s\S]*?)\n\}/);
  assert.ok(opener, "help-dialog.js has openHelpOn");
  assert.match(opener[1], /HELP_TABS\.some\(/, "openHelpOn only opens a tab that exists");
});

// A link that names a topic Help lacks falls back to wherever Help opened, so
// each loop's "How it works" link must open a topic of its own that exists.
test("help: each loop's link opens its own Help topic", () => {
  const ids = HELP_TABS.map((t) => t.id);
  assert.ok(ids.includes("review-loop"), "Help has a Review Loop topic");
  assert.equal(HELP_TABS[ids.indexOf("review-loop")].label, "Review Loop");
  const setup = publicSource("screens/review-loop-setup.js");
  assert.match(setup, /"How the Review Loop works"/, "the Review Loop setup screen names its own loop");
  assert.match(setup, /openHelpOn\("review-loop"\)/, "the Review Loop setup screen opens Review Loop");
  assert.doesNotMatch(setup, /openHelpOn\("loop"\)/, "the Review Loop setup screen never opens Implementation Loop");
  assert.match(publicSource("screens/loop-setup.js"), /openHelpOn\("loop"\)/, "the Implementation Loop setup still opens Implementation Loop");
});

test("models: the page's built-in rows match the shipped agent list's builtins", () => {
  const app = publicSource("screens/agents/agents-data.js");
  const list = (src) => JSON.parse(src.match(/const MODEL_CLIS = (\[[^\]]*\]);/)[1]);
  // routes.mjs no longer carries a literal MODEL_CLIS: both sides read the
  // builtin ids from the shipped agent list (agent-lookup.mjs).
  const shipped = JSON.parse(fs.readFileSync(path.join(ROOT, "src", "launcher", "agents.json"), "utf8"));
  const builtinIds = shipped.agents.filter((a) => a.kind === "builtin").map((a) => a.id);
  assert.deepEqual(list(app), builtinIds, "the page's rows match the shipped builtins");
  assert.ok(!/for \(const cli of \["claude", "devin"\]\)/.test(app), "no loop over a hard-coded pair");
  assert.match(app, /\.\.\.MODEL_CLIS\.map\(\(cli\) => \(\{\s*key: "cli:" \+ cli,/, "the table draws a built-in row per MODEL_CLIS entry");
  const names = app.match(/const BUILT_IN = \{([^}]*)\};/)[1];
  for (const cli of list(app)) assert.match(names, new RegExp(`\\b${cli}: "`), `${cli} has a name in the table`);
  assert.ok(!publicSource("index.html").includes("models-tab-"), "the separate Models toggles are gone");
  const models = JSON.parse(fs.readFileSync(path.join(ROOT, "src", "launcher", "models.json"), "utf8"));
  for (const cli of list(app)) assert.ok(Array.isArray(models[cli]), `the launcher's models.json has ${cli}`);
});

test("getting started: the new help, status and finished-screen strings carry no em dash", () => {
  const tpl = helpTemplate();
  const stuck = tpl.match(/<section class="help-panel" data-tab="stuck">([\s\S]*?)<\/section>/)[1];
  const fresh = stuck.slice(0, stuck.indexOf("<h4>Not running, or not connected?</h4>"));
  assert.ok(!fresh.includes(EM), "the callout and rows have no em dash");
});

// Every relative module a file pulls in, as `{ file, dynamic, names }`: static
// `import`/`export ... from` lines, and `import("./x")` calls with the names
// destructured from them when the call reads `const { a, b } = await import(...)`.
function relativeImports(file) {
  const text = fs.readFileSync(file, "utf8");
  const found = [];
  for (const m of text.matchAll(/(?:^|[\s;])(?:import|export)\s+(?:[^"';]*?\sfrom\s+)?["'](\.{1,2}\/[^"']+)["']/g)) {
    found.push({ file: path.resolve(path.dirname(file), m[1]), dynamic: false, names: null });
  }
  for (const m of text.matchAll(/(?:const\s*\{([^}]*)\}\s*=\s*await\s+)?import\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g)) {
    const names = m[1] ? m[1].split(",").map((n) => n.trim().split(/\s*:\s*/)[0]).filter(Boolean) : null;
    found.push({ file: path.resolve(path.dirname(file), m[2]), dynamic: true, names, from: file });
  }
  return found;
}

test("no agent CLI module imports notepads.mjs, directly or through a module it imports", () => {
  const dir = path.join(ROOT, "src", "web-console");
  const store = path.join(dir, "notepads.mjs");
  const starts = ["console.mjs", ...fs.readdirSync(dir).filter((n) => /^cmd-.*\.mjs$/.test(n))].map((n) => path.join(dir, n));
  assert.ok(starts.length > 1, "found the agent CLI's modules");
  const seen = new Set();
  const lazy = [];
  const queue = [...starts];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file) || !fs.existsSync(file)) continue;
    seen.add(file);
    for (const dep of relativeImports(file)) {
      if (dep.file === store) {
        assert.ok(dep.dynamic, `${path.relative(ROOT, file)} imports notepads.mjs at the top`);
        lazy.push(dep);
      } else queue.push(dep.file);
    }
  }
  assert.ok(seen.size > 5, "walked the import graph");
  assert.equal(seen.has(store), false, "the store is never loaded at the top of an agent-side module");
  // The one way in is Cleanup (User Preferences, reached only through the
  // page's /cleanup route), which lists stale notepads and removes one whole,
  // never reading a note's text.
  for (const dep of lazy) {
    assert.equal(path.basename(dep.from), "sessions.mjs", "only Cleanup loads the store, lazily");
    assert.ok(dep.names && dep.names.every((n) => n === "staleNotepads" || n === "removeNotepad"), `Cleanup takes only staleNotepads and removeNotepad, not ${dep.names}`);
  }
});

test("the board modules never import notepads.mjs, directly or through a module they import", () => {
  const dir = path.join(ROOT, "src", "web-console");
  const store = path.join(dir, "notepads.mjs");
  for (const file of ["board-store.mjs", "board-moves.mjs", "board-places.mjs", "board-send.mjs", "project-files.mjs", "page-frame.mjs", "public/canvas/board-core.js"]) {
    const seen = new Set();
    const queue = [path.join(dir, file)];
    while (queue.length) {
      const next = queue.shift();
      if (seen.has(next) || !fs.existsSync(next)) continue;
      seen.add(next);
      // Cleanup's lazy import is the one allowed way in, which the test above holds to.
      queue.push(...relativeImports(next).filter((dep) => !(dep.dynamic && dep.file === store && path.basename(dep.from) === "sessions.mjs")).map((dep) => dep.file));
    }
    assert.ok(seen.size > 0, `${file} was read`);
    assert.equal(seen.has(store), false, file);
  }
});

test("prefs: the dialog is five tab panels in PREFS_TABS order, each section in the one panel that lists it", () => {
  const html = publicSource("index.html");
  const dialog = html.match(/<dialog class="modal looks prefs" id="looks-modal"[^>]*>([\s\S]*?)<\/dialog>/)[1];
  assert.match(dialog, /<div id="prefs-tabs" class="prefs-tabs" role="tablist"/, "a tablist for the tabs");
  const panels = [...dialog.matchAll(/<section class="prefs-panel" data-tab="([^"]+)">([\s\S]*?)<\/section>/g)];
  assert.deepEqual(panels.map((m) => m[1]), PREFS_TABS.map((t) => t.id), "one panel per tab, in order");
  const everywhere = [...dialog.matchAll(/data-section="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(everywhere).size, everywhere.length, "no section appears twice");
  for (const [, id, body] of panels) {
    const inPanel = [...body.matchAll(/data-section="([^"]+)"/g)].map((m) => m[1]);
    const listed = PREFS_TABS.find((t) => t.id === id).sections;
    assert.deepEqual(inPanel, [...listed], `${id} holds ${listed.join(", ")} in that order`);
  }
});

test("prefs: the new modules are served and preloaded, and Preferences' styles leave the shared classes alone", () => {
  const html = publicSource("index.html");
  for (const m of [
    "tabs.js",
    "prefs.js",
    "subagents-table.js",
    "screens/prefs-dialog.js",
    "screens/agents-view.js",
    "screens/agents/agents-data.js",
    "screens/agents/agents-list-editor.js",
    "screens/agents/agents-summary.js",
    "screens/agents/agents-form.js",
  ]) {
    assert.ok(SERVABLE.has(m), `${m} is servable`);
    assert.ok(html.includes(`rel="modulepreload" href="${m}"`), `the page preloads ${m}`);
  }
  for (const sheet of ["styles/prefs.css", "styles/agents.css"]) {
    const css = publicSource(sheet);
    for (const cls of ["looks", "looks-row", "modal-ranges"]) {
      assert.ok(!new RegExp(`\\.${cls}(?![\\w-])`).test(css), `${sheet} does not style .${cls} (other dialogs share it)`);
    }
  }
});

test("prefs: Help and the readme name every tab and section, and the dialog's unused fieldset classes stay gone", () => {
  const prefs = helpTemplate().match(/<section class="help-panel" data-tab="prefs">([\s\S]*?)<\/section>/)[1];
  // The help topic writes "&" as "&amp;". Each section is named in bold, so a
  // tab label such as "Sounds & activities" does not count for "Sounds".
  const helpText = prefs.replace(/&amp;/g, "&");
  const sections = ["Theme", "Card width", "Highlight color", "Role", "Models", "Agents", "Cleanup", "Desktop app", "Sounds", "Activities"];
  for (const name of [...PREFS_TABS.map((t) => t.label), ...sections]) {
    assert.ok(helpText.includes(`<strong>${name}</strong>`), `the prefs help topic names ${name}`);
  }
  // Only the readme's own User Preferences section counts, up to the next "## " heading.
  const readme = fs.readFileSync(path.join(ROOT, ".readme", "web-console.md"), "utf8");
  const start = readme.indexOf("\n## User Preferences\n");
  assert.ok(start >= 0, ".readme/web-console.md has a User Preferences section");
  const end = readme.indexOf("\n## ", start + 1);
  const section = readme.slice(start, end < 0 ? undefined : end);
  for (const heading of ["### Agents & models", "### System"]) {
    assert.ok(section.includes(`\n${heading}\n`), `the readme's User Preferences section has ${heading}`);
  }
  for (const name of [...PREFS_TABS.map((t) => t.label), "Models", "Agents", "Desktop app"]) {
    // In bold, as a table cell or a paragraph's lead-in ("**Models.**").
    assert.ok(section.includes(`**${name}**`) || section.includes(`**${name}.**`), `the readme's User Preferences section names ${name}`);
  }
  const html = publicSource("index.html");
  for (const cls of ["looks-models", "looks-agents", "looks-role", "looks-accents", "looks-cleanup"]) {
    assert.ok(!new RegExp(`class="[^"]*\\b${cls}\\b[^"]*"`).test(html), `index.html has no .${cls} left`);
  }
});

test("UI Prototype's request card is the box a Notebook tab fills, and the prompt asks for the request first", () => {
  const notes = fs.readFileSync(path.join(ROOT, "src", "web-console", "notes", "ui-prototype.md"), "utf8");
  const batch = JSON.parse(notes.match(/## The request[\s\S]*?```jsonc\n(.*)\n```/)[1]);
  assert.deepEqual(batch.items.map((item) => [item.id, item.kind, item.fill]), [["request", "text", "note"]]);
  assert.ok(notes.indexOf("## The request") < notes.indexOf("## Starting card"), "it comes before the starting card");
  const prompt = fs.readFileSync(path.join(ROOT, "src", "plan2code-ui-prototype.md"), "utf8");
  assert.match(prompt, /\*\*The request\.\*\* When nothing yet says what to prototype/, "Step 1 asks for the request when none came");
});

test("Diagnose's opening cards: only What is wrong is required", () => {
  const notes = fs.readFileSync(path.join(ROOT, "src", "web-console", "notes", "diagnose.md"), "utf8");
  const batch = JSON.parse(notes.match(/```jsonc\n(.*)\n```/)[1]);
  const required = Object.fromEntries(batch.items.map((item) => [item.id, item.required !== false]));
  assert.deepEqual(required, { bug: true, expected: false, "see-it": false });
  const prompt = fs.readFileSync(path.join(ROOT, "src", "plan2code-diagnose.md"), "utf8");
  assert.match(prompt, /the last two `"required":false`/, "the prompt says the last two cards are optional");
});

test("help: the four group headings split the topics in order, so grouping never moves a tab", async () => {
  const { HELP_GROUPS, helpGroupStart } = await import("../src/web-console/public/help.js");
  assert.deepEqual(HELP_GROUPS.map((g) => g.title), ["Start here", "Working in a session", "Tools", "Reference"]);
  const ids = HELP_TABS.map((t) => t.id);
  const at = HELP_GROUPS.map((g) => ids.indexOf(g.from));
  assert.equal(at[0], 0, "the first group starts at the first topic");
  assert.deepEqual(at, [...at].sort((a, b) => a - b), "groups run in the topics' own order");
  assert.ok(at.every((i) => i >= 0), "every group starts at a real topic");
  assert.equal(helpGroupStart("planny"), null, "a topic inside a group opens no heading");
  assert.equal(HELP_TABS.findIndex((t) => t.id === "stuck"), 1, "stuck stays second");
});

test("no page script holds a regex lookbehind, which stops the whole page in WebKit before Safari 16.4", () => {
  const dir = path.join(ROOT, "src", "web-console", "public");
  const scripts = fs.readdirSync(dir, { recursive: true }).filter((n) => n.endsWith(".js"));
  assert.ok(scripts.length > 50);
  assert.deepEqual(scripts.filter((n) => /\(\?<[=!]/.test(fs.readFileSync(path.join(dir, n), "utf8"))), []);
});
