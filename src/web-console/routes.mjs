// Plan2Code Web Console - every URL the page can call, in one list.
//
// server.mjs hands each request to handle() below, which walks ROUTES in
// order: the first entry that matches answers. The order is today's and it
// matters, since several routes match by prefix and the token gate sits
// between the two open routes and the rest. Each handler reads what it needs
// from the server through `ctx` (built in server.mjs), never from module
// scope, and calls into the by-job files for the work.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

import {
  LOOKS_FILE,
  PUBLIC_DIR,
  SHIPPED_AGENTS_FILE,
  SHIPPED_MODELS_FILE,
  USER_AGENTS_FILE,
  USER_MODELS_FILE,
  appendEvent,
  ensureDir,
  fileStamp,
  nowIso,
  readJson,
  readText,
  updateState,
  withStateLock,
  writeJsonAtomic,
} from "./files.mjs";
import { AGENTS_SCHEMA, makeId, normalizeAgents, resolveCommand, validateForSave } from "./agents.mjs";
import { findAgent, loadAgentList } from "./agent-lookup.mjs";
import { checkDocument, cleanupFindings, insideGitRepo, listOverviews, listPrototypes, pendingFiles, overviewPath, prototypeHtmlPath, readAgentsDoc, readPrototype, readSpecFile, remoteWarning, removeCleanup } from "./sessions.mjs";
import { SHOTS_DIR_NAME, SHOT_NAME, isDraftName, shotType, isOpen } from "./patches.mjs";
import { appendChat, currentConversation, pendingChatCount, typedCount } from "./inbox.mjs";
import { specKey } from "./workspace.mjs";
import { readLoopSetup, saveLoopSetup } from "./loop-setup.mjs";
import { readReviewLoopSetup, saveReviewLoopSetup } from "./review-loop-setup.mjs";
import { takeSpecCarry } from "./spec-carry.mjs";
import { resolveStrengths } from "./strengths.mjs";
import { MARKERS, phaseChecklist } from "./spec-files.mjs";
import {
  allSubagentSettings,
  PR_HOST_KINDS,
  readSubagentSetting,
  sameSetting,
  saveAllSubagentEntries,
  saveSubagentStoreEntry,
  savePrHost,
  subagentStoreEntry,
  writeSubagentSetting,
} from "./settings.mjs";
import { DOC_TYPES, MAX_ATTACHMENTS, MAX_DOC_BYTES, docExt, isDeletableSpecDir, workflowLabel, workflowTitle } from "./public/answers.js";
import { CHAT_LIMIT, CHAT_MAX_CHARS } from "./public/chat.js";
import { cleanSetting, offered } from "./public/subagents.js";
import { ACCENTS, DEFAULT_ACCENT, DEFAULT_CARD_WIDTH, DEFAULT_TEXT_SIZE, accentId, cardWidth, textSize } from "./public/palette.js";
import { SERVABLE, TYPES, asset } from "./static.mjs";
import { handoffsDir, isHandoffId } from "./handoffs.mjs";
import { followCounts, learningScan, learningState, writePause, writeTidyQuiet } from "./learning.mjs";
import { linkToOpen, openFile, openLink } from "./open-link.mjs";
import { readFileDiff } from "./git-diff.mjs";
import { countBoards } from "./git-repo.mjs";
import { buildTheme } from "./themes/build.mjs";
import { checkTheme } from "./themes/check.mjs";
import { THEME_MAX_BYTES, highlightDefault, isFixedHighlight } from "./themes/names.mjs";
import { DEFAULT_THEME_ID, ThemeError, activeTheme, copyTheme, deletableThemePath, deleteTheme, isThemeId, listThemes, randomThemeRoll, readThemeById, themeBoot, themeBootOf, themeCard, themeCss } from "./themes/store.mjs";
import {
  NotepadError,
  addImage,
  addThumb,
  createTab,
  defaultTabId,
  deleteTab,
  imagePath,
  markTabSent,
  markTabSentToBoard,
  readNotepad,
  removeImage,
  renameTab,
  reorderTabs,
  saveNote,
  setLastTab,
} from "./notepads.mjs";
import { boardRoutes, cleanBoardContext } from "./board-routes.mjs";
import { sendNote } from "./board-send.mjs";
import { BoardProblems, BoardRefusal } from "./board-store.mjs";
import { noteWords } from "./public/notepad.js";
import { consolePages, pageRoute } from "./page-frame.mjs";

/* ---------------------------------------------------------------- routes */

// Every URL, in the order it is tried. `path` matches exactly and `match`
// any other way; `method` narrows either; `open` routes answer before the
// token gate; `origin` routes refuse a foreign Origin before anything else.
const WORKSPACE_EDITS = { "/workspace/add": "addFolder", "/workspace/edit": "editFolder", "/workspace/remove": "removeFolder" };

const ROUTES = [
  { path: "/health", open: true, run: health },
  { match: (p) => p.startsWith("/s/"), open: true, run: signIn },
  // Open on purpose: the caller is another Plan2Code process handing the
  // setup tab over, not a cookied browser. It has its own token (state.setup).
  { path: "/handover", method: "POST", open: true, run: handover },
  // Open too: a page running on a board has no cookie, only the key in its address.
  { match: (p, req) => p.startsWith("/page/") || req.url.startsWith("/page/"), open: true, run: pageRoute({ send, sendStream, readRaw }) },
  { path: "/", method: "GET", run: page },
  { match: (p, req) => req.method === "GET" && SERVABLE.has(p.slice(1)), run: publicFile },
  { path: "/overview", method: "GET", run: overview },
  { path: "/agents-doc", method: "GET", run: agentsDoc },
  { path: "/prototypes", method: "GET", run: prototypesList },
  { path: "/overviews", method: "GET", run: overviewsList },
  { path: "/prototype", method: "GET", run: prototypeDoc },
  { path: "/handoff", method: "GET", run: handoffDoc },
  { path: "/version", method: "GET", run: version },
  { path: "/theme.css", method: "GET", run: themeCssGet },
  { path: "/draft-previews", method: "GET", run: draftPreviews },
  { path: "/state", method: "GET", run: stateGet },
  { path: "/events", method: "GET", run: events },
  { path: "/draft", method: "POST", origin: true, run: draft },
  { path: "/looks", method: "GET", run: looksGet },
  { path: "/looks", method: "POST", origin: true, run: looksPost },
  { path: "/themes", method: "GET", run: themesGet },
  { path: "/themes/copy", method: "POST", origin: true, run: themesCopy },
  { path: "/themes/delete", method: "POST", origin: true, run: themesDelete },
  { path: "/subagents", method: "GET", run: subagentsGet },
  { path: "/subagents", method: "POST", origin: true, run: subagentsPost },
  { path: "/learning/pause", method: "POST", origin: true, run: learningPause },
  { path: "/learning/tidy-quiet", method: "POST", origin: true, run: learningTidyQuiet },
  { path: "/learning/state", method: "GET", run: learningStateGet },
  { path: "/learning/lessons", method: "GET", run: learningLessons },
  { path: "/pr-host", method: "POST", origin: true, run: prHost },
  { path: "/git-diff", method: "GET", run: gitDiff },
  { path: "/models", method: "GET", run: modelsGet },
  { path: "/models", method: "POST", origin: true, run: modelsPost },
  { path: "/agents", method: "GET", run: agentsGet },
  { path: "/agents", method: "POST", origin: true, run: agentsPost },
  { path: "/agents/test", method: "POST", origin: true, run: agentsTest },
  { path: "/agents/use-path", method: "POST", origin: true, run: agentsUsePath },
  { path: "/cleanup", method: "POST", origin: true, run: cleanup },
  { path: "/upload", method: "POST", origin: true, run: upload },
  { path: "/notepad", method: "GET", run: notepadGet },
  { path: "/notepad/text", method: "POST", origin: true, run: notepadText },
  { path: "/notepad/image", method: "POST", origin: true, run: notepadImage },
  { path: "/notepad/thumb", method: "POST", origin: true, run: notepadThumb },
  { path: "/notepad/image/delete", method: "POST", origin: true, run: notepadDelete },
  { path: "/notepad/tab", method: "POST", origin: true, run: notepadTabNew },
  { path: "/notepad/tab/rename", method: "POST", origin: true, run: notepadTabRename },
  { path: "/notepad/tab/delete", method: "POST", origin: true, run: notepadTabDelete },
  { path: "/notepad/tab/order", method: "POST", origin: true, run: notepadTabOrder },
  { path: "/notepad/tab/last", method: "POST", origin: true, run: notepadTabLast },
  { path: "/notepad/tab/sent", method: "POST", origin: true, run: notepadTabSent },
  { path: "/board/send-tab", method: "POST", origin: true, run: boardSendTab },
  { match: (p, req) => p.startsWith("/notepad/images/") || req.url.startsWith("/notepad/images/"), method: "GET", run: notepadImageGet },
  ...boardRoutes({ json, send, readBody, readJpeg }),
  { match: (p, req) => p.startsWith("/attachments/") || req.url.startsWith("/attachments/"), run: attachment },
  { match: (p, req) => p.startsWith("/shots/") || req.url.startsWith("/shots/"), run: shot },
  { match: (p, req) => p.startsWith("/uploads/") || req.url.startsWith("/uploads/"), run: uploads },
  { path: "/submit", method: "POST", origin: true, run: submit },
  { path: "/open-link", method: "POST", origin: true, run: openLinkRoute },
  { path: "/open-prototype", method: "POST", origin: true, run: openPrototypeRoute },
  { path: "/open-overview", method: "POST", origin: true, run: openOverviewRoute },
  { path: "/open-spec-folder", method: "POST", origin: true, run: openSpecFolderRoute },
  { path: "/chat", method: "POST", origin: true, run: chat },
  { path: "/chat/decision", method: "POST", origin: true, run: chatDecision },
  { path: "/workspace", method: "GET", run: workspaceGet },
  { match: (p) => Object.hasOwn(WORKSPACE_EDITS, p), method: "POST", origin: true, run: workspaceEdit },
  { path: "/workspace/scope", method: "POST", origin: true, run: workspaceScope },
  { path: "/workspace/browse", method: "POST", origin: true, run: workspaceBrowse },
  { path: "/workspace/open", method: "POST", origin: true, run: workspaceOpen },
  { path: "/loop-setup", method: "GET", run: loopSetupGet },
  { path: "/loop-setup", method: "POST", origin: true, run: loopSetupPost },
  { path: "/review-loop-setup", method: "GET", run: reviewLoopSetupGet },
  { path: "/review-loop-setup", method: "POST", origin: true, run: reviewLoopSetupPost },
  { path: "/spec-carry", method: "POST", origin: true, run: specCarry },
  { path: "/cancel", method: "POST", origin: true, run: cancel },
  { path: "/ping", method: "POST", run: ping },
  { path: "/bye", origin: true, run: bye },
];

// events.ndjson is an advisory log: a transient lock or a full disk must not
// take a route (or the detached server) down after the real write landed.
function noteEvent(dir, event) {
  try {
    appendEvent(dir, event);
  } catch {}
}

export function handle(req, res, ctx) {
  const port = ctx.port();
  if (!hostOk(req, ctx)) return send(res, 403, "", "text/plain");

  // Before anything reads the path: strip the macOS app's frame prefix.
  const framed = takeFramePrefix(req, ctx);
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  const pathname = url.pathname;

  let gated = false;
  for (const route of ROUTES) {
    if (!route.open && !gated) {
      if (!framed && !authed(req, ctx)) return send(res, 403, "Open the link the terminal printed.", "text/plain");
      ctx.touch();
      gated = true;
    }
    if (route.path !== undefined ? pathname !== route.path : !route.match(pathname, req)) continue;
    if (route.method && req.method !== route.method) continue;
    if (route.origin && !originOk(req, ctx)) return json(res, 403, { error: "bad origin" });
    try {
      return route.run(req, res, ctx, url);
    } catch (e) {
      if (!res.headersSent) return json(res, 500, { error: "server error" });
      try {
        res.end();
      } catch {}
      return undefined;
    }
  }
  return json(res, 404, { error: "not found" });
}

/* ------------------------------------------------------- the open routes */

// /health is the liveness probe the CLI uses to distinguish "our server"
// from a process that merely inherited the PID. Deliberately unauthenticated
// and deliberately tells you nothing but the session id.
function health(req, res, ctx) {
  ctx.touch();
  ctx.sawAgent();
  return json(res, 200, { ok: true, sid: ctx.sid, browsers: ctx.browsers, rev: ctx.rev, phase: ctx.readState()?.phase || "unknown" });
}

// Token in the PATH, not the query string. Two reasons: a query string would
// put an `&` in the URL, and `cmd /c start <url>` on Windows parses `&` as a
// command separator; and the 302 below gets the secret out of the address bar,
// out of history, and out of any screenshot the user pastes into a ticket.
function signIn(req, res, ctx, url) {
  const given = url.pathname.slice(3).replace(/\/$/, "");
  if (!ctx.token || !timingSafeEq(given, ctx.token)) return send(res, 403, "Not found", "text/plain");
  ctx.touch();
  // macOS WebKit gives the app's cross-site frame no cookie, Lax included, so
  // the frame goes to its prefix instead (takeFramePrefix). A browser tab sends
  // `Sec-Fetch-Dest: document` and keeps the cookie, so the prefix stays out of
  // its address bar; a client that sends no such header gets the prefix.
  const key = frameKey(ctx);
  if (key && req.headers["sec-fetch-dest"] !== "document") {
    res.writeHead(302, baseHeaders({ location: `/f/${key}/` }));
    return res.end();
  }
  res.writeHead(
    302,
    baseHeaders({
      location: "/",
      "set-cookie": `${cookieName(ctx)}=${ctx.token}; HttpOnly; ${cookieSameSite(embedAncestor())}; Path=/`,
    })
  );
  return res.end();
}

// The cookie's SameSite (and Secure) for the frame the page is drawn in.
// Standalone it stays Strict. Inside the app's frame the page is cross-site,
// where Strict would never be sent back:
// - WebView2 (Windows, http(s)://tauri.localhost) sends only a None cookie
//   into a cross-site frame, and None needs Secure, which Chromium accepts
//   over http because it counts loopback as a trustworthy origin.
// - WebKit (Linux and macOS, tauri://localhost) drops a Secure cookie that
//   arrives over plain http, so None; Secure never comes back and every
//   request after the sign-in is a 403: the app shows "its page did not show
//   in this window". Lax, without Secure, is kept and sent there (measured in
//   WebKitGTK 2.52 under both its cookie policies). macOS WebKit drops even
//   Lax in a cross-site frame, so signIn() sends the macOS app's frame to its
//   path prefix instead (takeFramePrefix).
function cookieSameSite(ancestor) {
  if (ancestor === "'none'") return "SameSite=Strict";
  if (ancestor === "tauri://localhost") return "SameSite=Lax";
  return "SameSite=None; Secure";
}

