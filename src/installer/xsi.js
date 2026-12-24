'use strict';

// The XSI part of the installer. install.js only calls these: what the release file is called on
// each system, where the program goes, how it is downloaded and swapped in (through the same
// helpers the desktop app uses, handed in as arguments), how XSI is asked over its local door, and
// how it is stopped for an update or removed.
//
// Everything of XSI stays under ~/.plan2code/xsi/ (PLAN2CODE_XSI_HOME in tests). Placing,
// updating or removing the program touches only its bin/ folder, never the settings, logs or
// copies beside it.

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

/** The most a call at XSI's door may take, all of it. */
const ASK_LIMIT_MS = 2000;
/** How often a wait looks at XSI again. */
const POLL_MS = 1000;
/** How long XSI gets to end after quit-now (it gives its agents 20 seconds). */
const QUIT_LIMIT_MS = 60000;

/** XSI's folder: `PLAN2CODE_XSI_HOME` when set, else `~/.plan2code/xsi`. */
function xsiHome({ env = process.env, home = os.homedir() } = {}) {
  const moved = env.PLAN2CODE_XSI_HOME;
  return moved ? path.resolve(moved) : path.join(home, '.plan2code', 'xsi');
}

/** The program's folder, the only one an install, update or removal of the program touches. */
function xsiBinDir(options) {
  return path.join(xsiHome(options), 'bin');
}

/** The program: `<xsi home>/bin/plan2code-xsi[.exe]`. */
function xsiBinPath({ platform = process.platform, ...options } = {}) {
  return path.join(xsiBinDir(options), platform === 'win32' ? 'plan2code-xsi.exe' : 'plan2code-xsi');
}

/** The release file for a system, or null when XSI is not built for it. */
function xsiAssetName(version, platform = process.platform, arch = process.arch) {
  const system = { win32: 'windows', darwin: 'macos', linux: 'linux' }[platform];
  const cpu = { x64: 'x64', arm64: 'arm64' }[arch];
  if (!system || !cpu) return null;
  return `plan2code-xsi-${version}-${system}-${cpu}${platform === 'win32' ? '.exe' : ''}`;
}

/** XSI's own checksum list on a release, apart from the desktop app's. */
function xsiSumsName(version) {
  return `plan2code-xsi-${version}-SHA256SUMS.txt`;
}

/**
 * Download, check and place XSI for `version`. `helpers` are install.js's own: `download(url,
 * { progress })`, `checksumFor(list, name)`, `place(bytes, dest)`, `base` (the release's URL) and
 * `log(line)`. A release with no XSI file for this system yet is "no build yet": no failure,
 * `outcome.xsiMissing` holds the reason and nothing is placed. Resolves 0, or 1 after saying why.
 */
async function installXsi({ version, base, download, checksumFor, place, log = console.log, outcome = {}, platform = process.platform, arch = process.arch, dest = xsiBinPath({ platform }) }) {
  const name = xsiAssetName(version, platform, arch);
  const noBuild = (reason) => {
    outcome.xsi = false;
    outcome.xsiMissing = reason;
    log(`  No XSI build yet: ${reason}`);
    return 0;
  };
  const fail = (reason) => {
    outcome.xsi = false;
    log(`  ✗ XSI was not installed: ${reason}`);
    log('  Everything else is installed and works as before; install XSI again later from the installer\'s menu.');
    return 1;
  };
  if (!name) return noBuild(`XSI is not built for ${platform}-${arch}.`);
  let bytes;
  try {
    const list = (await download(`${base}/${xsiSumsName(version)}`)).toString('utf8');
    const expected = checksumFor(list, name);
    if (!expected) return noBuild(`release v${version} lists no XSI file for ${platform}-${arch}.`);
    bytes = await download(`${base}/${name}`, { progress: 'XSI' });
    const actual = crypto.createHash('sha256').update(bytes).digest('hex');
    if (actual !== expected) {
      return fail(`${name} does not match its checksum (expected ${expected.slice(0, 12)}..., got ${actual.slice(0, 12)}...), so it was thrown away.`);
    }
  } catch (error) {
    return error.status === 404 ? noBuild(`release v${version} has no XSI file for ${platform}-${arch} yet.`) : fail(`could not download it (${error.message}).`);
  }
  try {
    place(bytes, dest);
  } catch (error) {
    return fail(`the file was checked but could not be put in ${path.dirname(dest)} (${error.message}).`);
  }
  outcome.xsi = true;
  outcome.xsiSize = bytes.length;
  log(`  ✓ Installed: ${dest}`);
  return 0;
}

