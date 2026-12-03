'use strict';

// The shared console, installed as one validated folder per version: the built tree is copied
// into a stage beside the version folder, checked byte for byte, marked complete last, then
// renamed into place with the old folder kept as a backup until the new one validates. A folder a
// running server holds open is replaced in place instead, and says so. Zero dependencies, CommonJS.
//
// Layout, under the console home (~/.plan2code/console, or PLAN2CODE_CONSOLE_HOME):
//   <version>/                                  the installed console
//   <version>/.plan2code-console-manifest.json every file with its sha256 and byte count
//   <version>/.complete                          written last: the version and when
//   <version>.install-<pid>-<timestamp>/         a stage, while it is built
//   <version>.backup-<pid>-<timestamp>/          the replaced folder, while a swap runs
//   console-dir                                  the path of the current version folder
// Nothing else in the home (sessions/, looks.json, workspaces.json, runtime files) is touched.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MANIFEST_NAME = '.plan2code-console-manifest.json';
const COMPLETE_NAME = '.complete';
const POINTER_NAME = 'console-dir';
const MANIFEST_VERSION = 1;
const VERSION_DIR = /^\d+\.\d+\.\d+$/;
const RESIDUE = /^(\d+\.\d+\.\d+)\.(install|backup)-(\d+)-(\d+)$/;
// The codes a rename gets when a running server or the platform holds the folder open.
const LOCKED = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_ATTEMPTS = 8;

const DEFAULT_OPS = {
  rename: (from, to) => fs.renameSync(from, to),
  rm: (target, options) => fs.rmSync(target, options),
  cp: (from, to, options) => fs.cpSync(from, to, options),
};

/**
 * The folder the shared console lives in: PLAN2CODE_CONSOLE_HOME when set (the console's own
 * override, which the tests use), else ~/.plan2code/console. Read when called, never at load.
 */
function consoleHomeDir(env = process.env) {
  return env.PLAN2CODE_CONSOLE_HOME || path.join(os.homedir(), '.plan2code', 'console');
}

/** An error with a `code` the installer can name. */
function consoleError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code }, extra);
}

function lstatOrNull(file) {
  try {
    return fs.lstatSync(file);
  } catch {
    return null;
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function assertVersion(version) {
  if (typeof version !== 'string' || !VERSION_DIR.test(version)) {
    throw consoleError('bad-version', `Refusing console version ${JSON.stringify(version)}: not x.y.z`);
  }
}

/** Block for `ms` milliseconds without spinning. */
function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** A rename, retried with a growing pause while Windows reports the folder busy for a moment. */
function renameWithRetry(rename, from, to) {
  for (let attempt = 1; ; attempt++) {
    try {
      rename(from, to);
      return;
    } catch (err) {
      if (process.platform !== 'win32' || !LOCKED.has(err.code) || attempt >= RENAME_ATTEMPTS) throw err;
      pause(10 * attempt);
    }
  }
}

/** Write text through a temp file and a rename, so a reader never sees half a file. */
function writeFileAtomic(file, text) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    renameWithRetry(DEFAULT_OPS.rename, tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw err;
  }
}

/** Remove a folder, adding a warning line instead of throwing. */
function removeQuietly(dir, warnings, rm = DEFAULT_OPS.rm) {
  try {
    rm(dir, { recursive: true, force: true });
    return true;
  } catch (err) {
    warnings.push(`Could not remove ${dir}: ${err.message}`);
    return false;
  }
}

/**
 * Every regular file under `dir` as sorted forward-slash paths relative to it, leaving out the
 * two markers at its top. A link anywhere is refused rather than followed.
 */
function listTree(dir) {
  const files = [];
  const walk = (current, rel) => {
    for (const name of fs.readdirSync(current).sort()) {
      if (!rel && (name === MANIFEST_NAME || name === COMPLETE_NAME)) continue;
      const full = path.join(current, name);
      const relPath = rel ? `${rel}/${name}` : name;
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) throw consoleError('link-in-tree', `Refusing ${full}: links are not copied`);
      if (stat.isDirectory()) walk(full, relPath);
      else if (stat.isFile()) files.push(relPath);
      else throw consoleError('special-file', `Refusing ${full}: not a regular file`);
    }
  };
  walk(dir, '');
  return files.sort();
}

/**
 * Check a console folder against its own manifest: `{ complete, problems, manifest, marker }`.
 * Complete means a manifest for `version`, every file it lists present with its byte count and
 * hash, and a `.complete` for the same version. `hashes: false` checks the byte counts only, for a
 * folder whose bytes were already hashed and only renamed since.
 */
