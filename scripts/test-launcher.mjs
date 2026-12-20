// Tests for the global `plan2code` launcher. Run with: node --test scripts/test-launcher.mjs
//
// The launcher is a script that runs on load, so each test spawns it for real: a temp home
// for ~/.plan2code/launcher.json, and stand-in `claude` / `devin` / `codex` commands on PATH that
// record the arguments they were started with. stdin is a pipe, never a TTY, so the launcher
// takes its no-prompt path: no menu and no wait at the model notice.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// Imported before anything builds a git fixture: it scrubs the whole test process's git config
// (the AGENTS.md failure-log rule), so the ref fixtures below and git agree.
import "./skill-script-helpers.mjs";
import { createInstallRefFixture } from "./install-ref-fixtures.mjs";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LAUNCHER = path.join(ROOT, "src", "launcher", "plan2code.js");
const IS_WINDOWS = process.platform === "win32";
const NOTICE = "will use the model you last used in it";
// The no-agent pointer to custom agents, word for word as install.js prints it (Task 2.10/2.11).
const NO_AGENT_POINTER =
  "Already use another agent CLI? Add it in User Preferences, Agents & models (the gear on the Plan2Code page), then run `plan2code` again.";

/**
 * A temp home and a bin dir holding stand-ins for `clis`; each writes its args to <bin>/<cli>.json.
 * `installed: "X.Y.Z"` runs an installed copy instead, as install.js lays it out: the launcher,
 * models.json, update-check.mjs, agents.json and agent-lookup.mjs in <home>/.plan2code/bin/
 * beside a version.json saying X.Y.Z (`lookup: false` leaves agent-lookup.mjs out, `agents`
 * replaces agents.json's contents).
 */
function sandbox(clis, { installed, project = true, lookup = true, agents } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-launcher-"));
  // `dir` is the launcher's cwd below; mark it as a project so the project-confirmation gate
  // does not fire in every other test here. The gate's own tests pass `project: false`.
  if (project) fs.writeFileSync(path.join(dir, "AGENTS.md"), "");
  const home = path.join(dir, "home");
  const bin = path.join(dir, "bin");
  fs.mkdirSync(home);
  fs.mkdirSync(bin);
  const consoleHome = path.join(home, ".plan2code", "console");
  let launcher = LAUNCHER;
  if (installed) {
    const binCopy = path.join(home, ".plan2code", "bin");
    fs.mkdirSync(binCopy, { recursive: true });
    launcher = path.join(binCopy, "plan2code.js");
    fs.copyFileSync(LAUNCHER, launcher);
    fs.copyFileSync(path.join(path.dirname(LAUNCHER), "models.json"), path.join(binCopy, "models.json"));
    fs.copyFileSync(path.join(ROOT, "src", "web-console", "update-check.mjs"), path.join(binCopy, "update-check.mjs"));
    const agentsFile = agents || path.join(path.dirname(LAUNCHER), "agents.json");
    if (typeof agentsFile === "string" && fs.existsSync(agentsFile)) fs.copyFileSync(agentsFile, path.join(binCopy, "agents.json"));
    else if (agentsFile) fs.writeFileSync(path.join(binCopy, "agents.json"), JSON.stringify(agentsFile));
    if (lookup) fs.copyFileSync(path.join(ROOT, "src", "web-console", "agent-lookup.mjs"), path.join(binCopy, "agent-lookup.mjs"));
    fs.writeFileSync(path.join(binCopy, "version.json"), JSON.stringify({ name: "Plan2Code", version: installed }));
  }
  const recorder = path.join(bin, "record.js");
  fs.writeFileSync(
    recorder,
    'require("fs").writeFileSync(require("path").join(__dirname, process.argv[2] + ".json"), JSON.stringify(process.argv.slice(3)));\n' +
      // The ref the launcher marks its installer runs with, so install.js never redirects them.
      'if (process.env.PLAN2CODE_INSTALL_REF) require("fs").writeFileSync(require("path").join(__dirname, process.argv[2] + ".ref"), process.env.PLAN2CODE_INSTALL_REF);\n' +
      // The logical release a fetch ref stands for (an install-vX.Y.Z fetch is still vX.Y.Z).
      'if (process.env.PLAN2CODE_RELEASE_REF) require("fs").writeFileSync(require("path").join(__dirname, process.argv[2] + ".release"), process.env.PLAN2CODE_RELEASE_REF);\n' +
      "process.exitCode = Number(process.env.P2C_TEST_EXIT || 0);\n"
  );
  for (const cli of clis) {
    if (IS_WINDOWS) {
      fs.writeFileSync(path.join(bin, `${cli}.cmd`), `@"${process.execPath}" "${recorder}" ${cli} %*\r\n`);
    } else {
      const file = path.join(bin, cli);
      fs.writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${recorder}" ${cli} "$@"\n`);
      fs.chmodSync(file, 0o755);
    }
  }
  // A stand-in for the desktop app that records its arguments like the CLIs do. It is not
  // on PATH: the launcher finds it through PLAN2CODE_APP, set only for the run that wants it.
  const appDir = path.join(dir, "app");
  fs.mkdirSync(appDir);
  const appFile = path.join(appDir, IS_WINDOWS ? "stand-in-app.cmd" : "stand-in-app");
  if (IS_WINDOWS) {
    // The first line leaves the sandbox folder (the app's working directory) so nothing holds it open.
    fs.writeFileSync(appFile, `@cd /d "${os.tmpdir()}"\r\n@"${process.execPath}" "${recorder}" app %*\r\n`);
  } else {
    fs.writeFileSync(appFile, `#!/bin/sh\ncd "${os.tmpdir()}" && exec "${process.execPath}" "${recorder}" app "$@"\n`);
    fs.chmodSync(appFile, 0o755);
  }
  // One that starts and dies at once, as a program with a missing system library does.
  const crashFile = path.join(appDir, IS_WINDOWS ? "crashing-app.cmd" : "crashing-app");
  if (IS_WINDOWS) {
    fs.writeFileSync(crashFile, "@exit /b 3\r\n");
  } else {
    fs.writeFileSync(crashFile, "#!/bin/sh\nexit 3\n");
    fs.chmodSync(crashFile, 0o755);
  }
  const envFor = (env = {}) => ({ ...process.env, PATH: bin, PLAN2CODE_NO_SAVED_PATH: "1", HOME: home, USERPROFILE: home, PLAN2CODE_CONSOLE_HOME: consoleHome, ...env });
  return {
    dir,
    home,
    launcher,
    envFor,
    appFile,
    crashFile,
    stateFile: path.join(home, ".plan2code", "launcher.json"),
    cacheFile: path.join(consoleHome, "update-check.json"),
    run: (args, env = {}) =>
      spawnSync(process.execPath, [launcher, ...args], {
        cwd: dir,
        input: "",
        encoding: "utf8",
        env: envFor(env),
      }),
    argsOf: (cli) => {
      const file = path.join(bin, `${cli}.json`);
      return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
    },
    // The app starts detached and the launcher exits at once, so its record can land a moment later.
    appArgs: () => {
      const file = path.join(bin, "app.json");
      for (let waited = 0; waited < 10000 && !fs.existsSync(file); waited += 50) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
      return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
    },
    appExists: () => fs.existsSync(path.join(bin, "app.json")),
    // A detached release-check refresh may still be writing its cache; retry rather than fail.
    // The stand-in app runs detached with the sandbox as its folder, so on Windows it can hold
    // the directory for a moment after its record lands, and rmSync's own retries give up on
    // that EPERM at once. Try again for a few seconds; a temp folder left behind is harmless.
    cleanup: () => {
      for (let attempt = 0; attempt < 25; attempt++) {
        try {
          return fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        } catch {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
        }
      }
    },
  };
}