/** XSI's door.json as `{ port, key }`, or null when it is missing or unreadable. */
function readDoor(home = xsiHome()) {
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(home, 'door.json'), 'utf8'));
    const port = Number(saved && saved.port);
    const key = saved && typeof saved.key === 'string' ? saved.key : '';
    if (!Number.isInteger(port) || port <= 0 || port > 65535 || !key || /[\r\n]/.test(key)) return null;
    return { port, key };
  } catch {
    return null;
  }
}

/**
 * One call at XSI's door (`status`, `finish-then-quit`, `quit-now`, `keep-running`), two seconds at
 * most in all.
 * Resolves the answer's JSON, or null for every failure: no door.json, no answer, a refusal, a body
 * that is not JSON. Null means "XSI is not running".
 */
function askXsi(call, { home = xsiHome(), body = {}, limitMs = ASK_LIMIT_MS } = {}) {
  const door = readDoor(home);
  if (!door) return Promise.resolve(null);
  const payload = JSON.stringify(body);
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    let request;
    const timer = setTimeout(() => {
      if (request) request.destroy();
      done(null);
    }, limitMs);
    try {
      request = http.request(
        { host: '127.0.0.1', port: door.port, path: `/${call}`, method: 'POST', agent: false, headers: { 'x-xsi-key': door.key, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } },
        (response) => {
          const chunks = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('error', () => done(null));
          response.on('end', () => {
            if (response.statusCode !== 200) return done(null);
            try {
              const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              done(value && typeof value === 'object' && !Array.isArray(value) ? value : null);
            } catch {
              done(null);
            }
          });
        }
      );
      request.on('error', () => done(null));
      request.end(payload);
    } catch {
      done(null);
    }
  });
}

/**
 * The run in a `status` answer as `{ project, step, started }`, or null when none is going. `window`
 * is true when it is no run but something pressed in XSI's window, which does not carry on later.
 */
function runOf(status) {
  const run = status && status.run;
  if (!run || typeof run !== 'object') return null;
  const text = (value) => (typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80) : '');
  return { project: text(run.project) || 'a project', step: text(run.step) || 'starting', started: text(run.started), ...(run.window === true && { window: true }) };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait until XSI's door stops answering; true once it has, false after `limitMs` (null: no limit). */
async function waitGone({ home, limitMs = QUIT_LIMIT_MS, pollMs = POLL_MS, ask = askXsi } = {}) {
  const until = limitMs === null ? Infinity : Date.now() + limitMs;
  while (Date.now() < until) {
    if (!(await ask('status', { home }))) return true;
    await sleep(pollMs);
  }
  return !(await ask('status', { home }));
}

/** The two answers to "update after the run, or now?", and what nobody answering means. */
const WHEN = { after: 'after', now: 'now' };

/**
 * Stop XSI before an update changes anything. Not running (no door, no answer): nothing to do.
 * Running with no run: quit-now. During a run: `answer` (from `--xsi after|now`), else `ask`'s
 * (a terminal question), else after the run, which is what nobody answering means.
 *
 * After the run: finish-then-quit at once, so no new turn starts while the update waits, then
 * wait for XSI to end. Ctrl+C while waiting sends keep-running, which takes the finish-then-quit
 * back, so everything is as it was. Now: quit-now; the run carries on later from its last
 * finished step.
 *
 * `onQuitting` is called once XSI is on its way out for good: from there on an installer that ends
 * early owes the person a started XSI (holdUntilRestart). When it returns such a hold, a Ctrl+C
 * pressed while XSI quits ends the installer here, before anything is changed.
 *
 * Resolves `{ wasRunning, stopped, how }`: `stopped` false means XSI is still running and its
 * program must not be replaced.
 */
