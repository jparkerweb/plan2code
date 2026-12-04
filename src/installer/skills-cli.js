'use strict';

// The adaptive skills CLI runner: which exact `skills` version this Node can run, where npx
// already cached that version, and how to run it. Zero dependencies, CommonJS, so install.js can
// require it from a fresh npx copy before anything else is installed.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

// Exact pins only, never `latest` or a range: a new skills release can never change an install
// between two runs of the same Plan2Code. 1.7.x needs Node 22.20.0+, so older Node (down to
// Plan2Code's own Node 18 floor) runs the last 1.5.x.
const SKILLS_CLI_PINS = Object.freeze({ legacy: '1.5.18', current: '1.7.6', nodeFloor: '22.20.0' });

/**
 * `{ numbers: [major, minor, patch], prerelease }` from a version like `v22.20.0` or
 * `22.20.0-rc.1`, or null when it is not one.
 */
function parseVersion(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?/.exec(String(version || '').trim());
  return match ? { numbers: [Number(match[1]), Number(match[2]), Number(match[3])], prerelease: Boolean(match[4]) } : null;
}

/** Negative, zero or positive as `a` is below, equal to or above `b` (both `[major, minor, patch]`). */
function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/**
 * The skills CLI version for this Node: the legacy pin below the floor (or an unreadable version),
 * the current one at or above it. A prerelease of the floor itself (`22.20.0-rc.1`) is below it,
 * as semver orders them.
 */
function selectSkillsCliVersion(nodeVersion = process.versions.node) {
  const node = parseVersion(nodeVersion);
  const floor = parseVersion(SKILLS_CLI_PINS.nodeFloor);
  if (!node) return SKILLS_CLI_PINS.legacy;
  const order = compareVersions(node.numbers, floor.numbers);
  return order > 0 || (order === 0 && !node.prerelease) ? SKILLS_CLI_PINS.current : SKILLS_CLI_PINS.legacy;
}

/** A value from `env` by its name in any case (Windows environments are case-insensitive). */
function envValue(env, name) {
  if (!env) return '';
  if (typeof env[name] === 'string' && env[name]) return env[name];
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === wanted && typeof value === 'string' && value) return value;
  }
  return '';
}

/**
 * The npm cache folders to look in, most likely first: `npm_config_cache` when set, then the
 * platform default (`%LocalAppData%/npm-cache` on Windows, `~/.npm` elsewhere), then the
 * `%AppData%/npm-cache` older npm versions used on Windows. Pure: reads only its arguments.
 */
function npmCacheCandidates(env = process.env, platform = process.platform, home = os.homedir()) {
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  const candidates = [];
  const configured = envValue(env, 'npm_config_cache');
  if (configured) candidates.push(configured);
  if (platform === 'win32') {
    candidates.push(join(envValue(env, 'LOCALAPPDATA') || join(home, 'AppData', 'Local'), 'npm-cache'));
    candidates.push(join(envValue(env, 'APPDATA') || join(home, 'AppData', 'Roaming'), 'npm-cache'));
  } else {
    candidates.push(join(home, '.npm'));
  }
  return [...new Set(candidates)];
}

/** A JSON file's contents, or null when it is missing or not JSON. */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * The CLI file of a cached `skills@<pin>` in one npx folder (`<cache>/_npx/<hash>`), or null.
 * The package must name exactly the pin, carry bin/cli.mjs, and have each dependency it declares
 * installed beside it: a half-written cache entry is no hit.
 */
function cachedCliIn(npxDir, pin) {
  const modules = path.join(npxDir, 'node_modules');
  const pkg = readJson(path.join(modules, 'skills', 'package.json'));
  if (!pkg || pkg.version !== pin) return null;
  const cliFile = path.join(modules, 'skills', 'bin', 'cli.mjs');
  try {
    if (!fs.statSync(cliFile).isFile()) return null;
  } catch {
    return null;
  }
  const deps = pkg.dependencies && typeof pkg.dependencies === 'object' ? Object.keys(pkg.dependencies) : [];
  for (const dep of deps) {
    if (!fs.existsSync(path.join(modules, ...dep.split('/'), 'package.json'))) return null;
  }
  return cliFile;
}

/**
 * How to run `skills@<pin>`: straight from npx's cache when an exact copy is already there
 * (`{ kind: "cached", executable, argsPrefix: [cliFile], pin }`), otherwise through npx
 * (`{ kind: "npx", command: "npx", argsPrefix: ["--yes", "skills@<pin>"], pin }`). The cache
 * is only a shortcut: the npx folder names are npm's private hashes, so every one is scanned,
 * and anything unreadable falls back to npx.
 */