// The setup session's hand-over: a launcher process opened this session's
// /s/ link in its own web view, then POSTs here so the launcher's setup page
// (the caller's own console) can move that tab to the new session. Only a
// setup session answers, and only for the per-session setup token that
// `open` printed for the launcher, never the browser cookie. On success the
// page gets a `move` SSE event carrying the url to hand itself to.
function handover(req, res, ctx) {
  const state = ctx.readState();
  if (!state || state.workflow !== "setup" || !state.setup || !state.setup.token) {
    return json(res, 404, { error: "not-found" });
  }
  if (!timingSafeEq(req.headers["x-plan2code-token"] || "", state.setup.token)) {
    return json(res, 403, { error: "forbidden" });
  }
  ctx.touch();
  // The tab moved once; a second open in the same conversation is not a
  // hand-over, so the caller can open a browser without a failure note.
  if (state.setup.moved) return json(res, 409, { error: "moved" });
  return readBody(req, res, (err, body) => {
    if (err) return json(res, err.tooBig ? 413 : 400, { error: err.tooBig ? "too large" : "bad-url" });
    const target = typeof body?.url === "string" ? body.url : "";
    // Only another console's sign-in link is a legal destination.
    if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+\/s\/[A-Za-z0-9_-]+\/?$/.test(target)) {
      return json(res, 400, { error: "bad-url" });
    }
    try {
      updateState(ctx.dir, (fresh) => {
        if (!fresh) return null;
        fresh.setup = { ...(fresh.setup || {}), moved: { url: target, at: nowIso() } };
        return fresh;
      });
    } catch (e) {
      return json(res, 500, { error: String(e.message) });
    }
    ctx.broadcast("move", { url: target });
    return send(res, 204, "");
  });
}

/* -------------------------------------------------------- the page itself */

// PLAN2CODE_EMBED_ORIGIN is an opt-in widening of frame-ancestors for a shell
// that embeds the page. The whole value must be exactly one allowed origin:
// a loopback http origin with a real port, or one of the three tauri origins,
// which name the embedding app page itself (that page is not on 127.0.0.1).
// Anything else (a list, a wildcard, a bare host, another scheme) is ignored
// and the directive keeps 'none'.
function embedAncestor() {
  const value = process.env.PLAN2CODE_EMBED_ORIGIN;
  if (!value) return "'none'";
  if (value === "http://tauri.localhost" || value === "https://tauri.localhost" || value === "tauri://localhost") return value;
  const m = /^http:\/\/(127\.0\.0\.1|localhost):(\d{1,5})$/.exec(value);
  if (!m) return "'none'";
  const port = Number(m[2]);
  return port >= 1 && port <= 65535 ? value : "'none'";
}

function page(req, res, ctx) {
  let html;
  try {
    html = renderIndex(ctx);
  } catch {
    return send(res, 500, "index.html missing", "text/plain");
  }
  // No 'unsafe-inline'. That is why the client is separate .js/.css files
  // rather than one inlined page: it makes an injected inline <script> or
  // onerror= attribute inert even if the renderer has a bug.
  //
  // frame-src is the one address a board's HTML page runs at (page-frame.mjs).
  // It is also what stops such a page from sending its own frame elsewhere.
  const csp =
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
    "font-src 'self'; connect-src 'self'; media-src 'self'; " +
    `frame-src http://${req.headers.host}/page/; ` +
    "base-uri 'none'; form-action 'none'; frame-ancestors " + embedAncestor();
  return send(res, 200, html, TYPES[".html"], { "content-security-policy": csp });
}

function publicFile(req, res, ctx, url) {
  const rel = url.pathname.slice(1);
  const abs = path.join(PUBLIC_DIR, rel);
  if (!abs.startsWith(PUBLIC_DIR)) return send(res, 403, "", "text/plain");
  let a;
  try {
    a = asset(rel);
  } catch {
    return send(res, 404, "", "text/plain");
  }
  const headers = { "cache-control": "no-cache", etag: a.etag };
  if (req.headers["if-none-match"] === a.etag) {
    res.writeHead(304, baseHeaders(headers));
    return res.end();
  }
  return send(res, 200, a.body, a.type, headers);
}

// The saved theme as a stylesheet (themes/store.mjs): empty for Default, so
// Default is today's look by construction. Revalidated by ETag like the page's
// own files; renderIndex() links it as /theme.css?v=<etag>. While the Themes
// skill has a draft up (state.theme.draft), the draft is served instead.
function themeCssGet(req, res, ctx, url) {
  const looks = savedLooks();
  // ?draft= names one sheet for the draft picture tiles, whatever the session
  // has on show: a draft in the session folder, else the saved theme.
  const named = url.searchParams.get("draft");
  const { css, etag } = named === null ? servedThemeCss(ctx, looks) : (ctx && namedDraft(ctx, looks, named)) || themeCss(looks);
  const headers = { "cache-control": "no-cache", etag };
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, baseHeaders(headers));
    return res.end();
  }
  return send(res, 200, css, TYPES[".css"], headers);
}

// looks.json, re-read only when it changes: it is read into every page load.
let looksSeen = { stamp: null, looks: null };
function savedLooks() {
  const stamp = fileStamp(LOOKS_FILE);
  if (stamp !== looksSeen.stamp) {
    const saved = stamp ? readJson(LOOKS_FILE, null) : null;
    looksSeen = { stamp, looks: saved && saved.looks && typeof saved.looks === "object" ? saved.looks : null };
  }
  return looksSeen.looks;
}

const escHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

let indexTemplate = null;

// Roll and save, or null. Only a session's first page may roll: every
// session this server has drawn is marked, whatever the switch said then, so
// ticking the box mid-session waits for the next session, and another session
// rolling meanwhile (looks.json remembers only the latest) re-rolls nothing.
// A roll that cannot be saved is dropped, so a reload never lands on a theme
// looks.json does not hold.
const drawnSessions = new Set();
function rollRandomTheme(looks, ctx) {
  const sid = ctx && ctx.sid;
  if (!sid || drawnSessions.has(sid)) return null;
  drawnSessions.add(sid);
  const roll = randomThemeRoll(looks, sid);
  if (!roll) return null;
  try {
    ensureDir(path.dirname(LOOKS_FILE));
    writeJsonAtomic(LOOKS_FILE, { at: nowIso(), looks: roll.looks });
  } catch {
    return null;
  }
  return roll;
}

// The Themes skill's draft on preview (`console.mjs theme --draft`): served in
// place of the saved theme while state.theme.draft names a readable, unbroken
// file directly in this session's folder, built with the person's highlight.
// A themeId saved through POST /looks (a picker click, Use Default, the key,
// the app's reset) dismisses the draft on show, until a different draft name
// arrives, so every way back works during a preview. A broken or missing
// draft falls back to the saved theme. While a draft is served, the theme
// boot info (its halves, own highlight, sky) is the draft's too.
let dismissedDraft = null;
const draftMemo = new Map();

function draftName(ctx) {
  let state = null;
  try {
    state = ctx.readState();
  } catch {}
  const name = state && state.theme && typeof state.theme === "object" ? state.theme.draft : null;
  return isDraftName(name) ? name : null;
}

// { css, etag, theme, clashes } for the draft on preview, or null.
function draftCss(ctx, looks) {
  const name = draftName(ctx);
  if (!name || name === dismissedDraft) return null;
  // A different draft name ends the dismissal: an earlier draft shown again
  // later is served again.
  dismissedDraft = null;
  return namedDraft(ctx, looks, name);
}

// The same for any draft file in this session's folder, or null when the name
// is not a draft's, or the file is missing or broken.
function namedDraft(ctx, looks, name) {
  if (!isDraftName(name)) return null;
  const file = path.join(ctx.dir, name);
  let st;
  try {
    st = fs.lstatSync(file);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size > THEME_MAX_BYTES) return null;
  const accent = accentId(looks && looks.accent);
  const key = `${file}:${st.size}:${st.mtimeMs}:${accent}`;
  const hit = draftMemo.get(key);
  if (hit !== undefined) return hit;
  let value = null;
  try {
    const buf = fs.readFileSync(file);
    const result = checkTheme(buf.toString("utf8"), { bytes: buf.length });
    if (!result.broken && result.theme) {
      const css = buildTheme(result.theme, { accentQuads: ACCENTS[accent] ?? ACCENTS[DEFAULT_ACCENT] }).css;
      const etag = `"${crypto.createHash("sha1").update(`draft:${name}:${css}`).digest("base64url").slice(0, 20)}"`;
      value = { css, etag, theme: result.theme, clashes: result.clashes || null };
    }
  } catch {}
  if (draftMemo.size >= 16) draftMemo.clear();
  draftMemo.set(key, value);
  return value;
}

// What /theme.css serves for this session and these looks: the draft on
// preview, else the saved theme.
function servedThemeCss(ctx, looks) {
  return (ctx && draftCss(ctx, looks)) || themeCss(looks);
}

// /theme.css addressed by the ETag of what it serves for these looks.
function themeHrefFor(looks, ctx) {
  try {
    return `theme.css?v=${servedThemeCss(ctx, looks).etag.replace(/"/g, "")}`;
  } catch {
    return "theme.css";
  }
}

// The theme in use and its stylesheet's address, for the answers to GET and
// POST /looks: the page swaps its link and follows the theme from these.
function themeAnswer(looks, ctx) {
  return { theme: themeInfo(looks, ctx), themeCss: themeHrefFor(looks, ctx) };
}

// The theme boot info for these looks: the saved theme's, or, while a draft
// is on preview, the draft's under the saved theme's id and name (the picker
// marks the saved card "in use", and Use Default reads that id).
function themeInfo(looks, ctx) {
  let theme = null;
  try {
    theme = themeBoot(looks);
    const draft = ctx && draftCss(ctx, looks);
    if (draft && theme) {
      const boot = themeBootOf({ id: theme.id, name: theme.name, theme: draft.theme, clashes: draft.clashes }, looks);
      if (boot) theme = boot;
    }
  } catch {}
  return theme;
}

/**
 * The page, with everything the first paint needs already in it.
 *
 * The page used to arrive as a blank template that said "Pathfinder" and
 * "Connecting…" whatever the session was, then fetch /state, then /looks, and
 * only then draw anything real. Now the server writes the session's name,
 * badge and theme into the markup and the whole first state into an inline
 * JSON block, so the script draws the real screen the moment it runs, with no
 * round trip in between. The block is data, not script: `application/json`
 * is never executed, so the CSP's ban on inline script stands untouched.
 * Every `<` in it is escaped, which is what keeps a `</script>` inside some
 * agent-written text from closing the block early.
 */
function renderIndex(ctx) {
  if (indexTemplate === null) indexTemplate = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
  const state = ctx.readState();
  // Random theme each time the console opens: this session's first page rolls
  // and saves a new theme before anything below reads the looks.
  const roll = rollRandomTheme(savedLooks(), ctx);
  const looks = roll ? roll.looks : savedLooks();
  // The theme in use (Default when none is saved or the saved one is broken),
  // or a Themes skill draft on preview.
  const theme = themeInfo(looks, ctx);
  const boot = {
    ...ctx.stateFrame(state),
    draft: readJson(ctx.files.draft, {}),
    looks,
    theme,
  };
  // Only the page that rolled says so: its "picked at random" note and Undo.
  if (roll) boot.randomRoll = { name: roll.name, from: roll.from };
  let htmlAttrs = "";
  // A one-half theme forces its half, whatever Mode says; otherwise Mode's
  // light or dark choice, as before.
  const onlyHalf = theme && theme.halves.length === 1 ? theme.halves[0] : null;
  if (onlyHalf) htmlAttrs += ` data-theme="${onlyHalf}"`;
  else if (looks && (looks.theme === "light" || looks.theme === "dark")) htmlAttrs += ` data-theme="${looks.theme}"`;
  // A theme with its own highlight carries it in its stylesheet: the person's
  // accent stays saved but is not painted.
  if (looks && accentId(looks.accent) !== DEFAULT_ACCENT && !(theme && theme.fixedHighlight)) {
    htmlAttrs += ` data-looks-accent="${accentId(looks.accent)}"`;
  }
  // The same first-paint reasoning as the accent: a Wide user never sees the
  // column jump from the default width. The value is one of the fixed preset
  // keys, so there is nothing to escape.
  if (looks && cardWidth(looks.width) !== DEFAULT_CARD_WIDTH) {
    htmlAttrs += ` data-width="${cardWidth(looks.width)}"`;
  }
  // Likewise the text size: a fixed list of whole numbers, nothing to escape.
  if (looks && textSize(looks.textSize) !== DEFAULT_TEXT_SIZE) {
    htmlAttrs += ` data-text-size="${textSize(looks.textSize)}"`;
  }
  // Moving art off: the first paint already holds the theme's art still.
  if (looks && looks.movingArt === false) htmlAttrs += ' class="art-still"';
  // The saved theme, named only when it is not Default, so today's first
  // paint keeps its exact attributes.
  if (looks && isThemeId(looks.themeId) && looks.themeId !== DEFAULT_THEME_ID) {
    htmlAttrs += ` data-theme-id="${escHtml(looks.themeId)}"`;
  }
  // The theme's stylesheet, addressed by its ETag: the first paint already has
  // the right theme, and a changed theme is never served from a stale cache.
  const themeHref = themeHrefFor(looks, ctx);
  const title = (state && state.title) || "Session";
  const workflow = state && state.workflow;
  const json = JSON.stringify(boot).replace(/</g, "\\u003c");
  // Function replacements throughout: a string replacement reads `$&` and
  // `$'` in the inserted text as patterns, and titles and state are free text.
  return indexTemplate
    .replace('<html lang="en">', () => `<html lang="en"${htmlAttrs}>`)
    .replace('<link rel="stylesheet" id="theme-css" href="theme.css" />', () => `<link rel="stylesheet" id="theme-css" href="${themeHref}" />`)
    .replace(
      "<title>Plan2Code Console</title>",
      () => `<title>${escHtml(title)} · #${escHtml(String(ctx.sid).slice(-6))} · Plan2Code</title>`
    )
    .replace('<h1 id="title">Plan2Code Console</h1>', () => `<h1 id="title">${escHtml(title)}</h1>`)
    .replace(
      '<span class="pill is-accent is-caps badge" id="badge">Pathfinder</span>',
      () => `<span class="pill is-accent is-caps badge" id="badge">${escHtml(workflowLabel(workflow))}</span>`
    )
    .replace(
      '<h2 class="launch-title" id="boot-title">Opening the console</h2>',
      () =>
        `<h2 class="launch-title" id="boot-title">${escHtml(
          workflow === "dashboard" ? "Opening the dashboard" : `Starting ${workflowTitle(workflow)}`
        )}</h2>`
    )
    .replace("<!-- p2c:boot -->", () => `<script type="application/json" id="boot">${json}</script>`);
}

/* ------------------------------------------------------ read-only routes */

// One of the spec's files, read-only: overview.md by default, or with
// ?file=draft or ?file=map the live PLAN-DRAFT or the Pathfinder map. A
// dashboard honors ?spec= only for a spec its own scan found; every other
// workflow reads its own specDir. readSpecFile() keeps the read inside the
// project root, and names the file it read in X-Spec-File.
function overview(req, res, ctx, url) {
  const state = ctx.readState() || {};
  const kind = url.searchParams.get("file") || "overview";
  const spec = specInView(state, url.searchParams.get("spec"));
  // Most specs have no overview.md yet, which is normal, not an error: 204
  // keeps the browser console free of a failed request per pick.
  const noOverview = () => noContent(res);
  readSpecFile(state.worktree || state.project, spec, kind)
    .then((found) =>
      found
        ? send(res, 200, found.text, "text/markdown; charset=utf-8", {
            "cache-control": "no-store",
            // Encoded: a header value is bytes, and a file name need not be ASCII.
            "x-spec-file": encodeURIComponent(found.file),
          })
        : noOverview()
    )
    .catch(noOverview);
}

// The spec a spec-file route may read: on a dashboard the one asked for, but
// only when its own scan found it; on every other workflow the session's own.
function specInView(state, asked) {
  if (state.workflow !== "dashboard") return state.specDir || "";
  return (state.scan?.specs || []).some((s) => s && s.dir === asked) ? asked : "";
}

// No file to show: a 204, so the browser console stays free of a failed
// request per spec that has none.
function noContent(res) {
  res.writeHead(204, baseHeaders({ "cache-control": "no-store" }));
  res.end();
}

