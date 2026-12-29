// The optional `unattended` object on the built-in entries of src/launcher/agents.json is new
// data no existing JavaScript reader uses. These tests show each one ignores it: the shared
// lookup (loadAgentList, findAgent), the launcher's start line for every built-in, and
// install.js's copy of the file, which must carry it byte for byte.
// Run with: node --test scripts/test-agent-unattended.mjs

import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { findAgent, loadAgentList } from "../src/web-console/agent-lookup.mjs";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LAUNCHER_DIR = path.join(ROOT, "src", "launcher");
const SHIPPED = path.join(LAUNCHER_DIR, "agents.json");
const LAUNCHER = path.join(LAUNCHER_DIR, "plan2code.js");
const INSTALL = path.join(ROOT, "install.js");
const IS_WINDOWS = process.platform === "win32";
const BUILTINS = ["claude", "devin", "codex"];
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "version.json"), "utf8")).version;

// Inherited from the desktop app these change what the launcher and installer do (the AGENTS.md
// failure-log rule), so every child here starts without them.
const APP_VARS = [
  "PLAN2CODE_IN_APP",
  "PLAN2CODE_APP_TOKEN",
  "PLAN2CODE_APP_VERSION",
  "PLAN2CODE_APP_ANNOUNCE",
  "PLAN2CODE_EMBED_ORIGIN",
  "PLAN2CODE_CONSOLE_SID",
  "PLAN2CODE_LOOP_STRENGTH",
];
function cleanEnv(extra) {
  const env = { ...process.env, ...extra };
  for (const name of APP_VARS) delete env[name];
  return env;
}

/** The parsed list with every `unattended` key removed (a deep copy). */
function withoutUnattended(file) {
  const copy = JSON.parse(JSON.stringify(file));
  for (const entry of copy.agents) delete entry.unattended;
  return copy;
}

/** An entry list with `unattended` dropped from each entry, for comparing reader output. */
const strip = (list) =>
  list.map((entry) => {
    const { unattended, ...rest } = entry;
    return rest;
  });

let base;
let shippedFile;
let withDir; // agents.json: the shipped bytes
let withoutDir; // agents.json: the same list, no `unattended` anywhere
let launchers; // { with, without, control }: an installed launcher layout reading that folder's list

/**
 * An installed launcher as install.js lays it out (launcher, models.json, update-check.mjs,
 * agent-lookup.mjs and version.json in <home>/.plan2code/bin/) with `agentsFile` as its
 * agents.json, a fresh release-check cache so no refresh starts, and a bin folder of stand-in
 * claude / devin / codex commands that record their arguments to <bin>/<cli>.json.
 */