function verifyConsoleDir(dir, version, { hashes = true } = {}) {
  const problems = [];
  const manifest = readJson(path.join(dir, MANIFEST_NAME));
  const marker = readJson(path.join(dir, COMPLETE_NAME));
  if (!manifest || !Array.isArray(manifest.files)) problems.push('no manifest');
  else {
    if (manifest.version !== version) problems.push(`manifest is for ${manifest.version || 'no version'}`);
    for (const entry of manifest.files) {
      const file = path.join(dir, ...String(entry.path).split('/'));
      const stat = lstatOrNull(file);
      if (!stat || !stat.isFile()) problems.push(`${entry.path}: missing`);
      else if (stat.size !== entry.bytes || (hashes && sha256(fs.readFileSync(file)) !== entry.sha256)) problems.push(`${entry.path}: changed on disk`);
    }
  }
  if (!marker) problems.push('no .complete');
  else if (marker.version !== version) problems.push(`.complete is for ${marker.version || 'no version'}`);
  return { complete: problems.length === 0, problems, manifest, marker };
}

/** A folder from before the markers: valid only with console.mjs and its version in version.txt or version.json. */
function preMarkerValid(dir, version) {
  if (!fs.existsSync(path.join(dir, 'console.mjs'))) return false;
  let text = null;
  try {
    text = fs.readFileSync(path.join(dir, 'version.txt'), 'utf8').trim();
  } catch {}
  if (text === version) return true;
  const json = readJson(path.join(dir, 'version.json'));
  return Boolean(json && json.version === version);
}

/**
 * How one version folder stands: `{ state, problems }`, state `missing`, `complete` (markers that
 * verify), `pre-marker` (no markers, but console.mjs and a matching version file) or `incomplete`.
 */
function destState(dir, version) {
  const stat = lstatOrNull(dir);
  if (!stat) return { state: 'missing', problems: ['not installed'] };
  if (stat.isSymbolicLink() || !stat.isDirectory()) return { state: 'incomplete', problems: ['not a plain folder'] };
  const hasMarkers = fs.existsSync(path.join(dir, MANIFEST_NAME)) || fs.existsSync(path.join(dir, COMPLETE_NAME));
  if (!hasMarkers) {
    return preMarkerValid(dir, version)
      ? { state: 'pre-marker', problems: [] }
      : { state: 'incomplete', problems: ['no .complete, and no console.mjs with a matching version file'] };
  }
  const verified = verifyConsoleDir(dir, version);
  return verified.complete ? { state: 'complete', problems: [] } : { state: 'incomplete', problems: verified.problems };
}

/** Whether the folder for `version` is a usable console: complete with markers, or a valid pre-marker one. */
function isCompleteConsoleInstall({ version, home = consoleHomeDir() } = {}) {
  assertVersion(version);
  const { state } = destState(path.join(home, version), version);
  return state === 'complete' || state === 'pre-marker';
}

