#!/usr/bin/env node
// Screenshots of the web console for the docs. Dev-only: lives in scripts/ so
// it never ships inside a skill.
//
//   node scripts/capture-screenshots.mjs [--only <shot>] [--browser <path>]
//        [--out <dir>] [--compare]
//
// Every shot is staged with no agent: a throwaway sample project called
// `task-api`, a throwaway console home (PLAN2CODE_CONSOLE_HOME) and Learning
// store (PLAN2CODE_LEARNING_DIR), then
// `console.mjs open` and `post` with the payloads in scripts/screenshots/.
// Each screen is saved light and dark, at 1280x800 and twice the pixel
// density, as `<out>/<shot>-light.webp` and `<out>/<shot>-dark.webp`.
// The canvas shot seeds a small private board first, in a throwaway boards
// folder (PLAN2CODE_BOARDS_DIR), never the real one.
// The shots use the console's Ocean highlight rather than its default orange:
// it is the console's nearest to the Plan2Code blue the site and README use.
//
// Shots: dashboard, dashboard-plan, dashboard-utilities, question, doc, build, signoff, signoff-changes, finish, ask, git,
// notebook, learning, lessons, deps, activities, prototypes and canvas.
// --app takes the desktop app's five pictures instead (app-launch, app-terminal,
// loop-setup, loop-banner, loop-stop; dark only): the app's own page with a
// stand-in for its Rust side, framing a real staged console. See
// scripts/capture-app-shots.mjs. --only picks one of them.
// --compare adds workspace, stop, delete, help, prefs and cleanup: screens the
// docs never show, for checking a change by eye against a "before" set. Its
// --out must be outside docs/screenshots/, so the set is never published.
//
// --snapshot <file> (used by scripts/css-snapshot.mjs) takes no pictures: it
// writes every element's computed style, per screen, theme and width, to <file>.
// It sees what these shots stage: choice, multi, text, review and confirm cards;
// a checklist, list, recap or menu card is not staged, so a rule only they use
// is not covered.
//
// Needs playwright-core (a root devDependency, so `npm install` brings it) and
// a local Chrome or Edge, launched through scripts/browser.mjs. Playwright has
// no WebP screenshots, so each shot is taken over CDP. Writes nothing outside
// its temp folders and --out.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "./browser.mjs";
import { APP_SHOTS, captureAppShot, serveAppUi } from "./capture-app-shots.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CONSOLE_CLI = path.join(ROOT, "src", "web-console", "console.mjs");
const PAYLOADS = path.join(ROOT, "scripts", "screenshots");

const args = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a.startsWith("--")) args[a.slice(2)] = process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[++i] : true;
}
const OUT = path.resolve(args.out || path.join(ROOT, "docs", "screenshots"));
const QUALITY = 85;
const WARN_KB = 300;
const THEMES = ["light", "dark"];