function launcherBox(name, agentsFile) {
  const dir = path.join(base, `launcher-${name}`);
  const home = path.join(dir, "home");
  const bin = path.join(dir, "bin");
  const binCopy = path.join(home, ".plan2code", "bin");
  const consoleHome = path.join(home, ".plan2code", "console");
  fs.mkdirSync(binCopy, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(consoleHome, { recursive: true });
  // The launcher's cwd: marked as a project so the project-confirmation gate does not fire.
  fs.writeFileSync(path.join(dir, "AGENTS.md"), "");
  const launcher = path.join(binCopy, "plan2code.js");
  fs.copyFileSync(LAUNCHER, launcher);
  fs.copyFileSync(path.join(LAUNCHER_DIR, "models.json"), path.join(binCopy, "models.json"));
  fs.copyFileSync(path.join(ROOT, "src", "web-console", "update-check.mjs"), path.join(binCopy, "update-check.mjs"));
  fs.copyFileSync(path.join(ROOT, "src", "web-console", "agent-lookup.mjs"), path.join(binCopy, "agent-lookup.mjs"));
  fs.copyFileSync(agentsFile, path.join(binCopy, "agents.json"));
  fs.writeFileSync(path.join(binCopy, "version.json"), JSON.stringify({ name: "Plan2Code", version: "1.0.0" }));
  fs.writeFileSync(path.join(consoleHome, "update-check.json"), JSON.stringify({ checkedAt: Date.now(), latest: "1.0.0" }));
  const recorder = path.join(bin, "record.js");
  fs.writeFileSync(
    recorder,
    'require("fs").writeFileSync(require("path").join(__dirname, process.argv[2] + ".json"), JSON.stringify(process.argv.slice(3)));\n'
  );
  for (const cli of BUILTINS) {
    if (IS_WINDOWS) {
      fs.writeFileSync(path.join(bin, `${cli}.cmd`), `@"${process.execPath}" "${recorder}" ${cli} %*\r\n`);
    } else {
      const file = path.join(bin, cli);
      fs.writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${recorder}" ${cli} "$@"\n`);
      fs.chmodSync(file, 0o755);
    }
  }
  const env = cleanEnv({ PATH: bin, PLAN2CODE_NO_SAVED_PATH: "1", HOME: home, USERPROFILE: home, PLAN2CODE_CONSOLE_HOME: consoleHome });
  return {
    /** The arguments `cli` was started with for `args`, or null; throws on a non-zero exit. */
    start(cli, args) {
      const record = path.join(bin, `${cli}.json`);
      fs.rmSync(record, { force: true });
      const result = spawnSync(process.execPath, [launcher, "--cli", cli, ...args], { cwd: dir, input: "", encoding: "utf8", env });
      assert.equal(result.status, 0, `${name} ${cli} ${args.join(" ")}: ${result.stderr}`);
      return fs.existsSync(record) ? JSON.parse(fs.readFileSync(record, "utf8")) : null;
    },
  };
}

before(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-unattended-"));
  shippedFile = JSON.parse(fs.readFileSync(SHIPPED, "utf8"));
  withDir = path.join(base, "with");
  withoutDir = path.join(base, "without");
  fs.mkdirSync(withDir);
  fs.mkdirSync(withoutDir);
  fs.copyFileSync(SHIPPED, path.join(withDir, "agents.json"));
  fs.writeFileSync(path.join(withoutDir, "agents.json"), JSON.stringify(withoutUnattended(shippedFile), null, 2) + "\n");
  // A control list that differs from the shipped one in a field the launcher does read, so the
  // tests below can tell the launcher really takes its start line from the folder's list.
  const controlDir = path.join(base, "control");
  fs.mkdirSync(controlDir);
  const control = withoutUnattended(shippedFile);
  control.agents.find((a) => a.id === "claude").bypassArgs = ["--control-bypass"];
  fs.writeFileSync(path.join(controlDir, "agents.json"), JSON.stringify(control));
  launchers = {
    with: launcherBox("with", path.join(withDir, "agents.json")),
    without: launcherBox("without", path.join(withoutDir, "agents.json")),
    control: launcherBox("control", path.join(controlDir, "agents.json")),
  };
});