// The Prototypes tab's list: the .md and .html files in the spec's
// prototypes/ folder (listPrototypes() keeps it inside the project), as
// { files: [{ name, kind }] }, or a 204 when there are none.
function prototypesList(req, res, ctx, url) {
  const state = ctx.readState() || {};
  listPrototypes(state.worktree || state.project, specInView(state, url.searchParams.get("spec")))
    .then((files) => (files.length ? json(res, 200, { files }, { "cache-control": "no-store" }) : noContent(res)))
    .catch(() => noContent(res));
}

// One .md from the spec's prototypes/ folder, read-only; anything else is a 204.
function prototypeDoc(req, res, ctx, url) {
  const state = ctx.readState() || {};
  readPrototype(state.worktree || state.project, specInView(state, url.searchParams.get("spec")), url.searchParams.get("name"))
    .then((found) => (found ? send(res, 200, found.text, "text/markdown; charset=utf-8", { "cache-control": "no-store" }) : noContent(res)))
    .catch(() => noContent(res));
}

// A saved prototype page, opened in the person's default browser (the app's
// webview opens no windows, and a file:// link from an http page is blocked).
// The page names only the spec and a bare file name; prototypeHtmlPath()
// turns that into a path inside the spec's prototypes/ folder or refuses it,
// so nothing else on disk can be opened this way.
function openPrototypeRoute(req, res, ctx) {
  return readBody(req, res, (err, body) => {
    if (err) return json(res, err.tooBig ? 413 : 400, { error: err.tooBig ? "too large" : "body must be JSON" });
    const state = ctx.readState() || {};
    prototypeHtmlPath(state.worktree || state.project, specInView(state, body && body.spec), body && body.name)
      .then(async (file) => {
        if (!file) return json(res, 404, { error: "no such prototype page" });
        const opened = await openFile(file);
        // Nothing opened (no browser here, an opener that failed): a 200 with
        // the reason and the full path, so the page can say why and offer it.
        if (!opened.ok) return json(res, 200, { ok: false, reason: opened.reason, path: file });
        return json(res, 200, { ok: true });
      })
      .catch(() => json(res, 500, { error: "no browser could be started" }));
  });
}

// The Visual overview pictures: the spec's overviews/ files, then this
// project's files on this machine (listOverviews() keeps each inside its
// folder), as { files: [{ name, where, picture, saved }] }, or a 204 when there
// are none. A missing or foreign spec lists the machine files only.
function overviewsList(req, res, ctx, url) {
  const state = ctx.readState() || {};
  listOverviews(state.worktree || state.project, specInView(state, url.searchParams.get("spec")))
    .then((files) => (files.length ? json(res, 200, { files }, { "cache-control": "no-store" }) : noContent(res)))
    .catch(() => noContent(res));
}

// Which drawn picture this session already opened, by `<where>/<name>`: a
// reload or a second tab must not open the same drawing again. Kept in the
// session folder, the only place the server writes for this.
const OVERVIEWS_OPENED_FILE = "overviews-opened.json";

// The record as it is on disk now, `<where>/<name>` to a drawn time (claimed or
// opened) or to { drawn, reason, path } (a failed try).
function readOverviewsOpened(file) {
  const saved = readJson(file, {});
  return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
}

/**
 * Claims one drawn picture for opening, or answers for a try already made: a
 * claim or a success is { ok: true, already: true }, a failed try replays its
 * answer with `replayed: true`. Null means claimed: the caller opens it. The
 * read and the write run in one synchronous turn, so a second tab's request
 * arriving while the opener starts finds the claim. Exported for tests.
 */
export function claimOverviewOpen(file, key, drawn) {
  const seen = readOverviewsOpened(file);
  const was = seen[key];
  if (was === drawn) return { ok: true, already: true };
  if (was && typeof was === "object" && was.drawn === drawn) return { ok: false, reason: was.reason, path: was.path, replayed: true };
  try {
    writeJsonAtomic(file, { ...seen, [key]: drawn });
  } catch {}
  return null;
}

/**
 * Keeps a failed try with its answer, so a reload still shows the reason. The
 * record is read again at write time, so entries other requests wrote while
 * the opener ran stay, and a newer claim on the same picture is left alone.
 * Exported for tests.
 */
export function recordOverviewFailure(file, key, drawn, { reason, path: where }) {
  const now = readOverviewsOpened(file);
  if (now[key] !== drawn) return;
  try {
    writeJsonAtomic(file, { ...now, [key]: { drawn, reason, path: where } });
  } catch {}
}

// One overview opened in the person's default browser. The page names only
// the spec, where (spec or machine) and a bare name; overviewPath() turns that
// into a real path inside one of the two folders or refuses it. With `drawn`
// (the time the agent's done patch carried), the same drawing opens once.
function openOverviewRoute(req, res, ctx) {
  return readBody(req, res, (err, body) => {
    if (err) return json(res, err.tooBig ? 413 : 400, { error: err.tooBig ? "too large" : "body must be JSON" });
    const state = ctx.readState() || {};
    const b = body && typeof body === "object" ? body : {};
    overviewPath(state.worktree || state.project, specInView(state, b.spec), b.where, b.name)
      .then(async (file) => {
        if (!file) return json(res, 404, { error: "no such overview" });
        const key = `${b.where}/${b.name}`;
        const drawn = typeof b.drawn === "string" && b.drawn ? b.drawn : null;
        const openedFile = path.join(ctx.dir, OVERVIEWS_OPENED_FILE);
        if (drawn) {
          const answer = claimOverviewOpen(openedFile, key, drawn);
          if (answer) return json(res, 200, answer);
        }
        const result = await openFile(file);
        if (!result.ok) {
          if (drawn) recordOverviewFailure(openedFile, key, drawn, { reason: result.reason, path: file });
          return json(res, 200, { ok: false, reason: result.reason, path: file });
        }
        return json(res, 200, { ok: true });
      })
      .catch(() => json(res, 500, { error: "no browser could be started" }));
  });
}

// A spec's own folder (`specs/<name>/`), shown in File Explorer, Finder or the
// file manager, for the Folder value in the dashboard's Delete dialog. The page
// names only the spec dir; specInView() keeps it to one the dashboard's own
// scan found (or the session's own spec elsewhere), so no other path on disk
// can be opened this way. Answers as /workspace/open does: `{ ok: true }`, or
// `{ ok: false, reason, path }` when nothing opened, and 404 `unknown`,
// `missing` (gone from disk) or `no-opener` (the session looks remote).
function openSpecFolderRoute(req, res, ctx) {
  return readBody(req, res, (err, body) => {
    if (err) return json(res, err.tooBig ? 413 : 400, { error: err.tooBig ? "too large" : "body must be JSON" });
    const state = ctx.readState() || {};
    const asked = body && typeof body === "object" ? body.spec : null;
    if (!isDeletableSpecDir(asked) || specInView(state, asked) !== asked) return json(res, 404, { reason: "unknown" });
    if (remoteWarning().remote) return json(res, 404, { reason: "no-opener" });
    const folder = path.join(state.worktree || state.project, asked);
    let isDir = false;
    try {
      isDir = fs.statSync(folder).isDirectory();
    } catch {}
    if (!isDir) return json(res, 404, { reason: "missing" });
    // openFile() words its NO_BROWSER refusal for a browser; this opens a folder.
    if (process.env.NO_BROWSER || process.env.PLAN2CODE_NO_BROWSER) {
      return json(res, 200, { ok: false, reason: "Opening apps from the console is turned off here (NO_BROWSER is set).", path: folder });
    }
    openFile(folder)
      .then((opened) => json(res, 200, opened.ok ? { ok: true } : { ok: false, reason: opened.reason, path: folder }))
      .catch(() => json(res, 200, { ok: false, reason: "The file manager could not be started.", path: folder }));
  });
}

// The project's AGENTS.md (or one file under .agents-docs/), read-only, for the
// dashboard's AGENTS.md tab. Only a dashboard serves it, and only the two
// shapes readAgentsDoc() allows; anything else, or a missing file, is a 204
// (no tab) so the browser console stays free of a failed request.
function agentsDoc(req, res, ctx, url) {
  const state = ctx.readState() || {};
  const none = () => noContent(res);
  if (state.workflow !== "dashboard") return none();
  readAgentsDoc(state.worktree || state.project, url.searchParams.get("file") || "AGENTS.md")
    .then((found) =>
      found
        ? send(res, 200, found.text, "text/markdown; charset=utf-8", {
            "cache-control": "no-store",
            "x-spec-file": encodeURIComponent(found.file),
          })
        : none()
    )
    .catch(none);
}

// A handoff's document, read-only, for the dashboard's "Read it all". Only a
// dashboard serves it, and only an id its own scan listed: a used or unknown
// id, or anything that is not a bare handoff id, is a 404.
function handoffDoc(req, res, ctx, url) {
  const state = ctx.readState() || {};
  const id = url.searchParams.get("id");
  const listed = state.workflow === "dashboard" && isHandoffId(id) && (state.scan?.handoffs || []).some((h) => h && h.id === id);
  if (!listed) return send(res, 404, "", "text/plain");
  fs.readFile(path.join(handoffsDir(), id + ".md"), "utf8", (err, text) => {
    if (err) return send(res, 404, "", "text/plain");
    send(res, 200, text, "text/markdown; charset=utf-8", { "cache-control": "no-store" });
  });
}

function version(req, res, ctx) {
  const installed = ctx.installedVersion();
  if (installed) return json(res, 200, { version: installed, latest: ctx.updateLatest() });
  return json(res, 404, { error: "no version" });
}

function stateGet(req, res, ctx) {
  const state = ctx.readState();
  if (!state) return json(res, 404, { error: "no state" });
  return json(res, 200, { ...ctx.stateFrame(state), draft: readJson(ctx.files.draft, {}) });
}

function events(req, res, ctx, url) {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  // Without flushHeaders the browser sits on buffered headers and
  // EventSource never fires onopen.
  res.flushHeaders();
  res.setTimeout(0);
  ctx.clients.add(res);
  ctx.browsers = ctx.clients.size;
  consolePages(ctx.browsers);
  res.write(`retry: 2000\n\n`);
  const state = ctx.readState();
  // pendingResult belongs in the FIRST frame as much as in every later one.
  // The page decides from it whether a send is still in flight; leaving it
  // out of the opening frame made a reconnecting tab briefly believe its last
  // answers had already been dealt with.
  //
  // Unless the page already holds exactly this: it says what it drew from
  // (`have`, from the state inlined into the page it was served), and a
  // frame that matches it would only make it redraw the same screen. The
  // server's start time is in the key, so a restarted server whose counter
  // happens to land on the same number is never mistaken for this one.
  if (state && url.searchParams.get("have") !== ctx.haveKey()) {
    res.write(`event: state\ndata: ${JSON.stringify(ctx.stateFrame(state))}\n\n`);
  }
  req.on("close", () => {
    ctx.clients.delete(res);
    ctx.browsers = ctx.clients.size;
    consolePages(ctx.browsers);
    // The last page gone without its `/bye` (an app that crashed or was force
    // quit, a killed browser) counts as a closed tab, so the server still stops
    // two minutes later rather than at the end of the idle window. closedTab()
    // acts only once no page is left; a reload reconnects at once, and its
    // first request moves the deadline back.
    ctx.closedTab();
  });
}

/* ---------------------------------------------------- settings and drafts */

function draft(req, res, ctx) {
  return readBody(req, res, (err, body) => {
    if (err) return json(res, err.tooBig ? 413 : 400, { error: err.tooBig ? "too large" : "body must be JSON" });
    // Debounced client-side; this is just the durable mirror. Twenty minutes
    // of someone's structured answers must not die with a closed tab.
    try {
      writeJsonAtomic(ctx.files.draft, { at: nowIso(), rev: ctx.rev, ...body });
    } catch (e) {
      return json(res, 500, { error: String(e.message) });
    }
    return json(res, 200, { ok: true });
  });
}

/**
 * Whittle a POSTed settings object down to what a settings file may hold.
 * The page only sends { theme, accent } today, but the file is shared and
 * forward-compatible: any flat string/number/boolean may live in it. Nested
 * objects, arrays and a two-hundred-key dump may not: this is a preference file,
 * not free storage, and it is read back into the page unfiltered.
 */
function cleanLooks(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (k === "__proto__" || k.length > 64) continue;
    // A theme id only when it names a theme (else the page falls back to
    // Default), and the Moving art switch only as true or false.
    if (k === "themeId") {
      if (isThemeId(v)) out[k] = v;
      continue;
    }
    if (k === "movingArt" || k === "randomTheme") {
      if (typeof v === "boolean") out[k] = v;
      continue;
    }
    const t = typeof v;
    if (t === "number" || t === "boolean" || (t === "string" && v.length <= 256)) out[k] = v;
    // The Activities' best scores alone take a key per game and per golf
    // course, so the cap leaves room for them all.
    if (Object.keys(out).length > 120) return null;
  }
  return Object.keys(out).length ? out : null;
}

// The person's colors and theme, kept by the server rather than the browser:
// localStorage is tied to the origin and the origin carries the ephemeral
// port, so a new session on a new port starts on defaults. This file is the
// copy that follows the app instead of the port.
function looksGet(req, res, ctx) {
  const saved = readJson(LOOKS_FILE, null);
  if (!saved || !saved.looks) return json(res, 404, { error: "no looks saved" });
  return json(res, 200, { ...saved, ...themeAnswer(saved.looks, ctx) });
}

function looksPost(req, res, ctx) {
  return readBody(req, res, (err, body) => {
    if (err) return json(res, err.tooBig ? 413 : 400, { error: err.tooBig ? "too large" : "body must be JSON" });
    // `set` carries only the keys one tab changed, merged onto what is on
    // disk, so a tab holding stale settings cannot undo another tab's change.
    const set = body && body.set !== undefined ? cleanLooks(body.set) : null;
    const looks = set ? { ...(readJson(LOOKS_FILE, null)?.looks || {}), ...set } : cleanLooks(body && body.looks);
    if (!looks) return json(res, 400, { error: "looks must be an object of simple settings" });
    // A theme pick brings the theme's default highlight with it; an accent the
    // same write carries wins over it (the picker sends both).
    if (set && Object.hasOwn(set, "themeId") && !Object.hasOwn(set, "accent")) {
      const entry = isThemeId(set.themeId) ? readThemeById(set.themeId) : null;
      const accent = entry && entry.theme ? highlightDefault(entry.theme) : null;
      if (accent) looks.accent = accent;
    }
    try {
      ensureDir(path.dirname(LOOKS_FILE));
      writeJsonAtomic(LOOKS_FILE, { at: nowIso(), looks });
    } catch (e) {
      return json(res, 500, { error: String(e.message) });
    }
    // A theme the person picked ends a Themes skill preview on this page.
    if (set && Object.hasOwn(set, "themeId")) {
      const name = draftName(ctx);
      if (name) dismissedDraft = name;
    }
    return json(res, 200, { ok: true, ...themeAnswer(looks, ctx) });
  });
}

// What the draft picture tiles draw and switch to, for the names a choice
// card's options carry: "current" (the saved theme) and drafts in the session
// folder. Each entry holds the tile's card, the boot info the page follows and
// its stylesheet's address. A name that cannot be drawn is left out.
function draftPreviews(req, res, ctx, url) {
  const looks = savedLooks();
  const saved = themeBoot(looks);
  const entries = {};
  for (const name of (url.searchParams.get("names") || "").split(",").slice(0, 12)) {
    let theme = null;
    let boot = null;
    let title = "";
    let etag = "";
    if (name === "current") {
      const entry = activeTheme(looks);
      theme = entry && entry.theme;
      boot = saved;
      title = entry && entry.name;
      etag = themeCss(looks).etag;
    } else {
      const draft = namedDraft(ctx, looks, name);
      if (!draft) continue;
      theme = draft.theme;
      title = theme.name;
      boot = saved && themeBootOf({ id: saved.id, name: saved.name, theme, clashes: draft.clashes }, looks);
      etag = draft.etag;
    }
    if (!theme || !boot) continue;
    entries[name] = {
      name: title,
      halves: ["light", "dark"].filter((h) => theme[h]),
      card: themeCard(theme, looks && looks.accent),
      theme: boot,
      themeCss: `theme.css?draft=${encodeURIComponent(name)}&v=${etag.replace(/"/g, "")}`,
    };
  }
  return json(res, 200, { entries });
}