async function stopXsiForUpdate({ answer = null, ask = null, home = xsiHome(), log = console.log, pollMs = POLL_MS, quitLimitMs = QUIT_LIMIT_MS, onWaiting = holdCtrlC, onQuitting = () => {} } = {}) {
  const status = await askXsi('status', { home });
  if (!status) return { wasRunning: false, stopped: true, how: null };
  const run = runOf(status);
  let hold = null;
  let how = WHEN.now;
  if (run) {
    how = WHEN[answer] || (ask ? WHEN[await ask(run)] : null) || WHEN.after;
  }
  if (how === WHEN.after) {
    if (await askXsi('finish-then-quit', { home })) {
      log(`  ${run.window ? `Waiting for XSI to finish what you asked for on ${run.project} in its window.` : `Waiting for XSI's run on ${run.project} to finish (step: ${run.step}).`} Press Ctrl+C to stop waiting; nothing is changed.`);
      const release = onWaiting(log, home);
      let gone = false;
      let interrupted = false;
      try {
        gone = await waitGone({ home, limitMs: null, pollMs });
      } finally {
        // A Ctrl+C whose keep-running call is still open ends the installer here, before anything
        // is replaced, even when XSI went away in the same moment.
        interrupted = Boolean(await release());
      }
      if (interrupted || !gone) return { wasRunning: true, stopped: false, how };
      hold = onQuitting();
    }
  } else {
    hold = onQuitting();
    if ((await askXsi('quit-now', { home })) && !(await waitGone({ home, limitMs: quitLimitMs, pollMs }))) return { wasRunning: true, stopped: false, how };
  }
  const stopped = !(await askXsi('status', { home }));
  // The ending waits for XSI too, so both are over at about the same moment: never go on to the
  // changes beside it.
  const interrupted = Boolean(hold && hold.ending && (await hold.ending()));
  return { wasRunning: true, stopped: stopped && !interrupted, how };
}

/** The signals that end an installer, with the exit code a shell gives: 128 plus the number. */
const ENDING_SIGNALS = [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]];

/**
 * While the update waits for a run, Ctrl+C ends the installer before anything was changed: XSI is
 * told keep-running first, so it starts turns again and stays. A closed terminal (SIGHUP) and a
 * stop signal (SIGTERM) do the same, once between them. Returns the function that takes
 * the handler away again; that function resolves true once a Ctrl+C that was already pressed has
 * ended the installer, and false when none was.
 */
function holdCtrlC(log = console.log, home = xsiHome(), exit = (code) => process.exit(code)) {
  let ending = null;
  const handlers = [];
  const release = () => {
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
  };
  const onSignal = (code) => () => {
    if (ending) return;
    release();
    ending = askXsi('keep-running', { home }).then((kept) => {
      log('');
      log(kept ? '  Stopped waiting. Nothing was changed: XSI and Plan2Code are as they were.' : '  Stopped waiting. Nothing of Plan2Code was changed; XSI did not answer, so it may still quit when its run ends.');
      exit(code);
      return true;
    });
  };
  for (const [signal, code] of ENDING_SIGNALS) {
    const handler = onSignal(code);
    handlers.push([signal, handler]);
    process.on(signal, handler);
  }
  return () => {
    release();
    return ending || Promise.resolve(false);
  };
}

/**
 * From the moment XSI quits for an update until it is started again: Ctrl+C, a closed terminal or a
 * stop signal starts it first (once it is gone) and then ends the installer. Returns the function
 * that takes the handlers away again; its `ending()` resolves true once a signal already received
 * has ended the installer, and false when none was.
 */