after(() => {
  if (base) fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("the shipped list carries unattended on the three built-ins (the premise of this file)", () => {
  const ids = shippedFile.agents.filter((a) => a.unattended && typeof a.unattended === "object").map((a) => a.id);
  assert.deepEqual(ids, BUILTINS);
  const without = JSON.parse(fs.readFileSync(path.join(withoutDir, "agents.json"), "utf8"));
  assert.ok(without.agents.every((a) => !("unattended" in a)), "the stripped copy has no unattended key");
});

/* ------------------------------------------------------- agent-lookup.mjs */

test("loadAgentList: the shipped list and the list without unattended give the same entries and warnings", () => {
  const withList = loadAgentList({ dir: withDir });
  const withoutList = loadAgentList({ dir: withoutDir });
  assert.deepEqual(withList.warnings, []);
  assert.deepEqual(withList.warnings, withoutList.warnings);
  assert.deepEqual(withList.builtins.map((a) => a.id), BUILTINS);
  assert.deepEqual(strip(withList.builtins), withoutList.builtins);
  assert.deepEqual(strip(withList.templates), withoutList.templates);
  // The key is carried through untouched, not dropped or rewritten.
  for (const entry of withList.builtins) {
    assert.deepEqual(entry.unattended, shippedFile.agents.find((a) => a.id === entry.id).unattended, entry.id);
  }
});

test("findAgent: every built-in resolves the same with and without unattended, found and missing", () => {
  const withList = loadAgentList({ dir: withDir });
  const withoutList = loadAgentList({ dir: withoutDir });
  const stage = fs.mkdtempSync(path.join(base, "find-"));
  const onPath = path.join(stage, "on-path");
  const home = path.join(stage, "home");
  fs.mkdirSync(onPath);
  fs.mkdirSync(home);
  for (const id of BUILTINS) fs.writeFileSync(path.join(onPath, IS_WINDOWS ? `${id}.cmd` : id), "");
  const envs = {
    found: { path: onPath, pathext: ".CMD", savedPath: "", npmBin: "", home, vars: {} },
    missing: { path: path.join(stage, "empty"), pathext: ".CMD", savedPath: "", npmBin: "", home, vars: {} },
  };
  for (const id of BUILTINS) {
    const a = withList.builtins.find((e) => e.id === id);
    const b = withoutList.builtins.find((e) => e.id === id);
    for (const [label, env] of Object.entries(envs)) {
      const got = findAgent(a, env);
      assert.deepEqual(got, findAgent(b, env), `${id} ${label}`);
      assert.equal(got.state, label, `${id} ${label}`);
    }
  }
});

/* ------------------------------------------------------- the launcher */

test("launcher buildArgs: each built-in entry builds the same arguments with and without unattended", () => {
  const { buildArgs } = require(LAUNCHER);
  const withList = loadAgentList({ dir: withDir });
  const withoutList = loadAgentList({ dir: withoutDir });
  for (const id of BUILTINS) {
    const a = withList.builtins.find((e) => e.id === id);
    const b = withoutList.builtins.find((e) => e.id === id);
    for (const opts of [{}, { bypass: true }, { model: "test-model" }, { bypass: true, model: "test-model" }]) {
      assert.deepEqual(buildArgs(a, opts), buildArgs(b, opts), `${id} ${JSON.stringify(opts)}`);
    }
  }
});

test("launcher: every built-in starts with the same line from the shipped list as from the list without unattended", () => {
  const flagSets = [["--keep-permissions"], ["--bypass-permissions"], ["--bypass-permissions", "--model", "test-model"], ["--keep-permissions", "--model", "test-model"]];
  for (const cli of BUILTINS) {
    for (const flags of flagSets) {
      const args = [...flags, "--verbose"];
      const shipped = launchers.with.start(cli, args);
      assert.ok(shipped, `${cli} ${args.join(" ")} was started`);
      assert.deepEqual(shipped, launchers.without.start(cli, args), `${cli} ${args.join(" ")}`);
    }
  }
  // The start lines above come from the folder's list, not the launcher's hard-coded fallback.
  assert.deepEqual(launchers.with.start("claude", ["--bypass-permissions"]), ["/plan2code", "--permission-mode", "bypassPermissions"]);
  assert.deepEqual(launchers.control.start("claude", ["--bypass-permissions"]), ["/plan2code", "--control-bypass"]);
});

/* ------------------------------------------------------- install.js */

test("install.js: the installed agents.json is byte for byte the shipped one, unattended included", () => {
  // installLauncher() as `plan2code update` runs it (unattended: no shortcut offer), in a child
  // whose home, npm prefix and app-data folders all sit in a temp HOME (the Installer lessons),
  // so the shims land there and install.js reads that home at load.
  const home = fs.mkdtempSync(path.join(base, "install-"));
  const env = cleanEnv({
    HOME: home,
    USERPROFILE: home,
    npm_config_prefix: path.join(home, "npm-prefix"),
    APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    PLAN2CODE_CONSOLE_HOME: path.join(home, ".plan2code", "console"),
  });
  const script = "require(process.argv[1]).UPDATE_STEPS.launcher({ quiet: true, unattended: true }).then((code) => process.exit(code));";
  const result = spawnSync(process.execPath, ["-e", script, INSTALL], { cwd: home, input: "", encoding: "utf8", env });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const installed = path.join(home, ".plan2code", "bin", "agents.json");
  assert.ok(fs.existsSync(installed), `installed at ${installed}`);
  assert.ok(fs.readFileSync(installed).equals(fs.readFileSync(SHIPPED)), "byte-identical to src/launcher/agents.json");
  const parsed = JSON.parse(fs.readFileSync(installed, "utf8"));
  for (const id of BUILTINS) {
    assert.deepEqual(parsed.agents.find((a) => a.id === id).unattended, shippedFile.agents.find((a) => a.id === id).unattended, id);
  }
  // The rest of the install went to the temp home too, and the copied list loads as the shipped one.
  const shimDir = IS_WINDOWS ? env.npm_config_prefix : path.join(env.npm_config_prefix, "bin");
  assert.ok(fs.existsSync(path.join(shimDir, "plan2code")), `the command's shim landed in the temp npm prefix: ${result.stdout}`);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, ".plan2code", "bin", "version.json"), "utf8")).version, VERSION);
  assert.deepEqual(loadAgentList({ dir: path.dirname(installed) }), loadAgentList({ dir: withDir }));
});