// The picker's list (themes/store.mjs): Default first, then the other
// built-ins, then Yours A to Z, each with what its card is drawn from. A broken
// theme carries its reason and no card. A card carries still copies of its
// page art and corner figure as data: addresses, never the theme's file.
function themesGet(req, res) {
  const looks = savedLooks();
  const activeId = activeTheme(looks)?.id || DEFAULT_THEME_ID;
  // A card shows the highlight applying it would give: the saved pick for the
  // theme in use, the theme's own default (else the saved pick) for the rest.
  const cardAccent = (e) => (e.id === activeId ? looks && looks.accent : (e.theme && highlightDefault(e.theme)) || (looks && looks.accent));
  const themes = listThemes().map((e) => ({
    id: e.id,
    group: e.group,
    name: e.name,
    // The theme's own line about itself, for the first-run setup's detail.
    description: e.theme && typeof e.theme.description === "string" ? e.theme.description : "",
    broken: e.broken,
    warnings: e.warnings,
    clashes: e.clashes,
    halves: e.theme ? ["light", "dark"].filter((h) => e.theme[h]) : [],
    fixedHighlight: Boolean(e.theme && isFixedHighlight(e.theme.highlight)),
    defaultAccent: e.theme ? highlightDefault(e.theme) : null,
    card: e.theme ? themeCard(e.theme, cardAccent(e)) : null,
  }));
  return json(res, 200, { active: activeId, themes });
}

// Make a copy and Delete: the body's `id` is the only thing read from it, and
// it must be a theme id. Neither writes into the session folder or the project.
function themesWrite(req, res, act) {
  return readBody(req, res, (err, body) => {
    if (err) return json(res, err.tooBig ? 413 : 400, { error: err.tooBig ? "too large" : "body must be JSON" });
    const id = body && typeof body === "object" ? body.id : undefined;
    if (!isThemeId(id)) return json(res, 400, { error: "bad-id" });
    try {
      return json(res, 200, { ok: true, ...act(id) });
    } catch (e) {
      if (e instanceof ThemeError) return json(res, e.status, { error: e.code });
      return json(res, 500, { error: String(e.message) });
    }
  });
}

function themesCopy(req, res) {
  return themesWrite(req, res, (id) => ({ id: copyTheme(id) }));
}

// Deleting the theme in use switches looks.json to Default first, through the
// same merge looksPost uses, then moves the file into .previous/. A delete the
// store would refuse (a built-in, a missing file) is refused before the switch,
// so it never changes the saved look.
function themesDelete(req, res) {
  return themesWrite(req, res, (id) => {
    deletableThemePath(id);
    const saved = readJson(LOOKS_FILE, null)?.looks || {};
    let looks = saved;
    if (saved.themeId === id) {
      const fallback = readThemeById(DEFAULT_THEME_ID);
      const accent = fallback && fallback.theme ? highlightDefault(fallback.theme) : null;
      looks = { ...saved, themeId: DEFAULT_THEME_ID, ...(accent ? { accent } : {}) };
      ensureDir(path.dirname(LOOKS_FILE));
      writeJsonAtomic(LOOKS_FILE, { at: nowIso(), looks });
    }
    deleteTheme(id);
    return { active: activeTheme(looks)?.id || DEFAULT_THEME_ID };
  });
}

// Every skill's Subagents setting for this project, for User Preferences'
// Subagents tab. No project folder: no rows, and the page says so.
function subagentsGet(req, res, ctx) {
  const worktree = ctx.worktree();
  return json(res, 200, { ok: true, project: worktree ? path.basename(worktree) : null, rows: worktree ? allSubagentSettings(worktree) : [] });
}

// A change to the Subagents settings, saved per project folder: one skill's
// (`workflow`, the session's own when left out), or the switch, the count and
// the strength of every skill at once (`all`). Only the session's own skill is
// also applied to this session with a bumped revision, which is what
// console.mjs hands the agent at its next pickup. Never blocked by, and never
// blocking, a card send.
function subagentsPost(req, res, ctx) {
  return readBody(req, res, (err, body) => {
    if (err) return json(res, err.tooBig ? 413 : 400, { error: err.tooBig ? "too large" : "body must be JSON" });
    const asked = body && typeof body === "object" ? body : {};
    const state = ctx.readState();
    const own = state && offered(state.workflow) ? state.workflow : null;
    const everySkill = Object.hasOwn(asked, "all");
    const workflow = everySkill ? own : (asked.workflow ?? own);
    if (!everySkill && !offered(workflow)) return json(res, 400, { error: "not-offered" });
    const clean = cleanSetting(everySkill ? asked.all : asked);
    if (clean.error) return json(res, 400, { error: clean.error });
    const worktree = ctx.worktree();
    if (!worktree && (everySkill || workflow !== own)) return json(res, 400, { error: "no-project" });
    let setting = null;
    try {
      // The store is per project, so another session may have moved it since
      // this one synced: it always takes the person's latest pick.
      if (everySkill) saveAllSubagentEntries(worktree, clean);
      else saveSubagentStoreEntry(worktree, workflow, clean);
      if (own && workflow === own) {
        const instruction = everySkill ? subagentStoreEntry(worktree, own).instruction : clean.instruction;
        setting = applyOwnSubagents(ctx, { ...clean, workflow: own, instruction });
      }
    } catch (e) {
      return json(res, 500, { error: String(e.message) });
    }
    return json(res, 200, { ok: true, ...(setting ? { setting } : {}), rows: allSubagentSettings(worktree) });
  });
}

// This session's own setting. Only a real change bumps what the agent hears.
function applyOwnSubagents(ctx, next) {
  const current = readSubagentSetting(ctx.dir);
  if (current && sameSetting(current, next)) return current;
  writeSubagentSetting(ctx.dir, { ...next, revision: (current ? current.revision : 0) + 1 });
  const setting = readSubagentSetting(ctx.dir);
  noteEvent(ctx.dir, { type: "subagents", on: setting.on, revision: setting.revision });
  ctx.pushState();
  return setting;
}

// Learning's Pause for me (learning.mjs). The one thing the console writes for
// Learning, and it lands on this machine only (pause.json under the learning
// store), never inside the project. It needs no agent: the dashboard's
// scan.learning is patched in place and pushed, so the row repaints at once.
function learningPause(req, res, ctx) {
  return learningWrite(req, res, ctx, {
    valid: (body) => typeof body.paused === "boolean",
    states: ["on", "paused"],
    write: (worktree, body) => writePause(worktree, body.paused),
    event: (body) => ({ type: "learning-pause", paused: body.paused }),
  });
}

// Learning's tidy-up quiet (learning.mjs): a Tidy up that proposed nothing, or
// the banner's Not now, hides the tidy-up nudge until the saved lessons change.
// Machine-local like the pause, and only while Learning is on.
function learningTidyQuiet(req, res, ctx) {
  return learningWrite(req, res, ctx, {
    valid: () => true,
    states: ["on"],
    write: (worktree) => writeTidyQuiet(worktree),
    event: () => ({ type: "learning-tidy-quiet" }),
  });
}

// The shared body of the Learning routes that write on this machine: check the
// body and the state, write, patch the dashboard's scan in place and push it.
function learningWrite(req, res, ctx, { valid, states, write, event }) {
  return readBody(req, res, (err, body) => {
    if (err) return json(res, err.tooBig ? 413 : 400, { error: err.tooBig ? "too large" : "body must be JSON" });
    if (!body || typeof body !== "object" || !valid(body)) return json(res, 400, { error: "bad-request" });
    const worktree = ctx.worktree() || ctx.project;
    let learning;
    let written = null;
    let agentWrote = false;
    try {
      const current = learningState(worktree, undefined, { prune: false });
      if (!states.includes(current.state)) return json(res, 409, { error: "not-on" });
      write(worktree, body);
      learning = learningScan(worktree);
      written = updateState(ctx.dir, (fresh) => {
        if (!fresh || !fresh.scan || typeof fresh.scan !== "object") return null;
        try {
          agentWrote = fs.readFileSync(ctx.files.state, "utf8") !== ctx.stateText();
        } catch {}
        if (learning) fresh.scan.learning = learning;
        else delete fresh.scan.learning;
        return fresh;
      });
    } catch (e) {
      return json(res, 500, { error: String(e.message) });
    }
    // Account for our own write here, as /submit does: the watcher reads a
    // changed state.json as proof the agent is alive, and this write is not
    // that, and the push below must carry the new scan.
    if (written) {
      ctx.adoptStateText(written.text, written.state);
      ctx.rev++;
      if (agentWrote) {
        ctx.sawAgent();
        try {
          ctx.ensureConversation(written.state);
        } catch {}
        try {
          ctx.subagents.sync(written.state);
        } catch {}
      }
    }
    noteEvent(ctx.dir, event(body));
    ctx.pushState();
    return json(res, 200, { ok: true, learning });
  });
}

// The same object as scan.learning, worked out now (the Loop's stop card, a
// page after a pause). `{}` when the settings format is unknown. Read-only.
function learningStateGet(req, res, ctx) {
  const learning = learningScan(ctx.worktree() || ctx.project);
  return json(res, 200, learning || {}, { "cache-control": "no-store" });
}

// The project's lessons for the dashboard's Open the lessons dialog, read-only:
// general.md first, then every other *.md directly inside .plan2code/lessons/
// in name order. No sub-folders, and nothing reached through a link: an entry
// must be a plain file whose real path is still inside the folder.
const LESSON_FILES_MAX = 100;
const LESSON_FILE_MAX_BYTES = 512 * 1024;
function readLessonFiles(worktree) {
  const dir = path.join(worktree, ".plan2code", "lessons");
  let real;
  let names;
  try {
    if (fs.lstatSync(dir).isSymbolicLink()) return [];
    real = fs.realpathSync(dir);
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const md = names.filter((n) => n.toLowerCase().endsWith(".md")).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const ordered = md.includes("general.md") ? ["general.md", ...md.filter((n) => n !== "general.md")] : md;
  const files = [];
  for (const name of ordered) {
    if (files.length >= LESSON_FILES_MAX) break;
    const file = path.join(dir, name);
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.size > LESSON_FILE_MAX_BYTES) continue;
      const where = fs.realpathSync(file);
      if (path.dirname(where) !== real) continue;
      const text = fs.readFileSync(file, "utf8");
      const heading = /^#\s+(.+?)\s*$/m.exec(text);
      files.push({ name, title: heading ? heading[1] : name.replace(/\.md$/i, ""), text });
    } catch {}
  }
  return files;
}

function learningLessons(req, res, ctx) {
  const project = ctx.worktree() || ctx.project;
  // follows: how often each saved lesson was followed, read from this machine's store.
  return json(res, 200, { files: readLessonFiles(project), follows: followCounts(project) }, { "cache-control": "no-store" });
}

// What an unknown git host is, for the git board's pull-request link. Saved
// to pr-hosts.json for every project; nothing is written under the project.
// The page follows it with a __git pr-host action, and the agent's reread
// rebuilds the link.
function prHost(req, res, ctx) {
  return readBody(req, res, (err, body) => {
    if (err) return json(res, err.tooBig ? 413 : 400, { error: err.tooBig ? "too large" : "body must be JSON" });
    const { host: raw, kind } = body && typeof body === "object" ? body : {};
    if (typeof raw !== "string" || !raw || raw.length > 253 || !/^[a-z0-9.-]+$/i.test(raw)) {
      return json(res, 400, { error: "bad-host" });
    }
    // Hosts are looked up lowercased (git-repo.mjs parseRemoteUrl).
    const host = raw.toLowerCase();
    if (!PR_HOST_KINDS.has(kind)) return json(res, 400, { error: "bad-kind" });
    const state = ctx.readState();
    if (!state || state.workflow !== "git") return json(res, 400, { error: "not-git" });
    try {
      savePrHost(host, kind);
    } catch (e) {
      return json(res, 500, { error: String(e.message) });
    }
    noteEvent(ctx.dir, { type: "pr-host", host, kind });
    return json(res, 200, { ok: true });
  });
}

// One file's whole diff for the git board's diff window. Read-only: the file
// must be one git lists as modified or renamed (git-diff.mjs). `ws=1` ignores
// whitespace.
const DIFF_PATH_MAX = 4096;
const DIFF_ERROR_STATUS = { "not-listed": 404, timeout: 504, "git-failed": 500 };
function gitDiff(req, res, ctx, url) {
  const answer = (code, body) => json(res, code, body, { "cache-control": "no-store" });
  const state = ctx.readState();
  if (!state || state.workflow !== "git") {
    return answer(400, { error: "not-git", message: "Only the Git page can read a file's changes." });
  }
  const file = url.searchParams.get("path");
  if (!file || file.length > DIFF_PATH_MAX || file.includes("\0")) {
    return answer(400, { error: "bad-path", message: "That is not a file path the console can read." });
  }
  // The folder the board's own snapshot reads.
  const root = ctx.worktree() || ctx.project;
  // handle()'s try does not see a rejected promise, so this one ends in a catch.
  return readFileDiff(root, file, { ignoreSpace: url.searchParams.get("ws") === "1" })
    .then((result) => {
      if (result.ok) return answer(200, result);
      return answer(DIFF_ERROR_STATUS[result.error] || 500, { error: result.error, message: result.message });
    })
    .catch((e) => {
      if (!res.headersSent) answer(500, { error: "git-failed", message: String(e?.message || e) });
    });
}

// The CLIs the launcher reads a model list for (src/launcher/plan2code.js
// listModels): the shipped agent list's built-ins. Worked out per call so a
// bin/agents.json written after server boot is picked up; the hard-coded
// trio is only the fallback for a missing or bad file.
const MODEL_CLI_FALLBACK = ["claude", "devin", "codex"];
function modelClis() {
  const { builtins } = loadAgentList({ dir: path.dirname(SHIPPED_AGENTS_FILE) });
  const ids = builtins.map((a) => a && a.id).filter((id) => typeof id === "string" && id);
  return ids.length ? ids : MODEL_CLI_FALLBACK;
}
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;
// Devin's XHigh and Max efforts are never offered, curated or added.
const MODEL_EFFORT_BLOCKED = /-(xhigh|max)$/i;

/**
 * The user's added models: { claude: [{id,label}], devin: [...], codex: [...] }. Returns { models } or
 * { error }. Blank rows are dropped; ids are trimmed and made unique per CLI; a label
 * defaults to the id. Nothing else in the body survives.
 */
function cleanModels(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "models must be an object" };
  const models = {};
  for (const cli of modelClis()) {
    const list = input[cli] == null ? [] : input[cli];
    if (!Array.isArray(list) || list.length > 50) return { error: `${cli} must be a list of at most 50 models` };
    const seen = new Set();
    models[cli] = [];
    for (const row of list) {
      const id = String((row && row.id) ?? "").trim();
      if (!id) continue;
      if (!MODEL_ID.test(id)) return { error: `"${id}" is not a valid model id` };
      if (MODEL_EFFORT_BLOCKED.test(id)) return { error: `"${id}": only Low, Medium and High efforts are allowed` };
      if (seen.has(id)) continue;
      seen.add(id);
      const label = String((row && row.label) ?? "").trim().slice(0, 80) || id;
      models[cli].push({ id, label });
    }
  }
  return { models };
}

