// The XSI window's setup pages (plan2code-app/xsi/ui/), in a real browser, with
// the program's calls replaced by a stand-in that follows the same rules as
// xsi/src/commands.rs. The commands themselves are tested in
// xsi/tests/window.rs.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { browserProblem, findBrowser, launchBrowser } from "./browser.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const XSI = path.join(ROOT, "plan2code-app/xsi");
const PUBLIC = path.join(ROOT, "src/web-console/public");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2" };
const skip = browserProblem({ found: findBrowser() }) || false;

let server;
let browser;
let url;

// The vendor script needs `npm ci` in plan2code-app/; without it the two files
// these pages load are served from where the script would copy them.
function served(name) {
  if (name === "vendor/tokens.css") return path.join(PUBLIC, "styles/tokens.css");
  if (name.startsWith("vendor/fonts/")) return path.join(PUBLIC, "fonts", path.basename(name));
  return path.join(XSI, "ui", name);
}

before(async () => {
  if (skip) return;
  if (fs.existsSync(path.join(ROOT, "plan2code-app/node_modules/@xterm/xterm"))) execFileSync(process.execPath, [path.join(XSI, "scripts/vendor.mjs")]);
  server = http.createServer((req, res) => {
    const name = req.url.split("?")[0].slice(1) || "index.html";
    const file = served(name);
    if (name.includes("..") || !fs.existsSync(file)) return res.writeHead(404).end();
    // The window's own policy, so an inline script would fail here too.
    const policy = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'";
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream", "content-security-policy": policy });
    res.end(fs.readFileSync(file));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${server.address().port}/`;
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  server?.close();
});

/** The stand-in, run in the page before its scripts. */
function standIn(setup) {
  const WORDS = {
    goal: ["Add at least one goal.", 2],
    warning: ['Read the warning and tick "I understand".', 4],
    services: ["This agent keeps your connected services: tick the extra box.", 1],
    agentTest: ["The agent has not passed its short test.", 1],
    setup: ["Confirm the setup command, or confirm that none is needed.", 1],
    schedule: ["Set a schedule.", 4],
  };
  const agents = [
    { id: "claude", label: "Claude Code", whyNot: null, keepsServices: false, tried: "Tried on whole runs" },
    { id: "devin", label: "Devin", whyNot: null, keepsServices: true, tried: "Tried on whole runs" },
    { id: "gone", label: "Other", whyNot: "Not found on this computer.", keepsServices: false, tried: "Not tried on whole runs yet" },
  ];
  const fresh = (folder) => ({
    folder,
    mainBranch: "main",
    agent: "",
    strengths: { idea: "best", pathfinder: "best", plan: "best", document: "balanced", build: "balanced", review: "best", finalize: "balanced", challenger: "best", repair: "best" },
    goals: [], ideas: [], offLimitsFiles: [], offLimitsSentences: [], note: "",
    setupCommand: "npm ci", setupConfirmed: false, setupNoneNeeded: false,
    checkCommand: "npm test", singleCheckCommand: "node --test {test}",
    privateFiles: [], versionFiles: [], changelog: "not-asked",
    limits: { hours: 6, phases: 10, waitingRuns: 3 },
    schedule: null, catchUp: true, on: false, notifications: true, commitLine: true,
    ticked: { warning: false, servicesAgent: null },
  });
  const world = { calls: [], projects: {}, tests: {}, asked: false, signIn: false, ...setup };
  window.world = world;
  const view = (name) => {
    const s = world.projects[name];
    const agent = agents.find((a) => a.id === s.agent);
    const result = world.tests[s.agent] ?? null;
    const missing = [
      ["goal", s.goals.length > 0],
      ["warning", s.ticked.warning],
      ["services", !agent?.keepsServices || s.ticked.servicesAgent === s.agent],
      ["agentTest", !!result?.passed],
      ["setup", s.setupNoneNeeded || (s.setupConfirmed && !!s.setupCommand)],
      ["schedule", !!s.schedule && (s.schedule.kind === "repeat" || (s.schedule.days.length > 0 && s.schedule.times.length > 0))],
    ].filter(([, met]) => !met).map(([key]) => ({ key, words: WORDS[key][0], step: WORDS[key][1] }));
    return structuredClone({
      name, settings: s, missing, test: result, keepsServices: !!agent?.keepsServices, running: false,
      firstRun: s.schedule ? "Wednesday, December 16 at 2:00 AM" : null, goalsHint: null,
      passedOver: s.goals.length ? [] : s.ideas,
    });
  };
  const commands = {
    state: () => ({ projects: Object.keys(world.projects).map(view), problems: [], startAtSignIn: world.signIn, askedAboutSignIn: world.asked }),
    agent_list: () => agents,
    add_project: ({ folder }) => {
      if (folder.includes("submodules")) return { name: null, problems: ["This repository uses git submodules, which XSI does not support."] };
      const name = folder.split("/").pop();
      world.projects[name] = fresh(folder);
      return { name, problems: [] };
    },
    pick_folder: () => null,
    check_project: () => [],
    project_branches: () => ["main", "develop"],
    version_suggestions: () => ({ files: ["package.json"], changelog: false }),
    update_project: ({ name, patch }) => {
      const s = world.projects[name];
      if (patch.agent !== undefined && patch.agent !== s.agent) s.ticked.servicesAgent = null;
      if (patch.setupCommand !== undefined && patch.setupCommand !== s.setupCommand) s.setupConfirmed = false;
      Object.assign(s, structuredClone(patch));
      for (const key of ["goals", "ideas", "offLimitsSentences"]) s[key] = s[key].map((v) => v.trim()).filter(Boolean);
      if (s.on && view(name).missing.length) s.on = false;
      return view(name);
    },
    set_on: ({ name, on }) => {
      if (on && view(name).missing.length) throw "Something is missing.";
      world.projects[name].on = on;
      return view(name);
    },
    test_agent: ({ name }) => {
      const id = world.projects[name].agent;
      world.tests[id] = world.failTest ? { passed: false, reason: "Claude Code is signed out.", version: "1", at: "x" } : { passed: true, reason: null, version: "1", at: "x" };
      return view(name);
    },
    suggest: ({ what, shown }) => {
      if (world.failSuggest) throw typeof world.failSuggest === "string" ? world.failSuggest : "Claude Code is signed out.";
      if (world.hold) return new Promise((resolve, reject) => (world.pending = { resolve, reject }));
      const out = world.next ?? (what === "goals"
        ? [{ text: "Say which step comes next", why: "The order is explained three times", kind: "Docs" }, { text: "Make themes easier to share", why: "Few people find it", kind: "Features" }, { text: "Tidy the old notes", why: "Nobody reads them", kind: "" }]
        : [{ text: "Name the file an import failed on", why: "Serves: clearer errors", kind: "Fixes" }]);
      world.next = undefined;
      return { suggestions: out, asked: 10 };
    },
    cancel_suggest: () => {
      world.pending?.reject("Canceled");
      world.pending = null;
    },
    try_project_command: ({ which }) => ({ ok: which !== "single", words: which === "single" ? "It failed: no such test" : "Worked in 4 seconds." }),
    pick_in_project: ({ folders }) => (folders ? ["src/secret/"] : [".env"]),
    private_files: ({ name, files }) => {
      world.projects[name].privateFiles = files;
      return { project: view(name), refused: [] };
    },
    sign_in: ({ on }) => {
      world.signIn = on;
      world.asked = true;
    },
    theme: () => {
      if (!world.theme) throw "No console.";
      return world.theme;
    },
  };
  window.__TAURI__ = {
    core: {
      invoke: async (command, args = {}) => {
        world.calls.push([command, structuredClone(args)]);
        return commands[command](args);
      },
    },
    event: { listen: async (_, act) => (world.changed = act) },
  };
}

async function open(setup = {}, viewport = { width: 1280, height: 800 }) {
  const page = await browser.newPage({ viewport });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript(standIn, setup);
  await page.goto(url);
  await page.locator("#add-screen, #steps-screen").first().waitFor();
  return { page, errors };
}

async function addProject(page, folder = "C:/code/kiln") {
  await page.fill("#new-folder", folder);
  await page.click("#add-folder");
  await page.locator("#steps-screen").waitFor();
}

const settings = (page) => page.evaluate(() => window.world.projects.kiln);
const settled = (page) => page.waitForLoadState("networkidle");

test("a folder with submodules is refused with the reason", { skip }, async () => {
  const { page, errors } = await open();
  await page.fill("#new-folder", "C:/code/with-submodules");
  await page.click("#add-folder");
  await page.getByText("uses git submodules").waitFor();
  assert.equal(await page.locator("#steps-screen").count(), 0);
  assert.deepEqual(errors, []);
  await page.close();
});

test("the four steps are filled in, saved and turned on", { skip }, async () => {
  const { page, errors } = await open();
  await addProject(page);
  await page.getByText("The folder passed every check.").waitFor();

  await page.selectOption("#agent", "claude");
  await page.getByText("Claude Code passed the short test.").waitFor();
  assert.match(await page.textContent("#unusable"), /Other: Not found/);
  await page.click("#strengths summary");
  await page.selectOption("#strength-build", "thrifty");
  await page.click("#try-setup");
  await page.locator("#result-setup .good").waitFor();
  await page.click("#try-single");
  await page.locator("#result-single .bad").waitFor();
  await page.check("#setup-confirmed");
  await page.click("#pick-private");
  await page.getByRole("button", { name: "Remove .env" }).waitFor();
  await page.check("#version-package\\.json");
  await page.click("#changelog-start");
  await page.getByText("XSI starts a changelog.").waitFor();

  await page.click("#next");
  await page.fill("#new-goal", "Faster start");
  await page.press("#new-goal", "Enter");
  await page.fill("#new-goal", "Clearer errors");
  await page.click("#add-goal");
  await page.click("#down-goal-0");
  await page.fill("#new-idea", "Rename themes");
  await page.click("#add-idea");

  await page.click("#next");
  await page.fill("#limit-hours", "4");
  await page.press("#limit-hours", "Tab");
  await page.click("#pick-folders");
  await page.getByRole("button", { name: "Remove src/secret/" }).waitFor();
  await page.fill("#off-words", "Do not add new skills");
  await page.press("#off-words", "Tab");
  await page.locator("#note").pressSequentially("Prefer small changes.");

  await page.click("#next");
  await page.check("#kind-times");
  await page.locator("#sign-in-done").click();
  await page.check("#day-Sat");
  await page.getByText("First run: Wednesday, December 16 at 2:00 AM, if the computer is on.").waitFor();
  await page.check("#understand");
  await page.getByRole("button", { name: "Save and turn on" }).click();
  await page.getByText("XSI is on for this project.").waitFor();

  const s = await settings(page);
  assert.equal(s.on, true);
  assert.equal(s.strengths.build, "thrifty");
  assert.deepEqual(s.goals, ["Clearer errors", "Faster start"]);
  assert.deepEqual(s.ideas, ["Rename themes"]);
  assert.deepEqual(s.privateFiles, [".env"]);
  assert.deepEqual(s.versionFiles, ["package.json"]);
  assert.equal(s.changelog, "start");
  assert.equal(s.limits.hours, 4);
  assert.deepEqual(s.offLimitsFiles, ["src/secret/"]);
  assert.deepEqual(s.offLimitsSentences, ["Do not add new skills"]);
  assert.equal(s.note, "Prefer small changes.");
  assert.ok(s.schedule.days.includes("Sat"));
  assert.equal(await page.evaluate(() => window.world.signIn), true);

  // Losing something it needs turns it off, and says so.
  await page.click("#step-1");
  await page.fill("#setupCommand", "npm install");
  await page.press("#setupCommand", "Tab");
  await page.getByText("XSI was turned off for kiln.").waitFor();
  assert.equal((await settings(page)).on, false);
  assert.deepEqual(errors, []);
  await page.close();
});

test("turning on is refused for each missing thing, and the button goes there", { skip }, async () => {
  const { page } = await open({ asked: true });
  await addProject(page);
  const turnOn = async () => {
    await page.click("#step-4");
    return page.textContent("#turn-on");
  };
  assert.equal(await turnOn(), "Add a goal to turn on");
  await page.click("#turn-on");
  assert.equal(await page.evaluate(() => document.activeElement.id), "new-goal", "the button goes to what is missing");
  await page.fill("#new-goal", "Faster start");
  await page.click("#add-goal");

  assert.equal(await turnOn(), 'Tick "I understand" to turn on');
  await page.check("#understand");
  await page.getByRole("button", { name: "Pass the agent test to turn on" }).click();
  await page.selectOption("#agent", "devin");
  await page.getByText("Devin passed the short test.").waitFor();

  // An agent that keeps connected services asks for its own box.
  assert.equal(await turnOn(), "Accept the connected services to turn on");
  await page.click("#turn-on");
  await page.check("#services-box");
  assert.equal(await turnOn(), "Confirm the setup to turn on");
  await page.click("#turn-on");
  await page.check("#setup-none");
  assert.equal(await turnOn(), "Set a schedule to turn on");
  await page.check("#kind-repeat");
  await page.getByRole("button", { name: "Save and turn on" }).waitFor();
  assert.equal((await settings(page)).on, false);

  // Another agent with connected services asks again.
  await page.click("#step-1");
  await page.selectOption("#agent", "claude");
  await page.selectOption("#agent", "devin");
  await page.locator("#services-box").waitFor();
  assert.equal(await page.isChecked("#services-box"), false);
  await page.close();
});

test("the sign-in question is asked once, also when it is closed with Escape", { skip }, async () => {
  const { page } = await open();
  await addProject(page);
  await page.click("#step-4");
  await page.check("#kind-times");
  await page.locator("#dialog[open]").waitFor();
  await page.keyboard.press("Escape");
  await page.check("#day-Sat");
  await settled(page);
  assert.equal(await page.locator("#dialog[open]").count(), 0);
  assert.deepEqual(await page.evaluate(() => [window.world.asked, window.world.signIn]), [true, false]);
  await page.close();
});

test("an agent that fails its test says why and can be tested again", { skip }, async () => {
  const { page } = await open({ failTest: true });
  await addProject(page);
  await page.selectOption("#agent", "claude");
  await page.getByText("Claude Code failed the short test. Claude Code is signed out.").waitFor();
  await page.evaluate(() => (window.world.failTest = false));
  await page.click("#test-again");
  await page.getByText("Claude Code passed the short test.").waitFor();
  await page.close();
});

test("only ticked suggestions are added, closing saves nothing, a failure shows the agent's words", { skip }, async () => {
  const { page } = await open();
  await addProject(page);
  await page.click("#step-2");
  assert.equal(await page.isDisabled("#suggest-goals"), true);
  await page.click("#step-1");
  await page.selectOption("#agent", "claude");
  await page.click("#step-2");

  await page.click("#suggest-goals");
  await page.check("#tick-goals-1");
  await page.click("#close-goals");
  assert.deepEqual((await settings(page)).goals, []);

  await page.click("#suggest-goals");
  await page.check("#tick-goals-0");
  await page.click("#more-goals");
  await page.locator("#tick-goals-1").waitFor();
  assert.equal(await page.isChecked("#tick-goals-0"), true, "asking for more keeps the ticks");
  assert.equal(await page.locator("#tick-goals-3").count(), 0, "and repeats nothing ticked");
  // Pressed twice while the save is slow: added once.
  await page.evaluate(() => {
    const { core } = window.__TAURI__;
    const real = core.invoke;
    core.invoke = async (command, args) => {
      if (command === "update_project") await new Promise((go) => setTimeout(go, 150));
      return real(command, args);
    };
    const press = () => document.querySelector("#add-ticked-goals")?.click();
    press();
    press();
  });
  await page.waitForFunction(() => window.world.projects.kiln.goals.length > 0);
  await page.waitForTimeout(400);
  await page.locator("#goal-0").waitFor();
  assert.deepEqual((await settings(page)).goals, ["Say which step comes next"]);

  await page.evaluate(() => (window.world.failSuggest = true));
  await page.click("#suggest-ideas");
  await page.getByText("No suggestions came back. What you wrote is saved.").waitFor();
  await page.getByText("Claude Code is signed out.").waitFor();
  await page.close();
});

for (const key of ["goals", "ideas"]) {
  const row = (n) => ({ text: `${key} suggestion ${n}`, why: `reason ${n}`, kind: n === 7 ? "" : ["Docs", "Tests", "Looks"][n % 3] });
  test(`suggestions for ${key}: labels, the count line, more, working, cancel and an empty answer`, { skip }, async () => {
    const { page } = await open();
    await addProject(page);
    await page.click("#step-1");
    await page.selectOption("#agent", "claude");
    await page.click("#step-2");
    const calls = () => page.evaluate(() => window.world.calls.filter(([c]) => c === "suggest").map(([, a]) => a));

    // Labels, an unlabeled row last, and the count line for seven of ten.
    await page.evaluate((rows) => (window.world.next = rows), [1, 2, 3, 4, 5, 6, 7].map(row));
    await page.click(`#suggest-${key}`);
    await page.locator(`#tick-${key}-6`).waitFor();
    assert.equal(await page.locator(`#tray-${key} .tag`).count(), 6);
    assert.equal(await page.locator(`#tray-${key} label`).last().locator(".tag").count(), 0, "the unlabeled row is last");
    assert.equal(await page.locator(`#tray-${key} label`).first().locator(".tag").innerText(), "Tests");
    assert.equal(await page.locator(`#count-${key}`).innerText(), "7 suggestions came back, not 10.");

    // More: everything shown so far goes along, and only new rows are added.
    await page.check(`#tick-${key}-0`);
    await page.evaluate((rows) => (window.world.next = rows), [{ ...row(1) }, { text: `${key} brand new`, why: "fresh", kind: "Speed" }]);
    await page.click(`#more-${key}`);
    await page.locator(`#tick-${key}-1`).waitFor();
    const sent = (await calls()).at(-1);
    assert.deepEqual(sent.shown.map((s) => s.text), [1, 2, 3, 4, 5, 6, 7].map((n) => row(n).text));
    assert.deepEqual(sent.shown[0], { text: row(1).text, kind: row(1).kind });
    assert.equal(await page.locator(`#tray-${key} label`).count(), 2, "the ticked row stays, the repeat is not added twice");
    assert.equal(await page.locator(`#tray-${key} label`).nth(1).innerText().then((t) => t.includes("brand new")), true);
    assert.equal(await page.locator(`#count-${key}`).innerText(), "2 suggestions came back, not 10.");

    // Nothing new on a later press: the list stays.
    await page.evaluate(() => (window.world.next = []));
    await page.click(`#more-${key}`);
    await page.locator(`#note-${key}`).waitFor();
    assert.equal(await page.locator(`#note-${key}`).innerText(), "Nothing new came back.");
    assert.equal(await page.locator(`#tray-${key} label`).count(), 2);

    // Working: spinner, time and Cancel; Cancel restores the tray.
    await page.evaluate(() => (window.world.hold = true));
    await page.click(`#more-${key}`);
    await page.locator(`#cancel-${key}`).waitFor();
    assert.equal(await page.locator(`.tray[role=status] .spin`).count(), 1);
    assert.equal(await page.locator(`#wait-time-${key}`).innerText(), "0 s");
    await page.waitForFunction((id) => document.getElementById(id)?.textContent !== "0 s", `wait-time-${key}`);
    await page.click(`#cancel-${key}`);
    await page.locator(`#tray-${key}`).waitFor();
    assert.equal(await page.locator(`#tray-${key} label`).count(), 2, "the earlier list is back");
    assert.equal(await page.locator(".msg.bad").count(), 0, "no error shown");
    assert.equal(await page.evaluate(() => window.world.calls.filter(([c]) => c === "cancel_suggest").length), 1);
    assert.deepEqual(await page.evaluate(() => window.world.calls.find(([c]) => c === "cancel_suggest")[1]), { name: "kiln" });

    // Canceled on the first press: back to the closed state.
    await page.click(`#close-${key}`);
    await page.click(`#suggest-${key}`);
    await page.locator(`#cancel-${key}`).waitFor();
    await page.click(`#cancel-${key}`);
    await page.locator(`#suggest-${key}`).waitFor();
    assert.equal(await page.locator(`#tray-${key}`).count(), 0);

    // Nothing came back on a first press.
    await page.evaluate(() => {
      window.world.hold = false;
      window.world.next = [];
    });
    await page.click(`#suggest-${key}`);
    await page.getByText("No suggestions came back. What you wrote is saved.").waitFor();
    assert.equal(await page.locator(`#suggest-${key}`).innerText(), "Try again");
    await page.evaluate(() => (window.world.next = undefined));
    await page.click(`#suggest-${key}`);
    await page.locator(`#tick-${key}-0`).waitFor();
    // Closing forgets what was shown.
    await page.click(`#close-${key}`);
    await page.click(`#suggest-${key}`);
    await page.locator(`#tick-${key}-0`).waitFor();
    assert.deepEqual((await calls()).at(-1).shown, []);
    await page.close();
  });
}

test("a hint goes along with each ask, stays between rounds, and belongs to its own column", { skip }, async () => {
  const { page } = await open();
  await addProject(page);
  await page.click("#step-2");
  assert.equal(await page.isDisabled("#hint-goals", { timeout: 5000 }), true, "no agent picked yet");
  await page.click("#step-1");
  await page.selectOption("#agent", "claude");
  await page.click("#step-2");
  const hints = () => page.evaluate(() => window.world.calls.filter(([c]) => c === "suggest").map(([, a]) => [a.what, a.hint]));

  // Left empty, it asks as before.
  await page.click("#suggest-goals");
  await page.locator("#tray-goals").waitFor();
  assert.deepEqual(await hints(), [["goals", ""]]);

  // Typed beside Suggest more, Enter asks again and the box keeps the words.
  await page.fill("#hint-goals", "  screen readers ");
  await page.press("#hint-goals", "Enter");
  await page.waitForFunction(() => window.world.calls.filter(([c]) => c === "suggest").length === 2);
  await page.locator("#tray-goals").waitFor();
  assert.deepEqual((await hints()).at(-1), ["goals", "screen readers"]);
  assert.equal((await page.inputValue("#hint-goals")).trim(), "screen readers");

  // Escape while typing a hint keeps the suggestions and their ticks.
  await page.check("#tick-goals-0");
  await page.press("#hint-goals", "Escape");
  assert.equal(await page.locator("#tray-goals").count(), 1, "the tray stays open");
  assert.equal(await page.isChecked("#tick-goals-0"), true);

  // Closing the tray keeps it; the other column has its own.
  await page.click("#close-goals");
  await page.locator("#suggest-goals").waitFor();
  assert.equal((await page.inputValue("#hint-goals")).trim(), "screen readers");
  assert.equal(await page.inputValue("#hint-ideas"), "");
  await page.click("#suggest-ideas");
  await page.locator("#tray-ideas").waitFor();
  assert.deepEqual((await hints()).at(-1), ["ideas", ""]);

  // It is there for Try again too, and is never saved with the project.
  await page.evaluate(() => (window.world.failSuggest = true));
  await page.click("#suggest-goals");
  await page.getByText("No suggestions came back. What you wrote is saved.").waitFor();
  assert.equal((await page.inputValue("#hint-goals")).trim(), "screen readers");
  assert.equal(JSON.stringify(await settings(page)).includes("screen readers"), false);
  await page.close();
});

test("the keyboard alone adds a project and reaches every step", { skip }, async () => {
  const { page } = await open();
  const tabTo = async (id) => {
    for (let i = 0; i < 80; i += 1) {
      if ((await page.evaluate(() => document.activeElement?.id)) === id) return;
      await page.keyboard.press("Tab");
    }
    assert.fail(`Tab never reached #${id}`);
  };
  await tabTo("new-folder");
  await page.keyboard.type("C:/code/kiln");
  await page.keyboard.press("Enter");
  await page.locator("#steps-screen").waitFor();
  await tabTo("step-2");
  await page.keyboard.press("Enter");
  await tabTo("new-goal");
  await page.keyboard.type("Faster start");
  await page.keyboard.press("Enter");
  await page.locator("#goal-0").waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.id), "new-goal", "focus stays for the next one");
  await tabTo("next");
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => document.activeElement.id), "step-3");
  const outline = await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle);
  assert.equal(outline, "solid", "the focus shows");
  await tabTo("app-settings");
  await page.keyboard.press("Enter");
  await page.locator("#dialog[open]").waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#dialog[open]").count(), 0);
  await page.close();
});