function resolveSkillsCli(pin, options = {}) {
  const { env = process.env, platform = process.platform, home = os.homedir(), execPath = process.execPath } = options;
  const caches = options.caches || npmCacheCandidates(env, platform, home);
  for (const cache of caches) {
    const npxRoot = path.join(cache, '_npx');
    let entries;
    try {
      entries = fs.readdirSync(npxRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries.filter((e) => e.isDirectory()).map((e) => e.name).sort()) {
      const cliFile = cachedCliIn(path.join(npxRoot, entry), pin);
      if (cliFile) return { kind: 'cached', executable: execPath, argsPrefix: [cliFile], pin };
    }
  }
  return { kind: 'npx', command: 'npx', argsPrefix: ['--yes', `skills@${pin}`], pin };
}

/** One argument quoted for cmd.exe when it needs it (spaces or cmd's special characters). */
function quoteForCmd(arg) {
  const text = String(arg);
  if (text && !/[\s"&|<>^()%!]/.test(text)) return text;
  return `"${text.replace(/"/g, '""')}"`;
}

/**
 * What to spawn for `cli` and `args`: `{ file, args, shell }`. The cached CLI runs node directly
 * with an argument list, so nothing passes through a shell. npx on Windows is npx.cmd, which
 * only a shell can start, so there the whole line is quoted for cmd.exe; elsewhere npx is a
 * plain executable and runs without a shell too.
 */
function spawnPlan(cli, args, platform = process.platform) {
  const full = [...cli.argsPrefix, ...args];
  if (cli.kind === 'cached') return { file: cli.executable, args: full, shell: false };
  if (platform === 'win32') return { file: [cli.command, ...full].map(quoteForCmd).join(' '), args: [], shell: true };
  return { file: cli.command, args: full, shell: false };
}

/** The environment a CLI run gets: the caller's, with npm's `npm notice` lines kept quiet. */
function cliEnv(env = process.env) {
  return { ...env, npm_config_loglevel: 'error' };
}

/**
 * Run the CLI and wait: `{ ok, output }`, the trimmed stdout on success, stdout and stderr
 * together on a failure. Output is captured, never streamed: the CLI prints a banner and a box
 * per agent that the installer's own summary replaces.
 */
function execSkillsCliSyncOnce(cli, args, { env = process.env, platform = process.platform, cwd } = {}) {
  const plan = spawnPlan(cli, args, platform);
  const result = spawnSync(plan.file, plan.args, {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    env: cliEnv(env),
    shell: plan.shell,
    windowsHide: true,
    cwd,
  });
  const stdout = result.stdout || '';
  const stderr = result.stderr || '';
  if (result.error) return { ok: false, output: `${stdout}\n${stderr || result.error.message}`.trim() };
  return result.status === 0 ? { ok: true, output: stdout.trim() } : { ok: false, output: `${stdout}\n${stderr}`.trim() };
}

/** execSkillsCliSync without blocking, so a spinner can tick while the CLI works. Same `{ ok, output }`. */
function execSkillsCliAsyncOnce(cli, args, { env = process.env, platform = process.platform, cwd } = {}) {
  return new Promise((resolve) => {
    const plan = spawnPlan(cli, args, platform);
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = spawn(plan.file, plan.args, {
        shell: plan.shell,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: cliEnv(env),
        windowsHide: true,
        cwd,
      });
    } catch (err) {
      resolve({ ok: false, output: err.message });
      return;
    }
    child.stdin.end();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => resolve({ ok: false, output: `${stdout}\n${stderr || err.message}`.trim() }));
    child.on('close', (code) => {
      resolve(code === 0 ? { ok: true, output: stdout.trim() } : { ok: false, output: `${stdout}\n${stderr}`.trim() });
    });
  });
}

/** The command a person can paste to run the same thing by hand: always the npx form, with the pin. */
function skillsCliDisplay(pin) {
  return `npx --yes skills@${pin}`;
}

// A cached copy npm pruned part of (a dependency gone from its node_modules) fails before it does
// anything; that copy is never fixed by running it again, so the same pin goes through npx instead.
const BROKEN_CACHED_CLI = /Cannot find (?:module|package)|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND/;

/** The npx form of a cached CLI, for when the cached copy is broken. */
function npxFallback(cli) {
  return { kind: 'npx', command: 'npx', argsPrefix: ['--yes', `skills@${cli.pin}`], pin: cli.pin };
}

/** Run the CLI and wait: `{ ok, output }`. A broken cached copy is retried once through npx. */
function execSkillsCliSync(cli, args, options = {}) {
  const result = execSkillsCliSyncOnce(cli, args, options);
  if (result.ok || cli.kind !== 'cached' || !BROKEN_CACHED_CLI.test(result.output)) return result;
  return execSkillsCliSyncOnce(options.fallback || npxFallback(cli), args, options);
}

/** Run the CLI without blocking: resolves `{ ok, output }`. A broken cached copy is retried once through npx. */
async function execSkillsCliAsync(cli, args, options = {}) {
  const result = await execSkillsCliAsyncOnce(cli, args, options);
  if (result.ok || cli.kind !== 'cached' || !BROKEN_CACHED_CLI.test(result.output)) return result;
  return execSkillsCliAsyncOnce(options.fallback || npxFallback(cli), args, options);
}

module.exports = {
  SKILLS_CLI_PINS,
  selectSkillsCliVersion,
  npmCacheCandidates,
  resolveSkillsCli,
  spawnPlan,
  execSkillsCliSync,
  execSkillsCliAsync,
  skillsCliDisplay,
};