// The loop's strength words and the efforts a mapping may carry (strengths.mjs).
const STRENGTH_WORDS = ["thrifty", "balanced", "best"];
const STRENGTH_EFFORTS = ["low", "medium", "high"];

// Agent ids a strengths mapping may name: the shipped built-ins plus the ids of
// the person's own added agents.
function strengthAgentIds() {
  const ids = new Set(modelClis());
  try {
    const raw = fs.existsSync(USER_AGENTS_FILE) ? readText(USER_AGENTS_FILE) : undefined;
    for (const a of normalizeAgents(raw).agents) if (a && typeof a.id === "string" && a.id) ids.add(a.id);
  } catch {
    // A broken agents file adds no ids; the built-ins still map.
  }
  return ids;
}

/**
 * The user's strengths mapping: { <agent id>: { thrifty|balanced|best: { model, effort? } } }.
 * Returns { strengths } or { error } naming the field. Only known agent ids, the three
 * words, a model matching MODEL_ID and an effort of low, medium or high survive; an
 * agent left with no row is dropped.
 */
function cleanStrengths(input) {
  if (input == null) return { strengths: {} };
  if (typeof input !== "object" || Array.isArray(input)) return { error: "strengths must be an object" };
  const known = strengthAgentIds();
  const strengths = {};
  for (const [agent, rows] of Object.entries(input)) {
    if (!known.has(agent)) return { error: `strengths.${agent}: not a known agent` };
    if (!rows || typeof rows !== "object" || Array.isArray(rows)) return { error: `strengths.${agent} must be an object` };
    const out = {};
    for (const [word, row] of Object.entries(rows)) {
      if (!STRENGTH_WORDS.includes(word)) return { error: `strengths.${agent}.${word}: not a strength (thrifty, balanced or best)` };
      if (!row || typeof row !== "object" || Array.isArray(row)) return { error: `strengths.${agent}.${word} must be an object` };
      const model = typeof row.model === "string" ? row.model.trim() : "";
      if (!MODEL_ID.test(model)) return { error: `strengths.${agent}.${word}.model: "${model}" is not a valid model id` };
      const entry = { model };
      if (row.effort != null && row.effort !== "") {
        if (!STRENGTH_EFFORTS.includes(row.effort)) return { error: `strengths.${agent}.${word}.effort: must be low, medium or high` };
        entry.effort = row.effort;
      }
      out[word] = entry;
    }
    if (Object.keys(out).length) strengths[agent] = out;
  }
  return { strengths };
}

// Strengths from a models file that was read from disk. Tolerant, unlike a POST body:
// an agent that is no longer known (a deleted custom agent) or whose rows are bad is
// skipped on its own, so it never hides or wipes the other agents' mapping.
function savedStrengths(file) {
  const saved = file && file.strengths;
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
  const out = {};
  for (const [agent, rows] of Object.entries(saved)) {
    if (!rows || typeof rows !== "object" || Array.isArray(rows)) continue;
    // Row by row, like the app: a bad row is dropped, a bad effort is dropped and
    // its row stays, and the agent keeps every other row.
    const kept = {};
    for (const [word, row] of Object.entries(rows)) {
      let one = cleanStrengths({ [agent]: { [word]: row } });
      if (!one.strengths && row && typeof row === "object" && !Array.isArray(row) && row.effort != null) {
        one = cleanStrengths({ [agent]: { [word]: { model: row.model } } });
      }
      if (one.strengths && one.strengths[agent]) Object.assign(kept, one.strengths[agent]);
    }
    if (Object.keys(kept).length) out[agent] = kept;
  }
  return out;
}

function shippedModels() {
  const file = readJson(SHIPPED_MODELS_FILE, null) || {};
  const out = {};
  for (const cli of modelClis()) {
    out[cli] = (Array.isArray(file[cli]) ? file[cli] : []).filter((m) => m && typeof m.id === "string");
  }
  return out;
}

// The launcher's model menu: what ships (read-only here) and what the user added.
function modelsGet(req, res) {
  const saved = readJson(USER_MODELS_FILE, null) || {};
  const { models } = cleanModels(saved);
  const shippedFile = readJson(SHIPPED_MODELS_FILE, null) || {};
  return json(res, 200, {
    shipped: shippedModels(),
    user: models || Object.fromEntries(modelClis().map((cli) => [cli, []])),
    strengths: { shipped: savedStrengths(shippedFile), user: savedStrengths(saved) },
  });
}

function modelsPost(req, res) {
  return readBody(req, res, (err, body) => {
    if (err) return json(res, err.tooBig ? 413 : 400, { error: err.tooBig ? "too large" : "body must be JSON" });
    const { models, error } = cleanModels(body && body.models);
    if (error) return json(res, 400, { error });
    // A body without strengths keeps the mapping already saved, so saving a Models list never wipes it.
    let strengths;
    if (body && body.strengths !== undefined) {
      const cleaned = cleanStrengths(body.strengths);
      if (cleaned.error) return json(res, 400, { error: cleaned.error });
      strengths = cleaned.strengths;
    } else {
      strengths = savedStrengths(readJson(USER_MODELS_FILE, null));
    }
    try {
      ensureDir(path.dirname(USER_MODELS_FILE));
      writeJsonAtomic(USER_MODELS_FILE, Object.keys(strengths).length ? { ...models, strengths } : models);
    } catch (e) {
      return json(res, 500, { error: String(e.message) });
    }
    return json(res, 200, { ok: true, user: models, strengths });
  });
}

// This OS's key in the shipped install instructions / installDirs.
const OS_KEY = process.platform === "win32" ? "win" : process.platform === "darwin" ? "mac" : "linux";

// The person's custom agents (agents.mjs has the rules) plus the shipped
// list: built-ins with only this OS's install lines and their found state,
// and the starter templates as-is. The custom file is read as text, not with
// readJson: a half-written or broken file has to come back as a warning,
// which readJson would turn into the same nothing as a missing file. Each
// entry's {state,path,where,folder} is the "found badge" data, from
// findAgent (a bare name searches PATH + saved PATH + npm + installDirs; a
// path is a file check).
function agentsGet(req, res) {
  const raw = fs.existsSync(USER_AGENTS_FILE) ? readText(USER_AGENTS_FILE) : undefined;
  const { agents, warnings } = normalizeAgents(raw);
  const agentsWithState = agents.map((a) => ({ ...a, ...findAgent({ command: a.command }) }));

  const { builtins, templates, warnings: shippedWarnings } = loadAgentList({ dir: path.dirname(SHIPPED_AGENTS_FILE), optional: true });
  warnings.push(...shippedWarnings);
  const builtinsForOs = builtins.map((entry) => ({
    id: entry.id,
    name: entry.name,
    command: entry.command,
    prompt: entry.prompt,
    args: entry.args,
    bypassArgs: entry.bypassArgs,
    modelArgs: entry.modelArgs,
    installUrl: entry.installUrl,
    install: (entry.install && entry.install[OS_KEY]) || [],
    ...findAgent(entry),
  }));
  const TEMPLATE_FIELDS = ["id", "name", "command", "prompt", "args", "bypassArgs", "modelArgs", "note"];
  const templatesAsIs = templates.map((entry) =>
    Object.fromEntries(TEMPLATE_FIELDS.filter((f) => entry[f] !== undefined).map((f) => [f, entry[f]]))
  );
  return json(res, 200, { agents: agentsWithState, warnings, builtins: builtinsForOs, templates: templatesAsIs });
}

// The whole list from User Preferences, checked, then written atomically. The
// first failure names the entry and field so the page can mark them, and
// nothing is written. Top-level keys the file already had are kept. A file
// holding anything GET /agents could not read (another schema, a skipped
// entry) is refused with 409 unless the page says `replace: true`, so a save
// never silently drops what the person wrote there by hand.
function agentsPost(req, res) {
  return readBody(req, res, (err, body) => {
    if (err) return json(res, err.tooBig ? 413 : 400, { error: err.tooBig ? "too large" : "body must be JSON" });
    const { agents, error, index, field } = validateForSave(body && body.agents);
    if (error) return json(res, 400, { error, index, field });
    if (body.replace !== true && fs.existsSync(USER_AGENTS_FILE)) {
      const { warnings } = normalizeAgents(readText(USER_AGENTS_FILE));
      if (warnings.length) {
        return json(res, 409, { error: "agents.json holds entries this page could not read. Saving replaces them.", warnings });
      }
    }
    const saved = readJson(USER_AGENTS_FILE, null);
    const kept = saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
    try {
      ensureDir(path.dirname(USER_AGENTS_FILE));
      writeJsonAtomic(USER_AGENTS_FILE, { ...kept, schema: AGENTS_SCHEMA, agents });
    } catch (e) {
      return json(res, 500, { error: String(e.message) });
    }
    return json(res, 200, { ok: true, agents });
  });
}

// Where a command would run from, for the form's Test button. Only looks: it
// never runs the command.
function agentsTest(req, res) {
  return readBody(req, res, (err, body) => {
    if (err) return json(res, err.tooBig ? 413 : 400, { error: err.tooBig ? "too large" : "body must be JSON" });
    const command = typeof body?.command === "string" ? body.command.trim() : "";
    if (!command || command.length > 1024) return json(res, 400, { error: "command must be 1 to 1024 characters" });
    const found = resolveCommand(command);
    return json(res, 200, found ? { found: true, path: found } : { found: false });
  });
}

// "Use this path instead": findAgent found the command off this process's
// PATH (saved Windows PATH, npm's global folder, an install dir), so the
// found location becomes the agent's command. Only findAgent's result is
// ever saved, never a path the request carried. A built-in is materialized
// as a new custom entry; a custom agent gets its command rewritten.
function agentsUsePath(req, res, ctx) {
  return readBody(req, res, (err, body) => {
    if (err) return json(res, err.tooBig ? 413 : 400, { error: err.tooBig ? "too large" : "body must be JSON" });
    const id = typeof body?.id === "string" ? body.id.trim() : "";
    if (!id) return json(res, 400, { error: "id is required" });

    const { builtins } = loadAgentList({ dir: path.dirname(SHIPPED_AGENTS_FILE) });
    const builtin = builtins.find((a) => a && a.id === id);
    const raw = fs.existsSync(USER_AGENTS_FILE) ? readText(USER_AGENTS_FILE) : undefined;
    const { agents: customAgents, warnings } = normalizeAgents(raw);
    // Same guard as agentsPost: a rewrite would drop the entries it skipped.
    if (warnings.length) {
      return json(res, 409, { error: "agents.json holds entries this page could not read. Saving replaces them.", warnings });
    }
    const custom = builtin ? null : customAgents.find((a) => a.id === id);
    const entry = builtin || custom;
    if (!entry) return json(res, 404, { error: "not-found" });

    const found = findAgent(entry);
    if (found.state === "missing") return json(res, 409, { error: "not-found" });
    // Already on PATH: nothing to write, the badge can just say so.
    if (found.state === "found") return json(res, 200, { ok: true, id, command: found.path || entry.command });

    const list = customAgents.map((a) => ({ ...a }));
    let savedId;
    if (builtin) {
      savedId = makeId(entry.name || id, list.map((a) => a.id));
      list.push({
        id: savedId,
        name: entry.name,
        command: found.path,
        prompt: entry.prompt,
        args: entry.args,
        bypassArgs: entry.bypassArgs,
        modelArgs: entry.modelArgs,
        models: [],
      });
    } else {
      savedId = id;
      list.find((a) => a.id === id).command = found.path;
    }
    const { agents, error, index, field } = validateForSave(list);
    if (error) return json(res, 400, { error, index, field });
    // Same write as agentsPost: top-level keys the file already had are kept.
    const saved = readJson(USER_AGENTS_FILE, null);
    const kept = saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
    try {
      ensureDir(path.dirname(USER_AGENTS_FILE));
      writeJsonAtomic(USER_AGENTS_FILE, { ...kept, schema: AGENTS_SCHEMA, agents });
    } catch (e) {
      return json(res, 500, { error: String(e.message) });
    }
    // A --for-cli setup asked for this built-in: the materialized entry carries
    // its id over, or the page's Start gate would never match it again. Done
    // after the write so a failed save never leaves a dangling forCli.
    const setup = ctx && ctx.readState && ctx.readState()?.setup;
    if (builtin && setup && setup.forCli === id) {
      try {
        updateState(ctx.dir, (fresh) => {
          if (!fresh) return null;
          fresh.setup = { ...(fresh.setup || {}), forCli: savedId };
          return fresh;
        });
      } catch {
        return json(res, 500, { error: "could not update the session" });
      }
    }
    return json(res, 200, { ok: true, id: savedId, command: found.path });
  });
}

// User Preferences -> System -> Cleanup. `{ scan: true }` lists what is not needed in
// ~/.plan2code and the project's old completed specs; `{ delete: [id] }`
// removes those of the ids a fresh scan still finds. Never this session,
// never a path the page sent.
function cleanup(req, res, ctx) {
  return readBody(req, res, (err, body) => {
    if (err) return json(res, err.tooBig ? 413 : 400, { error: err.tooBig ? "too large" : "body must be JSON" });
    if (body && Array.isArray(body.delete)) {
      return removeCleanup(body.delete, { skipSid: ctx.sid, project: ctx.worktree() || ctx.project })
        .then((done) => json(res, 200, { ok: true, ...done }))
        .catch((e) => json(res, 500, { error: String(e.message) }));
    }
    return cleanupFindings({ skipSid: ctx.sid, project: ctx.worktree() || ctx.project })
      .then(({ items, bytes }) => json(res, 200, { ok: true, bytes, items: items.map(({ path: _p, ...item }) => item) }))
      .catch((e) => json(res, 500, { error: String(e.message) }));
  });
}

/* ---------------------------------------------------------------- notepad */

// The person's private notepad for the folder this session runs in, kept by
// notepads.mjs outside the session. Nothing here writes to ctx.dir or the
// event log: the agent reads both, and the agent CLI never imports the store.
// A tab leaves it only through a send the person starts, on the dashboard or
// with Send to board.
const notepadRoot = (ctx) => ctx.worktree() || ctx.project;

function notepadFail(res, e) {
  if (e instanceof NotepadError) return json(res, e.status, { error: e.code });
  return json(res, 500, { error: "bad" });
}

function notepadGet(req, res, ctx, url) {
  try {
    return json(res, 200, readNotepad(notepadRoot(ctx), url.searchParams.get("tab")));
  } catch (e) {
    return notepadFail(res, e);
  }
}

// The tab a text or picture request means: the `tab` query value when there
// is one (the store refuses an unknown or malformed id), else the last tab
// used, else the first. With no tab at all, `create` makes the first one,
// Notes, so a page that never sends `tab` keeps working; the rest refuse.
function notepadTab(ctx, url, create) {
  const given = url.searchParams.get("tab");
  if (given !== null) return given;
  const root = notepadRoot(ctx);
  return defaultTabId(root) ?? (create ? createTab(root, "Notes").id : null);
}

function notepadText(req, res, ctx, url) {
  return readBody(req, res, (err, body) => {
    if (err) return json(res, err.tooBig ? 413 : 400, { error: err.tooBig ? "too-long" : "bad" });
    try {
      return json(res, 200, { ok: true, ...saveNote(notepadRoot(ctx), notepadTab(ctx, url, true), body && body.text) });
    } catch (e) {
      return notepadFail(res, e);
    }
  });
}

// A picture's bytes, raw: JPEG only (the page re-encodes everything first).
function readJpeg(req, res, then) {
  if (!String(req.headers["content-type"] || "").startsWith("image/jpeg")) {
    req.resume();
    return json(res, 415, { error: "not-jpeg" });
  }
  return readRaw(req, res, MAX_BODY, (err, buf) => {
    if (err) return json(res, err.tooBig ? 413 : 400, { error: err.tooBig ? "too-large" : "bad" });
    return then(buf);
  });
}