function holdUntilRestart({ log = console.log, home = xsiHome(), exit = (code) => process.exit(code), start = () => module.exports.startXsiHidden(), pollMs = POLL_MS, quitLimitMs = QUIT_LIMIT_MS } = {}) {
  let ending = null;
  const handlers = [];
  const release = () => {
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
  };
  for (const [signal, code] of ENDING_SIGNALS) {
    // The handlers stay while it ends, so a second Ctrl+C does not cut the start short.
    const end = async () => {
      log('');
      log('  Stopping. XSI is started again first...');
      const gone = await waitGone({ home, limitMs: quitLimitMs, pollMs });
      if (!gone) log('  Stopped. XSI has not quit yet; start it again yourself once it has.');
      else if (start()) log('  Stopped before everything was installed; XSI was started again. Run plan2code update to finish.');
      else log('  Stopped before everything was installed. XSI could not be started again: start it yourself.');
      release();
      exit(code);
      return true;
    };
    const handler = () => {
      if (!ending) ending = end();
    };
    handlers.push([signal, handler]);
    process.on(signal, handler);
  }
  release.ending = () => ending || Promise.resolve(false);
  return release;
}

/**
 * Start XSI with its window hidden, as its start at sign-in does. False when it could not start.
 * In the home folder: Windows lets nobody rename or delete the folder a running program started in.
 */
function startXsiHidden({ bin = xsiBinPath(), run = spawn } = {}) {
  if (!fs.existsSync(bin)) return false;
  try {
    const child = run(bin, ['--hidden'], { cwd: os.homedir(), detached: true, stdio: 'ignore', windowsHide: true });
    if (child && typeof child.on === 'function') child.on('error', () => {});
    if (child && typeof child.unref === 'function') child.unref();
    return true;
  } catch {
    return false;
  }
}

