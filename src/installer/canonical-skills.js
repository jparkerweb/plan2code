'use strict';

// The canonical skills store, written once per install: every skill is copied into a staging
// folder beside the store, checked byte for byte, then swapped in with a backup and a journal,
// so an interrupted install can be put back or finished. The skills CLI then links agents to the
// store; it never copies the tree again. Zero dependencies, CommonJS.
//
// Layout, for a scope's store `<base>/.agents/skills`:
//   <base>/.agents/skills/<name>/                     one canonical copy per skill
//   <base>/.agents/skills/.plan2code-canonical.json the validity manifest (metadata, not a skill)
//   <base>/.agents/.skills-stage-<pid>-<timestamp>/   a stage, while it is built
//   <base>/.agents/.skills-backup-<operation>/        the replaced skills, while a swap runs
//   <base>/.agents/.plan2code-canonical-journal.json what a swap has done so far

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MANIFEST_NAME = '.plan2code-canonical.json';
const JOURNAL_NAME = '.plan2code-canonical-journal.json';
const STAGE_PREFIX = '.skills-stage-';
const BACKUP_PREFIX = '.skills-backup-';
const MANIFEST_VERSION = 1;
const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// Ours, as everywhere else in the installer: `plan2code` itself or `plan2code-<name>`.
const OUR_NAME = /^plan2code(?:-|$)/;

/** The skills CLI's canonical store for a scope: `<home>/.agents/skills` globally, `<cwd>/.agents/skills` in a project. */
function canonicalRoot(scope, cwd = process.cwd(), home = os.homedir()) {
  return path.join(scope === 'global' ? home : cwd, '.agents', 'skills');
}

function manifestPath(root) {
  return path.join(root, MANIFEST_NAME);
}

function journalPath(root) {
  return path.join(path.dirname(root), JOURNAL_NAME);
}

/** An error with a `code` the installer can name. */
function canonicalError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code }, extra);
}

/** The lstat of `file`, or null when nothing is there. Never follows a link. */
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

// Windows briefly refuses a rename over a file that was just replaced (an indexer or virus
// scanner still has it open): EPERM, EACCES or EBUSY that clear within milliseconds.
const TRANSIENT_RENAME = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_ATTEMPTS = 8;

/** Block for `ms` milliseconds without spinning. */
function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** fs.renameSync, retried with a growing pause while Windows reports the source or target busy. */
function renameWithRetry(from, to) {
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      if (process.platform !== 'win32' || !TRANSIENT_RENAME.has(err.code) || attempt >= RENAME_ATTEMPTS) throw err;
      pause(10 * attempt);
    }
  }
}

/** A rename Windows refused because something holds the folder (a terminal or Explorer in it, a scanner). */
function isLockError(err) {
  return process.platform === 'win32' && err && TRANSIENT_RENAME.has(err.code);
}

/**
 * Make `dest` hold exactly what `src` holds without renaming `dest` itself: copy every file over
 * it, then remove what `src` does not have. The fallback for a skill folder Windows will not let
 * go of, as the skills CLI did before (it copied over a folder it could not remove).
 */
function replaceInPlace(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(src, dest, { recursive: true, force: true });
  const prune = (from, into) => {
    for (const entry of fs.readdirSync(into, { withFileTypes: true })) {
      const there = path.join(from, entry.name);
      const here = path.join(into, entry.name);
      const keep = lstatOrNull(there);
      if (!keep) fs.rmSync(here, { recursive: true, force: true });
      else if (entry.isDirectory() && keep.isDirectory()) prune(there, here);
    }
  };
  prune(src, dest);
}

/** Write JSON through a temp file and a rename, so a reader never sees half a file. */
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
    renameWithRetry(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw err;
  }
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** One hash for a set of `{ rel: sha256 }`: the sorted relative paths with their file hashes. */
function treeHashOf(hashes) {
  const hash = crypto.createHash('sha256');
  for (const rel of Object.keys(hashes).sort()) hash.update(`${rel}\0${hashes[rel]}\n`);
  return hash.digest('hex');
}