function notepadImage(req, res, ctx, url) {
  return readJpeg(req, res, (buf) => {
    try {
      return json(res, 200, { ok: true, ...addImage(notepadRoot(ctx), notepadTab(ctx, url, true), buf) });
    } catch (e) {
      return notepadFail(res, e);
    }
  });
}

function notepadThumb(req, res, ctx, url) {
  return readJpeg(req, res, (buf) => {
    try {
      addThumb(notepadRoot(ctx), notepadTab(ctx, url, false), url.searchParams.get("id"), buf);
      return json(res, 200, { ok: true });
    } catch (e) {
      return notepadFail(res, e);
    }
  });
}

function notepadDelete(req, res, ctx, url) {
  return readBody(req, res, (err, body) => {
    if (err) return json(res, err.tooBig ? 413 : 400, { error: "bad" });
    try {
      removeImage(notepadRoot(ctx), notepadTab(ctx, url, false), body && body.id);
      return json(res, 200, { ok: true });
    } catch (e) {
      return notepadFail(res, e);
    }
  });
}

// The tab routes: each reads a small JSON body, calls the store and answers
// `{ ok, ... }`. Like the rest of the notepad they write nothing under
// ctx.dir and add nothing to the event log.
function notepadTabRoute(act) {
  return (req, res, ctx) =>
    readBody(req, res, (err, body) => {
      if (err) return json(res, err.tooBig ? 413 : 400, { error: "bad" });
      try {
        return json(res, 200, { ok: true, ...act(notepadRoot(ctx), body && typeof body === "object" ? body : {}) });
      } catch (e) {
        return notepadFail(res, e);
      }
    });
}

// Declarations, not consts: ROUTES above names them before this line runs.
function notepadTabNew(req, res, ctx) {
  return notepadTabRoute((root, body) => {
    const made = createTab(root, body.name);
    // The new tab opens with its own name as a heading; a failed seed leaves it empty.
    try {
      saveNote(root, made.id, `## ${made.name}\n\n\n`);
    } catch {}
    return made;
  })(req, res, ctx);
}
function notepadTabRename(req, res, ctx) {
  return notepadTabRoute((root, body) => renameTab(root, body.id, body.name))(req, res, ctx);
}
function notepadTabDelete(req, res, ctx) {
  return notepadTabRoute((root, body) => deleteTab(root, body.id))(req, res, ctx);
}
function notepadTabOrder(req, res, ctx) {
  return notepadTabRoute((root, body) => reorderTabs(root, body.order))(req, res, ctx);
}
function notepadTabLast(req, res, ctx) {
  return notepadTabRoute((root, body) => setLastTab(root, body.id))(req, res, ctx);
}
function notepadTabSent(req, res, ctx) {
  return notepadTabRoute((root, body) => markTabSent(root, body.id, { workflow: body.workflow, spec: body.spec }))(req, res, ctx);
}

// Send to board. It lives here, beside the Notebook's routes, because only a
// route may read a tab: no board module learns to. The page is answered with the
// board, or with the board store's own word for why nothing was changed.
function boardSendTab(req, res, ctx) {
  return readBody(req, res, (err, body) => {
    if (err || !body || typeof body !== "object") return json(res, err?.tooBig ? 413 : 400, { ok: false, error: "bad" });
    try {
      const root = notepadRoot(ctx);
      const { tab, board, title, feature } = body;
      if (typeof tab !== "string") return json(res, 404, { ok: false, error: "no-such-tab" });
      if (board === undefined ? typeof title !== "string" : typeof board !== "string" || !/^[a-f0-9]{16}$/.test(board)) {
        return json(res, 400, { ok: false, error: "bad" });
      }
      const note = readNotepad(root, tab);
      const name = note.tabs.find((t) => t.id === tab).name;
      if (!noteWords(name, note.text) && !note.images.length) return json(res, 400, { ok: false, error: "empty" });
      const pictures = note.images.map((image) => {
        const file = imagePath(root, tab, image.id, false);
        if (!file) throw new NotepadError("not-found", 404);
        return fs.readFileSync(file);
      });
      const target = board === undefined ? { title, feature: typeof feature === "string" ? feature : "" } : { board };
      const sent = sendNote(root, target, { name, text: note.text, pictures });
      // The note is on the board by now: a mark that cannot be written takes nothing back.
      try {
        markTabSentToBoard(root, tab, sent);
      } catch {}
      return json(res, 200, { ok: true, ...sent });
    } catch (e) {
      if (e instanceof NotepadError) return notepadFail(res, e);
      if (e instanceof BoardRefusal) return json(res, e.reason === "missing" ? 404 : 409, { ok: false, refused: e.reason });
      if (e instanceof BoardProblems) return json(res, 400, { ok: false, problems: e.problems });
      return json(res, 500, { ok: false, error: "the board could not be read or saved" });
    }
  });
}

// Matched on the raw request line too, as /uploads/ is: URL parsing folds
// `..` away, and nothing that needed folding is a notepad picture.
const NOTEPAD_IMAGE_ROUTE = /^\/notepad\/images\/([0-9a-f]{12})\/([0-9a-f-]{36})(\.thumb)?\.jpg$/;

function notepadImageGet(req, res, ctx, url) {
  const m = NOTEPAD_IMAGE_ROUTE.exec(req.url);
  const file = m && m[0] === url.pathname ? imagePath(notepadRoot(ctx), m[1], m[2], Boolean(m[3])) : null;
  if (!file) return json(res, 404, { error: "not-found" });
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return json(res, 404, { error: "not-found" });
  }
  return send(res, 200, buf, "image/jpeg");
}

/* ------------------------------------------- uploads, shots, attachments */

// Images and documents attached to notes and quick questions. Only ever named
// by the server (a UUID, plus `jpg` or an extension from DOC_TYPES), and only
// ever resolved inside the session's uploads/: the client's file name is a
// label. Images are served back as JPEG. A document is served under a fixed
// type (PDF, or text/plain for everything else, sandboxed and never sniffed),
// so the page can link it without ever letting a browser run it.
const uploadsDir = (ctx) => path.join(ctx.dir, "uploads");
const UPLOAD_EXTS = ["jpg", ...Object.keys(DOC_TYPES)];
const EXT_ALT = UPLOAD_EXTS.join("|");
const UPLOAD_ANY_ROUTE = new RegExp(`^/uploads/([0-9a-f-]{36})\\.(${EXT_ALT})$`);
const UPLOAD_NAME = new RegExp(`^[0-9a-f-]{36}\\.(${EXT_ALT})$`);

// Screenshots the agent saved for a doc's image block (Show me it working),
// only ever directly inside <session>/shots/ under SHOT_NAME's plain shape.
const SHOT_TYPES = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp" };