/** Start XSI with its window showing, once, after a yes at install. */
function startXsiWindow({ bin = xsiBinPath(), run = spawn } = {}) {
  if (!fs.existsSync(bin)) return false;
  try {
    const child = run(bin, [], { cwd: os.homedir(), detached: true, stdio: 'ignore' });
    if (child && typeof child.on === 'function') child.on('error', () => {});
    if (child && typeof child.unref === 'function') child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * The first half of removing XSI, the part that talks to it: during a run ask (`confirmStop(run)`)
 * to stop it first and refuse without that; then quit XSI. Resolves `{ ok, refused, failed }`:
 * `ok` false means XSI is still running and must not be removed.
 */
async function quitXsiForRemoval({ confirmStop = async () => false, home = xsiHome(), log = console.log, pollMs = POLL_MS, quitLimitMs = QUIT_LIMIT_MS } = {}) {
  const status = await askXsi('status', { home });
  if (!status) return { ok: true, refused: false, failed: [] };
  const run = runOf(status);
  if (run && !(await confirmStop(run))) {
    return { ok: false, refused: true, failed: [run.window ? `XSI is still working on something you asked for on ${run.project}; let it finish, then remove XSI` : `a run is going on ${run.project} (step: ${run.step}); stop it first, then remove XSI`] };
  }
  if (!(await askXsi('quit-now', { home })) || !(await waitGone({ home, limitMs: quitLimitMs, pollMs }))) {
    if (await askXsi('status', { home })) return { ok: false, refused: false, failed: ['XSI did not quit; quit it from its icon, then remove it again'] };
  }
  log('  ✓ Quit XSI');
  return { ok: true, refused: false, failed: [] };
}

/**
 * Remove XSI: quitXsiForRemoval(), then removeXsiProgram(). Resolves `{ code, removed, failed,
 * refused }`.
 */
async function uninstallXsi({ confirmStop, home = xsiHome(), bin = xsiBinPath(), log = console.log, pollMs = POLL_MS, quitLimitMs = QUIT_LIMIT_MS, runCopies = (options) => module.exports.removeCopies(options) } = {}) {
  const quit = await quitXsiForRemoval({ confirmStop, home, log, pollMs, quitLimitMs });
  if (!quit.ok) return { code: 1, removed: 0, failed: quit.failed, refused: quit.refused };
  return { ...removeXsiProgram({ home, bin, log, runCopies }), refused: false };
}

/** Whether any project is set up in XSI's home, so a copy of it may exist. */
function hasProjects(home) {
  try {
    return fs.readdirSync(path.join(home, 'projects')).length > 0;
  } catch {
    return false;
  }
}

/**
 * The second half, with XSI not running: have XSI itself save unfinished work, remove its start at
 * sign-in and every copy together with git's record of it (`plan2code-xsi --remove-copies`, so git
 * work stays in one place); then delete the program. Branches always stay. Nothing in XSI's home
 * outside bin/ is touched. XSI's own lines (each copy removed, where unfinished work was saved, a
 * project skipped) go to `copyLog`, `log` by default. Returns `{ code, removed, failed }`.
 */
function removeXsiProgram({ home = xsiHome(), bin = xsiBinPath(), log = console.log, copyLog = log, runCopies = (options) => module.exports.removeCopies(options) } = {}) {
  const result = { code: 0, removed: 0, failed: [] };
  if (!fs.existsSync(bin) && hasProjects(home)) {
    // Only XSI can save unfinished work and take its copies and its start at sign-in away.
    result.code = 1;
    result.failed.push("XSI's program is missing, so its copies and its start at sign-in were not removed; run plan2code update --force to put it back, then remove XSI again");
    return result;
  }
  if (fs.existsSync(bin)) {
    const copies = runCopies({ bin, home });
    for (const line of copies.lines) copyLog(`  ${line}`);
    if (copies.code !== 0) {
      result.code = 1;
      result.failed.push('XSI could not remove every copy (see the lines above); the program was kept so you can try again');
      return result;
    }
  }
  const binDir = path.dirname(bin);
  for (const file of [bin, `${bin}.old`]) {
    if (!fs.existsSync(file)) continue;
    try {
      fs.rmSync(file, { force: true });
      log(`  ✓ Removed: ${file}`);
      result.removed++;
    } catch (error) {
      result.code = 1;
      result.failed.push(`${file}: ${error.message}`);
    }
  }
  try {
    fs.rmdirSync(binDir);
  } catch {}
  return result;
}

/**
 * `plan2code-xsi --remove-copies`: its exit code and its lines. The removals reach it through
 * module.exports, so a test can stand in for the program.
 */
function removeCopies({ bin, home, run = spawnSync }) {
  const env = { ...process.env };
  if (home) env.PLAN2CODE_XSI_HOME = home;
  const r = run(bin, ['--remove-copies'], { encoding: 'utf8', env, windowsHide: true, timeout: 10 * 60 * 1000 });
  const lines = `${r.stdout || ''}\n${r.stderr || ''}`.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (r.error) lines.push(`XSI could not be started to remove its copies: ${r.error.message}`);
  return { code: r.error ? 1 : r.status === null ? 1 : r.status, lines };
}

/** What XSI keeps beside its program: settings, logs and kept work, and their size in bytes. */
function xsiDataBytes(home = xsiHome(), sizeOf) {
  let names = [];
  try {
    names = fs.readdirSync(home);
  } catch {
    return 0;
  }
  return names.filter((name) => name !== 'bin').reduce((total, name) => total + sizeOf(path.join(home, name)), 0);
}

/** Delete XSI's settings, logs and kept work (its whole folder). 0, or 1 when it could not go. */
function deleteXsiData(home = xsiHome(), log = console.log) {
  if (!fs.existsSync(home)) return 0;
  try {
    fs.rmSync(home, { recursive: true, force: true });
    log(`  ✓ Removed: ${home}`);
    return 0;
  } catch (error) {
    log(`  ✗ Failed to remove ${home}: ${error.message}`);
    return 1;
  }
}

module.exports = {
  ASK_LIMIT_MS,
  xsiHome,
  xsiBinDir,
  xsiBinPath,
  xsiAssetName,
  xsiSumsName,
  installXsi,
  readDoor,
  askXsi,
  runOf,
  waitGone,
  stopXsiForUpdate,
  quitXsiForRemoval,
  removeXsiProgram,
  holdCtrlC,
  holdUntilRestart,
  startXsiHidden,
  startXsiWindow,
  uninstallXsi,
  removeCopies,
  xsiDataBytes,
  deleteXsiData,
};