/** Refuse a name that could leave the store (`..`, separators) or is not a plain skill folder name. */
function assertSkillName(name) {
  if (typeof name !== 'string' || !SKILL_NAME.test(name) || name.includes('..')) {
    throw canonicalError('bad-name', `Refusing skill name ${JSON.stringify(name)}: not a plain folder name`);
  }
}

/**
 * Every regular file under `dir` as sorted forward-slash paths relative to it. A symlink or
 * junction anywhere (lstat sees both as links) is refused rather than followed, as is anything
 * that is neither a file nor a folder.
 */
// Files an OS writes into any folder a person opens: not part of a skill, never a reason to call
// the store changed.
const OS_JUNK = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

function listTree(dir) {
  const files = [];
  const walk = (current, rel) => {
    for (const name of fs.readdirSync(current).sort()) {
      if (OS_JUNK.has(name)) continue;
      const full = path.join(current, name);
      const relPath = rel ? `${rel}/${name}` : name;
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) throw canonicalError('link-in-tree', `Refusing ${full}: links are not copied`);
      if (stat.isDirectory()) walk(full, relPath);
      else if (stat.isFile()) files.push(relPath);
      else throw canonicalError('special-file', `Refusing ${full}: not a regular file`);
    }
  };
  walk(dir, '');
  return files.sort();
}

/** `{ rel: sha256 }` for a skill folder, with every rel prefixed by `prefix/` when given. */
function hashTree(dir, prefix = '') {
  const hashes = {};
  for (const rel of listTree(dir)) hashes[prefix ? `${prefix}/${rel}` : rel] = sha256(fs.readFileSync(path.join(dir, ...rel.split('/'))));
  return hashes;
}

/** The hash of one skill folder, or null when it is missing, a link, or holds a link. */
function skillTreeHash(dir) {
  const stat = lstatOrNull(dir);
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return null;
  try {
    return treeHashOf(hashTree(dir));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Journal
// ---------------------------------------------------------------------------------------------

const JOURNAL_OPS = ['staged', 'backup-created', 'canonical-swapped', 'committed', 'rolled-back'];

function readJournal(root) {
  const journal = readJson(journalPath(root));
  return journal && Array.isArray(journal.records) ? journal : null;
}

/**
 * Add one record to the journal beside `root` (written atomically): `{ op, scope, operationId,
 * skill, source, destination, at }` plus any `extra`. `op` is one of JOURNAL_OPS.
 */
function journalRecord(root, { op, scope, operationId, skill = null, source = null, destination = null, extra = {} }) {
  if (!JOURNAL_OPS.includes(op)) throw canonicalError('bad-journal-op', `Unknown journal operation ${op}`);
  const file = journalPath(root);
  const current = readJournal(root);
  const journal = current && current.operationId === operationId ? current : { version: MANIFEST_VERSION, scope, operationId, root, records: [] };
  const record = { op, scope, operationId, skill, source, destination, at: new Date().toISOString(), ...extra };
  journal.records.push(record);
  writeJsonAtomic(file, journal);
  return record;
}

function removeJournal(root) {
  fs.rmSync(journalPath(root), { force: true });
}

// ---------------------------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------------------------

/** The validity manifest in a scope's store, or null when there is none or it is unreadable. */
function readCanonicalManifest(scope, cwd = process.cwd(), home = os.homedir()) {
  const manifest = readJson(manifestPath(canonicalRoot(scope, cwd, home)));
  return manifest && typeof manifest === 'object' && !Array.isArray(manifest) ? manifest : null;
}

/**
 * Whether the store for `scope` holds a complete, current copy of every expected skill:
 * `{ complete, problems, manifest }`. Complete means a manifest marked complete with no journal,
 * naming each expected skill, each one a real folder (never a link) whose files hash to the
 * recorded tree hash, and, when `version` is given, written for that version.
 */
function validateCanonicalManifest(scope, expectedNames, { cwd = process.cwd(), home = os.homedir(), version = null } = {}) {
  const root = canonicalRoot(scope, cwd, home);
  const manifest = readCanonicalManifest(scope, cwd, home);
  const problems = [];
  if (!manifest) problems.push('no manifest');
  else {
    if (manifest.complete !== true) problems.push('manifest not complete');
    if (manifest.journal) problems.push('a swap did not finish');
    if (version && manifest.version !== version) problems.push(`manifest is for ${manifest.version || 'no version'}`);
    const skills = manifest.skills && typeof manifest.skills === 'object' ? manifest.skills : {};
    for (const name of expectedNames) {
      if (typeof skills[name] !== 'string') {
        problems.push(`${name}: not in the manifest`);
        continue;
      }
      const actual = skillTreeHash(path.join(root, name));
      if (actual === null) problems.push(`${name}: missing`);
      else if (actual !== skills[name]) problems.push(`${name}: changed on disk`);
    }
  }
  return { complete: problems.length === 0, problems, manifest };
}

// ---------------------------------------------------------------------------------------------
// Stage
// ---------------------------------------------------------------------------------------------

/** Remove a folder, returning a warning line instead of throwing. */
function removeQuietly(dir, warnings) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    warnings.push(`Could not remove ${dir}: ${err.message}`);
  }
}