// Which workflow each shot opens under, which payloads it posts in order,
// which tab it is captured on (by the tab's label; none means the first tab),
// and where to scroll first: `scrollTo` is put at the top of the view and
// `mustShow` has to end up wholly inside it (none means the top).
const SHOTS = {
  // The suggested card sits below the fold at 1280x800, and it is the point of
  // the shot. Starting at the "Hide unavailable" switch keeps the spec picker's
  // cut out of frame and the card in it.
  dashboard: {
    workflow: "dashboard",
    posts: ["dashboard"],
    scrollTo: ".dash-toggle",
    mustShow: ".dash-card:has(.pill.suggested)",
  },
  // The same dashboard in a project with no specs yet, where Plan is the
  // suggested card: the landing page's first step, before the questions.
  "dashboard-plan": {
    workflow: "dashboard",
    posts: ["dashboard-plan"],
    fresh: true,
    scrollTo: ".dash-toggle",
    mustShow: ".dash-card:has(.pill.suggested)",
  },
  // The utility cards sit even lower: scroll until the Git card is the
  // last row in frame ("cmd:" picks a card by its command).
  "dashboard-utilities": {
    workflow: "dashboard",
    posts: ["dashboard"],
    scrollTo: "cmd:/plan2code-git",
    mustShow: "cmd:/plan2code-git",
  },
  question: { workflow: "plan", posts: ["question"] },
  doc: { workflow: "plan", posts: ["doc"], tab: "What we've agreed" },
  build: { workflow: "implement", posts: ["build"], tab: "phase-3.md" },
  signoff: { workflow: "implement", posts: ["signoff"] },
  // The sign-off with its Changes tab open: the diff is a file in the session folder.
  "signoff-changes": { workflow: "implement", posts: ["signoff", "signoff-changes"], files: { "changes.diff": "changes.diff" }, tab: "Changes" },
  finish: { workflow: "implement", posts: ["signoff", "finish"] },
  ask: { workflow: "plan", posts: ["question"], ask: "Where are tasks paged?" },
  // The git board draws itself from a real repository, so this shot runs in
  // its own git sample project; the post only hands the board back to you.
  git: { workflow: "git", posts: ["git"], repo: true },
  // The dashboard of a project with Learning on and two lessons waiting: its
  // Learning row and the banner with Review.
  learning: {
    workflow: "dashboard",
    posts: ["dashboard"],
    project: "learning",
    // The Learning row sits last on the dashboard, below the fold: bring the
    // end of the page into view.
    open: async (page) => {
      await page.locator(".learn-row").first().waitFor({ timeout: 10000 });
      await page.evaluate(() => document.querySelector(".learn-row").scrollIntoView({ block: "end", behavior: "instant" }));
      await sleep(400);
    },
  },

  // The card that offers the lessons noted during a phase, at the end of the run.
  lessons: { workflow: "implement", posts: ["lessons"], project: "learning" },
  // The Update dependencies report and its finish.
  deps: { workflow: "deps", posts: ["deps"] },
  // The Activities picker, opened over a build in progress.
  activities: {
    workflow: "implement",
    posts: ["build"],
    open: async (page) => {
      // Activities is off by default: switch it on for this page, then open it.
      await page.evaluate(() => { document.getElementById("btn-activities").hidden = false; });
      await page.click("#btn-activities");
      await page.waitForSelector("#activities-modal[open]", { timeout: 10000 });
      await page.waitForSelector("#activities-picker:not([hidden])", { timeout: 10000 });
    },
  },
  // A spec with two saved prototypes: the Prototypes tab lists them.
  prototypes: { workflow: "implement", posts: ["build", "prototypes"], project: "prototypes", tab: "Prototypes" },
  // The Notebook dialog over the plan question, with two named tabs: Call notes
  // (a heading, bullets and bold, shown live) and Ideas, with the first one
  // open. The store is the scratch folder's, never the real one.
  notebook: {
    workflow: "plan",
    posts: ["question"],
    open: async (page) => {
      await page.click("#btn-notepad");
      await page.waitForSelector("#notepad-modal[open]", { timeout: 10000 });
      const editor = page.locator("#notepad-editor .cm-content");
      const newTab = async (name) => {
        await page.click((await page.locator("#notepad-empty").isVisible()) ? "#notepad-empty-new" : "#notepad-tab-new");
        await page.fill("#notepad-name", name);
        await page.keyboard.press("Enter");
        await page.waitForFunction(
          (n) => [...document.querySelectorAll("#notepad-tabs .notepad-tab")].some((b) => b.textContent === n && b.getAttribute("aria-selected") === "true"),
          name,
          { timeout: 10000 },
        );
        await editor.click();
      };
      // The second theme's run finds the first one's tabs, kept in the same store.
      await page.waitForFunction(
        () => document.querySelector("#notepad-tabs .notepad-tab") || !document.getElementById("notepad-empty").hidden,
        null,
        { timeout: 10000 },
      );
      if (!(await page.locator("#notepad-tabs .notepad-tab").count())) {
        // The list marker is typed once: the editor carries a list on at Enter.
        await newTab("Call notes");
        await page.keyboard.type(
          "# Before the call\n\n- Ask about **paging**: cursor or offset?\nWho signs in to the API?\nCheck the `/tasks` limit with the team\n\n"
        );
        await newTab("Ideas");
        await page.keyboard.type("Retry policy for the export job.\nWhat should the page size cap be?");
      }
      await sleep(1000);
      await page.locator("#notepad-tabs .notepad-tab", { hasText: /^Call notes$/ }).click();
      await page.locator("#notepad-editor .cm-h1").waitFor({ timeout: 10000 });
      await page.locator("#notepad-editor .cm-line").last().click();
      await sleep(1800);
    },
  },
};

// The canvas over the plan question, with the seeded board's cards, note,
// arrow and region in view: a doc, a project picture, an HTML page (not
// running) and a board link among them.
SHOTS.canvas = {
  workflow: "plan",
  posts: ["question"],
  board: true,
  open: async (page) => {
    await page.click("#btn-canvas");
    await page.waitForSelector(".cv-card", { timeout: 10000 });
    // The file cards fill in once the server has said what is there.
    for (const drawn of [".cv-doc-text .md", ".cv-page-acts button", ".cv-board-link button"]) await page.waitForSelector(drawn, { timeout: 15000 });
    await page.waitForFunction(() => document.querySelector(".cv-picture img")?.naturalWidth > 0, null, { timeout: 15000 });
    await page.click("#canvas-fit");
    await sleep(800);
  },
};