test("typing is kept while the program says something changed", { skip }, async () => {
  const { page } = await open();
  await addProject(page);
  await page.click("#step-3");
  await page.click("#note");
  await page.keyboard.type("Small ");
  await page.evaluate(() => window.world.changed());
  await page.keyboard.type("changes");
  await settled(page);
  assert.equal(await page.inputValue("#note"), "Small changes");
  assert.equal((await settings(page)).note, "Small changes");
  await page.close();
});

test("Backspace in a time deletes no time", { skip }, async () => {
  const { page, errors } = await open({ asked: true });
  await addProject(page);
  await page.click("#step-4");
  await page.check("#kind-times");
  await page.click("#add-time");
  await settled(page);
  const times = async () => (await settings(page)).schedule.times;
  assert.deepEqual(await times(), ["02:00:00", "12:00:00"]);
  await page.click("#time-0", { position: { x: 12, y: 12 } });
  await page.keyboard.press("Backspace");
  await settled(page);
  assert.equal(await page.inputValue("#time-0"), "");
  assert.deepEqual(await times(), ["02:00:00", "12:00:00"]);
  // Left empty, the box shows the time that still counts.
  await page.locator("#time-1").focus();
  assert.equal(await page.inputValue("#time-0"), "02:00");
  await page.fill("#time-0", "03:30");
  await settled(page);
  assert.deepEqual(await times(), ["03:30:00", "12:00:00"]);
  assert.deepEqual(errors, []);
  await page.close();
});