/**
 * Copy every expected skill from `builtDir` into a new stage beside the store, once each, and
 * check the copy against the source before anything in the store changes. Refuses a missing
 * skill, a name that could leave the store, and any link inside the built tree. Returns
 * `{ stageDir, scope, root, operationId, names, files, hashes, skills, treeHash, manifest }`:
 * `files` the sorted relative paths, `hashes` their sha256, `skills` each skill's tree hash.
 */
function stageCanonicalSkills({ scope, builtDir, expectedNames, cwd = process.cwd(), home = os.homedir(), version = null, sourceRef = null }) {
  const root = canonicalRoot(scope, cwd, home);
  const names = [...new Set(expectedNames)].sort();
  for (const name of names) assertSkillName(name);
  for (const name of names) {
    const stat = lstatOrNull(path.join(builtDir, name));
    if (!stat) throw canonicalError('missing-skill', `The build has no ${name} skill`);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw canonicalError('link-in-tree', `Refusing ${path.join(builtDir, name)}: not a plain folder`);
  }

  const operationId = `${process.pid}-${Date.now()}`;
  const stageDir = path.join(path.dirname(root), `${STAGE_PREFIX}${operationId}`);
  fs.mkdirSync(stageDir, { recursive: true });
  try {
    const hashes = {};
    const sizes = {};
    const skills = {};
    for (const name of names) {
      const source = path.join(builtDir, name);
      const own = {};
      for (const rel of listTree(source)) {
        const from = path.join(source, ...rel.split('/'));
        const to = path.join(stageDir, name, ...rel.split('/'));
        const bytes = fs.readFileSync(from);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.writeFileSync(to, bytes);
        own[rel] = sha256(bytes);
        hashes[`${name}/${rel}`] = own[rel];
        sizes[`${name}/${rel}`] = bytes.length;
      }
      skills[name] = treeHashOf(own);
    }
    // The copy is checked before the store is touched: byte counts first, then the hashes.
    for (const [rel, hash] of Object.entries(hashes)) {
      const copied = path.join(stageDir, ...rel.split('/'));
      const stat = lstatOrNull(copied);
      if (!stat || !stat.isFile() || stat.size !== sizes[rel]) throw canonicalError('stage-mismatch', `The staged copy of ${rel} has the wrong size`);
      if (sha256(fs.readFileSync(copied)) !== hash) throw canonicalError('stage-mismatch', `The staged copy of ${rel} does not match the build`);
    }
    const files = Object.keys(hashes).sort();
    const treeHash = treeHashOf(hashes);
    const manifest = { version, sourceRef, complete: false, skills, files: Object.fromEntries(files.map((rel) => [rel, hashes[rel]])), treeHash, journal: null };
    writeJsonAtomic(path.join(stageDir, MANIFEST_NAME), manifest);
    journalRecord(root, { op: 'staged', scope, operationId, source: builtDir, destination: stageDir });
    return { stageDir, scope, root, operationId, names, files, hashes, skills, treeHash, manifest };
  } catch (err) {
    removeQuietly(stageDir, []);
    throw err;
  }
}