/** The stages and backups an earlier run left in the home, each `{ name, dir, version, kind, pid }`. */
function listResidue(home) {
  let entries = [];
  try {
    entries = fs.readdirSync(home, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
  for (const entry of entries) {
    const m = RESIDUE.exec(entry.name);
    if (!m || !entry.isDirectory()) continue;
    found.push({ name: entry.name, dir: path.join(home, entry.name), version: m[1], kind: m[2], pid: Number(m[3]), at: Number(m[4]) });
  }
  return found.sort((a, b) => b.at - a.at);
}

/** Whether another process with this pid is running (a concurrent install still building its stage). */
function otherProcessAlive(pid) {
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function readPointer(home) {
  try {
    return fs.readFileSync(path.join(home, POINTER_NAME), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/**
 * Everything about the console install for `version`: `{ version, home, dest, state, complete,
 * problems, staging, backups, pointer, pointerOk }`. `staging` lists stages left behind for any
 * version (never usable once their run ended), `backups` the backups of this version. Complete
 * means a usable folder, `console-dir` naming it, and no stage or backup of this version left.
 */
function consoleInstallState({ version, home = consoleHomeDir() } = {}) {
  assertVersion(version);
  const dest = path.join(home, version);
  const { state, problems } = destState(dest, version);
  const residue = listResidue(home);
  const staging = residue.filter((r) => r.kind === 'install');
  const backups = residue.filter((r) => r.kind === 'backup' && r.version === version);
  const pointer = readPointer(home);
  const pointerOk = pointer !== null && path.resolve(pointer) === path.resolve(dest);
  const all = [...problems];
  if (!pointerOk) all.push(pointer ? `console-dir names ${pointer}` : 'no console-dir');
  for (const s of staging.filter((r) => r.version === version)) all.push(`an interrupted copy is left in ${s.name}`);
  for (const b of backups) all.push(`a backup is left in ${b.name}`);
  const usable = state === 'complete' || state === 'pre-marker';
  return { version, home, dest, state, complete: usable && all.length === 0, problems: all, staging, backups, pointer, pointerOk };
}

/** A new, empty `<version>.install-<pid>-<timestamp>` folder; a name taken in the same millisecond moves on a step. */
function makeStageDir(home, version) {
  const start = Date.now();
  for (let step = 0; ; step++) {
    const stageDir = path.join(home, `${version}.install-${process.pid}-${start + step}`);
    try {
      fs.mkdirSync(stageDir);
      return stageDir;
    } catch (err) {
      if (err.code !== 'EEXIST' || step >= 9) throw err;
    }
  }
}

/**
 * Copy the built console at `source` into `<version>.install-<pid>-<timestamp>` under `home`, write
 * the manifest, check every copied file against it, and only then write `.complete`. Refuses a
 * source without console.mjs; a failed stage is removed. Returns `{ stageDir, home, version, dest,
 * source, manifest }`.
 */
function stageConsole({ version, source, home = consoleHomeDir() } = {}) {
  assertVersion(version);
  if (!source || !fs.existsSync(path.join(source, 'console.mjs'))) throw consoleError('not-built', `${source} is not built`);
  fs.mkdirSync(home, { recursive: true });
  const stageDir = makeStageDir(home, version);
  try {
    const files = [];
    for (const rel of listTree(source)) {
      const from = path.join(source, ...rel.split('/'));
      const to = path.join(stageDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(to), { recursive: true });
      // copyFileSync, not a write of the bytes read: on Windows the platform copy is several
      // times faster than writing each new file, and the hash below still checks the copy.
      fs.copyFileSync(from, to);
      const bytes = fs.readFileSync(from);
      files.push({ path: rel, sha256: sha256(bytes), bytes: bytes.length });
    }
    const manifest = { manifestVersion: MANIFEST_VERSION, version, files };
    fs.writeFileSync(path.join(stageDir, MANIFEST_NAME), JSON.stringify(manifest, null, 2) + '\n');
    // The copy is checked before the marker goes in: a stage without .complete is never used.
    for (const entry of files) {
      const copied = path.join(stageDir, ...entry.path.split('/'));
      const stat = lstatOrNull(copied);
      if (!stat || !stat.isFile() || stat.size !== entry.bytes || sha256(fs.readFileSync(copied)) !== entry.sha256) {
        throw consoleError('stage-mismatch', `The staged copy of ${entry.path} does not match the build`);
      }
    }
    fs.writeFileSync(path.join(stageDir, COMPLETE_NAME), JSON.stringify({ version, completedAt: new Date().toISOString() }) + '\n');
    return { stageDir, home, version, dest: path.join(home, version), source, manifest };
  } catch (err) {
    removeQuietly(stageDir, []);
    throw err;
  }
}

/**
 * Finish or undo what an earlier run left for `version` before a new commit: remove stages that
 * are not `keep` (and not still being built by another running install); with a complete folder
 * in place remove its backups; with none, put the newest backup that is usable back. Returns
 * `{ removed, restored, warnings }`.
 */
function recoverConsoleInstall({ version, home, keep = null, ops = DEFAULT_OPS }) {
  const warnings = [];
  const removed = [];
  let restored = null;
  for (const stage of listResidue(home).filter((r) => r.kind === 'install')) {
    if (keep && path.resolve(stage.dir) === path.resolve(keep)) continue;
    if (otherProcessAlive(stage.pid)) continue;
    if (removeQuietly(stage.dir, warnings, ops.rm)) removed.push(stage.name);
  }
  const dest = path.join(home, version);
  const backups = listResidue(home).filter((r) => r.kind === 'backup' && r.version === version);
  const { state } = destState(dest, version);
  if (state !== 'complete' && state !== 'pre-marker') {
    const usable = backups.find((b) => {
      const s = destState(b.dir, version).state;
      return s === 'complete' || s === 'pre-marker';
    });
    if (usable) {
      try {
        if (state !== 'missing') ops.rm(dest, { recursive: true, force: true });
        renameWithRetry(ops.rename, usable.dir, dest);
        restored = usable.name;
      } catch (err) {
        warnings.push(`Could not put back the backup ${usable.name}: ${err.message}`);
      }
    }
  }
  if (restored || state === 'complete' || state === 'pre-marker') {
    for (const b of backups) {
      if (b.name === restored) continue;
      if (removeQuietly(b.dir, warnings, ops.rm)) removed.push(b.name);
    }
  }
  return { removed, restored, warnings };
}

/**
 * Remove the stages and backups other versions left behind (an update interrupted on its way to a
 * version that never went in), keeping `keepVersion`'s, which commitConsole() recovers, and any
 * stage another running install is still building. Returns `{ removed, warnings }`.
 */
function sweepConsoleResidue({ home = consoleHomeDir(), keepVersion } = {}) {
  const warnings = [];
  const removed = [];
  for (const entry of listResidue(home)) {
    if (entry.version === keepVersion || otherProcessAlive(entry.pid)) continue;
    if (removeQuietly(entry.dir, warnings)) removed.push(entry.name);
  }
  return { removed, warnings };
}

/** The in-place copy for a folder that cannot be renamed: everything but .complete, then .complete. */
function copyInPlace(stage, ops) {
  try {
    ops.rm(stage.dest, { recursive: true, force: true });
  } catch {
    // A running server holds files open on Windows: the copy below overwrites them in place.
  }
  ops.cp(stage.stageDir, stage.dest, { recursive: true, force: true, filter: (from) => path.basename(from) !== COMPLETE_NAME || path.dirname(from) !== stage.stageDir });
  ops.cp(path.join(stage.stageDir, COMPLETE_NAME), path.join(stage.dest, COMPLETE_NAME), { force: true });
}

/**
 * Put a validated stage in place as `<version>`. With no folder there the stage is renamed in;
 * with one, it is renamed to `<version>.backup-<pid>-<timestamp>`, the stage renamed in, and the
 * backup removed once the new folder validates. A rename a lock refuses falls back to copying the
 * stage over the folder in place, verified the same way (`fallbackUsed`, with a warning). Leftovers
 * from an earlier run are recovered first. `console-dir` is written through a temp file and a
 * rename. Returns `{ committed, dest, backupDir, fallbackUsed, warnings, recovered }`.
 */
function commitConsole(stage, { ops: given = {} } = {}) {
  const ops = { ...DEFAULT_OPS, ...given };
  const { version, home, dest, stageDir } = stage;
  assertVersion(version);
  // stageConsole() hashed every copied file; here the stage only has to be whole still.
  const stageCheck = verifyConsoleDir(stageDir, version, { hashes: false });
  if (!stageCheck.complete) throw consoleError('stage-invalid', `The staged console is not complete: ${stageCheck.problems.join('; ')}`);

  const recovered = recoverConsoleInstall({ version, home, keep: stageDir, ops });
  const warnings = [...recovered.warnings];
  let backupDir = null;
  let fallbackUsed = false;

  const fallback = (err) => {
    if (!LOCKED.has(err.code)) throw err;
    copyInPlace(stage, ops);
    fallbackUsed = true;
    warnings.push(`The console in ${dest} is in use (${err.code}), so it was copied over in place instead of swapped; restart any open console to use the new one`);
  };

  if (!lstatOrNull(dest)) {
    try {
      renameWithRetry(ops.rename, stageDir, dest);
    } catch (err) {
      fallback(err);
    }
  } else {
    const candidate = path.join(home, `${version}.backup-${process.pid}-${Date.now()}`);
    let movedAside = false;
    try {
      renameWithRetry(ops.rename, dest, candidate);
      movedAside = true;
      backupDir = candidate;
      renameWithRetry(ops.rename, stageDir, dest);
    } catch (err) {
      if (movedAside && !lstatOrNull(dest)) {
        try {
          renameWithRetry(ops.rename, candidate, dest);
          backupDir = null;
        } catch {
          // The backup stays beside the folder; the next run puts it back.
        }
      }
      fallback(err);
    }
  }

  // A rename moves the hashed stage as it is; a copy in place is hashed again.
  const check = verifyConsoleDir(dest, version, { hashes: fallbackUsed });
  if (!check.complete) {
    if (backupDir && lstatOrNull(backupDir)) {
      try {
        ops.rm(dest, { recursive: true, force: true });
        renameWithRetry(ops.rename, backupDir, dest);
        backupDir = null;
      } catch {}
    }
    throw consoleError('commit-invalid', `The installed console in ${dest} did not validate: ${check.problems.join('; ')}`);
  }
  if (backupDir && lstatOrNull(backupDir)) removeQuietly(backupDir, warnings, ops.rm);
  if (lstatOrNull(stageDir)) removeQuietly(stageDir, warnings, ops.rm);
  writeFileAtomic(path.join(home, POINTER_NAME), `${dest}\n`);
  return { committed: true, dest, backupDir, fallbackUsed, warnings, recovered };
}

module.exports = {
  MANIFEST_NAME,
  COMPLETE_NAME,
  POINTER_NAME,
  consoleHomeDir,
  stageConsole,
  commitConsole,
  consoleInstallState,
  isCompleteConsoleInstall,
  verifyConsoleDir,
  sweepConsoleResidue,
};