// The project files the seeded board's cards point at.
function makeBoardFiles(project) {
  const write = (file, lines) => {
    fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    fs.writeFileSync(path.join(project, file), lines.join("\n") + "\n");
  };
  write("docs/paging.md", [
    "## Paging rules",
    "",
    "Every list endpoint pages with a **cursor**, never an offset.",
    "",
    "- `limit` defaults to 50",
    "- `nextCursor` is `null` on the last page",
    "- Tasks come oldest first",
    "",
    "## Errors",
    "",
    "| Case | Status |",
    "| --- | --- |",
    "| Unknown cursor | 400 |",
    "| Limit over 50 | 400 |",
    "| No API key | 401 |",
  ]);
  const row = (y, words, fill) => `<rect x="40" y="${y}" width="280" height="34" rx="6" fill="${fill}"/><text x="56" y="${y + 22}" fill="#ffffff">${words}</text>`;
  write("docs/paging-flow.svg", [
    '<svg xmlns="http://www.w3.org/2000/svg" width="360" height="270" viewBox="0 0 360 270" font-family="sans-serif" font-size="15">',
    '<rect width="360" height="270" fill="#eef4fa"/>',
    '<text x="40" y="38" font-size="18" font-weight="bold" fill="#16324f">Cursor paging</text>',
    row(58, "Page 1: tasks 1 to 50", "#1f6f9f"),
    row(132, "Page 2: tasks 51 to 100", "#2b86b8"),
    row(206, "Page 3: tasks 101 to 120", "#3f9dcc"),
    '<path d="M180 96v28m-6-8 6 8 6-8M180 170v28m-6-8 6 8 6-8" fill="none" stroke="#16324f" stroke-width="2"/>',
    "</svg>",
  ]);
  write("prototypes/task-list.html", ["<!doctype html>", "<title>Task list prototype</title>", "<h1>Task list</h1>"]);
}

// A board in the scratch boards folder. The store reads the folder's name once
// as it loads, so it is imported only after the variable is set.
async function seedBoard(project) {
  process.env.PLAN2CODE_BOARDS_DIR = ENV.PLAN2CODE_BOARDS_DIR;
  const store = await import("../src/web-console/board-store.mjs");
  const root = fs.realpathSync.native(project);
  const { id } = store.createBoard(root, { title: "Task paging" }).board.meta;
  const linked = store.createBoard(root, { title: "Rate limits" }).board.meta.id;
  makeBoardFiles(project);
  const at = (n) => n.toString(16).padStart(16, "0");
  const text = (n, words, x, y) => ({ op: "add", kind: "text", id: at(n), text: words, place: { x, y } });
  const ops = [
    { op: "add", kind: "region", id: at(1), label: "GET /tasks", width: 830, height: 330, place: { x: 0, y: 0 } },
    text(2, "### Request\n\nReads `cursor` and `limit` from the query.", 30, 60),
    text(3, "### Response\n\nUp to 50 tasks and a `nextCursor`.", 480, 60),
    { op: "add", kind: "text", look: "note", color: "3", id: at(4), text: "Ask the team: should the page size be capped lower?", place: { x: 865, y: 40 } },
    text(5, "## To do\n\n- [x] cursor paging\n- [ ] filter by status\n- [ ] filter by assignee", 350, 370),
    { op: "add", kind: "link", id: at(6), url: "https://example.com/paging", place: { x: 0, y: 370 } },
    { op: "add", kind: "board", id: at(7), board: linked, text: "Rate limits", place: { x: 0, y: 480 } },
    { op: "add", kind: "page", id: at(8), file: "prototypes/task-list.html", width: 320, height: 160, place: { x: 0, y: 590 } },
    { op: "add", kind: "image", id: at(9), file: "docs/paging-flow.svg", width: 360, height: 270, place: { x: 700, y: 370 } },
    { op: "add", kind: "doc", id: at(10), file: "docs/paging.md", width: 380, height: 640, place: { x: 1100, y: 0 } },
    { op: "connect", from: at(2), to: at(3), label: "then" },
  ];
  store.saveOps(root, id, { fingerprint: store.readBoard(root, id).fingerprint, ops, by: "page" });
  store.saveUi(root, { open: [id], last: id });
}

// --compare only: the screens the docs never show, shot so a change to the
// console can be checked against a "before" set by eye. `open` runs on the
// page after every load and clicks through to the screen. Never published.
const COMPARE_SHOTS = {
  // The confirm dialog, with the handoff choice beside plain stop.
  stop: {
    workflow: "implement",
    posts: ["stop"],
    open: async (page) => {
      await page.click("#btn-stop");
      await page.waitForSelector("#stop-modal[open]", { timeout: 10000 });
    },
  },
  // The first step of a spec chip's delete.
  delete: {
    workflow: "dashboard",
    posts: ["delete"],
    open: async (page) => {
      await page.locator(".spec-chip-del").first().click({ force: true });
      await page.waitForSelector("#delete-modal[open]", { timeout: 10000 });
    },
  },
  // Help on its first tab, whatever topic it opened on.
  help: {
    workflow: "plan",
    posts: ["help"],
    open: async (page) => {
      await page.click("#btn-about");
      await page.locator("#help-tabs .help-tab").first().click();
      await page.waitForSelector("#help-modal[open]", { timeout: 10000 });
    },
  },
  prefs: {
    workflow: "plan",
    posts: ["prefs"],
    open: async (page) => {
      await page.click("#btn-looks");
      await page.waitForSelector("#looks-modal[open]", { timeout: 10000 });
      await page.waitForSelector('#prefs-tab-appearance[aria-selected="true"]', { timeout: 10000 });
    },
  },
  // Preferences on the System tab, once the Cleanup scan has answered.
  cleanup: {
    workflow: "plan",
    posts: ["cleanup"],
    open: async (page) => {
      await page.click("#btn-looks");
      await page.waitForSelector("#looks-modal[open]", { timeout: 10000 });
      await page.click("#prefs-tab-system");
      await page.click("#cleanup-scan");
      await page.waitForFunction(() => document.getElementById("cleanup-status").textContent.trim() !== "", null, { timeout: 15000 }).catch(() => {});
    },
  },
  // The panel open with two folders: the project and a sibling added once.
  // Last, since the console remembers the folder for the project and every
  // later shot's footer would count it.
  workspace: {
    workflow: "plan",
    posts: ["workspace"],
    open: async (page) => {
      const extra = makeExtraFolder();
      await page.evaluate(async (dir) => {
        const now = await (await fetch("/workspace", { cache: "no-store" })).json();
        if ((now.folders || []).length < 2) {
          await fetch("/workspace/add", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ path: dir, name: "task-web", description: "The web app that calls the API" }),
          });
        }
      }, extra);
      await page.click("#footer-where");
      await page.waitForSelector("#workspace-modal[open] #workspace-list li:nth-child(2)", { timeout: 10000 });
    },
  },
};