/** Check a stage on disk still matches what was staged: every file present with its hash. */
function validateStage(stage) {
  for (const name of stage.names) {
    let hashes;
    try {
      hashes = hashTree(path.join(stage.stageDir, name), name);
    } catch {
      return false;
    }
    const expected = Object.keys(stage.hashes).filter((rel) => rel.startsWith(`${name}/`));
    if (Object.keys(hashes).length !== expected.length) return false;
    for (const rel of expected) if (hashes[rel] !== stage.hashes[rel]) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------------------------
// Commit
// ---------------------------------------------------------------------------------------------

/** Put one swapped skill back as it was: drop the new copy, then return the backup or the link. */
function restoreEntry(entry, root, rename) {
  const dest = path.join(root, entry.name);
  if (entry.inPlace) {
    // The folder could not be moved, so its old files were copied aside and are copied back.
    if (entry.backup && lstatOrNull(entry.backup)) replaceInPlace(entry.backup, dest);
    return;
  }
  if (entry.swapped) {
    const stat = lstatOrNull(dest);
    if (stat && stat.isSymbolicLink()) fs.unlinkSync(dest);
    else if (stat) fs.rmSync(dest, { recursive: true, force: true });
  }
  if (entry.backup && lstatOrNull(entry.backup)) rename(entry.backup, dest);
  else if (entry.linkTarget) fs.symlinkSync(entry.linkTarget, dest, process.platform === 'win32' ? 'junction' : 'dir');
}

/**
 * Swap a validated stage into the store. Each existing expected skill moves to a backup folder
 * (a link is removed itself, never followed, and its target remembered), then its staged copy
 * is renamed in. Any failure puts back every skill already swapped, records `rolled-back`, and
 * throws with `retryable: true`. A skill folder Windows will not let go of is written over in place
 * instead (replaceInPlace), its old files copied aside first. Success finalizes (finalizeCommit).
 * `options.rename`, `options.isLock` and
 * `options.hooks.afterSwap(name)` let tests inject a failure or an interruption.
 */
function commitCanonicalSkills(stage, options = {}) {
  const rename = options.rename || renameWithRetry;
  const isLock = options.isLock || isLockError;
  const hooks = options.hooks || {};
  const { root, scope, operationId } = stage;
  if (!validateStage(stage)) throw canonicalError('stage-mismatch', 'The staged skills changed before the swap; nothing in the store was touched', { retryable: true });

  fs.mkdirSync(root, { recursive: true });
  const previousManifest = readJson(manifestPath(root));
  const backupDir = path.join(path.dirname(root), `${BACKUP_PREFIX}${operationId}`);
  const done = [];
  try {
    // While the swap runs the store is not complete, whatever happens to this process.
    writeJsonAtomic(manifestPath(root), { ...(previousManifest || {}), complete: false, journal: operationId });
    fs.mkdirSync(backupDir, { recursive: true });
    for (const name of stage.names) {
      const dest = path.join(root, name);
      const entry = { name, backup: null, linkTarget: null, swapped: false };
      done.push(entry);
      const stat = lstatOrNull(dest);
      if (stat && stat.isSymbolicLink()) {
        try {
          entry.linkTarget = fs.readlinkSync(dest);
        } catch {}
        fs.unlinkSync(dest);
        journalRecord(root, { op: 'backup-created', scope, operationId, skill: name, source: dest, destination: null, extra: { link: entry.linkTarget } });
      } else if (stat) {
        const backup = path.join(backupDir, name);
        try {
          rename(dest, backup);
        } catch (err) {
          if (!isLock(err)) throw err;
          // Held open: keep a copy of the old files for a rollback, then write the new ones over it.
          fs.cpSync(dest, backup, { recursive: true });
          entry.backup = backup;
          entry.inPlace = true;
          journalRecord(root, { op: 'backup-created', scope, operationId, skill: name, source: dest, destination: backup, extra: { inPlace: true } });
          replaceInPlace(path.join(stage.stageDir, name), dest);
          entry.swapped = true;
          journalRecord(root, { op: 'canonical-swapped', scope, operationId, skill: name, source: path.join(stage.stageDir, name), destination: dest, extra: { inPlace: true } });
          if (hooks.afterSwap) hooks.afterSwap(name);
          continue;
        }
        entry.backup = backup;
        journalRecord(root, { op: 'backup-created', scope, operationId, skill: name, source: dest, destination: backup });
      }
      rename(path.join(stage.stageDir, name), dest);
      entry.swapped = true;
      journalRecord(root, { op: 'canonical-swapped', scope, operationId, skill: name, source: path.join(stage.stageDir, name), destination: dest });
      if (hooks.afterSwap) hooks.afterSwap(name);
    }
    // Checked and recorded inside the swap, so a mismatch or a failed manifest write rolls back too.
    verifySwapped(stage);
    writeJsonAtomic(manifestPath(root), { version: stage.manifest.version, sourceRef: stage.manifest.sourceRef, complete: true, skills: stage.skills, journal: null });
  } catch (err) {
    const rollbackErrors = [];
    for (const entry of done.reverse()) {
      try {
        restoreEntry(entry, root, rename);
        journalRecord(root, { op: 'rolled-back', scope, operationId, skill: entry.name, source: entry.backup, destination: path.join(root, entry.name) });
      } catch (restoreErr) {
        rollbackErrors.push(`${entry.name}: ${restoreErr.message}`);
      }
    }
    if (rollbackErrors.length === 0) {
      // Everything is back as it was, so the old manifest is true again.
      try {
        if (previousManifest) writeJsonAtomic(manifestPath(root), previousManifest);
        else fs.rmSync(manifestPath(root), { force: true });
      } catch {}
      removeQuietly(stage.stageDir, []);
      removeQuietly(backupDir, []);
    }
    throw canonicalError('commit-failed', `Could not swap the skills into ${root}: ${err.message}`, { retryable: true, cause: err, rollbackErrors });
  }
  return finalizeCommit(stage, backupDir);
}

/**
 * The last step of a swap, once the store matched the stage and the complete manifest
 * `{ version, sourceRef, complete: true, skills, journal: null }` is written: record `committed`,
 * then clear the stage, the backups and the journal. A cleanup that fails is a warning only: the
 * store is already complete.
 */
function verifySwapped(stage) {
  for (const name of stage.names) {
    if (skillTreeHash(path.join(stage.root, name)) !== stage.skills[name]) {
      throw canonicalError('commit-mismatch', `${name} in ${stage.root} does not match what was staged`, { retryable: true });
    }
  }
}

function finalizeCommit(stage, backupDir) {
  const { root, scope, operationId } = stage;
  const warnings = [];
  try {
    journalRecord(root, { op: 'committed', scope, operationId, source: stage.stageDir, destination: root });
  } catch (err) {
    warnings.push(`Could not record the finished swap: ${err.message}`);
  }
  removeQuietly(stage.stageDir, warnings);
  if (backupDir) removeQuietly(backupDir, warnings);
  try {
    removeJournal(root);
  } catch (err) {
    warnings.push(`Could not remove the journal: ${err.message}`);
  }
  return { complete: true, root, skills: stage.skills, warnings };
}

// ---------------------------------------------------------------------------------------------
// Reconcile
// ---------------------------------------------------------------------------------------------

/**
 * Whether an earlier run left anything beside a scope's store: a journal, a stage (a run killed
 * mid-copy leaves one before its first journal record) or a backup folder.
 */
function hasCanonicalResidue(scope, cwd = process.cwd(), home = os.homedir()) {
  const root = canonicalRoot(scope, cwd, home);
  const left = residue(root);
  return fs.existsSync(journalPath(root)) || left.stages.length > 0 || left.backups.length > 0;
}

/** Whether `pid` is another process that is still running (console-stage.js's rule). */
function otherProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** The pid in a stage or backup folder's name (`<prefix><pid>-<timestamp>`), or null. */
function residuePid(name, prefix) {
  const match = /^(\d+)-\d+$/.exec(name.slice(prefix.length));
  return match ? Number(match[1]) : null;
}

/**
 * Stage and backup folders left beside the store, by kind. A folder whose install is still running
 * in another process (the app's update beside a terminal's, say) is not residue: it is counted in
 * `live` and never touched, so two installs at once cannot delete each other's work.
 */
function residue(root) {
  const parent = path.dirname(root);
  let names = [];
  try {
    names = fs.readdirSync(parent);
  } catch {}
  let live = 0;
  const left = (prefix) =>
    names
      .filter((n) => n.startsWith(prefix))
      .filter((n) => {
        if (!otherProcessAlive(residuePid(n, prefix))) return true;
        live++;
        return false;
      })
      .map((n) => path.join(parent, n));
  const stages = left(STAGE_PREFIX);
  const backups = left(BACKUP_PREFIX);
  return { stages, backups, live };
}

/**
 * After an interruption, put back each backed-up expected skill whose canonical folder is gone
 * (the swap stopped between moving the old copy out and the new one in). Returns the names restored.
 */
function restoreOrphanedBackups(root, backups, expectedNames) {
  const expected = new Set(expectedNames);
  const restored = [];
  for (const backupDir of backups) {
    let names = [];
    try {
      names = fs.readdirSync(backupDir);
    } catch {}
    for (const name of names) {
      const dest = path.join(root, name);
      if (!expected.has(name) || lstatOrNull(dest)) continue;
      try {
        fs.mkdirSync(root, { recursive: true });
        renameWithRetry(path.join(backupDir, name), dest);
        restored.push(name);
      } catch {}
    }
  }
  return restored;
}

/** Whether `builtDir` holds a folder for every expected skill. */
function builtSourceAvailable(builtDir, expectedNames) {
  if (!builtDir) return false;
  return expectedNames.every((name) => {
    const stat = lstatOrNull(path.join(builtDir, name));
    return Boolean(stat && stat.isDirectory() && !stat.isSymbolicLink());
  });
}

/**
 * Find and repair what an interrupted or damaged install left: stage folders, an unfinished
 * journal, backups, skills that changed on disk or are missing. A complete store with nothing
 * left over returns `{ complete: true }` without copying anything. Otherwise orphaned backups
 * are put back first; then, with the built skills at hand, the store is staged and committed
 * again (`repaired: true`), or, without them, `{ complete: false, issues }` says what is wrong.
 * Leftover stages, backups and journal are removed only once the store is complete.
 */
function reconcileCanonicalSkills(scope, builtDir, expectedNames, { cwd = process.cwd(), home = os.homedir(), version = null, sourceRef = null } = {}) {
  const root = canonicalRoot(scope, cwd, home);
  const issues = [];
  const left = residue(root);
  if (left.stages.length) issues.push(`${left.stages.length} unfinished stage(s)`);
  if (left.backups.length) issues.push(`${left.backups.length} backup folder(s)`);
  if (fs.existsSync(journalPath(root))) issues.push('an unfinished journal');

  const restored = restoreOrphanedBackups(root, left.backups, expectedNames);
  if (restored.length) issues.push(`restored ${restored.join(', ')} from a backup`);

  const check = validateCanonicalManifest(scope, expectedNames, { cwd, home, version });
  issues.push(...check.problems);

  const clearResidue = () => {
    const warnings = [];
    for (const dir of [...left.stages, ...left.backups]) removeQuietly(dir, warnings);
    // The journal is shared: while another install is running, it is that install's to clear.
    if (left.live === 0) {
      try {
        removeJournal(root);
      } catch (err) {
        warnings.push(`Could not remove the journal: ${err.message}`);
      }
    }
    return warnings;
  };

  if (check.complete) {
    if (issues.length === 0) return { complete: true, repaired: false, issues };
    return { complete: true, repaired: false, issues, warnings: clearResidue() };
  }
  if (!builtSourceAvailable(builtDir, expectedNames)) return { complete: false, repaired: false, issues };

  const stage = stageCanonicalSkills({ scope, builtDir, expectedNames, cwd, home, version, sourceRef });
  const committed = commitCanonicalSkills(stage);
  return { complete: true, repaired: true, issues, warnings: [...committed.warnings, ...clearResidue()] };
}

// ---------------------------------------------------------------------------------------------
// Retired skills
// ---------------------------------------------------------------------------------------------

/**
 * The Plan2Code skills in a scope's store this build no longer has: every entry whose name
 * starts with `plan2code` and is not expected (folders, stray copies without a SKILL.md, and
 * links). Expected names are always kept.
 */
function retiredSkillNames(scope, expectedNames, { cwd = process.cwd(), home = os.homedir() } = {}) {
  const root = canonicalRoot(scope, cwd, home);
  const keep = new Set(expectedNames);
  let names = [];
  try {
    names = fs.readdirSync(root);
  } catch {}
  return names.filter((name) => OUR_NAME.test(name) && !keep.has(name) && SKILL_NAME.test(name)).sort();
}

/**
 * Remove retired skills from the store, once the skills CLI has been asked to unlink them: a link
 * is unlinked itself, a folder removed. Returns `{ removed, warnings }`.
 */
function removeRetiredCanonical(scope, retiredNames, { cwd = process.cwd(), home = os.homedir() } = {}) {
  const root = canonicalRoot(scope, cwd, home);
  const removed = [];
  const warnings = [];
  for (const name of retiredNames) {
    if (!OUR_NAME.test(name) || !SKILL_NAME.test(name)) continue;
    const entry = path.join(root, name);
    const stat = lstatOrNull(entry);
    if (!stat) continue;
    try {
      if (stat.isSymbolicLink()) fs.unlinkSync(entry);
      else fs.rmSync(entry, { recursive: true, force: true });
      removed.push(name);
    } catch (err) {
      warnings.push(`Could not remove ${entry}: ${err.message}`);
    }
  }
  return { removed, warnings };
}

/** Unlink every `plan2code*` link in the store whose target is gone (the link itself, never what it pointed at). */
function sweepBrokenLinks(scope, { cwd = process.cwd(), home = os.homedir() } = {}) {
  const root = canonicalRoot(scope, cwd, home);
  const removed = [];
  let names = [];
  try {
    names = fs.readdirSync(root);
  } catch {}
  for (const name of names) {
    if (!OUR_NAME.test(name)) continue;
    const entry = path.join(root, name);
    const stat = lstatOrNull(entry);
    if (!stat || !stat.isSymbolicLink() || fs.existsSync(entry)) continue;
    try {
      fs.unlinkSync(entry);
      removed.push(name);
    } catch {}
  }
  return removed;
}

/**
 * Everything this module adds beside a store, for an uninstall: the manifest, the journal and any
 * stage or backup folder an interrupted run left. Skill folders are the caller's to remove.
 * Returns `{ removed, failed }` (paths, and `path: message` lines).
 */
function removeCanonicalMetadata(root) {
  const result = { removed: [], failed: [] };
  const targets = [manifestPath(root), journalPath(root)];
  try {
    for (const name of fs.readdirSync(path.dirname(root))) {
      if (name.startsWith(STAGE_PREFIX) || name.startsWith(BACKUP_PREFIX)) targets.push(path.join(path.dirname(root), name));
    }
  } catch {}
  for (const target of targets) {
    if (!lstatOrNull(target)) continue;
    try {
      fs.rmSync(target, { recursive: true, force: true });
      result.removed.push(target);
    } catch (err) {
      result.failed.push(`${target}: ${err.message}`);
    }
  }
  return result;
}

module.exports = {
  removeCanonicalMetadata,
  MANIFEST_NAME,
  JOURNAL_NAME,
  canonicalRoot,
  journalPath,
  readJournal,
  journalRecord,
  stageCanonicalSkills,
  commitCanonicalSkills,
  reconcileCanonicalSkills,
  hasCanonicalResidue,
  validateCanonicalManifest,
  readCanonicalManifest,
  retiredSkillNames,
  removeRetiredCanonical,
  sweepBrokenLinks,
  skillTreeHash,
};
