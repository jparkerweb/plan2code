#!/usr/bin/env node
// Build the desktop app or XSI from this checkout and put the result where the installer would,
// so the copy you run is the one you just built: `npm run build:app` or `npm run build:xsi`.
// Builds the way release-app.yml does (`tauri build --no-bundle`) and places the file with the
// installer's own placeApp(), which renames a running program aside instead of overwriting it.
// A program that is running keeps its old code until you quit and start it again.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appRoot = path.join(root, "plan2code-app");
const exe = process.platform === "win32" ? ".exe" : "";
const { placeApp, APP_DEST, appRunning } = require(path.join(root, "install.js"));
const xsi = require(path.join(root, "src", "installer", "xsi.js"));

const TARGETS = {
  app: {
    label: "the desktop app",
    dir: appRoot,
    config: path.join(appRoot, "src-tauri", "tauri.conf.json"),
    built: `plan2code-app${exe}`,
    dest: APP_DEST,
    running: async () => appRunning(),
  },
  xsi: {
    label: "XSI",
    dir: path.join(appRoot, "xsi"),
    config: path.join(appRoot, "xsi", "tauri.conf.json"),
    built: `plan2code-xsi${exe}`,
    dest: xsi.xsiBinPath(),
    running: async () => Boolean(await xsi.askXsi("status")),
  },
};

const target = TARGETS[process.argv[2]];
if (!target) {
  console.error("Usage: node scripts/build-local.mjs <app|xsi>");
  process.exit(2);
}

function run(command, args, cwd) {
  console.log(`\n> ${command} ${args.join(" ")}  (in ${path.relative(root, cwd) || "."})`);
  const result = spawnSync([command, ...args].join(" "), { cwd, stdio: "inherit", shell: true });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

if (!fs.existsSync(path.join(appRoot, "node_modules", ".bin"))) run("npm", ["ci"], appRoot);
run("npx", ["--no-install", "tauri", "build", "--no-bundle"], target.dir);

const built = path.join(appRoot, "target", "release", target.built);
const { version } = JSON.parse(fs.readFileSync(target.config, "utf8"));
try {
  placeApp(fs.readFileSync(built), target.dest);
} catch (error) {
  console.error(`\nBuilt ${built}, but could not put it at ${target.dest}: ${error.message}`);
  process.exit(1);
}
console.log(`\nPlaced ${target.label} ${version}: ${target.dest}`);
if (await target.running()) console.log(`${target.label[0].toUpperCase()}${target.label.slice(1)} is running the old build: quit it and start it again to use this one.`);