// On Windows the temp dir sits under the user's profile, and the page can
// show the project's path, so the sample project goes at the drive root
// instead. Elsewhere the temp dir carries no username. Each run makes its own
// folder there (p2c-shots-XXXXXX), so it never deletes anything it did not
// create and two runs never share one.
const SCRATCH_ROOT = process.platform === "win32" ? path.parse(os.tmpdir()).root : os.tmpdir();
let SCRATCH = null;
let HOME = null;
let ENV = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(message) {
  console.error(message);
  process.exit(1);
}

function phaseFile(n, name, tasks, done) {
  const lines = tasks.map((t, i) => `- [${done ? "x" : " "}] **Task ${n}.${i + 1}:** ${t}`).join("\n");
  return `# Phase ${n}: ${name}\n\n**Status:** ${done ? "Complete" : "Not Started"}\n\n## Tasks\n\n${lines}\n`;
}

// A neutral project the console scans as mid-build: Phases 1 and 2 done,
// Phases 3 and 4 still to do.
function makeSampleProject() {
  const project = path.join(SCRATCH, "task-api");
  const spec = path.join(project, "specs", "task-api");
  fs.mkdirSync(spec, { recursive: true });
  fs.writeFileSync(
    path.join(project, "AGENTS.md"),
    "# AGENTS.md\n\nA REST API for a team's tasks, on Fastify, Postgres and Zod.\n\n## Development Commands\n\n- `npm start` runs the API\n- `npm test` runs the tests\n"
  );
  fs.writeFileSync(
    path.join(spec, "overview.md"),
    [
      "# Task API",
      "",
      "**Status:** In Progress",
      "",
      "## Summary",
      "",
      "A REST API for a team's tasks: create, list, update and delete them, with filters by status and assignee and cursor paging.",
      "",
      "## Phase Checklist",
      "",
      "- [x] Phase 1: Project setup ([phase-1.md](./phase-1.md))",
      "- [x] Phase 2: Data model ([phase-2.md](./phase-2.md))",
      "- [ ] Phase 3: API endpoints ([phase-3.md](./phase-3.md))",
      "- [ ] Phase 4: Authentication ([phase-4.md](./phase-4.md))",
      "",
    ].join("\n")
  );
  // The file the Ask shot's answer points at.
  fs.mkdirSync(path.join(project, "src", "tasks"), { recursive: true });
  fs.writeFileSync(
    path.join(project, "src", "tasks", "paginate.js"),
    [
      "// Cursor paging for GET /tasks: up to 50 tasks a page, oldest first.",
      "export function paginate(tasks, cursor, limit = 50) {",
      "  const start = cursor ? tasks.findIndex((t) => t.id === cursor) + 1 : 0;",
      "  const page = tasks.slice(start, start + limit);",
      "  return { tasks: page, nextCursor: page.length === limit ? page[page.length - 1].id : null };",
      "}",
      "",
    ].join("\n")
  );
  fs.writeFileSync(path.join(spec, "phase-1.md"), phaseFile(1, "Project setup", ["Scaffold the Fastify app", "Add the Postgres connection", "Add the test runner"], true));
  fs.writeFileSync(
    path.join(spec, "phase-2.md"),
    phaseFile(2, "Data model", ["Add the tasks table and its migration", "Add the task model", "Add status and assignee indexes", "Seed sample tasks"], true)
  );
  fs.writeFileSync(
    path.join(spec, "phase-3.md"),
    phaseFile(3, "API endpoints", ["Add GET /tasks with cursor paging", "Add POST /tasks", "Add PATCH /tasks/:id", "Add DELETE /tasks/:id"], false)
  );
  fs.writeFileSync(
    path.join(spec, "phase-4.md"),
    phaseFile(4, "Authentication", ["Add API keys", "Require a key on every route", "Scope tasks to the key's team"], false)
  );
  return project;
}