test("two quick changes to one list are both kept while the first is still being saved", { skip }, async () => {
  const { page, errors } = await open({ asked: true });
  await addProject(page);
  await page.click("#step-4");
  await page.check("#kind-times");
  await settled(page);
  // The program answers no save until it is let go.
  await page.evaluate(() => {
    const { core } = window.__TAURI__;
    const real = core.invoke;
    window.held = [];
    core.invoke = async (command, args) => {
      if (command === "update_project" && window.held) await new Promise((go) => window.held.push(go));
      return real(command, args);
    };
  });
  await page.check("#day-Sat");
  await page.check("#day-Sun");
  await page.click("#add-time");
  await page.click("#add-time");
  assert.equal(await page.locator("input[type=time]").count(), 3, "drawn before the answer");
  await page.evaluate(() => {
    const { held } = window;
    window.held = null;
    for (const go of held) go();
  });
  await page.waitForFunction(() => window.world.projects.kiln.schedule.times.length === 3);
  const { schedule } = await settings(page);
  assert.deepEqual(schedule.days.slice(-2), ["Sat", "Sun"]);
  assert.deepEqual(errors, []);
  await page.close();
});

test("the system mode follows the computer, and a one-half theme keeps its half", { skip }, async () => {
  const accent = ["#17597f", "#e0f0f8", "#ffffff", "#9cc6dc"];
  const theme = { mode: "system", halves: ["light", "dark"], accent: { light: accent, dark: accent }, values: null };
  const { page } = await open({ theme });
  for (const scheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.locator(`html[data-theme="${scheme}"]`).waitFor();
  }
  await page.evaluate((t) => window.xsiTheme.paint(t), { ...theme, mode: "dark", halves: ["light"] });
  assert.equal(await page.getAttribute("html", "data-theme"), "light");
  await page.close();
});