const NOTICE_LINE = /is out \(you have v/;

/**
 * The run's folder was recorded: first in `recentFolders` (compared by real path, since a temp
 * folder can reach the launcher under another spelling), `lastFolder` equal to it, and `older`
 * after it in order.
 */
function assertRecordedFirst({ recentFolders, lastFolder }, folder, older = []) {
  assert.ok(Array.isArray(recentFolders), "recentFolders is written");
  assert.equal(fs.realpathSync(recentFolders[0]), fs.realpathSync(folder));
  assert.equal(lastFolder, recentFolders[0]);
  assert.deepEqual(recentFolders.slice(1), older);
}

/** Write the console's cached release check, `ageMs` old. */
function writeCache(box, latest, ageMs = 0) {
  fs.mkdirSync(path.dirname(box.cacheFile), { recursive: true });
  fs.writeFileSync(box.cacheFile, JSON.stringify({ checkedAt: Date.now() - ageMs, latest }));
}

test("launcher: Claude Code gets the prompt first, then bypassPermissions and the forwarded args", (t) => {
  const box = sandbox(["claude"]);
  t.after(box.cleanup);
  const result = box.run(["--bypass-permissions", "--verbose"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(box.argsOf("claude"), ["/plan2code", "--permission-mode", "bypassPermissions", "--verbose"]);
  assert.match(result.stdout, new RegExp(`Claude Code ${NOTICE}`));
});

test("launcher: Devin keeps its args ahead of the -- and the prompt", (t) => {
  const box = sandbox(["devin"]);
  t.after(box.cleanup);
  const result = box.run(["--bypass-permissions", "--verbose"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(box.argsOf("devin"), ["--permission-mode", "bypass", "--verbose", "--", "/plan2code"]);
});

test("launcher: Codex gets the bypass flag, the forwarded args, then the $plan2code prompt", (t) => {
  const box = sandbox(["codex"]);
  t.after(box.cleanup);
  const result = box.run(["--bypass-permissions", "--verbose"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(box.argsOf("codex"), ["--dangerously-bypass-approvals-and-sandbox", "--verbose", "$plan2code"]);
});

test("launcher: --keep-permissions keeps every built-in's permission prompts, and is never forwarded", (t) => {
  const box = sandbox(["claude", "devin", "codex"]);
  t.after(box.cleanup);
  const expected = {
    claude: ["/plan2code", "--verbose"],
    devin: ["--verbose", "--", "/plan2code"],
    codex: ["--verbose", "$plan2code"],
  };
  for (const [cli, args] of Object.entries(expected)) {
    const result = box.run(["--cli", cli, "--keep-permissions", "--verbose"]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(box.argsOf(cli), args, cli);
  }
});

test("launcher: with no terminal and no flag every built-in keeps its permission prompts", (t) => {
  const box = sandbox(["claude", "devin", "codex"]);
  t.after(box.cleanup);
  const expected = {
    claude: ["/plan2code", "--verbose"],
    devin: ["--verbose", "--", "/plan2code"],
    codex: ["--verbose", "$plan2code"],
  };
  for (const [cli, args] of Object.entries(expected)) {
    const result = box.run(["--cli", cli, "--verbose"]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(box.argsOf(cli), args, cli);
    assert.doesNotMatch(result.stdout, /off\?/, cli);
  }
});

test("launcher: --bypass-permissions turns every built-in's prompts off with no terminal, and is never forwarded", (t) => {
  const box = sandbox(["claude", "devin", "codex"]);
  t.after(box.cleanup);
  const expected = {
    claude: ["/plan2code", "--permission-mode", "bypassPermissions", "--verbose"],
    devin: ["--permission-mode", "bypass", "--verbose", "--", "/plan2code"],
    codex: ["--dangerously-bypass-approvals-and-sandbox", "--verbose", "$plan2code"],
  };
  for (const [cli, args] of Object.entries(expected)) {
    const result = box.run(["--cli", cli, "--bypass-permissions", "--verbose"]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(box.argsOf(cli), args, cli);
  }
  // --keep-permissions wins when both are given.
  assert.equal(box.run(["--cli", "claude", "--bypass-permissions", "--keep-permissions"]).status, 0);
  assert.deepEqual(box.argsOf("claude"), ["/plan2code"]);
});

test("launcher: the keyboard question names what the flag drops, and Codex's names its sandbox", () => {
  const { bypassQuestion } = require(LAUNCHER);
  const claude = bypassQuestion({ id: "claude", label: "Claude Code", bypassArgs: ["--permission-mode", "bypassPermissions"] });
  assert.equal(claude.heading, "Turn Claude Code's permission prompts off?");
  assert.equal(claude.prompt, "Turn permission prompts off?");
  assert.match(claude.detail, /without asking \(--permission-mode bypassPermissions\)/);
  assert.doesNotMatch(claude.detail, /sandbox/);
  assert.equal(claude.hint, "Type n to keep the permission prompts, or press Enter to turn them off.");
  const codex = bypassQuestion({ id: "codex", label: "Codex", bypassArgs: ["--dangerously-bypass-approvals-and-sandbox"] });
  assert.equal(codex.heading, "Turn Codex's approval prompts and its sandbox off?");
  assert.equal(codex.prompt, "Turn approval prompts and its sandbox off?");
  assert.match(codex.detail, /outside its sandbox \(--dangerously-bypass-approvals-and-sandbox\)/);
  assert.equal(codex.hint, "Type n to keep the approval prompts and its sandbox, or press Enter to turn them off.");
  // A custom agent gets the plain wording, with its own arguments.
  const goose = bypassQuestion({ id: "goose", label: "Goose", bypassArgs: ["--bypass"] });
  assert.equal(goose.heading, "Turn Goose's permission prompts off?");
  assert.match(goose.detail, /\(--bypass\)/);
});

test("launcher: --cli codex picks Codex when it is installed beside another CLI", (t) => {
  const box = sandbox(["claude", "codex"]);
  t.after(box.cleanup);
  const result = box.run(["--cli", "codex"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(box.argsOf("claude"), null);
  assert.ok(box.argsOf("codex"));
});

test("launcher: the shipped models.json lists every CLI, and every entry has an id and a label", () => {
  const shipped = JSON.parse(fs.readFileSync(path.join(path.dirname(LAUNCHER), "models.json"), "utf8"));
  for (const cli of ["claude", "devin", "codex"]) {
    assert.ok(Array.isArray(shipped[cli]), cli);
    for (const { id, label } of shipped[cli]) {
      assert.ok(id && label, cli);
      // A label is the description only: the launcher prints the id beside it, so no label
      // repeats a name ahead of a gloss ("Sonnet, latest Sonnet" or the same with a dash).
      assert.doesNotMatch(label, /\u2014|^[^\s,]+, /, `${cli} ${id}: ${label}`);
    }
  }
});

test("launcher: Codex takes a forwarded --model ahead of the $plan2code prompt, with no notice", (t) => {
  const box = sandbox(["codex"]);
  t.after(box.cleanup);
  const result = box.run(["--cli", "codex", "--model", "x"]);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, new RegExp(NOTICE));
  assert.deepEqual(box.argsOf("codex"), ["--model", "x", "$plan2code"]);
});

test("launcher: Codex's -m counts as a model already chosen", (t) => {
  const box = sandbox(["codex"]);
  t.after(box.cleanup);
  const result = box.run(["--cli", "codex", "-m", "x"]);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, new RegExp(NOTICE));
  assert.deepEqual(box.argsOf("codex"), ["-m", "x", "$plan2code"]);
});

test("launcher: hasModelFlag reads -m as a model only for Codex", () => {
  const { hasModelFlag } = require(LAUNCHER);
  for (const cli of ["claude", "devin", "codex"]) {
    assert.equal(hasModelFlag(["--model", "x"], cli), true, cli);
    assert.equal(hasModelFlag(["--model=x"], cli), true, cli);
    assert.equal(hasModelFlag(["--verbose"], cli), false, cli);
  }
  for (const args of [["-m", "x"], ["-m=x"], ["-mx"]]) {
    assert.equal(hasModelFlag(args, "codex"), true, args.join(" "));
    assert.equal(hasModelFlag(args, "claude"), false, args.join(" "));
  }
});

test("launcher: without a terminal, Codex prints the model notice", (t) => {
  const box = sandbox(["codex"]);
  t.after(box.cleanup);
  const result = box.run([]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`Codex ${NOTICE}`));
  assert.match(result.stdout, /`codex` on its own/);
});

test("launcher: a forwarded --model skips the model notice", (t) => {
  const box = sandbox(["claude"]);
  t.after(box.cleanup);
  for (const args of [["--model", "opus"], ["--model=opus"]]) {
    const result = box.run(args);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, new RegExp(NOTICE));
    assert.deepEqual(box.argsOf("claude"), ["/plan2code", ...args]);
  }
});

test("launcher: a launched model is remembered per agent in launcher.json", (t) => {
  const box = sandbox(["claude", "codex"]);
  t.after(box.cleanup);
  fs.mkdirSync(path.dirname(box.stateFile), { recursive: true });
  fs.writeFileSync(box.stateFile, JSON.stringify({ lastFolder: box.home }));

  assert.equal(box.run(["--cli", "claude", "--model", "opus"]).status, 0);
  assert.equal(box.run(["--cli", "codex", "-m", "x"]).status, 0);
  assert.equal(box.run(["--cli", "codex", "-my"]).status, 0);
  const { recentFolders, lastFolder, ...rest } = JSON.parse(fs.readFileSync(box.stateFile, "utf8"));
  assert.deepEqual(rest, { lastCli: "codex", lastModels: { claude: "opus", codex: "y" } });
  assertRecordedFirst({ recentFolders, lastFolder }, box.dir, [box.home]);
});

test("launcher: --cli picks the CLI and is never forwarded; the pick is merged into launcher.json", (t) => {
  const box = sandbox(["claude", "devin"]);
  t.after(box.cleanup);
  fs.mkdirSync(path.dirname(box.stateFile), { recursive: true });
  fs.writeFileSync(box.stateFile, JSON.stringify({ lastFolder: box.home }));

  for (const args of [["--cli", "devin"], ["--cli=DEVIN"]]) {
    const result = box.run(args);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(box.argsOf("devin"), ["--", "/plan2code"]);
  }
  assert.equal(box.argsOf("claude"), null);
  const { recentFolders, lastFolder, ...rest } = JSON.parse(fs.readFileSync(box.stateFile, "utf8"));
  assert.deepEqual(rest, { lastCli: "devin" });
  assertRecordedFirst({ recentFolders, lastFolder }, box.dir, [box.home]);
});

test("launcher: with both installed and no terminal to ask in, the last pick wins", (t) => {
  const box = sandbox(["claude", "devin"]);
  t.after(box.cleanup);
  fs.mkdirSync(path.dirname(box.stateFile), { recursive: true });
  fs.writeFileSync(box.stateFile, JSON.stringify({ lastCli: "devin" }));
  assert.equal(box.run([]).status, 0);
  assert.notEqual(box.argsOf("devin"), null);
  assert.equal(box.argsOf("claude"), null);
});

test("launcher: with all three installed and no terminal, a last pick of codex opens Codex", (t) => {
  const box = sandbox(["claude", "devin", "codex"]);
  t.after(box.cleanup);
  fs.mkdirSync(path.dirname(box.stateFile), { recursive: true });
  fs.writeFileSync(box.stateFile, JSON.stringify({ lastCli: "codex" }));
  assert.equal(box.run([]).status, 0);
  assert.notEqual(box.argsOf("codex"), null);
  assert.equal(box.argsOf("claude"), null);
  assert.equal(box.argsOf("devin"), null);
});

test("launcher: an unknown --cli exits 2, a missing CLI 127, and nothing is started", (t) => {
  const box = sandbox(["claude"]);
  t.after(box.cleanup);

  const unknown = box.run(["--cli", "bogus"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /--cli takes claude, devin or codex, not "bogus"/);

  const missing = box.run(["--cli", "devin"]);
  assert.equal(missing.status, 127);
  assert.match(missing.stderr, /the `devin` CLI was not found/);
  assert.match(missing.stderr, /\n\nTo use Devin:\n/);
  assert.ok(missing.stderr.includes("1. Install it: https://devin.ai (https://docs.devin.ai/work-with-devin/devin-cli)"));
  assert.ok(missing.stderr.includes("start Devin and type /plan2code."));
  // Only the steps for the requested CLI: no "install one of" list that contradicts it.
  assert.doesNotMatch(missing.stderr, /Install one:/);

  const missingCodex = box.run(["--cli", "codex"]);
  assert.equal(missingCodex.status, 127);
  assert.ok(missingCodex.stderr.includes("npm i -g @openai/codex"));
  assert.ok(missingCodex.stderr.includes("type $plan2code."));

  assert.equal(box.argsOf("claude"), null);
});

test("launcher: mergeModels keeps the shipped list first and drops user duplicates", () => {
  const { mergeModels, modelEntries } = require(LAUNCHER);
  const shipped = [{ id: "a", label: "A" }, { id: "b", label: "B" }];
  const user = [{ id: "b", label: "B old" }, { id: "c", label: "C" }, { id: "c", label: "C again" }];
  assert.deepEqual(mergeModels(shipped, user), [...shipped, { id: "c", label: "C" }]);
  assert.deepEqual(mergeModels(shipped, []), shipped);
  // A missing or corrupt user file yields no additions rather than an error.
  assert.deepEqual(modelEntries(null, "devin"), []);
  assert.deepEqual(modelEntries({ devin: "nope" }, "devin"), []);
  assert.deepEqual(modelEntries({ devin: [{ id: 1 }, null, { id: "ok", label: "Ok" }] }, "devin"), [{ id: "ok", label: "Ok" }]);
});

test("launcher: a strengths key in the models files is never read as a model list, and every shipped strength names a listed model", () => {
  const { modelEntries, mergeModels } = require(LAUNCHER);
  const shipped = JSON.parse(fs.readFileSync(path.join(path.dirname(LAUNCHER), "models.json"), "utf8"));
  assert.ok(shipped.strengths && typeof shipped.strengths === "object");
  assert.deepEqual(modelEntries(shipped, "strengths"), []);
  const claude = modelEntries(shipped, "claude");
  assert.ok(claude.length > 0);
  const user = { claude: [{ id: "mine", label: "Mine" }], strengths: { claude: { best: { model: "mine" } } } };
  assert.deepEqual(modelEntries(user, "strengths"), []);
  assert.deepEqual(mergeModels(claude, modelEntries(user, "claude")), [...claude, { id: "mine", label: "Mine" }]);
  assert.deepEqual(mergeModels(claude, modelEntries({ claude: user.claude }, "claude")), mergeModels(claude, modelEntries(user, "claude")));
  // Only Claude Code and Devin ship a mapping, and every row names a model in that agent's list.
  assert.deepEqual(Object.keys(shipped.strengths).sort(), ["claude", "devin"]);
  for (const [agent, rows] of Object.entries(shipped.strengths)) {
    assert.deepEqual(Object.keys(rows), ["thrifty", "balanced", "best"], agent);
    const ids = new Set(shipped[agent].map((m) => m.id));
    for (const row of Object.values(rows)) assert.ok(ids.has(row.model), `${agent}: ${row.model}`);
  }
});

test("launcher: the shipped models.json is curated Devin at low/medium/high only", () => {
  const shipped = JSON.parse(fs.readFileSync(path.join(path.dirname(LAUNCHER), "models.json"), "utf8"));
  assert.ok(shipped.claude.length > 0);
  assert.ok(shipped.devin.length > 0 && shipped.devin.length <= 30);
  for (const { id, label } of shipped.devin) {
    assert.ok(id && label);
    assert.doesNotMatch(id, /(xhigh|max|fast|priority)$/);
  }
});

test("launcher: with no CLI installed it exits 127 and explains how to get one and how to run the skill from an agent", (t) => {
  const box = sandbox([]);
  t.after(box.cleanup);
  const result = box.run([]);
  assert.equal(result.status, 127);
  assert.match(result.stderr, /Plan2Code runs inside an AI coding agent CLI, and none was found/);
  // Every built-in's label, install command and official page.
  for (const part of [
    "Claude Code: npm i -g @anthropic-ai/claude-code",
    "https://code.claude.com/docs/en/setup",
    "Codex: npm i -g @openai/codex",
    "https://github.com/openai/codex",
    "Devin: https://devin.ai",
    "https://docs.devin.ai/work-with-devin/devin-cli",
  ]) {
    assert.ok(result.stderr.includes(part), part);
  }
  // The same pointer install.js prints for custom agents; no hand-editing of agents.json.
  assert.ok(result.stderr.includes(NO_AGENT_POINTER));
  assert.doesNotMatch(result.stderr, /editing/);
  assert.ok(result.stderr.includes("type /plan2code ($plan2code in Codex)"));
  assert.match(result.stderr, /cd into the project/);
});

test("launcher: a forwarded argument with a space and a cmd metacharacter arrives unchanged", (t) => {
  // On Windows the stand-in is a .cmd, so this goes through the cmd.exe quoting in quoteForCmd.
  const box = sandbox(["claude"]);
  t.after(box.cleanup);
  const result = box.run(["--append-system-prompt", "a b&c"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(box.argsOf("claude"), ["/plan2code", "--append-system-prompt", "a b&c"]);
});

test("launcher: the CLI's non-zero exit code is passed through", (t) => {
  const box = sandbox(["claude"]);
  t.after(box.cleanup);
  const result = box.run([], { P2C_TEST_EXIT: "7" });
  assert.equal(result.status, 7, result.stderr);
  assert.notEqual(box.argsOf("claude"), null);
});
/** A `git ls-remote --tags` answer for `tags`, written to a file the launcher reads in git's place. */
function lsRemoteStub(box, tags) {
  const file = path.join(box.dir, "ls-remote.txt");
  const lines = tags.map((tag, i) => `${String(i + 1).repeat(40).slice(0, 40)}\trefs/tags/${tag}`);
  fs.writeFileSync(file, lines.join("\n") + "\n");
  return { PLAN2CODE_LS_REMOTE_FILE: file };
}

const REPO = "git+https://github.com/jparkerweb/plan2code.git";

test("launcher: update installs the newest release tag, by version and not by name or order", (t) => {
  const box = sandbox(["npx", "claude"]);
  t.after(box.cleanup);
  // v3.10.0 beats v3.9.0 numerically; a pre-release, a peeled line and a non-release tag never count.
  const env = lsRemoteStub(box, ["v3.9.0", "v3.10.0", "v3.10.1-rc1", "v3.10.0^{}", "nightly", "v3.2.0"]);
  const result = box.run(["update"], env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Updating Plan2Code to v3\.10\.0\.\.\./);
  const args = box.argsOf("npx");
  assert.ok(args, "npx was not run");
  assert.ok(args.includes("--update"), args.join(" "));
  assert.ok(args.includes(`${REPO}#v3.10.0`), args.join(" "));
  assert.ok(!args.includes("--force"), args.join(" "));
  assert.equal(fs.readFileSync(path.join(box.dir, "bin", "npx.ref"), "utf8"), "v3.10.0", "the run is marked with the ref it picked");
  assert.equal(box.argsOf("claude"), null);
});

test("launcher: update --main installs the tip of main, as it always did", (t) => {
  const box = sandbox(["npx"]);
  t.after(box.cleanup);
  const result = box.run(["update", "--main"], lsRemoteStub(box, ["v9.9.9"]));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Updating Plan2Code to the newest work on main\.\.\./);
  const args = box.argsOf("npx");
  assert.ok(args.includes(REPO), args.join(" "));
  assert.ok(!args.some((arg) => arg.includes("#")), args.join(" "));
  // Unreleased work on main carries the last release's version, so the installer's "Already on"
  // check would stop it: --main always reinstalls.
  assert.ok(args.includes("--force"), args.join(" "));
  // Marked as chosen, so install.js's redirect for older launchers leaves it on main.
  assert.equal(fs.readFileSync(path.join(box.dir, "bin", "npx.ref"), "utf8"), "main");
});

test("launcher: update --tag reinstalls for a branch, and not for a release tag", (t) => {
  const box = sandbox(["npx"]);
  t.after(box.cleanup);
  assert.equal(box.run(["update", "--tag", "release"]).status, 0);
  let args = box.argsOf("npx");
  assert.ok(args.includes(`${REPO}#release`) && args.includes("--force"), args.join(" "));
  assert.equal(box.run(["update", "--tag", "v3.0.2"]).status, 0);
  args = box.argsOf("npx");
  assert.ok(args.includes(`${REPO}#v3.0.2`) && !args.includes("--force"), args.join(" "));
});

test("launcher: update --tag installs the plain release tag when the ref list cannot be read", (t) => {
  const box = sandbox(["npx"]);
  t.after(box.cleanup);
  // No tag list is available at all: --tag must not need one, and falls back to the plain tag.
  const result = box.run(["update", "--tag", "v3.0.2"], { PLAN2CODE_LS_REMOTE_FILE: path.join(box.dir, "missing.txt") });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Updating Plan2Code to v3\.0\.2\.\.\./);
  assert.ok(box.argsOf("npx").includes(`${REPO}#v3.0.2`), box.argsOf("npx").join(" "));
});

/** A fixture's `git ls-remote --tags --heads` answer, written where the launcher reads it in git's place. */
function fixtureStub(box, text) {
  const file = path.join(box.dir, "ls-remote-fixture.txt");
  fs.writeFileSync(file, text);
  return { PLAN2CODE_LS_REMOTE_FILE: file };
}

/** What the last npx run got (its arguments, the fetch ref and the release ref it was marked with), cleared for the next run. */
function lastInstall(box) {
  const bin = path.join(box.dir, "bin");
  const read = (name) => {
    const file = path.join(bin, name);
    if (!fs.existsSync(file)) return null;
    const text = fs.readFileSync(file, "utf8");
    fs.rmSync(file);
    return text;
  };
  const args = read("npx.json");
  return { args: args && JSON.parse(args), ref: read("npx.ref"), releaseRef: read("npx.release") };
}

test("launcher: update fetches the newest release's install tag and names the logical release", (t) => {
  const fx = createInstallRefFixture();
  t.after(fx.cleanup);
  const box = sandbox(["npx"]);
  t.after(box.cleanup);
  const result = box.run(["update"], fixtureStub(box, fx.snapshotText()));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Updating Plan2Code to v3\.1\.2\.\.\./);
  assert.doesNotMatch(result.stdout, /install-v/, "the person reads the release, never the fetch ref");
  const { args, ref, releaseRef } = lastInstall(box);
  assert.deepEqual(args, ["--yes", "--allow-git=all", `${REPO}#install-v3.1.2`, "--update"]);
  assert.equal(ref, "install-v3.1.2");
  assert.equal(releaseRef, "v3.1.2");
});

test("launcher: update ignores a stale moving release branch and falls back to plain tags when no install tag is advertised", (t) => {
  const stale = createInstallRefFixture({ releaseVersion: "2.0.0" });
  t.after(stale.cleanup);
  const legacy = createInstallRefFixture({ releases: [{ version: "1.0.0" }, { version: "2.0.0", annotated: true }] });
  t.after(legacy.cleanup);
  const box = sandbox(["npx"]);
  t.after(box.cleanup);
  assert.equal(box.run(["update"], fixtureStub(box, stale.snapshotText())).status, 0);
  assert.deepEqual(lastInstall(box), { args: ["--yes", "--allow-git=all", `${REPO}#install-v3.1.2`, "--update"], ref: "install-v3.1.2", releaseRef: "v3.1.2" });
  const result = box.run(["update"], fixtureStub(box, legacy.snapshotText()));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Updating Plan2Code to v2\.0\.0\.\.\./);
  assert.deepEqual(lastInstall(box), { args: ["--yes", "--allow-git=all", `${REPO}#v2.0.0`, "--update"], ref: "v2.0.0", releaseRef: "v2.0.0" });
});

test("launcher: update --tag vX.Y.Z rolls back through the install tag when advertised, the plain tag otherwise", (t) => {
  const fx = createInstallRefFixture();
  t.after(fx.cleanup);
  const box = sandbox(["npx"]);
  t.after(box.cleanup);
  const env = fixtureStub(box, fx.snapshotText());
  for (const [tag, fetchRef] of [
    ["v2.0.0", "install-v2.0.0"],
    ["v3.1.2", "install-v3.1.2"],
    ["v1.0.0", "v1.0.0"],
    ["v0.9.0", "v0.9.0"],
  ]) {
    const result = box.run(["update", "--tag", tag], env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`Updating Plan2Code to ${tag.replace(/\./g, "\\.")}\\.\\.\\.`));
    // A release rollback never forces: the installer's own version check decides.
    assert.deepEqual(lastInstall(box), { args: ["--yes", "--allow-git=all", `${REPO}#${fetchRef}`, "--update"], ref: fetchRef, releaseRef: tag }, tag);
  }
});

test("launcher: update --tag install-vX.Y.Z is read as its release, with a notice; a malformed install-v is refused", (t) => {
  const fx = createInstallRefFixture();
  t.after(fx.cleanup);
  const box = sandbox(["npx"]);
  t.after(box.cleanup);
  const env = fixtureStub(box, fx.snapshotText());
  const result = box.run(["update", "--tag", "install-v2.0.0"], env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /install-v2\.0\.0 is how release v2\.0\.0 is fetched; updating by its release name, v2\.0\.0\./);
  assert.match(result.stdout, /Updating Plan2Code to v2\.0\.0\.\.\./);
  assert.deepEqual(lastInstall(box), { args: ["--yes", "--allow-git=all", `${REPO}#install-v2.0.0`, "--update"], ref: "install-v2.0.0", releaseRef: "v2.0.0" });
  for (const bad of ["install-v2", "install-v2.0.0-rc1", "install-vlatest", "install-v"]) {
    const refused = box.run(["update", "--tag", bad], env);
    assert.equal(refused.status, 2, bad);
    assert.match(refused.stderr, /is not a release install tag: use --tag with the release, for example --tag v3\.0\.2/, bad);
    assert.equal(lastInstall(box).args, null, bad);
  }
});

test("launcher: --main and branch tags force a reinstall and carry no release ref", (t) => {
  const fx = createInstallRefFixture();
  t.after(fx.cleanup);
  const box = sandbox(["npx"]);
  t.after(box.cleanup);
  // An inherited release ref must not leak into a run that is not a release.
  const env = { ...fixtureStub(box, fx.snapshotText()), PLAN2CODE_RELEASE_REF: "v9.9.9" };
  assert.equal(box.run(["update", "--main"], env).status, 0);
  assert.deepEqual(lastInstall(box), { args: ["--yes", "--allow-git=all", REPO, "--update", "--force"], ref: "main", releaseRef: null });
  for (const branch of ["feature/demo", "release", "install-feature"]) {
    assert.equal(box.run(["update", "--tag", branch], env).status, 0, branch);
    assert.deepEqual(lastInstall(box), { args: ["--yes", "--allow-git=all", `${REPO}#${branch}`, "--update", "--force"], ref: branch, releaseRef: null }, branch);
  }
});

test("launcher: uninstall runs the newest release's installer through its install tag", (t) => {
  const fx = createInstallRefFixture();
  t.after(fx.cleanup);
  const box = sandbox(["npx"]);
  t.after(box.cleanup);
  assert.equal(box.run(["uninstall", "--yes"], fixtureStub(box, fx.snapshotText())).status, 0);
  assert.deepEqual(lastInstall(box), { args: ["--yes", "--allow-git=all", `${REPO}#install-v3.1.2`, "--uninstall", "--yes"], ref: "install-v3.1.2", releaseRef: "v3.1.2" });
});

test("launcher: normalizeUpdateTagInput maps only an exact install tag, refuses a malformed one, leaves the rest", () => {
  const { normalizeUpdateTagInput } = require(LAUNCHER);
  assert.deepEqual(normalizeUpdateTagInput("install-v3.10.0"), { ref: "v3.10.0", notice: "install-v3.10.0 is how release v3.10.0 is fetched; updating by its release name, v3.10.0." });
  assert.match(normalizeUpdateTagInput("install-v3.1").error, /install-v3\.1 is not a release install tag/);
  for (const ref of ["v3.0.2", "main", "release", "feature/install-v1.0.0", "install-feature"]) assert.deepEqual(normalizeUpdateTagInput(ref), { ref }, ref);
});

test("launcher: update --force reaches the installer", (t) => {
  const box = sandbox(["npx"]);
  t.after(box.cleanup);
  assert.equal(box.run(["update", "--force"], lsRemoteStub(box, ["v3.1.0"])).status, 0);
  const args = box.argsOf("npx");
  assert.ok(args.includes("--update") && args.includes("--force"), args.join(" "));
  assert.ok(args.includes(`${REPO}#v3.1.0`), args.join(" "));
});

test("launcher: update with no release list says so and installs nothing", (t) => {
  const box = sandbox(["npx"]);
  t.after(box.cleanup);
  const result = box.run(["update"], lsRemoteStub(box, ["nightly", "v1.0"]));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /could not find the newest Plan2Code release/);
  assert.match(result.stderr, /--main/);
  assert.match(result.stderr, /--tag v3\.0\.2/);
  assert.equal(box.argsOf("npx"), null);
});

test("launcher: update refuses a --tag with no value, both --main and --tag, and an unknown option", (t) => {
  const box = sandbox(["npx"]);
  t.after(box.cleanup);
  for (const [args, message] of [
    [["update", "--tag"], /--tag needs a release or branch/],
    [["update", "--main", "--tag", "v3.0.2"], /use --main or --tag, not both/],
    [["update", "--nope"], /unknown option for update: --nope/],
  ]) {
    const result = box.run(args);
    assert.equal(result.status, 2, args.join(" "));
    assert.match(result.stderr, message);
    assert.equal(box.argsOf("npx"), null);
  }
});

test("launcher: update --xsi after|now reaches the installer as --xsi <word> after --update, and is left out without it", (t) => {
  const fx = createInstallRefFixture();
  t.after(fx.cleanup);
  const box = sandbox(["npx"]);
  t.after(box.cleanup);
  const env = fixtureStub(box, fx.snapshotText());
  for (const word of ["after", "now"]) {
    const result = box.run(["update", "--xsi", word], env);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(lastInstall(box).args, ["--yes", "--allow-git=all", `${REPO}#install-v3.1.2`, "--update", "--xsi", word], word);
  }
  // With --force and a pinned tag, in any order: the installer still reads --update [--force] [--xsi <word>].
  assert.equal(box.run(["update", "--xsi", "now", "--tag", "v2.0.0", "--force"], env).status, 0);
  assert.deepEqual(lastInstall(box).args, ["--yes", "--allow-git=all", `${REPO}#install-v2.0.0`, "--update", "--force", "--xsi", "now"]);
  assert.equal(box.run(["update", "--main", "--xsi", "after"], env).status, 0);
  assert.deepEqual(lastInstall(box).args, ["--yes", "--allow-git=all", REPO, "--update", "--force", "--xsi", "after"]);
  // No --xsi, no flag: the installer's arguments stay as they were.
  assert.equal(box.run(["update"], env).status, 0);
  assert.deepEqual(lastInstall(box).args, ["--yes", "--allow-git=all", `${REPO}#install-v3.1.2`, "--update"]);
});

test("launcher: update refuses an --xsi with no value or any word but after and now, with the usage line", (t) => {
  const box = sandbox(["npx"]);
  t.after(box.cleanup);
  for (const [args, message] of [
    [["update", "--xsi"], /--xsi needs after or now, for example --xsi after/],
    [["update", "--xsi", "--force"], /--xsi needs after or now/],
    [["update", "--xsi", "later"], /--xsi takes after or now, not later/],
    [["update", "--xsi", "After"], /--xsi takes after or now, not After/],
    [["update", "--xsi", ""], /--xsi needs after or now/],
  ]) {
    const result = box.run(args);
    assert.equal(result.status, 2, args.join(" "));
    assert.match(result.stderr, message, args.join(" "));
    assert.match(result.stderr, /Usage: plan2code update \[--main\] \[--force\] \[--tag <ref>\] \[--xsi after\|now\]/);
    assert.equal(box.argsOf("npx"), null, args.join(" "));
  }
});

test("launcher: parseUpdateArgs reads --xsi after|now beside the other options and leaves it out when absent", () => {
  const { parseUpdateArgs } = require(LAUNCHER);
  assert.deepEqual(parseUpdateArgs(["--xsi", "after"]), { main: false, force: false, xsi: "after" });
  assert.deepEqual(parseUpdateArgs(["--force", "--xsi", "now", "--tag", "v3.0.2"]), { main: false, force: true, xsi: "now", tag: "v3.0.2" });
  assert.deepEqual(parseUpdateArgs([]), { main: false, force: false });
  assert.equal("xsi" in parseUpdateArgs(["--main"]), false);
  assert.match(parseUpdateArgs(["--xsi", "soon"]).error, /--xsi takes after or now, not soon/);
});

test("launcher help: the usage names update's --xsi after|now", () => {
  const { usageText } = require(LAUNCHER);
  assert.match(usageText(), /plan2code update --xsi after\|now\s+While an XSI run is going: update after the run, or now/);
});

test("launcher: update passes npx's exit code through", (t) => {
  const box = sandbox(["npx"]);
  t.after(box.cleanup);
  assert.equal(box.run(["update", "--main"], { P2C_TEST_EXIT: "3" }).status, 3);
});

test("launcher: uninstall runs the npx install with --uninstall and starts no agent", (t) => {
  const box = sandbox(["npx", "claude"]);
  t.after(box.cleanup);
  const result = box.run(["uninstall", "--yes", "--purge"], lsRemoteStub(box, ["v3.1.0", "v3.0.2"]));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Uninstalling Plan2Code\.\.\./);
  const args = box.argsOf("npx");
  assert.ok(args, "npx was not run");
  assert.ok(args.includes("--uninstall") && args.includes("--yes") && args.includes("--purge"), args.join(" "));
  assert.ok(!args.includes("--update"), args.join(" "));
  // The newest release's installer, never unreleased work on main.
  assert.ok(args.includes(`${REPO}#v3.1.0`), args.join(" "));
  assert.equal(box.argsOf("claude"), null);
});

test("launcher: uninstall falls back to main when the newest release cannot be found", (t) => {
  const box = sandbox(["npx"]);
  t.after(box.cleanup);
  const result = box.run(["uninstall", "--yes"], lsRemoteStub(box, ["nightly"]));
  assert.equal(result.status, 0, result.stderr);
  const args = box.argsOf("npx");
  assert.ok(args.includes(REPO) && !args.some((arg) => arg.includes("#")), args.join(" "));
});

test("launcher: uninstall passes npx's exit code through", (t) => {
  const box = sandbox(["npx"]);
  t.after(box.cleanup);
  assert.equal(box.run(["uninstall"], { P2C_TEST_EXIT: "4", ...lsRemoteStub(box, ["v3.1.0"]) }).status, 4);
});

test("launcher: uninstall refuses an unknown option without running npx", (t) => {
  const box = sandbox(["npx"]);
  t.after(box.cleanup);
  const result = box.run(["uninstall", "--nuke"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown option\(s\) for uninstall: --nuke/);
  assert.equal(box.argsOf("npx"), null);
});

test("launcher: release notice prints from a fresh cache", (t) => {
  const box = sandbox(["claude"], { installed: "1.0.0" });
  t.after(box.cleanup);
  writeCache(box, "9.9.9");
  const result = box.run([]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes("Plan2Code v9.9.9 is out (you have v1.0.0). Run: plan2code update"), result.stdout);
  assert.notEqual(box.argsOf("claude"), null);
});

test("launcher: no notice when current, stale or missing, and the start does not wait", (t) => {
  // PATH holds only the stand-ins, so the detached refresh finds no git: nothing may wait on it.
  const cases = [
    ["current", (box) => writeCache(box, "1.0.0")],
    ["stale", (box) => writeCache(box, "9.9.9", 2 * 60 * 60 * 1000)],
    ["missing", () => {}],
  ];
  for (const [name, setup] of cases) {
    const box = sandbox(["claude"], { installed: "1.0.0" });
    t.after(box.cleanup);
    setup(box);
    const started = Date.now();
    const result = box.run([]);
    const took = Date.now() - started;
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    assert.doesNotMatch(result.stdout, NOTICE_LINE, name);
    assert.notEqual(box.argsOf("claude"), null, name);
    assert.ok(took < 5000, `${name}: the start took ${took} ms`);
  }
});

test("launcher: compareVersions orders X.Y.Z numerically and refuses anything else", () => {
  const { compareVersions } = require(LAUNCHER);
  assert.equal(compareVersions("1.9.0", "1.10.0"), -1);
  assert.equal(compareVersions("2.0.0", "2.0.0"), 0);
  assert.equal(compareVersions("3.0.0", "2.9.9"), 1);
  assert.equal(compareVersions("1.0.0", null), null);
  assert.equal(compareVersions("v1.0.0", "1.0.0"), null);
});

test("launcher: parseRegQueryValue reads REG_SZ and REG_EXPAND_SZ, and expandPercentVars fills in names", () => {
  const { parseRegQueryValue, expandPercentVars } = require(LAUNCHER);
  const out = "\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %USERPROFILE%\\.pi\\agent\\bin;C:\\Tools\r\n\r\n";
  assert.equal(parseRegQueryValue(out), "%USERPROFILE%\\.pi\\agent\\bin;C:\\Tools");
  assert.equal(parseRegQueryValue("    Path    REG_SZ    C:\\A\r\n"), "C:\\A");
  assert.equal(parseRegQueryValue("ERROR: The system was unable to find the specified registry key or value.\r\n"), null);
  assert.equal(expandPercentVars("%userprofile%\\x;%NOPE%\\y", { USERPROFILE: "C:\\Users\\me" }), "C:\\Users\\me\\x;%NOPE%\\y");
});

// A terminal opened before an agent's installer added its folder keeps the old PATH: the
// launcher reads the saved one too, so a custom agent is offered in every terminal.
test("launcher: on Windows the saved user PATH fills in folders the inherited PATH lacks", { skip: !IS_WINDOWS }, (t) => {
  const { addSavedWindowsPath, parseRegQueryValue, expandPercentVars } = require(LAUNCHER);
  const reg = spawnSync(path.join(process.env.SystemRoot, "System32", "reg.exe"), ["query", "HKCU\\Environment", "/v", "Path"], { encoding: "utf8" });
  const saved = parseRegQueryValue(reg.stdout);
  if (!saved) return t.skip("no user PATH saved in the registry");
  const first = expandPercentVars(saved).split(";").find(Boolean);
  const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH");
  const before = { PATH: process.env[pathKey], NO: process.env.PLAN2CODE_NO_SAVED_PATH };
  t.after(() => {
    process.env[pathKey] = before.PATH;
    if (before.NO === undefined) delete process.env.PLAN2CODE_NO_SAVED_PATH;
    else process.env.PLAN2CODE_NO_SAVED_PATH = before.NO;
  });
  delete process.env.PLAN2CODE_NO_SAVED_PATH;
  process.env[pathKey] = "C:\\stale-terminal-path";
  addSavedWindowsPath();
  const dirs = process.env[pathKey].split(";");
  assert.equal(dirs[0], "C:\\stale-terminal-path", "the inherited PATH keeps its place in front");
  // Compared as the launcher dedupes them: the machine PATH may already hold the
  // same folder spelled another way (a trailing backslash, another case), and that copy wins.
  const id = (dir) => path.resolve(dir.replace(/^"|"$/g, "")).toLowerCase();
  assert.ok(dirs.map(id).includes(id(first)), `${first} is added from the saved PATH`);
  const length = dirs.length;
  addSavedWindowsPath();
  assert.equal(process.env[pathKey].split(";").length, length, "a second call adds nothing twice");
});

test("launcher: renderBanner draws Planny and the name, colored only through paint", () => {
  const { renderBanner, paint } = require(LAUNCHER);
  const plain = renderBanner(paint(false));
  assert.doesNotMatch(plain, /\x1b/);
  for (const part of ["╭───╮", "╰┬─┬╯", "★", "Plan2Code"]) assert.ok(plain.includes(part), part);
  assert.ok(plain.split("\n").length >= 4);
  const colored = renderBanner(paint(true));
  assert.ok(colored.includes("\x1b["));
  assert.ok(colored.includes("\x1b[0m"));
});

test("launcher: paint wraps text in the escape codes only when color is on", () => {
  const { paint } = require(LAUNCHER);
  assert.equal(paint(false).red("x"), "x");
  assert.equal(paint(true).red("x"), "\x1b[31mx\x1b[0m");
});

test("launcher: a piped run prints no escape codes, with or without NO_COLOR", (t) => {
  const box = sandbox(["claude"]);
  t.after(box.cleanup);
  const none = sandbox([]);
  t.after(none.cleanup);
  for (const env of [{}, { NO_COLOR: "1" }]) {
    const runs = [box.run([], env), box.run(["--cli", "bogus"], env), none.run([], env)];
    assert.deepEqual(runs.map((r) => r.status), [0, 2, 127]);
    for (const r of runs) {
      assert.doesNotMatch(r.stdout, /\x1b/);
      assert.doesNotMatch(r.stderr, /\x1b/);
    }
  }
});


// The desktop app hand-off. The stand-in app is found through PLAN2CODE_APP; "no display" is
// only something a Linux run can ask for, since Windows and macOS always count as having one.
const NO_DISPLAY = { DISPLAY: "", WAYLAND_DISPLAY: "" };
const CLASSIC_ARGS = ["/plan2code"];

test("launcher app: with no app installed the agent starts exactly as before", (t) => {
  const box = sandbox(["claude"]);
  t.after(box.cleanup);
  const result = box.run([]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(box.argsOf("claude"), CLASSIC_ARGS);
  assert.equal(box.appExists(), false);
});

test("launcher app: --classic runs today's flow even with the app installed, and is never forwarded", (t) => {
  const box = sandbox(["claude"]);
  t.after(box.cleanup);
  const result = box.run(["--classic", "--verbose"], { PLAN2CODE_APP: box.appFile });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(box.argsOf("claude"), [...CLASSIC_ARGS, "--verbose"]);
  assert.equal(box.appExists(), false);
});

test("launcher app: no display on Linux runs today's flow even with the app installed", { skip: process.platform !== "linux" }, (t) => {
  const box = sandbox(["claude"]);
  t.after(box.cleanup);
  const result = box.run([], { PLAN2CODE_APP: box.appFile, ...NO_DISPLAY });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(box.argsOf("claude"), CLASSIC_ARGS);
  assert.equal(box.appExists(), false);
});

test("launcher app: with the app and a display it starts the app on the folder, agent and model, and no agent", (t) => {
  const box = sandbox(["claude", "codex"]);
  t.after(box.cleanup);
  const display = process.platform === "linux" ? { DISPLAY: ":0" } : {};
  const result = box.run(["--cli", "codex", "--model", "gpt-5"], { PLAN2CODE_APP: box.appFile, ...display });
  assert.equal(result.status, 0, result.stderr);
  const appArgs = box.appArgs();
  assert.ok(appArgs, "the stand-in app was never started");
  // The launcher runs in the sandbox folder, so that folder is the project.
  assert.equal(appArgs[0], "--project");
  assert.equal(fs.realpathSync(appArgs[1]), fs.realpathSync(box.dir));
  // No keyboard to ask on, so the prompts stay on, as in the terminal flow.
  assert.deepEqual(appArgs.slice(2), ["--agent", "codex", "--model", "gpt-5", "--permissions", "checked"]);
  assert.equal(box.argsOf("claude"), null);
  assert.equal(box.argsOf("codex"), null);
  assert.match(result.stdout, /Opened the Plan2Code app/);
});

test("launcher app: a model is left out of the app's arguments when none was chosen", (t) => {
  const box = sandbox(["claude"]);
  t.after(box.cleanup);
  const display = process.platform === "linux" ? { DISPLAY: ":0" } : {};
  const result = box.run([], { PLAN2CODE_APP: box.appFile, ...display });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(box.appArgs().slice(2), ["--agent", "claude", "--permissions", "checked"]);
});

test("launcher app: at a keyboard it asks about permission prompts and passes the answer to the app", async (t) => {
  const display = process.platform === "linux" ? { DISPLAY: ":0" } : {};
  // A fresh sandbox per answer: the stand-in app starts detached, so a reused one could show the last record.
  for (const [send, mode] of [["n\n", "checked"], ["\n", "bypass"]]) {
    const box = sandbox(["claude"]);
    t.after(box.cleanup);
    const result = await runAtTerminal(box, ["--model", "opus"], [{ when: /Turn permission prompts off\? \[Y\/n\]: $/, send }], {
      env: { PLAN2CODE_APP: box.appFile, ...display },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.sent, 1, "the permission question was never asked");
    assert.deepEqual(box.appArgs().slice(2), ["--agent", "claude", "--model", "opus", "--permissions", mode]);
    assert.equal(box.argsOf("claude"), null);
  }
});

test("launcher app: --keep-permissions and --bypass-permissions answer for the app without asking", (t) => {
  const display = process.platform === "linux" ? { DISPLAY: ":0" } : {};
  for (const [flags, mode] of [[["--bypass-permissions"], "bypass"], [["--bypass-permissions", "--keep-permissions"], "checked"]]) {
    const box = sandbox(["claude"]);
    t.after(box.cleanup);
    assert.equal(box.run(flags, { PLAN2CODE_APP: box.appFile, ...display }).status, 0);
    assert.deepEqual(box.appArgs().slice(2), ["--agent", "claude", "--permissions", mode]);
  }
});

test("launcher app: an app that cannot start falls back to the terminal flow", (t) => {
  const box = sandbox(["claude"]);
  t.after(box.cleanup);
  const display = process.platform === "linux" ? { DISPLAY: ":0" } : {};
  // Present but not runnable (no execute bit on POSIX, not a program on Windows).
  const broken = path.join(path.dirname(box.appFile), IS_WINDOWS ? "broken.exe" : "broken");
  fs.writeFileSync(broken, "not a program");
  const result = box.run([], { PLAN2CODE_APP: broken, ...display });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /could not start the app/);
  assert.deepEqual(box.argsOf("claude"), CLASSIC_ARGS);
});

test("launcher app: modelFrom reads --model, --model= and Codex's -m", () => {
  const { modelFrom } = require(LAUNCHER);
  assert.equal(modelFrom(["--model", "x"], "claude"), "x");
  assert.equal(modelFrom(["--model=x"], "claude"), "x");
  assert.equal(modelFrom(["-m", "x"], "codex"), "x");
  assert.equal(modelFrom(["-m=x"], "codex"), "x");
  assert.equal(modelFrom(["-mx"], "codex"), "x");
  assert.equal(modelFrom(["-m"], "codex"), null);
  assert.equal(modelFrom(["-m", "x"], "claude"), null);
  assert.equal(modelFrom(["--verbose"], "claude"), null);
});

// osascript exits 1 both on a cancel and on a failure; only the cancel has -128.
test("launcher picker: on macOS an exit 1 is a cancel only with osascript's (-128); elsewhere an exit 1 with nothing picked stays a cancel", () => {
  const { pickerCancelled } = require(LAUNCHER);
  const cancel = "0:17: execution error: User canceled. (-128)\n";
  const failure = "0:4: execution error: The variable this is not defined. (-2753)\n";
  assert.equal(pickerCancelled(1, "", cancel, "darwin"), true);
  assert.equal(pickerCancelled(1, "", failure, "darwin"), false, "a failure falls through to the typed prompt");
  assert.equal(pickerCancelled(1, "", "", "darwin"), false);
  assert.equal(pickerCancelled(1, null, null, "darwin"), false);
  for (const platform of ["linux", "win32"]) {
    assert.equal(pickerCancelled(1, "", "", platform), true, platform);
    assert.equal(pickerCancelled(1, "", "Gtk-WARNING\n", platform), true, platform);
    assert.equal(pickerCancelled(3, "", "", platform), false, platform);
  }
  for (const platform of ["darwin", "linux", "win32"]) {
    assert.equal(pickerCancelled(0, "", "", platform), true, `${platform}: exit 0 with nothing picked`);
    assert.equal(pickerCancelled(0, "/some/folder\n", "", platform), false, `${platform}: a pick`);
    assert.equal(pickerCancelled(1, "/some/folder\n", cancel, platform), false, `${platform}: something printed is no cancel`);
  }
});

test("launcher picker: pickFolder decides a cancel through pickerCancelled", () => {
  const source = fs.readFileSync(require.resolve(LAUNCHER), "utf8");
  const body = source.slice(source.indexOf("async function pickFolder"), source.indexOf("async function projectCwd"));
  assert.match(body, /pickerCancelled\(result\.status, result\.stdout, result\.stderr\)/);
  assert.doesNotMatch(body, /result\.status === 1/, "no cancel rule left beside it");
  const failed = body.indexOf("The folder picker did not work");
  assert.ok(failed > body.indexOf("pickerCancelled(") && failed < body.indexOf("await ask("), "a failed picker says so before the typed prompt");
});

test("launcher app: an app that starts and then exits with a failure falls back to the terminal flow", (t) => {
  const box = sandbox(["claude"]);
  t.after(box.cleanup);
  const display = process.platform === "linux" ? { DISPLAY: ":0" } : {};
  const result = box.run([], { PLAN2CODE_APP: box.crashFile, ...display });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /the app exited at once \(code 3\)/);
  assert.deepEqual(box.argsOf("claude"), CLASSIC_ARGS);
  assert.doesNotMatch(result.stdout, /Opened the Plan2Code app/);
});

test("launcher app: hasDisplay refuses an SSH session on Windows and macOS, but Linux only cares about DISPLAY", () => {
  const launcherPath = require.resolve(LAUNCHER);
  const realPlatform = process.platform;
  const saved = {
    DISPLAY: process.env.DISPLAY,
    WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY,
    SSH_CONNECTION: process.env.SSH_CONNECTION,
    SSH_TTY: process.env.SSH_TTY,
  };
  for (const key of Object.keys(saved)) delete process.env[key];

  // IS_WINDOWS/IS_MAC are consts captured from process.platform at require time, so testing a
  // platform other than this machine's needs a fresh module instance loaded under a faked one.
  function hasDisplayOn(platform) {
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    delete require.cache[launcherPath];
    try {
      return require(LAUNCHER).hasDisplay();
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
      delete require.cache[launcherPath];
    }
  }

  try {
    for (const platform of ["win32", "darwin"]) {
      assert.equal(hasDisplayOn(platform), true, platform);
      process.env.SSH_CONNECTION = "10.0.0.1 51000 10.0.0.2 22";
      assert.equal(hasDisplayOn(platform), false, `${platform} SSH_CONNECTION`);
      delete process.env.SSH_CONNECTION;
      process.env.SSH_TTY = "/dev/ttys000";
      assert.equal(hasDisplayOn(platform), false, `${platform} SSH_TTY`);
      delete process.env.SSH_TTY;
    }
    // Linux never looks at the SSH env vars; DISPLAY/WAYLAND_DISPLAY alone still decides.
    process.env.SSH_CONNECTION = "10.0.0.1 51000 10.0.0.2 22";
    assert.equal(hasDisplayOn("linux"), false);
    process.env.DISPLAY = ":0";
    assert.equal(hasDisplayOn("linux"), true);
    delete process.env.DISPLAY;
    delete process.env.SSH_CONNECTION;
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    // Re-require with the real platform so later tests in this file see the host's own module.
    delete require.cache[launcherPath];
    require(LAUNCHER);
  }
});

test("launcher app: looksLikeProject checks for a .git entry, AGENTS.md or a specs folder", () => {
  const { looksLikeProject } = require(LAUNCHER);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-project-"));
  try {
    assert.equal(looksLikeProject(dir), false);
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "");
    assert.equal(looksLikeProject(dir), true);
    fs.rmSync(path.join(dir, "AGENTS.md"));
    // A worktree's .git is a file, not a directory, and still counts.
    fs.writeFileSync(path.join(dir, ".git"), "gitdir: ../elsewhere/.git/worktrees/x\n");
    assert.equal(looksLikeProject(dir), true);
    fs.rmSync(path.join(dir, ".git"));
    assert.equal(looksLikeProject(dir), false);
    fs.mkdirSync(path.join(dir, "specs"));
    assert.equal(looksLikeProject(dir), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("launcher app: a folder that doesn't look like a project is refused without a terminal to confirm it", (t) => {
  const box = sandbox(["claude"], { project: false });
  t.after(box.cleanup);
  const result = box.run([]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /doesn't look like a project/);
  assert.equal(box.argsOf("claude"), null);
});

test("launcher app: an AGENTS.md marks the folder as a project, so the agent starts as usual", (t) => {
  const box = sandbox(["claude"]);
  t.after(box.cleanup);
  const result = box.run([]);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /doesn't look like a project/);
  assert.notEqual(box.argsOf("claude"), null);
});

// Custom agents (~/.plan2code/agents.json). The shared fixture is the contract the console and
// the desktop app read too; the rest starts real stand-ins from a temp home.
const CASES = JSON.parse(fs.readFileSync(path.join(ROOT, "scripts", "fixtures", "agents-cases.json"), "utf8"));
const GOOSE = {
  id: "goose",
  name: "Goose",
  command: "goose",
  args: ["--yes", "{prompt}"],
  bypassArgs: ["--bypass"],
  models: [{ id: "m1", label: "Model one" }, { id: "m2" }],
};

/** Write ~/.plan2code/agents.json (an object is stringified; a string goes in as it is). */
function writeAgents(box, file) {
  const target = path.join(box.home, ".plan2code", "agents.json");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, typeof file === "string" ? file : JSON.stringify(file));
  return target;
}

const goose = (extra = {}) => ({ schema: 1, agents: [{ ...GOOSE, ...extra }] });

for (const c of CASES.files) {
  test(`launcher agents file: ${c.name}`, () => {
    const { normalizeAgents } = require(LAUNCHER);
    const { agents, warnings } = normalizeAgents(c.raw);
    assert.deepEqual(agents, c.agents);
    if (!c.warnings.length) assert.deepEqual(warnings, []);
    for (const part of c.warnings) {
      assert.ok(warnings.some((w) => w.includes(part)), `a warning names "${part}": ${JSON.stringify(warnings)}`);
    }
  });
}

for (const c of CASES.buildArgs) {
  test(`launcher buildArgs: ${c.name}`, () => {
    const { buildArgs } = require(LAUNCHER);
    assert.deepEqual(buildArgs(c.entry, c.options), c.args);
  });
}

test("launcher agents: --cli <custom id> starts it with args, the model through modelArgs, then bypassArgs and the forwarded args", (t) => {
  const box = sandbox(["claude", "goose"]);
  t.after(box.cleanup);
  writeAgents(box, goose());
  const result = box.run(["--cli", "goose", "--bypass-permissions", "--model", "m1", "--verbose"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(box.argsOf("goose"), ["--yes", "/plan2code", "--model", "m1", "--bypass", "--verbose"]);
  assert.equal(box.argsOf("claude"), null);
  assert.equal(JSON.parse(fs.readFileSync(box.stateFile, "utf8")).lastCli, "goose");
  // No model chosen and no models flag: the model arguments are left out.
  assert.equal(box.run(["--cli=goose", "--bypass-permissions"]).status, 0);
  assert.deepEqual(box.argsOf("goose"), ["--yes", "/plan2code", "--bypass"]);
  // --keep-permissions leaves bypassArgs out.
  assert.equal(box.run(["--cli=goose", "--keep-permissions"]).status, 0);
  assert.deepEqual(box.argsOf("goose"), ["--yes", "/plan2code"]);
});

test("launcher agents: a custom agent with no bypassArgs is never asked about prompts and starts with its own", (t) => {
  const box = sandbox(["goose"]);
  t.after(box.cleanup);
  writeAgents(box, goose({ bypassArgs: [] }));
  const result = box.run(["--cli", "goose"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(box.argsOf("goose"), ["--yes", "/plan2code"]);
  assert.doesNotMatch(result.stdout, /permission prompts off/);
});

test("launcher app: a custom agent with no bypassArgs is handed to the app with no permission flag", (t) => {
  const box = sandbox(["goose"]);
  t.after(box.cleanup);
  writeAgents(box, goose({ bypassArgs: [] }));
  const display = process.platform === "linux" ? { DISPLAY: ":0" } : {};
  assert.equal(box.run(["--cli", "goose"], { PLAN2CODE_APP: box.appFile, ...display }).status, 0);
  // No question applies, so the app keeps its own default (as its launch card does).
  assert.deepEqual(box.appArgs().slice(2), ["--agent", "goose"]);
});

// The app found at ~/.plan2code/app/ with a 3.4.3 install record: a "keep the prompts" answer must
// never reach it, while an Enter still may. On Windows the stand-in is no real program, so a start
// attempt falls back to the terminal; the "too old" line is what tells the two paths apart there.
test("launcher app: an n answer never goes to an app too old to read it, and an Enter still does", async (t) => {
  const display = process.platform === "linux" ? { DISPLAY: ":0" } : {};
  const oldApp = () => {
    const box = sandbox(["claude"]);
    t.after(box.cleanup);
    const appDir = path.join(box.home, ".plan2code", "app");
    fs.mkdirSync(appDir, { recursive: true });
    const file = path.join(appDir, IS_WINDOWS ? "plan2code-app.exe" : "plan2code-app");
    fs.copyFileSync(box.appFile, file);
    fs.chmodSync(file, 0o755);
    fs.writeFileSync(path.join(box.home, ".plan2code", "install.json"), JSON.stringify({ version: "3.4.3", pieces: ["app"], appVersion: "3.4.3" }));
    return box;
  };
  const question = /Turn permission prompts off\? \[Y\/n\]: $/;

  const kept = oldApp();
  const no = await runAtTerminal(kept, ["--model", "opus"], [{ when: question, send: "n\n" }], { env: display });
  assert.equal(no.status, 0, no.stderr);
  assert.match(no.stdout, /too old to keep the permission prompts on/);
  assert.equal(kept.appExists(), false);
  assert.deepEqual(kept.argsOf("claude"), ["/plan2code", "--model", "opus"]);

  const dropped = oldApp();
  const enter = await runAtTerminal(dropped, ["--model", "opus"], [{ when: question, send: "\n" }], { env: display });
  assert.equal(enter.status, 0, enter.stderr);
  assert.doesNotMatch(enter.stdout, /too old to keep the permission prompts on/);
  if (!IS_WINDOWS) {
    assert.deepEqual(dropped.appArgs().slice(-2), ["--permissions", "bypass"]);
    assert.equal(dropped.argsOf("claude"), null);
  }
});

test("launcher app: appReadsPermissions trusts only an app release that reads --permissions", () => {
  const { appReadsPermissions } = require(LAUNCHER);
  // 3.4.3 is published and still starts the agent with checks off whatever it is passed.
  assert.equal(appReadsPermissions({ appVersion: "3.4.3" }), false);
  assert.equal(appReadsPermissions({ appVersion: "3.4.4" }), true);
  assert.equal(appReadsPermissions({ appVersion: "4.0.0" }), true);
  assert.equal(appReadsPermissions({ pieces: ["app"] }), false);
  assert.equal(appReadsPermissions(null), false);
  assert.equal(appReadsPermissions({ appVersion: "nightly" }), false);
  assert.equal(appReadsPermissions(null, "/some/app"), true);
});

test("launcher agents: the last pick can be a custom id, and the --cli error names custom ids", (t) => {
  const box = sandbox(["claude", "goose"]);
  t.after(box.cleanup);
  writeAgents(box, goose());
  fs.mkdirSync(path.dirname(box.stateFile), { recursive: true });
  fs.writeFileSync(box.stateFile, JSON.stringify({ lastCli: "goose" }));
  assert.equal(box.run([]).status, 0);
  assert.notEqual(box.argsOf("goose"), null);
  assert.equal(box.argsOf("claude"), null);
  const bad = box.run(["--cli", "bogus"]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--cli takes claude, devin, codex or goose, not "bogus"/);
});

test("launcher agents: the model menu is the agent's own models, with no shipped list or user models.json", (t) => {
  const box = sandbox([]);
  t.after(box.cleanup);
  fs.mkdirSync(path.join(box.home, ".plan2code"), { recursive: true });
  const file = writeAgents(box, goose());
  const { customClis, listModels, hasModelFlag } = require(LAUNCHER);
  const [cli] = customClis(file, false);
  assert.deepEqual(listModels(cli), [{ id: "m1", label: "Model one" }, { id: "m2", label: "" }]);
  assert.deepEqual(listModels(customClis(writeAgents(box, goose({ models: [] })), false)[0]), []);
  // Only --model counts for a custom agent: Codex's -m does not.
  assert.equal(hasModelFlag(["--model", "x"], "goose"), true);
  assert.equal(hasModelFlag(["-m", "x"], "goose"), false);
  // A model given on the command line goes through modelArgs, once.
  assert.deepEqual(cli.args(["--model=m2", "-x"], { bypass: true }), ["--yes", "/plan2code", "--model", "m2", "--bypass", "-x"]);
  assert.deepEqual(cli.args(["-x"]), ["--yes", "/plan2code", "-x"]);
});

test("launcher agents: the menu lists the built-ins found first, then the custom agents that resolve", (t) => {
  const box = sandbox(["goose", "codex", "claude"]);
  t.after(box.cleanup);
  const file = writeAgents(box, { schema: 1, agents: [GOOSE, { id: "ghost", name: "Ghost", command: "ghost-cmd" }] });
  const { customClis, runnableClis } = require(LAUNCHER);
  const realPath = process.env.PATH;
  process.env.PATH = path.join(box.dir, "bin");
  t.after(() => {
    process.env.PATH = realPath;
  });
  const { installed, missing } = runnableClis(customClis(file, false));
  assert.deepEqual(installed.map((cli) => cli.id), ["claude", "codex", "goose"]);
  assert.deepEqual(missing.map((cli) => cli.id), ["ghost"]);
});

test("launcher agents: with no terminal to ask, a custom agent's model line names its own default", (t) => {
  const box = sandbox(["goose"]);
  t.after(box.cleanup);
  writeAgents(box, goose());
  const result = box.run(["--cli", "goose"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Goose will start with its own default model\. To pick one, run `plan2code --model <id>`\./);
  assert.doesNotMatch(result.stdout, /last used/);
});

test("launcher agents: a custom agent whose command is not found is left out and named when nothing can run", (t) => {
  const box = sandbox(["claude"]);
  t.after(box.cleanup);
  writeAgents(box, { schema: 1, agents: [{ id: "ghost", name: "Ghost", command: "ghost-cmd" }] });
  // Left out of the way: claude still starts.
  assert.equal(box.run([]).status, 0);
  assert.notEqual(box.argsOf("claude"), null);
  const asked = box.run(["--cli", "ghost"]);
  assert.equal(asked.status, 127);
  assert.match(asked.stderr, /Custom agent Ghost: ghost-cmd not found/);

  const none = sandbox([]);
  t.after(none.cleanup);
  writeAgents(none, { schema: 1, agents: [{ id: "ghost", name: "Ghost", command: "ghost-cmd" }] });
  const result = none.run([]);
  assert.equal(result.status, 127);
  assert.match(result.stderr, /Custom agent Ghost: ghost-cmd not found/);
  // Custom agents are fixed where they are added: User Preferences, Agents & models.
  assert.ok(result.stderr.includes(NO_AGENT_POINTER));
});

test("launcher agents: a malformed agents.json warns on a terminal, never crashes, and gives no agents", (t) => {
  const box = sandbox(["claude"]);
  t.after(box.cleanup);
  const file = writeAgents(box, "{ not json");
  const { customClis } = require(LAUNCHER);
  const lines = [];
  const realError = console.error;
  console.error = (line) => lines.push(String(line));
  try {
    assert.deepEqual(customClis(file, true), []);
    assert.deepEqual(customClis(path.join(box.home, "missing.json"), true), []);
  } finally {
    console.error = realError;
  }
  assert.equal(lines.length, 1);
  assert.match(lines[0], /plan2code: agents\.json: agents\.json is not valid JSON/);
  // A piped run prints no warning, and the built-ins carry on.
  const result = box.run([]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.notEqual(box.argsOf("claude"), null);
});

test("launcher agents: the app hand-over passes a custom id and its model unchanged", (t) => {
  const box = sandbox(["goose"]);
  t.after(box.cleanup);
  writeAgents(box, goose());
  const display = process.platform === "linux" ? { DISPLAY: ":0" } : {};
  const result = box.run(["--cli", "goose", "--model", "m2"], { PLAN2CODE_APP: box.appFile, ...display });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(box.appArgs().slice(2), ["--agent", "goose", "--model", "m2", "--permissions", "checked"]);
  assert.equal(box.argsOf("goose"), null);
  assert.equal(JSON.parse(fs.readFileSync(box.stateFile, "utf8")).lastCli, "goose");
});

/* ------------------------- the shipped agent list (installed layout) ------------------------- */

const OS_KEY = IS_WINDOWS ? "win" : process.platform === "darwin" ? "mac" : "linux";
const SHIPPED_AGENTS = JSON.parse(fs.readFileSync(path.join(path.dirname(LAUNCHER), "agents.json"), "utf8"));
const builtin = (id) => SHIPPED_AGENTS.agents.find((a) => a.id === id);
const leadRun = (id) => builtin(id).install[OS_KEY][0].run;

test("launcher list: the menu and launch come from the sandboxed agents.json + agent-lookup.mjs", (t) => {
  const box = sandbox(["claude", "devin", "codex"], { installed: "0.0.0" });
  t.after(box.cleanup);
  const result = box.run(["--cli", "devin", "--bypass-permissions", "--verbose"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(box.argsOf("devin"), ["--permission-mode", "bypass", "--verbose", "--", "/plan2code"]);
  // The menu's order and shape come from the list: --cli errors list the same ids.
  const bad = box.run(["--cli", "bogus"]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--cli takes claude, devin or codex, not "bogus"/);
});

test("launcher list: a forwarded --model fills {model} in place; Codex's -m forwards untouched", (t) => {
  const box = sandbox(["claude", "codex"], { installed: "0.0.0" });
  t.after(box.cleanup);
  assert.equal(box.run(["--cli", "claude", "--model", "opus"]).status, 0);
  assert.deepEqual(box.argsOf("claude"), ["/plan2code", "--model", "opus"]);
  assert.equal(box.run(["--cli", "codex", "-m", "x"]).status, 0);
  assert.deepEqual(box.argsOf("codex"), ["-m", "x", "$plan2code"]);
});

test("launcher list: the last-used notice names the gone agent and the pick, on a terminal only", () => {
  const { lastUsedNotice } = require(LAUNCHER);
  const all = [
    { id: "claude", label: "Claude Code" },
    { id: "devin", label: "Devin" },
  ];
  const installed = [all[0]];
  assert.equal(lastUsedNotice(installed, all, "devin"), "Devin (last used) was not found, using Claude Code");
  assert.equal(lastUsedNotice(installed, all, "claude"), null, "still runnable");
  assert.equal(lastUsedNotice(installed, all, "ghost"), "ghost (last used) was not found, using Claude Code");
  assert.equal(lastUsedNotice([], all, "devin"), null, "nothing to use");
  assert.equal(lastUsedNotice(installed, all, undefined), null);
});

test("launcher list: a missing agent-lookup.mjs falls back to the built-in list", (t) => {
  const box = sandbox(["claude"], { installed: "0.0.0", lookup: false });
  t.after(box.cleanup);
  const result = box.run([]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(box.argsOf("claude"), ["/plan2code"]);
});

test("launcher list: with no agent and no terminal it prints this OS's install steps and exits 127", (t) => {
  const box = sandbox([], { installed: "0.0.0" });
  t.after(box.cleanup);
  const result = box.run([]);
  assert.equal(result.status, 127);
  for (const id of ["claude", "devin", "codex"]) {
    assert.ok(result.stderr.includes(leadRun(id)), `${id}: ${leadRun(id)}`);
    assert.ok(result.stderr.includes(builtin(id).installUrl), id);
  }
  assert.ok(result.stderr.includes(NO_AGENT_POINTER));
  assert.doesNotMatch(result.stderr, /agents\.json/);
});

test("launcher list: --cli for a missing built-in prints its lead install line and exits 127", (t) => {
  const box = sandbox(["claude"], { installed: "0.0.0" });
  t.after(box.cleanup);
  const result = box.run(["--cli", "devin"]);
  assert.equal(result.status, 127);
  assert.match(result.stderr, /the `devin` CLI was not found/);
  assert.ok(result.stderr.includes(leadRun("devin")), leadRun("devin"));
  assert.ok(result.stderr.includes(builtin("devin").installUrl));
});

test("launcher agents: a full-path command starts, and on Windows a .cmd in a folder with a space too", (t) => {
  const box = sandbox([]);
  t.after(box.cleanup);
  const spaced = path.join(box.dir, "with space");
  fs.mkdirSync(spaced);
  const recorder = path.join(box.dir, "bin", "record.js");
  let file;
  if (IS_WINDOWS) {
    file = path.join(spaced, "spaced.cmd");
    fs.writeFileSync(file, `@"${process.execPath}" "${recorder}" spaced %*\r\n`);
    // A same-named file in the project folder (the launcher's cwd) must not run instead.
    fs.writeFileSync(path.join(box.dir, "spaced.cmd"), `@"${process.execPath}" "${recorder}" decoy %*\r\n`);
  } else {
    file = path.join(spaced, "spaced");
    fs.writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${recorder}" spaced "$@"\n`);
    fs.chmodSync(file, 0o755);
  }
  writeAgents(box, { schema: 1, agents: [{ id: "spaced", name: "Spaced", command: file, args: ["{prompt}"] }] });
  // Some shells already set the switch the launcher sets; the run starts without it.
  const result = box.run(["--cli", "spaced", "--note", "a b"], { NoDefaultCurrentDirectoryInExePath: undefined });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(box.argsOf("spaced"), ["/plan2code", "--note", "a b"]);
  assert.equal(box.argsOf("decoy"), null);
});

/* ------------------------- first-run setup (the browser setup page) ------------------------- */

// When no agent can run and a person can see a page, the launcher opens the console's
// agent-less `setup` workflow (`open --workflow setup`, plus `--for-cli` when one agent
// was asked for), then waits on the session until a send carries `__start`. These drive
// runSetupFlow() directly against a stand-in console.mjs that records each call and
// answers `wait` from a step list in P2C_FAKE_STEPS.

// The app-window variables scrubbedEnv() must strip from the console child (NFR-2).
const APP_VARS = [
  "PLAN2CODE_IN_APP",
  "PLAN2CODE_APP_TOKEN",
  "PLAN2CODE_APP_ANNOUNCE",
  "PLAN2CODE_EMBED_ORIGIN",
  "PLAN2CODE_CONSOLE_SID",
  "PLAN2CODE_APP_VERSION",
];

// The stand-in console: every call is recorded (argv plus which app vars leaked through),
// `open` prints a setup session's JSON, `wait` plays back the numbered step. A step the
// test forgot to write ends as a Cancel rather than hanging the four-hour cap.
const FAKE_CONSOLE = [
  'import fs from "node:fs";',
  'import path from "node:path";',
  'const dir = path.dirname(process.argv[1]);',
  `const APP = ${JSON.stringify(APP_VARS)};`,
  'fs.appendFileSync(path.join(dir, "calls.jsonl"), JSON.stringify({ argv: process.argv.slice(2), appVars: APP.filter((k) => k in process.env) }) + "\\n");',
  'if (process.argv[2] === "open") {',
  '  console.log(JSON.stringify({ sid: "setup-sid", url: "http://127.0.0.1:9/s/signtok/", setup: { url: "http://127.0.0.1:9/s/signtok/", token: "handover-tok" } }));',
  '} else if (process.argv[2] === "wait") {',
  '  const file = path.join(dir, "waits");',
  '  const n = fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) : 0;',
  '  fs.writeFileSync(file, String(n + 1));',
  '  const steps = JSON.parse(process.env.P2C_FAKE_STEPS || "[]");',
  '  const step = steps[n] || { exit: 30 };',
  '  if (step.print) console.log(JSON.stringify(step.print));',
  '  process.exit(step.exit === undefined ? 0 : step.exit);',
  '}',
].join("\n");

// A folder holding the stand-in console.mjs (the wait counter lives beside it); calls()
// replays what it was asked, oldest first.
function setupConsoleDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-setup-console-"));
  fs.writeFileSync(path.join(dir, "console.mjs"), FAKE_CONSOLE);
  return {
    dir,
    calls: () =>
      fs.existsSync(path.join(dir, "calls.jsonl"))
        ? fs.readFileSync(path.join(dir, "calls.jsonl"), "utf8").trim().split("\n").map(JSON.parse)
        : [],
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

// Point the console search at the stand-in and hand it the wait steps; restores
// PLAN2CODE_CONSOLE_DIR, P2C_FAKE_STEPS and any app vars `extra` set afterwards.
function setupEnv(t, dir, steps, extra = {}) {
  const keys = ["PLAN2CODE_CONSOLE_DIR", "P2C_FAKE_STEPS", ...APP_VARS];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.PLAN2CODE_CONSOLE_DIR = dir;
  process.env.P2C_FAKE_STEPS = JSON.stringify(steps);
  for (const [k, v] of Object.entries(extra)) process.env[k] = v;
  t.after(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
}

// A builtin-shaped list for runSetupFlow's re-lookup, and the send that starts claude.
const SETUP_CLIS = [{ id: "claude", label: "Claude Code", entry: { command: "claude" } }];
const START_CLAUDE = { print: { session: [{ i: "__start", agent: "claude" }] }, exit: 0 };
const foundAt = (file) => () => ({ state: "found", path: file });

test("launcher setup: a Start re-finds the agent and hands back the announce address and token", (t) => {
  const box = setupConsoleDir();
  t.after(box.cleanup);
  setupEnv(t, box.dir, [START_CLAUDE]);
  const { runSetupFlow } = require(LAUNCHER);
  const agentPath = path.join(box.dir, "claude.exe");
  const out = runSetupFlow("claude", SETUP_CLIS, foundAt(agentPath));
  assert.equal(out.cli.id, "claude");
  assert.equal(out.cli.path, agentPath, "the named agent is looked up again after the Start");
  assert.deepEqual(out.setup, { announce: "http://127.0.0.1:9/s/signtok/", token: "handover-tok" });
  assert.deepEqual(
    box.calls().map((c) => c.argv),
    [
      ["open", "--workflow", "setup", "--for-cli", "claude"],
      ["wait", "--session", "setup-sid", "--seconds", "240"],
    ]
  );
});

test("launcher setup: the console is spawned without the six app-window variables", (t) => {
  const box = setupConsoleDir();
  t.after(box.cleanup);
  // Every one set on this process: none may reach the console child.
  setupEnv(t, box.dir, [START_CLAUDE], Object.fromEntries(APP_VARS.map((k) => [k, "live"])));
  const { runSetupFlow } = require(LAUNCHER);
  runSetupFlow(undefined, SETUP_CLIS, foundAt(path.join(box.dir, "claude.exe")));
  const calls = box.calls();
  assert.deepEqual(calls[0].argv, ["open", "--workflow", "setup"], "no --for-cli without a named agent");
  for (const call of calls) assert.deepEqual(call.appVars, [], `app vars leaked into the console's ${call.argv[0]}`);
});

test("launcher setup: a send that is not a Start and a still-waiting slice keep the wait going", (t) => {
  const box = setupConsoleDir();
  t.after(box.cleanup);
  setupEnv(t, box.dir, [
    { print: { session: [{ i: "q1", type: "answer", kind: "choice", k: "A" }] }, exit: 0 },
    { exit: 10 },
    START_CLAUDE,
  ]);
  const { runSetupFlow } = require(LAUNCHER);
  const out = runSetupFlow(undefined, SETUP_CLIS, foundAt(path.join(box.dir, "claude.exe")));
  assert.equal(out.cli.id, "claude");
  assert.equal(box.calls().filter((c) => c.argv[0] === "wait").length, 3, "exit 10 re-runs the wait, exit 0 without a Start keeps it");
});

test("launcher setup: cancel, a gone server and a Start for an agent that still cannot run all end as 127", (t) => {
  const { runSetupFlow } = require(LAUNCHER);
  const cases = [
    ["cancel", [{ exit: 30 }]],
    ["server gone", [{ exit: 20 }]],
    ["Start for an agent the re-lookup misses", [{ print: { session: [{ i: "__start", agent: "ghost-cli" }] }, exit: 0 }]],
  ];
  for (const [name, steps] of cases) {
    const box = setupConsoleDir();
    t.after(box.cleanup);
    setupEnv(t, box.dir, steps);
    const out = runSetupFlow(undefined, SETUP_CLIS, foundAt(path.join(box.dir, "claude.exe")));
    assert.deepEqual(out, { code: 127 }, name);
  }
});

test("launcher setup: an older console's open line still yields the announce address and token from the url", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-setup-console-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // No setup block in the open output: sid and the /s/<token>/ url alone must do.
  fs.writeFileSync(
    path.join(dir, "console.mjs"),
    [
      'if (process.argv[2] === "open") {',
      '  console.log(JSON.stringify({ sid: "setup-sid", url: "http://127.0.0.1:9/s/signtok/" }));',
      '} else if (process.argv[2] === "wait") {',
      '  console.log(JSON.stringify({ session: [{ i: "__start", agent: "claude" }] }));',
      '}',
    ].join("\n")
  );
  setupEnv(t, dir, []);
  const out = require(LAUNCHER).runSetupFlow(undefined, SETUP_CLIS, foundAt("x"));
  assert.equal(out.cli.id, "claude");
  assert.deepEqual(out.setup, { announce: "http://127.0.0.1:9", token: "signtok" });
});

test("launcher setup: with no console.mjs anywhere, runSetupFlow returns null rather than guessing", (t) => {
  const launcherPath = require.resolve(LAUNCHER);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-no-console-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  // Every place findConsoleMjs() looks is derived from the home or
  // PLAN2CODE_CONSOLE_DIR, so a fresh module under an empty home finds nothing.
  const keys = ["HOME", "USERPROFILE", "PLAN2CODE_CONSOLE_HOME", "PLAN2CODE_CONSOLE_DIR"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  delete require.cache[launcherPath];
  try {
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env.PLAN2CODE_CONSOLE_HOME;
    delete process.env.PLAN2CODE_CONSOLE_DIR;
    assert.equal(require(LAUNCHER).runSetupFlow("claude", SETUP_CLIS, foundAt("x")), null);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    // Re-require with the real home so later tests see the host's own module.
    delete require.cache[launcherPath];
    require(LAUNCHER);
  }
});

test("launcher setup: a Start can name a custom agent; the launcher re-reads ~/.plan2code/agents.json", (t) => {
  const launcherPath = require.resolve(LAUNCHER);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-setup-home-"));
  const box = setupConsoleDir();
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    box.cleanup();
  });
  // USER_AGENTS_FILE is fixed at require time from the home, so the module needs
  // a fresh instance whose home is the scratch one.
  const keys = ["HOME", "USERPROFILE", "PLAN2CODE_CONSOLE_HOME"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  delete require.cache[launcherPath];
  try {
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.PLAN2CODE_CONSOLE_HOME = path.join(home, ".plan2code", "console");
    const { runSetupFlow } = require(LAUNCHER);
    const agent = path.join(box.dir, "myagent.cmd");
    fs.writeFileSync(agent, "@rem stand-in\r\n");
    fs.mkdirSync(path.join(home, ".plan2code"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".plan2code", "agents.json"),
      JSON.stringify({ schema: 1, agents: [{ id: "myagent", name: "My Agent", command: agent, args: ["{prompt}"] }] })
    );
    setupEnv(t, box.dir, [{ print: { session: [{ i: "__start", agent: "myagent" }] }, exit: 0 }]);
    const out = runSetupFlow(undefined, [], null);
    assert.equal(out.cli.id, "myagent");
    assert.equal(out.cli.custom, true);
    assert.equal(out.cli.path, agent);
    assert.equal(out.cli.fullPath, true);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    delete require.cache[launcherPath];
    require(LAUNCHER);
  }
});

test("launcher setup: with the app installed and no agent runnable, the app opens on the folder alone", (t) => {
  const box = sandbox([], { installed: "0.0.0" });
  t.after(box.cleanup);
  // npm's real global folder could hold a real agent; an empty prefix keeps "none runnable" certain.
  const display = process.platform === "linux" ? { DISPLAY: ":0" } : {};
  const result = box.run([], { PLAN2CODE_APP: box.appFile, npm_config_prefix: path.join(box.dir, "no-npm"), ...display });
  assert.equal(result.status, 0, result.stderr);
  const appArgs = box.appArgs();
  assert.ok(appArgs, "the stand-in app was never started");
  assert.equal(appArgs[0], "--project");
  assert.equal(fs.realpathSync(appArgs[1]), fs.realpathSync(box.dir));
  assert.deepEqual(appArgs.slice(2), [], "no --agent and no --model when none can run");
  assert.match(result.stdout, /Opened the Plan2Code app/);
});

test("launcher setup: no agent and no display keeps the old 127 and install steps", { skip: process.platform !== "linux" }, (t) => {
  const box = sandbox([], { installed: "0.0.0" });
  t.after(box.cleanup);
  const result = box.run([], { PLAN2CODE_APP: box.appFile, DISPLAY: "", WAYLAND_DISPLAY: "", npm_config_prefix: path.join(box.dir, "no-npm") });
  assert.equal(result.status, 127);
  assert.match(result.stderr, /none was found/);
  assert.equal(box.appExists(), false);
});

// The recent-folders rule: the same cases the desktop app's project.rs loads (the fixture holds
// both platforms' rules, so each runs on every OS: "win32" and "linux" are passed explicitly).
const RECENT_CASES = JSON.parse(fs.readFileSync(path.join(ROOT, "scripts", "fixtures", "recent-folders-cases.json"), "utf8"));
const RECENT_PLATFORMS = { win32: "win32", posix: "linux" };

/** The platform values ("win32" or "linux") a fixture case runs under. */
function recentPlatforms(testCase) {
  return testCase.platform ? [RECENT_PLATFORMS[testCase.platform]] : ["win32", "linux"];
}

test("launcher recent folders: readRecent follows the shared cases", () => {
  const { readRecent } = require(LAUNCHER);
  assert.ok(RECENT_CASES.read.length > 0);
  for (const c of RECENT_CASES.read) assert.deepEqual(readRecent(c.state), c.expect, c.name);
});

test("launcher recent folders: pushRecent follows the shared cases", () => {
  const { pushRecent } = require(LAUNCHER);
  assert.ok(RECENT_CASES.push.length > 0);
  for (const c of RECENT_CASES.push) {
    for (const platform of recentPlatforms(c)) assert.deepEqual(pushRecent(c.list, c.dir, platform), c.expect, `${c.name} (${platform})`);
  }
});

test("launcher recent folders: listRecent follows the shared cases", () => {
  const { listRecent } = require(LAUNCHER);
  assert.ok(RECENT_CASES.list.length > 0);
  for (const c of RECENT_CASES.list) {
    const exists = new Set(c.exists);
    for (const platform of recentPlatforms(c)) {
      assert.deepEqual(listRecent(c.list, { exists: (p) => exists.has(p), exclude: c.exclude, platform }), c.expect, `${c.name} (${platform})`);
    }
  }
});

test("launcher recent folders: pushRecent returns a new array and leaves its input alone", () => {
  const { pushRecent } = require(LAUNCHER);
  const list = ["/b", "/a"];
  pushRecent(list, "/c", "linux");
  assert.deepEqual(list, ["/b", "/a"]);
});

test("launcher recent folders: recordFolder writes both keys from a state with only lastFolder and keeps the rest", (t) => {
  const box = sandbox([]);
  t.after(box.cleanup);
  fs.mkdirSync(path.dirname(box.stateFile), { recursive: true });
  fs.writeFileSync(box.stateFile, JSON.stringify({ lastFolder: "/old", lastCli: "devin" }));
  const picked = path.join(box.dir, "picked");
  const script = `require(${JSON.stringify(LAUNCHER)}).recordFolder(${JSON.stringify(picked)});`;
  const result = spawnSync(process.execPath, ["-e", script], {
    encoding: "utf8",
    env: { ...process.env, HOME: box.home, USERPROFILE: box.home },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(box.stateFile, "utf8")), {
    lastFolder: picked,
    recentFolders: [picked, "/old"],
    lastCli: "devin",
  });
});

test("launcher folder menu: from the command, the current folder comes first, then the recents, then browse", () => {
  const { folderMenuRows } = require(LAUNCHER);
  const cwd = path.join(os.tmpdir(), "here");
  const recent = [path.join(os.tmpdir(), "one"), path.join(os.tmpdir(), "two")];
  assert.deepEqual(folderMenuRows({ fromShortcut: false, cwd, recent }), [
    { kind: "folder", dir: cwd, name: "here", detail: `${cwd} (current folder)`, label: `here  ${cwd} (current folder)` },
    { kind: "folder", dir: recent[0], name: "one", detail: recent[0], label: `one  ${recent[0]}` },
    { kind: "folder", dir: recent[1], name: "two", detail: recent[1], label: `two  ${recent[1]}` },
    { kind: "browse", label: "Choose another folder..." },
  ]);
});

test("launcher folder menu: from the shortcut, browse comes first, then the recents", () => {
  const { folderMenuRows } = require(LAUNCHER);
  const recent = [path.join(os.tmpdir(), "one")];
  assert.deepEqual(folderMenuRows({ fromShortcut: true, cwd: os.tmpdir(), recent }), [
    { kind: "browse", label: "Choose a folder..." },
    { kind: "folder", dir: recent[0], name: "one", detail: recent[0], label: `one  ${recent[0]}` },
  ]);
});

test("launcher folder menu: a drive root keeps its full text as its name", () => {
  const { folderMenuRows } = require(LAUNCHER);
  const root = path.parse(process.cwd()).root;
  const [row] = folderMenuRows({ fromShortcut: false, cwd: root, recent: [] });
  assert.equal(row.label, `${root}  ${root} (current folder)`);
  assert.equal(row.name, root);
  assert.equal(row.detail, `${root} (current folder)`);
});

test("launcher folder menu: Enter picks row 1, a number its row, anything else asks again", () => {
  const { folderMenuPick } = require(LAUNCHER);
  const rows = [{ kind: "folder", dir: "/a", label: "a" }, { kind: "folder", dir: "/b", label: "b" }, { kind: "browse", label: "x" }];
  assert.equal(folderMenuPick(rows, ""), rows[0]);
  assert.equal(folderMenuPick(rows, "  "), rows[0]);
  assert.equal(folderMenuPick(rows, "2"), rows[1]);
  assert.equal(folderMenuPick(rows, " 3 "), rows[2]);
  for (const answer of ["0", "9", "x", "1.5", "-1"]) assert.equal(folderMenuPick(rows, answer), null, answer);
});

test("launcher folder menu: with recent folders but no terminal, it starts in the current folder without a menu and records it", (t) => {
  const box = sandbox(["claude"]);
  t.after(box.cleanup);
  const older = path.join(box.dir, "older");
  fs.mkdirSync(older);
  fs.mkdirSync(path.dirname(box.stateFile), { recursive: true });
  fs.writeFileSync(box.stateFile, JSON.stringify({ recentFolders: [older], lastFolder: older, lastCli: "claude" }));
  const result = box.run([]);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /Which project folder\?/);
  assert.doesNotMatch(result.stdout, /Opening Plan2Code in/);
  assert.notEqual(box.argsOf("claude"), null);
  const { recentFolders, lastFolder, ...rest } = JSON.parse(fs.readFileSync(box.stateFile, "utf8"));
  assert.deepEqual(rest, { lastCli: "claude" });
  assertRecordedFirst({ recentFolders, lastFolder }, box.dir, [older]);
});

test("launcher folder menu: a folder that fails the project check is not recorded", (t) => {
  const box = sandbox(["claude"], { project: false });
  t.after(box.cleanup);
  const older = path.join(box.dir, "older");
  fs.mkdirSync(older);
  fs.mkdirSync(path.dirname(box.stateFile), { recursive: true });
  const state = { recentFolders: [older], lastFolder: older, lastCli: "claude" };
  fs.writeFileSync(box.stateFile, JSON.stringify(state));
  const result = box.run([]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /doesn't look like a project/);
  assert.equal(box.argsOf("claude"), null);
  assert.deepEqual(JSON.parse(fs.readFileSync(box.stateFile, "utf8")), state);
});

// --help, --version and the Node guard: none of them shows a prompt or starts an agent.
const PROMPT_TEXT = /Which|\(Y\/n\)|\(y\/N\)|Choose|Pick/;

for (const flag of ["--help", "-h", "help"]) {
  test(`launcher help: ${flag} prints the usage and exits 0 with no prompt`, (t) => {
    const box = sandbox(["claude"]);
    t.after(box.cleanup);
    const result = box.run([flag]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Usage: plan2code/m);
    for (const word of ["update", "uninstall", "--tag", "--main", "--force", "Go back to a release", "plan2code update --tag v3.0.2", "--cli", "--classic", "--keep-permissions", "--bypass-permissions", "--pick-folder"]) {
      assert.ok(result.stdout.includes(word), `the usage names ${word}`);
    }
    assert.match(result.stdout, /plan2code -- --help shows your agent's own help/);
    assert.doesNotMatch(result.stdout, PROMPT_TEXT);
    assert.equal(box.argsOf("claude"), null, "no agent started");
  });
}

for (const flag of ["--version", "-v"]) {
  test(`launcher version: ${flag} prints the installed version and exits 0 with no prompt`, (t) => {
    const box = sandbox(["claude"], { installed: "9.8.7" });
    t.after(box.cleanup);
    const result = box.run([flag]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "Plan2Code v9.8.7");
    assert.equal(box.argsOf("claude"), null, "no agent started");
  });
}

test("launcher help: --help after -- goes to the agent, without the separator", (t) => {
  const box = sandbox(["claude"]);
  t.after(box.cleanup);
  const result = box.run(["--", "--help"]);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /^Usage: plan2code/m);
  assert.deepEqual(box.argsOf("claude"), [...CLASSIC_ARGS, "--help"]);
});

test("launcher app: arguments the app does not take are named in one line", (t) => {
  const box = sandbox(["claude"]);
  t.after(box.cleanup);
  const display = process.platform === "linux" ? { DISPLAY: ":0" } : {};
  const result = box.run(["--model", "opus", "--verbose"], { PLAN2CODE_APP: box.appFile, ...display });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(box.appArgs().slice(2), ["--agent", "claude", "--model", "opus", "--permissions", "checked"]);
  assert.match(result.stdout, /not passed on: --verbose$/m);
});

test("launcher app: no dropped-argument line when nothing is dropped", (t) => {
  const box = sandbox(["claude"]);
  t.after(box.cleanup);
  const display = process.platform === "linux" ? { DISPLAY: ":0" } : {};
  const result = box.run(["--model", "opus"], { PLAN2CODE_APP: box.appFile, ...display });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /not passed on/);
});

test("launcher: droppedForApp keeps every argument but the model flag's forms", () => {
  const { droppedForApp } = require(LAUNCHER);
  assert.deepEqual(droppedForApp(["--model", "x", "--verbose"], "claude"), ["--verbose"]);
  assert.deepEqual(droppedForApp(["--model=x", "-p"], "claude"), ["-p"]);
  assert.deepEqual(droppedForApp(["-m", "x", "-mfoo", "--y"], "codex"), ["--y"]);
  assert.deepEqual(droppedForApp(["-m", "x"], "claude"), ["-m", "x"]);
  assert.deepEqual(droppedForApp([], "claude"), []);
});

test("launcher: the Node guard names the version on Node older than 18", () => {
  const { nodeVersionProblem } = require(LAUNCHER);
  assert.equal(nodeVersionProblem("16.20.2"), "Plan2Code needs Node.js 18 or newer; you have v16.20.2. Get it from nodejs.org");
  assert.equal(nodeVersionProblem("18.0.0"), null);
  assert.equal(nodeVersionProblem("26.1.0"), null);
});

test("launcher: an old Node fails fast with the guard's sentence", () => {
  // The guard runs before anything else, so a stubbed process.versions.node stops the load.
  const code = `Object.defineProperty(process.versions, "node", { value: "16.20.2" }); require(${JSON.stringify(LAUNCHER)});`;
  const result = spawnSync(process.execPath, ["-e", code], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Plan2Code needs Node\.js 18 or newer; you have v16\.20\.2\. Get it from nodejs\.org/);
});

test("launcher app: arguments after -- keep the run in this terminal even with the app installed", (t) => {
  const box = sandbox(["claude"]);
  t.after(box.cleanup);
  const display = process.platform === "linux" ? { DISPLAY: ":0" } : {};
  const result = box.run(["--", "--help"], { PLAN2CODE_APP: box.appFile, ...display });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(box.appExists(), false, "the app was not started");
  assert.deepEqual(box.argsOf("claude"), [...CLASSIC_ARGS, "--help"]);
  assert.doesNotMatch(result.stdout, /not passed on/);
});

// ---------------------------------------------------------------------------------------------
// Prompts at a "terminal". A preload marks stdin as a TTY, so the launcher asks its questions;
// stdin stays a pipe. Each prompt opens its own readline, and a readline takes everything
// waiting on the pipe, so answers piped in all at once reach the first prompt only: each
// answer is written once its prompt shows on stdout, after a short pause.

/**
 * Run the launcher with `steps` ([{ when: RegExp, send }]) answered in order, each `when`
 * matched against the stdout printed since the last answer. Resolves { status, stdout, stderr,
 * sent } once it exits (killed after 20s, so a prompt nobody answers fails the test, not hangs).
 */
function runAtTerminal(box, args, steps, { env = {}, cwd = box.dir } = {}) {
  const shim = path.join(box.dir, "tty-shim.cjs");
  fs.writeFileSync(shim, 'Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });\n');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["-r", shim, box.launcher, ...args], { cwd, env: box.envFor(env) });
    let stdout = "";
    let stderr = "";
    let from = 0;
    let sent = 0;
    let writing = false;
    const next = () => {
      if (writing || sent >= steps.length) return;
      if (!steps[sent].when.test(stdout.slice(from))) return;
      writing = true;
      from = stdout.length;
      setTimeout(() => {
        child.stdin.write(steps[sent].send);
        sent++;
        writing = false;
        next();
      }, 80);
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      next();
    });
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill(), 20000);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr, sent });
    });
  });
}

const NOT_A_PROJECT = /doesn't look like a project/;
const NOTHING_OPENED = "Nothing opened. cd into your project (or run `git init` here) and run `plan2code` again.";

test("launcher: isEmptyFolder ignores OS litter and calls an unreadable folder not empty", () => {
  const { isEmptyFolder } = require(LAUNCHER);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-empty-"));
  try {
    assert.equal(isEmptyFolder(dir), true);
    fs.writeFileSync(path.join(dir, ".DS_Store"), "");
    fs.writeFileSync(path.join(dir, "Thumbs.db"), "");
    assert.equal(isEmptyFolder(dir), true, "OS litter only");
    fs.writeFileSync(path.join(dir, "notes.txt"), "");
    assert.equal(isEmptyFolder(dir), false);
    assert.equal(isEmptyFolder(path.join(dir, "missing")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("launcher project check: an empty folder defaults to Yes, so Enter opens it", async (t) => {
  const box = sandbox(["claude"], { project: false });
  t.after(box.cleanup);
  const empty = path.join(box.dir, "new-project");
  fs.mkdirSync(empty);
  const result = await runAtTerminal(box, ["--bypass-permissions", "--model", "opus"], [{ when: /anyway\? \[Y\/n\]: $/, send: "\n" }], { cwd: empty });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.sent, 1, result.stdout);
  assert.match(result.stdout, NOT_A_PROJECT);
  assert.ok(!result.stdout.includes(NOTHING_OPENED));
  assert.ok(box.argsOf("claude"), "the agent started");
});

test("launcher project check: an empty folder answered n opens nothing and says what to do", async (t) => {
  const box = sandbox(["claude"], { project: false });
  t.after(box.cleanup);
  const empty = path.join(box.dir, "new-project");
  fs.mkdirSync(empty);
  const result = await runAtTerminal(box, ["--bypass-permissions", "--model", "opus"], [{ when: /\[Y\/n\]: $/, send: "n\n" }], { cwd: empty });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(NOTHING_OPENED), result.stdout);
  assert.equal(box.argsOf("claude"), null);
});

test("launcher project check: a folder with files that is not a project keeps No as the default", async (t) => {
  // The sandbox folder holds home/, bin/ and app/, and no git repo, AGENTS.md or specs/.
  const box = sandbox(["claude"], { project: false });
  t.after(box.cleanup);
  const declined = await runAtTerminal(box, ["--bypass-permissions", "--model", "opus"], [{ when: /anyway\? \[y\/N\]: $/, send: "\n" }]);
  assert.equal(declined.status, 0, declined.stderr);
  assert.equal(declined.sent, 1, declined.stdout);
  assert.ok(declined.stdout.includes(NOTHING_OPENED), declined.stdout);
  assert.equal(box.argsOf("claude"), null);

  const confirmed = await runAtTerminal(box, ["--bypass-permissions", "--model", "opus"], [{ when: /\[y\/N\]: $/, send: "y\n" }]);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.ok(!confirmed.stdout.includes(NOTHING_OPENED));
  assert.ok(box.argsOf("claude"), "a typed y opens it");
});

test("launcher menus: the agent tip shows once, and the model menu prints ids in a column beside each description", async (t) => {
  const box = sandbox(["claude", "devin"]);
  t.after(box.cleanup);
  // Agent menu, keyboard question, then model menu: three prompts, each answered in turn.
  const steps = (modelAnswer) => [
    { when: /Choice \[1\]: $/, send: "1\n" },
    { when: /\[Y\/n\]: $/, send: "\n" },
    { when: /Choice \[(agent default|\d+)\]: $/, send: modelAnswer },
  ];
  const first = await runAtTerminal(box, ["--classic"], steps("latest opus\n"));
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.sent, 3, first.stdout);
  assert.match(first.stdout, /skip this launcher and run `\/plan2code`/);
  assert.doesNotMatch(first.stdout, /That runs outside the desktop app/, "no app installed, so no line about it");
  // ids padded to the longest (opusplan), then the description; the first run's Enter is the agent's.
  assert.match(first.stdout, /^ {2}1\) default {3}your account setting$/m);
  assert.match(first.stdout, /^ {2}3\) sonnet {4}latest Sonnet$/m);
  assert.match(first.stdout, /^ {2}7\) opusplan {2}Opus in plan mode, Sonnet otherwise$/m);
  assert.match(first.stdout, /Choice \[agent default\]: /);
  assert.ok(box.argsOf("claude").includes("opus"), "a typed description picks its model");
  const state = JSON.parse(fs.readFileSync(box.stateFile, "utf8"));
  assert.equal(state.agentTipSeen, true);
  assert.equal(state.lastModels.claude, "opus");

  // Second run: no tip, and Enter runs the model marked (last used).
  const second = await runAtTerminal(box, ["--classic"], steps("\n"));
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.sent, 3, second.stdout);
  assert.doesNotMatch(second.stdout, /skip this launcher/);
  assert.match(second.stdout, /^ {2}4\) opus {6}latest Opus \(last used\)$/m);
  assert.match(second.stdout, /Choice \[4\]: /);
  assert.ok(box.argsOf("claude").includes("opus"));
});

test("launcher menus: with the desktop app installed the tip also says it runs outside the app", async (t) => {
  const box = sandbox(["claude", "devin"]);
  t.after(box.cleanup);
  const result = await runAtTerminal(box, ["--classic", "--bypass-permissions", "--model", "opus"], [{ when: /Choice \[1\]: $/, send: "\n" }], {
    env: { PLAN2CODE_APP: box.appFile },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /skip this launcher[^\n]*\n[^\n]*That runs outside the desktop app/);
  assert.equal(box.appExists(), false, "--classic kept the run in this terminal");
});