// The dashboard-plan shot's project: the same name and AGENTS.md, nothing
// planned yet. It sits in its own folder so both can be called task-api.
function makeFreshProject() {
  const project = path.join(SCRATCH, "fresh", "task-api");
  fs.mkdirSync(project, { recursive: true });
  fs.copyFileSync(path.join(SCRATCH, "task-api", "AGENTS.md"), path.join(project, "AGENTS.md"));
  return project;
}

// The Learning shots' project: the sample with Learning switched on and two
// lessons waiting, noted through the same script the skills use, into the
// throwaway Learning store.
function makeLearningProject() {
  const project = path.join(SCRATCH, "learning", "task-api");
  fs.mkdirSync(path.join(project, ".plan2code"), { recursive: true });
  fs.cpSync(path.join(SCRATCH, "task-api"), project, { recursive: true });
  fs.writeFileSync(path.join(project, ".plan2code", "settings.json"), JSON.stringify({ format: 1, learning: "on" }, null, 2) + "\n");
  const note = (text, kind, about) =>
    spawnSync(
      process.execPath,
      [path.join(ROOT, "src", "skill-scripts", "lessons.mjs"), "note", "--type", "lesson", "--text", text, "--kind", kind, "--about", about, "--source", "said", "--skill", "implement", ...(kind === "convention" ? ["--why", "An offset skips rows when the list changes between pages."] : [])],
      { cwd: project, env: ENV, encoding: "utf8" }
    );
  note("Every list endpoint pages with a cursor, never an offset.", "convention", "src/tasks");
  note("Run one test file with node --test test/tasks.test.js; npm test also starts the Postgres container.", "command", "test/tasks.test.js");
  return project;
}

// The Prototypes shot's project: the sample spec with two saved prototype
// choices, one a Markdown note and one an HTML page.
function makePrototypesProject() {
  const project = path.join(SCRATCH, "prototypes", "task-api");
  fs.cpSync(path.join(SCRATCH, "task-api"), project, { recursive: true });
  const dir = path.join(project, "specs", "task-api", "prototypes");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "task-list.md"),
    "# Task list prototype\n\n**Chosen:** Variant B, a compact list with the status as a colored dot.\n\n- Filters sit in one row above the list.\n- Each row shows the title, the assignee and the due date.\n- Empty state: \"No tasks yet. Add the first one.\"\n"
  );
  fs.writeFileSync(path.join(dir, "task-list.html"), "<!doctype html><title>Task list</title><h1>Task list</h1>\n");
  fs.writeFileSync(path.join(dir, "task-detail.md"), "# Task detail prototype\n\n**Chosen:** Variant A, a side panel over the list.\n");
  return project;
}

// The Workspace shot's second folder, beside the sample project.
function makeExtraFolder() {
  const dir = path.join(SCRATCH, "task-web");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "README.md"), "# task-web\n\nThe web app that lists and edits a team's tasks.\n");
  return dir;
}