function shotPath(ctx, name) {
  const shotsDir = path.join(ctx.dir, SHOTS_DIR_NAME);
  if (!SHOT_NAME.test(name)) return null;
  const file = path.resolve(shotsDir, name);
  if (!file.startsWith(path.resolve(shotsDir) + path.sep)) return null;
  try {
    const real = fs.realpathSync.native(file);
    const fold = (p) => (process.platform === "win32" || process.platform === "darwin" ? p.toLowerCase() : p);
    if (fold(path.dirname(real)) !== fold(fs.realpathSync.native(shotsDir))) return null;
    return fs.statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

// A kept attachment's name, as attachmentName() in sessions.mjs writes it:
// <slug>-<first 8 of the upload id>.<the upload's extension>.
const KEPT_ROUTE = new RegExp(`^/attachments/([a-z0-9-]{1,40}-[0-9a-f-]{8}\\.(${EXT_ALT}))$`);

function keptPath(ctx, name) {
  const state = ctx.readState() || {};
  if (typeof state.specDir !== "string" || !state.specDir.trim()) return null;
  const root = path.resolve(state.worktree || process.cwd());
  const dir = path.resolve(root, state.specDir, "attachments");
  const file = path.join(dir, name);
  try {
    const real = fs.realpathSync.native(file);
    const realDir = fs.realpathSync.native(dir);
    const realRoot = fs.realpathSync.native(root);
    const inside = (p, base) => {
      const rel = path.relative(base.toLowerCase(), p.toLowerCase());
      return rel && !rel.startsWith("..") && !path.isAbsolute(rel);
    };
    if (path.dirname(real).toLowerCase() !== realDir.toLowerCase() || !inside(real, realRoot)) return null;
    return fs.statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

function uploadPath(ctx, id, ext = "jpg") {
  if (!UPLOAD_EXTS.includes(ext)) return null;
  const result = path.join(uploadsDir(ctx), id + "." + ext);
  return path.resolve(result).startsWith(path.resolve(uploadsDir(ctx)) + path.sep) ? result : null;
}

// "image" for one of this session's JPEGs, "file" for one of its documents,
// false for anything else.
function isOwnUpload(ctx, p) {
  if (typeof p !== "string") return false;
  const fold = (s) => (process.platform === "win32" ? s.toLowerCase() : s);
  const abs = path.resolve(p);
  const base = fold(path.basename(abs));
  if (fold(path.dirname(abs)) !== fold(path.resolve(uploadsDir(ctx))) || !UPLOAD_NAME.test(base)) return false;
  return base.endsWith(".jpg") ? "image" : "file";
}

// A client-supplied label, safe to put on a reply line: control characters
// become spaces, since a newline in a file name would split the line in two.
function cleanLabel(name, fallback) {
  return (
    (typeof name === "string" ? name : "")
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .trim()
      .slice(0, 200) || fallback
  );
}

// The file name the page sent, decoded but not yet cleaned or cut short.
function rawUploadName(req) {
  try {
    return decodeURIComponent(req.headers["x-p2c-name"] || "");
  } catch {
    return "";
  }
}

function uploadLabel(req, fallback) {
  return cleanLabel(rawUploadName(req), fallback);
}

// Whether a send's `images` and `files` are this session's uploads of the
// right kind, within the combined cap. Absent lists are fine.
function attachmentsOk(ctx, images, files) {
  const listOk = (list, kind) =>
    list === undefined ||
    (Array.isArray(list) &&
      list.every(
        (a) =>
          a &&
          typeof a === "object" &&
          isOwnUpload(ctx, a.path) === kind &&
          fs.existsSync(a.path) &&
          (a.name === undefined || typeof a.name === "string")
      ));
  const count = (Array.isArray(images) ? images.length : 0) + (Array.isArray(files) ? files.length : 0);
  return { images: listOk(images, "image"), files: listOk(files, "file"), count: count <= MAX_ATTACHMENTS };
}

function upload(req, res, ctx) {
  const contentType = String(req.headers["content-type"] || "");
  const store = (buf, ext) => {
    const id = crypto.randomUUID();
    const file = uploadPath(ctx, id, ext);
    try {
      ensureDir(uploadsDir(ctx));
      fs.writeFileSync(file, buf, { flag: "wx" });
    } catch (e) {
      json(res, 500, { error: String(e.message) });
      return null;
    }
    return { id, file };
  };

  if (contentType.startsWith("image/jpeg")) {
    return readRaw(req, res, MAX_BODY, (err, buf) => {
      if (err) return err.tooBig ? json(res, 413, { error: "too large" }) : json(res, 400, { error: String(err.message) });
      if (buf.length < 3 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) {
        return json(res, 415, { error: "JPEG only" });
      }
      const saved = store(buf, "jpg");
      if (!saved) return;
      const { id, file } = saved;
      noteEvent(ctx.dir, { type: "upload", id, kind: "image", bytes: buf.length });
      return json(res, 200, {
        ok: true,
        id,
        kind: "image",
        path: file,
        // Page-relative, for the macOS app's frame prefix (takeFramePrefix).
        url: "uploads/" + id + ".jpg",
        name: uploadLabel(req, "image.jpg"),
        size: buf.length,
      });
    });
  }

  // A document: the extension comes from the allow-list via its name, and
  // the bytes have to agree with it. No `url` comes back: the page builds
  // the link from the path, as it does for the delete route.
  if (contentType.startsWith("application/octet-stream")) {
    // The extension comes from the whole name: the label is cut at 200
    // characters, and a long name would lose it there.
    const name = uploadLabel(req, "");
    const ext = docExt(rawUploadName(req));
    // Refused on its name alone, but drained first, so the page gets the 415.
    if (!ext) return readRaw(req, res, 0, () => json(res, 415, { error: "type" }));
    return readRaw(req, res, MAX_DOC_BYTES, (err, buf) => {
      if (err) return err.tooBig ? json(res, 413, { error: "too large" }) : json(res, 400, { error: String(err.message) });
      if (checkDocument(buf, ext)) return json(res, 415, { error: "type" });
      const saved = store(buf, ext);
      if (!saved) return;
      const { id, file } = saved;
      noteEvent(ctx.dir, { type: "upload", id, kind: "file", bytes: buf.length });
      return json(res, 200, { ok: true, id, kind: "file", path: file, name, size: buf.length });
    });
  }

  return readRaw(req, res, 0, () => json(res, 415, { error: "type" }));
}

// A note attachment the agent kept into the spec (`console.mjs keep`), so a
// doc citing `attachments/<name>` shows the image or opens the file. Read
// only, and only one exact name shape (the one `keep` writes) directly
// inside <worktree>/<specDir>/attachments/: nothing else in the project.
function attachment(req, res, ctx, url) {
  const pathname = url.pathname;
  if (req.method !== "GET") return json(res, 405, { error: "method" });
  const m = KEPT_ROUTE.exec(req.url);
  const file = m && m[0] === pathname ? keptPath(ctx, m[1]) : null;
  if (!file) return json(res, 404, { error: "not found" });
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return json(res, 404, { error: "not found" });
  }
  const ext = m[2].toLowerCase();
  if (ext === "jpg") return send(res, 200, buf, "image/jpeg", { "cache-control": "private, max-age=3600" });
  const pdf = DOC_TYPES[ext].kind === "pdf";
  return send(res, 200, buf, pdf ? "application/pdf" : "text/plain; charset=utf-8", {
    ...(pdf ? {} : { "content-security-policy": "sandbox" }),
    "cache-control": "private, max-age=3600",
  });
}

// A screenshot for a doc's image block. Matched on the raw request line too,
// like uploads: anything URL parsing had to fold (`..`) is not a shot.
function shot(req, res, ctx, url) {
  const pathname = url.pathname;
  if (req.method !== "GET") return json(res, 405, { error: "method" });
  const name = pathname.slice("/shots/".length);
  const file = req.url === pathname ? shotPath(ctx, name) : null;
  if (!file) return json(res, 404, { error: "not found" });
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return json(res, 404, { error: "not found" });
  }
  // The bytes, not the name, pick the type: the file may have changed since it was posted.
  const type = SHOT_TYPES[shotType(buf)];
  if (!type) return json(res, 404, { error: "not found" });
  return send(res, 200, buf, type, { "cache-control": "no-store" });
}

// Matched on the raw request line as well as the parsed path: URL parsing
// folds `..` segments away, and nothing that needed folding is an upload.
// GET and DELETE take images and documents alike.
function uploads(req, res, ctx, url) {
  const pathname = url.pathname;
  if (req.method === "GET") {
    const m = UPLOAD_ANY_ROUTE.exec(req.url);
    const file = m && m[0] === pathname ? uploadPath(ctx, m[1], m[2]) : null;
    if (!file) return json(res, 404, { error: "not found" });
    let buf;
    try {
      buf = fs.readFileSync(file);
    } catch {
      return json(res, 404, { error: "not found" });
    }
    const ext = m[2];
    if (ext === "jpg") return send(res, 200, buf, "image/jpeg", { "cache-control": "private, max-age=86400" });
    const pdf = DOC_TYPES[ext].kind === "pdf";
    // A sandboxed PDF cannot load the browser's viewer, and one needs no
    // sandbox: text is the only thing a browser might otherwise run.
    return send(res, 200, buf, pdf ? "application/pdf" : "text/plain; charset=utf-8", {
      ...(pdf ? {} : { "content-security-policy": "sandbox" }),
      "cache-control": "private, max-age=86400",
    });
  }
  if (req.method === "DELETE") {
    if (!originOk(req, ctx)) return json(res, 403, { error: "bad origin" });
    const m = UPLOAD_ANY_ROUTE.exec(req.url);
    const file = m && m[0] === pathname ? uploadPath(ctx, m[1], m[2]) : null;
    if (!file || !fs.existsSync(file)) return json(res, 404, { error: "not found" });
    try {
      fs.rmSync(file);
    } catch (e) {
      return json(res, 500, { error: String(e.message) });
    }
    noteEvent(ctx.dir, { type: "upload-delete", id: m[1] });
    res.writeHead(204, baseHeaders());
    return res.end();
  }
  return json(res, 404, { error: "not found" });
}

/* ------------------------------------------------------------- the send */

/**
 * Write what the person sent onto the item itself.
 *
 * The page shows a settled question's answer back to them, and the agent is
 * supposed to record one when it settles the question. This is the belt to that
 * braces: a model that forgets the `answer` field leaves someone staring at a
 * card marked "Settled" with nothing in it, and they cannot tell what they said.
 *
 * It never touches `status`. Only the agent decides when a question is settled,
 * and this must not look like an answer the agent has read.
 */
function recordSubmitted(state, actions) {
  if (!Array.isArray(state.items)) return;
  const at = nowIso();
  for (const action of actions) {
    if (!action || typeof action !== "object") continue;
    const item = state.items.find((i) => i && i.id === action.i);
    if (!item) continue;
    if (action.type === "comment") {
      const pick = (list) => (Array.isArray(list) ? list.map(({ path, name }) => ({ path, name })) : []);
      item.sentNote = {
        at,
        text: String(action.text || ""),
        images: pick(action.images),
        files: pick(action.files),
        ...(action.suggest === true ? { suggest: true } : {}),
      };
      // The person's side of the Notes thread. Left to the agent it was never
      // written, so a question asked in a note vanished once it was picked up
      // and the reply under it answered nothing on the page. A request for
      // suggestions is always written, note or not.
      const hasNote = Boolean(item.sentNote.text.trim() || item.sentNote.images.length || item.sentNote.files.length);
      if (hasNote || item.sentNote.suggest) {
        item.thread = [...(Array.isArray(item.thread) ? item.thread : []), { who: "user", ...item.sentNote }];
      }
      // A note on a question still open marks it `noted`: the agent has to deal
      // with the question before it can ask another. A request for suggestions
      // is not a note on the question, and an empty comment leaves nothing in
      // the thread to deal with.
      if (isOpen(item) && hasNote && action.suggest !== true) item.noted = true;
      continue;
    }
    const { i, type, ...rest } = action;
    // JSON.parse makes "__proto__" an own property, and it would then be
    // written back into state.json and re-read forever.
    if (Object.prototype.hasOwnProperty.call(rest, "__proto__")) delete rest["__proto__"];
    // A skip says so on the record, so settling it can record a skip.
    item.submitted = { at, ...rest, ...(type === "skip" ? { skipped: true } : {}) };
  }
}

// A link the page inside the desktop app cannot open itself (open-link.mjs).
// http and https only; when nothing opened, a 200 { ok: false, reason, path }
// (path: the link) so the page can show why and the link to paste.
function openLinkRoute(req, res) {
  return readBody(req, res, (err, body) => {
    if (err) return json(res, err.tooBig ? 413 : 400, { error: err.tooBig ? "too large" : "body must be JSON" });
    const href = linkToOpen(body && body.url);
    if (!href) return json(res, 400, { error: "only http and https links open" });
    openLink(href)
      .then((opened) => (opened.ok ? json(res, 200, { ok: true, url: href }) : json(res, 200, { ok: false, reason: opened.reason, path: href })))
      .catch(() => json(res, 500, { error: "no browser could be started" }));
  });
}

// A session marked ended (a Done press, or a stop after a real finish) takes
// no more presses or chat messages. Read fresh from disk, never from the
// cache: the stop that wrote it may have landed a moment ago.
const ENDED_REPLY = { error: "ended", message: "This session has ended. Start a new conversation to carry on." };
function stateEnded(ctx) {
  try {
    return Boolean(JSON.parse(fs.readFileSync(ctx.files.state, "utf8")).ended);
  } catch {
    return false;
  }
}

function submit(req, res, ctx) {
  return readBody(req, res, (err, body) => {
    if (err) return json(res, err.tooBig ? 413 : 400, { error: err.tooBig ? "too large" : "body must be JSON" });
    if (!body || !Array.isArray(body.actions) || body.actions.length === 0) {
      return json(res, 400, { error: "actions must be a non-empty array" });
    }
    const badAttachments = body.actions.some((a) => {
      if (!a || typeof a !== "object" || a.type !== "comment") return false;
      const ok = attachmentsOk(ctx, a.images, a.files);
      return !(ok.images && ok.files && ok.count);
    });
    if (badAttachments) {
      return json(res, 400, { error: "a comment carries at most 5 attachments, each uploaded to this session" });
    }
    const result = {
      type: "submit",
      at: nowIso(),
      sid: ctx.sid,
      rev: ctx.rev,
      actions: body.actions,
      reply: body.reply || "",
    };
    // The result and the state change together, under the state lock: a
    // `post` or an `open` landing in the middle of a send would otherwise
    // write back a state read before it, and the send's record would go, or
    // this write would carry an older state over the agent's new one.
    let refused = null;
    let written = null;
    let agentWrote = false;
    try {
      written = withStateLock(ctx.dir, () => {
        // One send is one agent turn. Writing over a result the agent has not
        // collected yet destroys everything in it, and the loss is silent: two
        // tabs, or one impatient second press, and an approval disappears.
        // An ended session has no agent to collect a press, ever: refuse it
        // and write nothing, so no answer is saved where nobody will look.
        // Checked first: a press left uncollected there is never "on its way".
        if (stateEnded(ctx)) {
          refused = "ended";
          return null;
        }
        if (ctx.resultFlags().pending) {
          refused = "pending";
          return null;
        }
        try {
          // Atomic: the waiter polls this file and will land mid-write eventually.
          writeJsonAtomic(ctx.files.result, result);
        } catch (e) {
          refused = String(e.message);
          return null;
        }
        try {
          // Read fresh from disk, never from the cache: an agent write the
          // watcher has not reached yet is in the file and must be kept.
          const text = fs.readFileSync(ctx.files.state, "utf8");
          const state = JSON.parse(text);
          agentWrote = text !== ctx.stateText();
          state.phase = "submitted";
          // Done on a finish ends the session: the agent still collects this
          // press, and nothing after it may be saved.
          if (!state.ended && body.actions.some((a) => a && a.i === "__done")) {
            state.ended = { at: result.at, by: "done" };
          }
          recordSubmitted(state, body.actions);
          return { state, text: writeJsonAtomic(ctx.files.state, state) };
        } catch {
          // The answers are safe in result.json; the stamp is only a courtesy.
          return null;
        }
      });
    } catch (e) {
      refused = String(e.message);
    }
    if (refused === "ended") return json(res, 409, ENDED_REPLY);
    if (refused === "pending") {
      return json(res, 409, {
        error: "pending",
        message:
          "Your last answers have not been picked up yet. Nothing is lost, they are still on their way.",
      });
    }
    if (refused) return json(res, 500, { error: refused });
    noteEvent(ctx.dir, { type: "submit", rev: ctx.rev, count: body.actions.length });
    if (written) {
      // Account for our own write here rather than letting the watcher find
      // it: the watcher reads a changed state.json as proof the AGENT is
      // alive, and this write is not that. An agent write it swept up on the
      // way is, and is handled as the watcher would have handled it.
      ctx.adoptStateText(written.text, written.state);
      ctx.rev++;
      if (agentWrote) {
        ctx.sawAgent();
        try {
          ctx.ensureConversation(written.state);
        } catch {}
        try {
          ctx.subagents.sync(written.state);
        } catch {}
      }
    }
    // Name the items that went. A page with OTHER answers staged should drop
    // only what was sent, and a brief request is a submit carrying no answers
    // at all, so a blanket "everything is gone" is wrong for both. A request
    // for suggestions sends no answer, so the pick staged on its card stays.
    ctx.broadcast("submitted", {
      rev: ctx.rev,
      ids: body.actions.filter((a) => a && !(a.type === "comment" && a.suggest === true)).map((a) => a.i).filter(Boolean),
    });
    ctx.pushState();
    return json(res, 200, { ok: true });
  });
}

/* ------------------------------------------------------------- the chat */

// A Quick question, or New conversation ({ reset: true }). Its own channel:
// this route never looks at result.json, so a card send waiting to be
// collected never holds up a question, and a question never holds up a card.
function chat(req, res, ctx) {
  return readBody(req, res, (err, body) => {
    if (err && err.tooBig) return json(res, 413, { error: "too large" });
    if (err || !body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { error: "bad" });
    const state = ctx.readState() || {};
    // No agent will ever read a message on an ended session.
    if (state.ended || stateEnded(ctx)) return json(res, 409, ENDED_REPLY);
    const current = currentConversation(ctx.chatEntries()).conversation;

    if (body.reset === true) {
      if (ctx.chatOffline(state)) return json(res, 409, { error: "offline" });
      if (body.conversation !== current) return json(res, 409, { error: "stale", conversation: current });
      const entry = appendChat(ctx.dir, {
        kind: "reset",
        conversation: current + 1,
        workflow: state.workflow,
        reason: "button",
      });
      noteEvent(ctx.dir, { type: "chat-reset", reason: "button" });
      ctx.rev++;
      ctx.pushState();
      return json(res, 200, { ok: true, seq: entry.seq, conversation: entry.conversation });
    }

    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) return json(res, 400, { error: "bad" });
    if (text.length > CHAT_MAX_CHARS) return json(res, 400, { error: "too-long" });
    const a = body.about;
    const aboutOk =
      a === undefined ||
      (a &&
        typeof a === "object" &&
        ["card", "section", "spec"].includes(a.kind) &&
        typeof a.id === "string" &&
        typeof a.label === "string");
    const board = body.board === undefined ? undefined : cleanBoardContext(body.board);
    if (!aboutOk || board === null) return json(res, 400, { error: "bad" });
    const ok = attachmentsOk(ctx, body.images, body.files);
    if (!ok.images) return json(res, 400, { error: "image" });
    if (!ok.files) return json(res, 400, { error: "file" });
    if (!ok.count) return json(res, 400, { error: body.files ? "file" : "image" });

    if (ctx.chatOffline(state)) return json(res, 409, { error: "offline" });
    if (body.conversation !== current) return json(res, 409, { error: "stale", conversation: current });
    if (typedCount(ctx.chatEntries(), current) >= CHAT_LIMIT) return json(res, 409, { error: "limit" });

    const entry = appendChat(ctx.dir, {
      kind: "message",
      conversation: current,
      text,
      about: a ? { kind: a.kind, id: a.id, label: a.label } : undefined,
      board,
      // Names cleaned as /upload cleans them: a newline would split the line.
      images: body.images
        ? body.images.map((img) => ({ path: img.path, name: cleanLabel(img.name, "image.jpg") }))
        : undefined,
      files: body.files ? body.files.map((f) => ({ path: f.path, name: cleanLabel(f.name, "file") })) : undefined,
    });
    noteEvent(ctx.dir, { type: "chat", seq: entry.seq });
    ctx.rev++;
    ctx.pushState();
    return json(res, 200, { ok: true, seq: entry.seq, conversation: current });
  });
}

// Approve or Decline on an edit the agent proposed in the chat. `re` is the
// proposing reply's id. Decisions never count toward the message limit.
function chatDecision(req, res, ctx) {
  return readBody(req, res, (err, body) => {
    if (err && err.tooBig) return json(res, 413, { error: "too large" });
    if (err || !body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { error: "bad" });
    if (body.decision !== "approve" && body.decision !== "decline") return json(res, 400, { error: "bad" });
    if (body.text !== undefined && typeof body.text !== "string") return json(res, 400, { error: "bad" });
    const text = (body.text || "").trim();
    if (text.length > CHAT_MAX_CHARS) return json(res, 400, { error: "too-long" });

    const state = ctx.readState() || {};
    const entries = ctx.chatEntries();
    const current = currentConversation(entries).conversation;
    if (ctx.chatOffline(state)) return json(res, 409, { error: "offline" });
    if (body.conversation !== current) return json(res, 409, { error: "stale", conversation: current });

    const reply = (state.chat?.replies || []).find((r) => r && r.id === body.re);
    const decided = entries.some((e) => e.kind === "decision" && e.re === body.re);
    if (typeof body.re !== "string" || !reply || !reply.proposal || reply.conversation !== current || decided) {
      return json(res, 400, { error: "bad" });
    }

    const entry = appendChat(ctx.dir, {
      kind: "decision",
      conversation: current,
      re: body.re,
      decision: body.decision,
      text: text || undefined,
    });
    noteEvent(ctx.dir, { type: "chat-decision", decision: body.decision });
    ctx.rev++;
    ctx.pushState();
    return json(res, 200, { ok: true, seq: entry.seq });
  });
}

/* ---------------------------------------------- the Implementation Loop */

// The Implementation Loop's setup for this project (loop-setup.mjs): what was
// saved over the defaults. The quick check is text the console only stores.
const loopProject = (ctx) => (ctx.readState() || {}).project || ctx.project || ctx.worktree() || "";

// `?spec=specs/<name>` adds the setup screen's read-only facts (FR-3): the
// phases not yet marked done, the branch and the count of uncommitted files.
// The server reads the project here and never writes it.
// The phases of `spec` not yet done, as [{ n, name }]; null when its overview.md
// cannot be read (the store then keeps that spec's picks as they are).
function phasesLeftOf(project, spec) {
  try {
    const overview = fs.readFileSync(path.join(project, spec, "overview.md"), "utf8");
    // Done as specs.mjs reads it ([x], [X], [?]), the same rule the app's Start uses.
    return phaseChecklist(overview)
      .filter((p) => !["complete", "assumed"].includes(MARKERS[p.marker]))
      .map((p) => ({ n: p.number, name: p.name }));
  } catch {
    return null;
  }
}

// Agents that take an effort beside the model (the Preferences page's HAS_EFFORT).
const EFFORT_AGENTS = ["claude", "codex"];

/**
 * The loop agent's resolved strengths ({ thrifty?, balanced?, best? }, each { model, effort? })
 * for `?agent=<id>`: a built-in's Models list is what ships plus what the person added; an
 * added agent's is its own. null when the id is neither.
 */
function resolvedStrengthsFor(agentId) {
  if (typeof agentId !== "string" || !agentId) return null;
  const shippedFile = readJson(SHIPPED_MODELS_FILE, null) || {};
  const savedFile = readJson(USER_MODELS_FILE, null) || {};
  let models;
  let hasEffort = false;
  if (modelClis().includes(agentId)) {
    const user = cleanModels(savedFile).models || {};
    models = [...(shippedModels()[agentId] || []), ...(user[agentId] || [])].map((m) => m.id);
    hasEffort = EFFORT_AGENTS.includes(agentId);
  } else {
    const raw = fs.existsSync(USER_AGENTS_FILE) ? readText(USER_AGENTS_FILE) : undefined;
    let found = null;
    try {
      found = normalizeAgents(raw).agents.find((a) => a && a.id === agentId) || null;
    } catch {
      found = null;
    }
    if (!found) return null;
    models = (Array.isArray(found.models) ? found.models : []).map((m) => m.id);
  }
  const owned = (file) => savedStrengths(file)[agentId] || {};
  return resolveStrengths({ shipped: owned(shippedFile), user: owned(savedFile), models, hasEffort });
}

// Uncommitted files, and changed boards apart, as they are now: the dashboard's
// scan is as old as the agent's last look, and a dashboard with no agent never
// gets another. `pending` is null where git cannot say, and then the app's own
// check at Start decides.
function uncommittedNow(ctx) {
  const root = ctx.worktree() || ctx.project;
  if (!insideGitRepo(root)) return { pending: null, boardsPending: 0 };
  return { pending: pendingFiles(root), boardsPending: countBoards(root) };
}

function loopSetupGet(req, res, ctx, url) {
  const answer = readLoopSetup(loopProject(ctx), (s) => phasesLeftOf(loopProject(ctx), s));
  const spec = url && url.searchParams.get("spec");
  if (spec === null || spec === undefined) return json(res, 200, answer);
  if (!/^specs\/[^/\\]+$/.test(spec) || /^specs\/\./.test(spec)) return json(res, 400, { error: "spec must be a folder directly under specs/" });
  const state = ctx.readState() || {};
  const phasesLeft = phasesLeftOf(loopProject(ctx), spec) || [];
  const agent = url.searchParams.get("agent");
  // A read for an agent's strengths follows the screen's own, which counted.
  const { pending, boardsPending } = agent ? { pending: null, boardsPending: 0 } : uncommittedNow(ctx);
  // What to prefill an empty quick check with: the project's own build, then
  // lint, script. Text only; nothing here runs it.
  let suggestedQuickCheck = "";
  try {
    const scripts = JSON.parse(fs.readFileSync(path.join(loopProject(ctx), "package.json"), "utf8")).scripts || {};
    const name = ["build", "lint"].find((n) => typeof scripts[n] === "string");
    if (name) suggestedQuickCheck = "npm run " + name;
  } catch {
    /* no package.json, or not JSON: no suggestion */
  }
  const picks = Array.isArray(answer.strengths[spec]) ? answer.strengths[spec] : [];
  return json(res, 200, { ...answer, phasesLeft, branch: state.branch || "", pending, boardsPending, suggestedQuickCheck, picks, resolved: resolvedStrengthsFor(agent) });
}

function loopSetupPost(req, res, ctx) {
  return readBody(req, res, (err, body) => {
    if (err && err.tooBig) return json(res, 413, { error: "too large" });
    if (err || !body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { ok: false, problems: ["the setup must be a JSON object"] });
    try {
      return json(res, 200, { ok: true, setup: saveLoopSetup(loopProject(ctx), body, (s) => phasesLeftOf(loopProject(ctx), s)) });
    } catch (e) {
      if (Array.isArray(e.problems)) return json(res, 400, { ok: false, problems: e.problems });
      return json(res, 500, { error: String(e.message) });
    }
  });
}

// The Review Loop's setup for this project (review-loop-setup.mjs). `?spec=`
// puts the spec and the spec scope into the answer without saving anything.
// `?facts=1` adds the read-only facts the screen shows (the branch and the count
// of uncommitted files, as the loop's setup reads them); `?agent=<id>` adds that
// agent's resolved strengths. Neither is saved.
function reviewLoopSetupGet(req, res, ctx, url) {
  let answer = readReviewLoopSetup(loopProject(ctx));
  const spec = url && url.searchParams.get("spec");
  if (spec !== null && spec !== undefined) {
    if (!/^specs\/[^/\\]+$/.test(spec) || /^specs\/\./.test(spec)) return json(res, 400, { error: "spec must be a folder directly under specs/" });
    answer = { ...answer, spec, scope: "spec" };
  }
  if (url && url.searchParams.get("facts") === "1") {
    const state = ctx.readState() || {};
    answer = { ...answer, branch: state.branch || "", ...uncommittedNow(ctx) };
  }
  const agent = url && url.searchParams.get("agent");
  if (agent) answer = { ...answer, resolved: resolvedStrengthsFor(agent) };
  return json(res, 200, answer);
}

function reviewLoopSetupPost(req, res, ctx) {
  return readBody(req, res, (err, body) => {
    if (err && err.tooBig) return json(res, 413, { error: "too large" });
    if (err || !body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { ok: false, problems: ["the setup must be a JSON object"] });
    try {
      return json(res, 200, { ok: true, setup: saveReviewLoopSetup(loopProject(ctx), body) });
    } catch (e) {
      if (Array.isArray(e.problems)) return json(res, 400, { ok: false, problems: e.problems });
      return json(res, 500, { error: String(e.message) });
    }
  });
}

// The spec the app's New Session carried over (spec-carry.mjs), taken once by
// the fresh dashboard's page, which keeps it only if its picker lists that spec.
function specCarry(req, res, ctx) {
  return json(res, 200, { spec: takeSpecCarry(loopProject(ctx)) });
}

/* --------------------------------------------------------- the workspace */

// The Workspace: the original folder plus any the person adds as context.
// The page changes it only through these routes; the agent hears of each
// change once, through console.mjs.
function workspaceGet(req, res, ctx, url) {
  try {
    if (url.searchParams.get("check") === "1") ctx.workspace.checkFolders(ctx.workspace.workspaceNow());
  } catch (e) {
    return json(res, 500, { error: String(e.message) });
  }
  return json(res, 200, ctx.workspace.workspaceView());
}

function workspaceEdit(req, res, ctx, url) {
  return readBody(req, res, (err, body) => {
    if (err && err.tooBig) return json(res, 413, { error: "too large" });
    if (err || !body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { error: "bad" });
    let answer;
    try {
      answer = ctx.workspace[WORKSPACE_EDITS[url.pathname]](ctx.workspace.workspaceNow(), body);
    } catch (e) {
      return json(res, 500, { error: String(e.message) });
    }
    return json(res, answer[0], answer[1]);
  });
}

// Which list the workspace is: a spec's, or the project's (`spec` empty).
// The dashboard's picker sends it as the selection moves and before a
// launch, so a skill opens on the list of the spec it was launched for.
function workspaceScope(req, res, ctx) {
  return readBody(req, res, (err, body) => {
    if (err && err.tooBig) return json(res, 413, { error: "too large" });
    if (err || !body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { error: "bad" });
    const spec = typeof body.spec === "string" ? body.spec : "";
    if (spec && !/^specs\/[^/\\]+$/.test(specKey(spec))) return json(res, 400, { reason: "bad-spec" });
    try {
      ctx.workspace.setScope(ctx.workspace.workspaceNow(), spec, "project");
    } catch (e) {
      return json(res, 500, { error: String(e.message) });
    }
    return json(res, 200, ctx.workspace.workspaceView());
  });
}

// Only ever returns a path: the page then adds it through /workspace/add.
function workspaceBrowse(req, res, ctx) {
  return readBody(req, res, () => {
    ctx.workspace.browse().then(([code, body]) => json(res, code, body));
  });
}

// Shows a folder of the list in the file manager, by its id: `{ ok: true }`,
// or `{ ok: false, reason, path }` when nothing opened.
function workspaceOpen(req, res, ctx) {
  return readBody(req, res, (err, body) => {
    if (err && err.tooBig) return json(res, 413, { error: "too large" });
    if (err || !body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { error: "bad" });
    let opening;
    try {
      opening = ctx.workspace.openFolder(ctx.workspace.workspaceNow(), body);
    } catch (e) {
      return json(res, 500, { error: String(e.message) });
    }
    opening.then(([code, answer]) => json(res, code, answer));
  });
}

/* ------------------------------------------------ the session's own pulse */

function cancel(req, res, ctx) {
  const result = { type: "cancel", at: nowIso(), sid: ctx.sid, rev: ctx.rev, actions: [], reply: "" };
  // Under the state lock like a send, so `open` clearing a collected result
  // can never take this one with it. As /submit: a cancel that never reached
  // disk must not tell the page it did, or the page stands down while the
  // agent waits on forever.
  let pending = false;
  try {
    withStateLock(ctx.dir, () => {
      pending = ctx.resultFlags().pending;
      if (!pending) writeJsonAtomic(ctx.files.result, result);
    });
  } catch (e) {
    return json(res, 500, { error: String(e.message) });
  }
  if (pending) return json(res, 409, { error: "pending", message: "A send is still on its way." });
  noteEvent(ctx.dir, { type: "cancel", rev: ctx.rev });
  ctx.broadcast("cancelled", { rev: ctx.rev });
  return json(res, 200, { ok: true });
}

// The heartbeat answers with the two facts that change without state.json
// changing, and so reach the page no other way.
//
// The watcher only fires on state.json, which is the agent POSTING. An agent
// that merely collects a result touches result.json, and one that is alive
// but thinking touches nothing at all -- so a page could sit for minutes
// insisting nobody had picked its answers up when something already had.
// This request was already going out every five seconds carrying nothing.
function ping(req, res, ctx) {
  const { pending, stop } = ctx.resultFlags();
  return json(res, 200, {
    ok: true,
    rev: ctx.rev,
    agentLastSeen: ctx.agentLastSeen(),
    pendingResult: pending,
    pendingStop: stop,
    pendingChat: pendingChatCount(ctx.dir, ctx.readState()),
  });
}

// Treat a departure as "shorten the deadline", never as "exit now": the user
// may simply be reloading. It moves the shutdown deadline, so only the page
// itself may send it.
function bye(req, res, ctx) {
  ctx.closedTab();
  return json(res, 200, { ok: true });
}

/* ---------------------------------------------------------- the plumbing */

function baseHeaders(extra = {}) {
  return {
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    ...extra,
  };
}

function send(res, code, body, type = "application/json", extra = {}) {
  res.writeHead(code, baseHeaders({ "content-type": type, ...extra }));
  res.end(body);
}

// The same head for a body the caller streams after it.
function sendStream(res, code, type, extra = {}) {
  res.writeHead(code, baseHeaders({ "content-type": type, ...extra }));
}

function json(res, code, obj, extra = {}) {
  send(res, code, JSON.stringify(obj), "application/json", extra);
}

function timingSafeEq(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

// One cookie per port. Browsers scope cookies by host and ignore the port, so
// with one shared name every session on 127.0.0.1 wrote over the one before
// it, and the first session's tab went on sending the second one's token and
// got nothing but 403s. The port is what makes a session's origin its own, and
// a resumed server on a new port is reached again only through its /s/ link,
// which sets the cookie under the new name.
const cookieName = (ctx) => `p2c_console_${ctx.port()}`;

function cookieToken(req, ctx) {
  const raw = req.headers.cookie || "";
  const name = cookieName(ctx);
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

function authed(req, ctx) {
  if (!ctx.token) return true;
  const c = cookieToken(req, ctx);
  return c ? timingSafeEq(c, ctx.token) : false;
}

// The macOS app's frame signs in by the path prefix /f/<key>/, not a cookie:
// its page, tauri://localhost, is cross-site to this server, and macOS WebKit
// gives a cross-site frame no cookie at all (its third-party cookie blocking
// has no switch). The key is a 128-bit hash of the token, so the token never
// sits in the frame's address. Unlike the HttpOnly cookie, the page's own
// script can read the key (location.pathname), so this relies on the page's
// strict CSP keeping any other script out. Null outside the macOS app. Not a
// host name such as <key>.localhost: macOS tries it on [::1] first, where
// another process can listen on the same port and be handed the key.
function frameKey(ctx) {
  if (process.platform !== "darwin" || embedAncestor() !== "tauri://localhost" || !ctx.token) return null;
  return crypto.createHash("sha256").update(ctx.token).digest("hex").slice(0, 32);
}

// True, with the prefix taken off req.url, for a request under the frame's
// prefix. It comes off the raw `req.url`, before URL parsing, so the routes
// that compare `req.url` with the parsed path (to refuse a `..` the parser
// folded) still match. Only the first prefix comes off; a second is just a
// path. The page uses only page-relative URLs, so it works at / in a browser
// tab and under the prefix.
const FRAME_PREFIX = /^\/f\/([^/]*)\//;

function takeFramePrefix(req, ctx) {
  const key = frameKey(ctx);
  if (!key) return false;
  const m = FRAME_PREFIX.exec(req.url);
  if (!m || !timingSafeEq(m[1], key)) return false;
  req.url = req.url.slice(m[0].length - 1);
  return true;
}

/**
 * The DNS-rebinding defense, and the highest-value check in this file.
 *
 * Without it, any page the user visits can resolve its own hostname to
 * 127.0.0.1 and then talk to this server as same-origin. That is not
 * theoretical: it is the exact shape of Vite's GHSA-vg6x-rcgg-rjx6.
 */
function hostOk(req, ctx) {
  const host = req.headers.host;
  if (!host) return false;
  const port = ctx.port();
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

function originOk(req, ctx) {
  const origin = req.headers.origin;
  if (!origin) return true; // same-origin fetches and plain navigations send none
  const port = ctx.port();
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
}

const MAX_BODY = 4 * 1024 * 1024;

// The one way a body reader hands over: at most once, and a callback that
// throws still gets its request answered. Before this, readBody's catch fed
// a throw from the route's own callback back into that callback as a parse
// error (a second run, a second answer), an 'error' after 'end' called it
// again, and readRaw let the throw escape with the request left hanging. A
// throw now answers 400 if nothing went out yet, or ends what was started,
// and is rethrown on the next turn so the server's uncaughtException handler
// still records it in events.ndjson.
function deliverOnce(res, cb) {
  let done = false;
  return (err, value) => {
    if (done) return;
    done = true;
    try {
      cb(err, value);
    } catch (e) {
      try {
        if (!res.headersSent) json(res, 400, { error: "bad request" });
        else if (!res.writableEnded) res.end();
      } catch {}
      setImmediate(() => {
        throw e;
      });
    }
  };
}

export function readBody(req, res, cb) {
  const deliver = deliverOnce(res, cb);
  // Collect Buffers and decode once at the end. Appending each chunk to a
  // string decodes it in isolation, so a multi-byte character split across a
  // chunk boundary becomes U+FFFD. Rare, silent, and impossible to reproduce
  // on demand, which is the worst combination.
  const chunks = [];
  let size = 0;
  let tooBig = false;
  req.on("data", (c) => {
    size += c.length;
    // Drain past the cap rather than destroy, exactly like readRaw: a
    // destroyed request emits 'close', never 'end' or 'error', so cb would
    // never run and the page would see a reset instead of the 413 that names
    // the problem.
    if (size > MAX_BODY) {
      tooBig = true;
      chunks.length = 0;
      return;
    }
    chunks.push(c);
  });
  req.on("end", () => {
    if (tooBig) return deliver(Object.assign(new Error("too large"), { tooBig: true }));
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch (e) {
      return deliver(e);
    }
    deliver(null, body);
  });
  req.on("error", (e) => deliver(e));
}

// The binary sibling of readBody, for image and document uploads, each with
// its own cap. Past the cap it stops keeping chunks but drains the rest
// instead of destroying the request: a destroyed socket reaches the page as a
// network error, never as the 413 that lets it say the file was too large.
export function readRaw(req, res, limit, cb) {
  const deliver = deliverOnce(res, cb);
  const chunks = [];
  let size = 0;
  let tooBig = false;
  req.on("data", (c) => {
    size += c.length;
    if (size > limit) {
      tooBig = true;
      chunks.length = 0;
      return;
    }
    chunks.push(c);
  });
  req.on("end", () => {
    if (tooBig) return deliver(Object.assign(new Error("too large"), { tooBig: true }));
    deliver(null, Buffer.concat(chunks));
  });
  req.on("error", (e) => deliver(e));
}