function contrast(page) {
  return page.evaluate(() => {
    const canvas = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true });
    const light = (color) => {
      canvas.fillStyle = color;
      canvas.fillRect(0, 0, 1, 1);
      const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data].map((v) => {
        const c = v / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ratio = (a, b) => (Math.max(light(a), light(b)) + 0.05) / (Math.min(light(a), light(b)) + 0.05);
    const card = getComputedStyle(document.querySelector(".card")).backgroundColor;
    return {
      mode: document.documentElement.dataset.theme,
      text: ratio(getComputedStyle(document.querySelector(".card h2")).color, card),
      quiet: ratio(getComputedStyle(document.querySelector(".card .mut")).color, card),
    };
  });
}

for (const mode of ["light", "dark"]) {
  test(`text stays readable in ${mode}, and the layout holds at 1280 and 960`, { skip }, async () => {
    const accent = ["#17597f", "#e0f0f8", "#ffffff", "#9cc6dc"];
    const { page } = await open({ theme: { mode, accent: { light: accent, dark: accent }, values: null } });
    await addProject(page);
    await page.click("#step-2");
    await page.locator(`html[data-theme="${mode}"]`).waitFor();
    const seen = await contrast(page);
    assert.ok(seen.text >= 4.5 && seen.quiet >= 4.5, JSON.stringify(seen));
    for (const width of [1280, 960]) {
      await page.setViewportSize({ width, height: 700 });
      for (const step of [1, 2, 3, 4]) {
        await page.click(`#step-${step}`);
        const over = await page.evaluate(() => document.getElementById("main").scrollWidth - document.getElementById("main").clientWidth);
        assert.equal(over, 0, `step ${step} at ${width}`);
      }
    }
    await page.close();
  });
}

test("a project's On or Off stays on one line beside a long name", { skip }, async () => {
  const { page } = await open();
  await addProject(page, "C:/code/semantic-chunking-xsi-trial");
  const lines = await page.evaluate(() => {
    const range = document.createRange();
    range.selectNodeContents(document.querySelector(".project .mut"));
    return new Set([...range.getClientRects()].map((r) => r.top)).size;
  });
  assert.equal(lines, 1);
  await page.close();
});