function git(cwd, ...gitArgs) {
  const r = spawnSync("git", gitArgs, { cwd, env: ENV, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${gitArgs.join(" ")} failed: ${(r.stderr || "").trim()}`);
}

// The git shot's project: the same sample in a repository whose feature branch
// is pushed to a local bare "origin" and has three changes to commit, so the
// board opens on Changes with Commit as the next step. It sits in its own
// folder so the other shots never see a repository.
let GIT_PROJECT = null;
function makeGitProject() {
  if (GIT_PROJECT) return GIT_PROJECT;
  const parent = path.join(SCRATCH, "git");
  fs.mkdirSync(parent, { recursive: true });
  const origin = path.join(parent, "origin.git");
  git(parent, "init", "--bare", "--initial-branch=main", origin);
  const prev = SCRATCH;
  SCRATCH = parent;
  const project = makeSampleProject();
  SCRATCH = prev;
  const id = ["-c", "user.name=Sam Rivera", "-c", "user.email=sam@example.com", "-c", "commit.gpgsign=false"];
  git(project, "init", "--initial-branch=main");
  git(project, "remote", "add", "origin", origin);
  git(project, "add", "-A");
  git(project, ...id, "commit", "-m", "Scaffold the task API and its specs");
  git(project, "push", "-u", "origin", "main");
  git(project, "switch", "-c", "feature/task-endpoints");
  fs.writeFileSync(path.join(project, "src", "tasks", "routes.js"), "// The /tasks routes.\nexport default async function routes(app) {}\n");
  git(project, "add", "-A");
  git(project, ...id, "commit", "-m", "Register the /tasks routes plugin");
  git(project, "push", "-u", "origin", "feature/task-endpoints");
  // A fetch stamps FETCH_HEAD, so the board says "Last refreshed" rather than "Never".
  git(project, "fetch", "origin");
  fs.appendFileSync(path.join(project, "src", "tasks", "paginate.js"), "\nexport const MAX_LIMIT = 50;\n");
  fs.writeFileSync(path.join(project, "src", "tasks", "schema.js"), "// The Zod schema for a task.\nexport const taskSchema = {};\n");
  fs.appendFileSync(path.join(project, "specs", "task-api", "phase-3.md"), "\n<!-- Task 3.1 in progress -->\n");
  GIT_PROJECT = project;
  return project;
}

function cli(cwd, ...cliArgs) {
  const r = spawnSync(process.execPath, [CONSOLE_CLI, ...cliArgs], { cwd, env: ENV, encoding: "utf8" });
  const line = (r.stdout || "").trim().split("\n").pop() || "";
  let out = null;
  try {
    out = JSON.parse(line);
  } catch {}
  return { code: r.status, out, err: r.stderr };
}

function post(project, sid, name) {
  const r = cli(project, "post", "--session", sid, "--file", path.join(PAYLOADS, name + ".json"));
  if (r.code !== 0) throw new Error(`post ${name}.json failed (${r.code}): ${r.err.trim()}`);
}

// Opens a session for the shot and posts its payloads. Returns { sid, url }.
// `files` are copied into the session folder first, the way a skill's own
// script (changes.mjs) leaves a diff there.
function stage(project, spec) {
  const r = cli(project, "open", "--workflow", spec.workflow, "--no-open");
  if (r.code !== 0 || !r.out || !r.out.url) throw new Error(`open failed (${r.code}): ${r.err.trim()}`);
  for (const [name, from] of Object.entries(spec.files || {})) fs.copyFileSync(path.join(PAYLOADS, from), path.join(r.out.session, name));
  for (const name of spec.posts) post(project, r.out.sid, name);
  return { sid: r.out.sid, url: r.out.url };
}

// Waits for the page to draw real state, then lets the animations finish
// (the dashboard's wake-up is the longest).
async function settle(page) {
  await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
  await page.waitForSelector(".dash-card, .card, .handoff, .ask-pane, .doc, .git-board", { timeout: 15000 }).catch(() => {});
  await sleep(args.snapshot ? 1800 : 3500);
}

async function openTab(page, label) {
  await page.evaluate((text) => {
    const tab = [...document.querySelectorAll("#views .view-tab")].find((b) => b.firstChild && b.firstChild.textContent.trim() === text);
    if (tab) tab.click();
  }, label);
  await sleep(600);
}

async function scrollTo(page, { scrollTo: top, mustShow }) {
  const problem = await page.evaluate(
    ([topSel, showSel]) => {
      const find = (sel) =>
        sel.startsWith("cmd:")
          ? [...document.querySelectorAll(".dash-card")].find((c) => c.querySelector(".dash-card-cmd")?.textContent.trim() === sel.slice(4))
          : document.querySelector(sel);
      const node = find(topSel);
      if (!node) return `nothing matched ${topSel}, captured from the top`;
      node.scrollIntoView({ block: topSel.startsWith("cmd:") ? "end" : "start", behavior: "instant" });
      if (!showSel) return null;
      const show = find(showSel);
      if (!show) return `nothing matched ${showSel}`;
      const r = show.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= window.innerHeight ? null : `${showSel} is not wholly in view`;
    },
    [top, mustShow || null]
  );
  if (problem) console.log(`  warning: ${problem}`);
  await sleep(300);
}

// The properties that change how a stylesheet move would look.
const SNAP_PROPS = [
  "display", "position", "top", "right", "bottom", "left", "width", "height", "min-width", "max-width", "min-height", "max-height",
  "margin-top", "margin-right", "margin-bottom", "margin-left", "padding-top", "padding-right", "padding-bottom", "padding-left",
  "color", "background-color", "background-image", "border-top-width", "border-right-width", "border-bottom-width", "border-left-width",
  "border-top-style", "border-top-color", "border-right-color", "border-bottom-color", "border-left-color", "border-top-left-radius",
  "font-family", "font-size", "font-weight", "font-style", "line-height", "letter-spacing", "text-align", "text-transform",
  "gap", "grid-template-columns", "grid-template-rows", "grid-column-start", "grid-column-end", "grid-row-start", "grid-row-end",
  "flex-direction", "flex-wrap", "flex-grow", "flex-shrink", "flex-basis", "align-items", "justify-content", "align-self",
  "overflow-x", "overflow-y", "opacity", "visibility", "transform", "z-index", "box-shadow", "cursor", "pointer-events", "white-space",
  "content", "outline-style", "transform-origin", "fill", "stroke",
];
// Recorded after the properties above, for every element: what names its animation.
// A property a running animation is moving is recorded as "~" (it differs from run
// to run), so a rule that adds or removes an animation shows in these fields instead.
const SNAP_ANIMATION = ["animation-name", "animation-duration", "animation-delay", "animation-iteration-count", "animation-timing-function", "animation-direction", "animation-fill-mode"];

const SNAP = {};

async function snapshotNow(page) {
  return page.evaluate(
    ([props, animation]) => {
      const out = {};
      const seen = new Map();
      for (const el of document.querySelectorAll("*")) {
        const parent = el.parentElement;
        const key = parent ? (seen.get(parent) || "") : "";
        const sib = parent ? [...parent.children].indexOf(el) : 0;
        // art-turn and art-still are state the page sets on <html> (whose turn it
        // is, the Moving art switch), not a look: left out of the key, or every
        // element's path would change with them.
        const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter((c) => c && !(el === document.documentElement && (c === "art-turn" || c === "art-still"))).slice(0, 3).join(".") : "";
        const path = (parent ? key + ">" : "") + el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") + (cls ? "." + cls : "") + "[" + sib + "]";
        seen.set(el, path);
        const cs = getComputedStyle(el);
        const moving = new Set();
        for (const a of el.getAnimations ? el.getAnimations() : []) {
          for (const kf of a.effect && a.effect.getKeyframes ? a.effect.getKeyframes() : []) {
            for (const k of Object.keys(kf)) if (!["offset", "easing", "composite", "computedOffset"].includes(k)) moving.add(k.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()));
          }
        }
        out[path] = props.map((p) => (moving.has(p) ? "~" : cs.getPropertyValue(p))).concat(animation.map((p) => cs.getPropertyValue(p))).join("|");
      }
      return out;
    },
    [SNAP_PROPS, SNAP_ANIMATION]
  );
}

async function snapshotShot(page, name, theme) {
  for (const [w, h] of [[1280, 800], [390, 844]]) {
    await page.setViewportSize({ width: w, height: h });
    await sleep(1500);
    SNAP[`${name}/${theme}/${w}`] = await snapshotNow(page);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
}

async function shoot(page, name) {
  const written = [];
  // Math.random picks Planny's mood variants; pinned so two runs draw the same page.
  if (args.snapshot) await page.addInitScript(() => { Math.random = () => 0.5; });
  for (const theme of THEMES) {
    await page.emulateMedia({ colorScheme: theme });
    // The theme is applied at load, so reload rather than trust a live switch.
    await page.reload({ waitUntil: "domcontentloaded" });
    await settle(page);
    if (page.__tab) await openTab(page, page.__tab);
    if (page.__scroll && page.__scroll.scrollTo) await scrollTo(page, page.__scroll);
    if (page.__open) {
      await page.__open(page);
      await sleep(600);
    }
    if (args.snapshot) {
      await snapshotShot(page, name, theme);
      continue;
    }
    const file = path.join(OUT, `${name}-${theme}.webp`);
    const cdp = await page.context().newCDPSession(page);
    // Without a clip the capture comes out in CSS pixels; a clip of the
    // viewport at scale 2 is the twice-density shot (byte for byte what
    // Playwright's own PNG screenshot takes).
    const clip = { x: 0, y: 0, width: 1280, height: 800, scale: 2 };
    const { data } = await cdp.send("Page.captureScreenshot", { format: "webp", quality: QUALITY, captureBeyondViewport: false, clip });
    await cdp.detach();
    fs.writeFileSync(file, Buffer.from(data, "base64"));
    const kb = Math.round(fs.statSync(file).size / 1024);
    console.log(`${path.basename(file)}  ${kb} KB`);
    if (kb > WARN_KB) console.log(`  warning: ${path.basename(file)} is over ${WARN_KB} KB`);
    written.push(file);
  }
  return written;
}

// Opens the page for a staged session and saves both themes.
async function capture(browser, url, name, { tab, scrollTo: top, mustShow, open }) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  try {
    const page = await ctx.newPage();
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await settle(page);
    page.__tab = tab || null;
    page.__scroll = { scrollTo: top, mustShow };
    page.__open = open || null;
    return await shoot(page, name);
  } finally {
    await ctx.close();
  }
}

// The Ask shot: a question typed and sent on the page, collected with `chat`
// the way an agent would, and answered with a posted reply.
async function captureAsk(browser, project, sid, url, question) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  try {
    const page = await ctx.newPage();
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await settle(page);
    await openTab(page, "Ask");
    await page.waitForSelector("#ask-input:not([disabled])", { timeout: 10000 });
    await page.locator("#ask-input").pressSequentially(question);
    await page.evaluate(() => {
      const send = [...document.querySelectorAll(".ask-composer button")].find((b) => b.textContent.trim() === "Send");
      if (send) send.click();
    });

    // `chat` hands over only the message's seq (its text goes in `reply`) and
    // moves its cursor past it, so the first seq seen is the one; the entry
    // itself, with its conversation, is read from the session's chat log.
    let entry = null;
    for (let i = 0; i < 40 && !entry; i++) {
      const r = cli(project, "chat", "--session", sid);
      const seq = r.code === 0 && r.out && Array.isArray(r.out.chat) ? r.out.chat[0] : undefined;
      if (Number.isInteger(seq)) {
        const log = path.join(HOME, "sessions", sid, "chat.ndjson");
        entry = fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.seq === seq) || null;
      }
      if (!entry) await sleep(250);
    }
    if (!entry) throw new Error("the Ask question never reached the console");

    const reply = path.join(HOME, "ask-reply.json");
    fs.writeFileSync(
      reply,
      JSON.stringify({
        chat: {
          replies: [
            {
              id: "r" + entry.seq,
              re: entry.seq,
              conversation: entry.conversation,
              md: "Paging is in `src/tasks/paginate.js`. It reads the `cursor` query parameter, returns up to 50 tasks and a `nextCursor`, and `GET /tasks` calls it on every request.",
            },
          ],
        },
        agent: { status: "waiting" },
      })
    );
    const r = cli(project, "post", "--session", sid, "--file", reply);
    if (r.code !== 0) throw new Error(`posting the Ask reply failed (${r.code}): ${r.err.trim()}`);
    await sleep(1000);
    page.__tab = "Ask";
    return await shoot(page, "ask");
  } finally {
    await ctx.close();
  }
}

async function main() {
  const docs = path.join(ROOT, "docs", "screenshots");
  const fold = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  if (args.compare && (fold(OUT) === fold(docs) || fold(OUT).startsWith(fold(docs) + path.sep))) {
    fail(`--compare never writes into ${path.relative(ROOT, docs)}: pass --out with a folder outside it.`);
  }
  const table = args.compare ? { ...SHOTS, ...COMPARE_SHOTS } : SHOTS;
  const known = args.app ? APP_SHOTS : Object.keys(table);
  const names = args.only ? [args.only] : known;
  for (const n of names) if (!known.includes(n)) fail(`Unknown shot "${n}". Shots: ${known.join(", ")}`);
  // The app's page is served before any console starts: the console is told
  // its origin is allowed to frame it.
  const appUi = args.app ? await serveAppUi(ROOT) : null;

  SCRATCH = fs.mkdtempSync(path.join(SCRATCH_ROOT, "p2c-shots-"));
  HOME = path.join(SCRATCH, "console-home");
  // A throwaway Learning store too, and no sample project has a .plan2code/settings.json,
  // so the dashboard's Learning row reads Not set up with nothing waiting in every shot.
  ENV = {
    ...process.env,
    PLAN2CODE_CONSOLE_HOME: HOME,
    PLAN2CODE_NOTEPADS_DIR: path.join(SCRATCH, "notepads"),
    PLAN2CODE_LEARNING_DIR: path.join(SCRATCH, "learning"),
    PLAN2CODE_BOARDS_DIR: path.join(SCRATCH, "boards"),
    PLAN2CODE_NO_BROWSER: "1",
    ...(appUi ? { PLAN2CODE_IN_APP: "1", PLAN2CODE_EMBED_ORIGIN: appUi.origin } : {}),
  };
  // Never announce to a real app window this shell may have inherited.
  for (const k of ["PLAN2CODE_APP_TOKEN", "PLAN2CODE_APP_ANNOUNCE", "PLAN2CODE_CONSOLE_SID", "PLAN2CODE_APP_VERSION"]) delete ENV[k];
  if (!appUi) delete ENV.PLAN2CODE_IN_APP;
  fs.mkdirSync(HOME, { recursive: true });
  fs.mkdirSync(OUT, { recursive: true });
  let browser = null;
  let project = null;
  try {
    project = makeSampleProject();
    // A saved role keeps the dashboard's "pick your role" banner out of shot,
    // and the Ocean highlight is the console's nearest to the Plan2Code blue
    // the landing page uses.
    fs.writeFileSync(path.join(HOME, "looks.json"), JSON.stringify({ looks: { role: "engineer", accent: "ocean", welcomeSeen: true, whatsNewSeen: JSON.parse(fs.readFileSync(path.join(ROOT, "version.json"), "utf8")).version, skillLaunched: true, meterTipSeen: true } }));
    browser = await launchBrowser({
      ...(typeof args.browser === "string" ? { executablePath: args.browser } : {}),
      args: ["--no-first-run", "--no-default-browser-check", "--mute-audio"],
    });
    if (appUi) {
      for (const name of names) await captureAppShot(name, { browser, origin: appUi.origin, project, cli, post, stage, root: ROOT, out: OUT });
    }
    for (const name of appUi ? [] : names) {
      const spec = table[name];
      const where = spec.repo
        ? makeGitProject()
        : spec.fresh
          ? makeFreshProject()
          : spec.project === "learning"
            ? makeLearningProject()
            : spec.project === "prototypes"
              ? makePrototypesProject()
              : project;
      if (spec.board) await seedBoard(where);
      const { sid, url } = stage(where, table[name]);
      try {
        if (table[name].ask) await captureAsk(browser, where, sid, url, table[name].ask);
        else await capture(browser, url, name, table[name]);
      } finally {
        cli(where, "stop", "--session", sid);
      }
    }
    if (args.snapshot) fs.writeFileSync(path.resolve(String(args.snapshot)), JSON.stringify(SNAP));
  } finally {
    if (browser) await browser.close();
    if (appUi) await appUi.close();
    if (project) cli(project, "stop", "--all");
    removeScratch();
  }
}

// `stop` signals the server and returns without waiting for it to exit, and
// on Windows a server still closing holds its log open. Retry the delete, and
// never let a failed cleanup replace the run's own result or error.
function removeScratch() {
  try {
    fs.rmSync(SCRATCH, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (e) {
    console.log(`warning: could not remove ${SCRATCH} (${e.code || e.message}); delete it by hand`);
  }
}

main().catch((e) => {
  console.error(e && e.message ? e.message : e);
  process.exit(1);
});
