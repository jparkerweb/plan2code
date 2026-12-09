// Plan2Code Web Console - hands an http or https link to the person's default browser, for the page inside the desktop app; defines only.
//
// The app's webview opens no new windows, so a link the page shows there (Open
// pull request, a link in a doc, the feedback button) would do nothing. The
// page posts it to /open-link instead, and this opens it. Never through a
// shell: the link is the page's to name, so it travels as one argument to a
// program that only opens links.
//
// Every open answers honestly: { ok: true } once the opener started, or
// { ok: false, reason } when nothing could open (a browser turned off, an SSH
// session, a remote container, an opener that failed to start), so the page
// can say why and show what to open by hand.

import { spawn as childSpawn } from "node:child_process";

// How long to wait for the opener's own spawn or error event. A slow start is
// not a failure, so the cap answers ok.
const SPAWN_CAP_MS = 3000;

/** The link to open, normalized, or null when it is not a plain http or https link. */
export function linkToOpen(raw) {
  if (typeof raw !== "string" || raw.length > 4096) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
}

/**
 * Why no browser on the person's screen can be opened from here, as a plain
 * sentence, or null when one may be. The same conditions, in the same order,
 * as ui-prototype.mjs noOpenReason().
 */
export function noOpenReason(env = process.env) {
  if (env.NO_BROWSER || env.PLAN2CODE_NO_BROWSER) return "Opening a browser is turned off here (NO_BROWSER is set).";
  if (env.SSH_CONNECTION || env.SSH_TTY) return "This console runs over SSH, so no browser on your screen can be opened from here.";
  if (env.CODESPACES || env.REMOTE_CONTAINERS) return "This console runs in a remote container, so no browser can be opened from here.";
  return null;
}

/**
 * Opens `href` (from linkToOpen) in the default browser. A promise of
 * { ok: true } or { ok: false, reason }. `opts.spawn` replaces
 * child_process.spawn and `opts.env` the environment, for tests.
 */
export function openLink(href, opts = {}) {
  return launch(href, (opts.env || process.env).BROWSER, opts);
}

/**
 * Opens a local file the server already checked (an absolute path, such as a
 * saved prototype's .html) with the system's default handler for its type,
 * which for a web page is the default browser. A promise of { ok: true } or
 * { ok: false, reason }.
 */
export function openFile(file, opts = {}) {
  if (typeof file !== "string" || !file) return Promise.resolve({ ok: false, reason: "There is no file to open." });
  return launch(file, null, opts);
}

// The system's own opener, handed one target as one argument, never a shell.
function launch(target, linuxOpener, opts) {
  // Tests, a person who turned the console's own browser launches off, and a
  // console whose browser would not be on the person's screen: nothing spawns.
  const held = noOpenReason(opts.env || process.env);
  if (held) return Promise.resolve({ ok: false, reason: held });
  const spawn = opts.spawn || childSpawn;
  const cap = Number.isFinite(opts.capMs) ? opts.capMs : SPAWN_CAP_MS;
  const [cmd, args] =
    process.platform === "win32"
      ? ["rundll32.exe", ["url.dll,FileProtocolHandler", target]]
      : process.platform === "darwin"
        ? ["open", [target]]
        : [linuxOpener || "xdg-open", [target]];
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const finish = (answer) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(answer);
    };
    let child;
    try {
      child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
    } catch (err) {
      finish({ ok: false, reason: `${cmd} could not start (${(err && err.code) || "error"}).` });
      return;
    }
    // An error after the answer (a late failure) must not go unhandled.
    child.on("error", (err) => finish({ ok: false, reason: `${cmd} could not start (${(err && err.code) || "error"}).` }));
    child.once("spawn", () => finish({ ok: true }));
    timer = setTimeout(() => finish({ ok: true }), cap);
    if (typeof child.unref === "function") child.unref();
  });
}
