// Plan2Code Web Console - the project's HTML pages that run on a board: a key per running page, the rules sent with it, its files, and what was blocked.
//
// A page runs in a sandboxed frame at /page/<key>/<path in the project>, the one
// address outside the console's sign-in: a sandboxed page's requests carry the
// cookie only some of the time, so the key alone decides. Keys are kept in
// memory and end with Stop, with leaving the board, or with the server.
//
// What keeps a page in, each for a way out the others leave open:
// - the frame's sandbox (page-cards.js) and the same again in the page's policy;
// - the policy, which names the page's own keyed address and never the console's;
// - Connection-Allowlist, which ends WebRTC and early connections, also in the
//   frames a page makes itself: frame-src does not stop one with its content in
//   `srcdoc` or a `javascript:` address, and that one has a WebRTC of its own;
// - a script before the page's own that takes WebRTC off the window;
// - the console page's own frame-src, which stops the frame from going elsewhere.
//
// It reads the project and never writes. Node built-ins only.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { BoardRefusal } from "./board-places.mjs";
import { projectFile } from "./project-files.mjs";

const PAGES_MAX = 20;
const LEFT_MS = 30_000; // after the last console page went away
const BLOCKED_MAX = 20;
const ADDRESS_MAX = 200;
const REPORT_MAX = 16 * 1024;
const REPORT_TYPES = /^application\/(?:csp-report|reports\+json)\b/i;
const FIRST_CHROMIUM = 152; // the first with Connection-Allowlist

const TYPES = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  mp4: "video/mp4",
  webm: "video/webm",
};

/* ----------------------------------------------------- the running pages */

const pages = new Map(); // key -> { key, project, board, card, path, blocked }

const end = (which) => {
  for (const page of pages.values()) if (which(page)) pages.delete(page.key);
};

/** Starts a card's page, or starts it again at a new address. Returns its key; throws `full` past 20. */
export function startPage(project, boardId, cardId, file) {
  stopPage(boardId, cardId);
  if (pages.size >= PAGES_MAX) throw new BoardRefusal("full");
  const key = crypto.randomBytes(16).toString("hex");
  pages.set(key, { key, project, board: boardId, card: cardId, path: file, blocked: [] });
  return key;
}

export const stopPage = (boardId, cardId) => end((p) => p.board === boardId && p.card === cardId);
export const stopBoard = (boardId) => end((p) => p.board === boardId);
export const pageFor = (key) => pages.get(key) ?? null;

/** The web addresses a card's running page asked for and did not get. */
export function blockedOf(boardId, cardId) {
  return [...pages.values()].find((p) => p.board === boardId && p.card === cardId)?.blocked ?? [];
}

let leaving = null;

/** Told how many console pages are open, each time that changes: with none for 30 seconds, every page ends. */
export function consolePages(count) {
  clearTimeout(leaving);
  leaving = count ? null : setTimeout(() => pages.clear(), LEFT_MS);
  leaving?.unref();
}

/**
 * Whether this browser may run pages: only a Chromium with Connection-Allowlist.
 * Without it a page reaches the web by WebRTC from a frame of its own, which is
 * measured in Firefox too. In Safari's engine the lock has not been checked.
 */
export function canRunPages(userAgent) {
  const chromium = /(?:Chrome|Chromium|Edg)\/(\d+)/.exec(String(userAgent ?? ""));
  return Boolean(chromium) && Number(chromium[1]) >= FIRST_CHROMIUM;
}

/** The address a running page is opened at. */
export const pageAddress = (host, key, file) => `http://${host}/page/${key}/${file.split("/").map(encodeURIComponent).join("/")}`;

/* ------------------------------------------------------------- the rules */

function pageRules(at) {
  return (
    `sandbox allow-scripts; default-src 'none'; script-src ${at} 'unsafe-inline'; style-src ${at} 'unsafe-inline'; ` +
    `img-src ${at} data:; font-src ${at} data:; media-src ${at} data:; ` +
    `connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; report-uri ${at}~blocked`
  );
}

// A picture or a script opened as a page of its own runs nothing.
const FILE_RULES = "sandbox; default-src 'none'; style-src 'unsafe-inline'";

const headersFor = (rules) => ({
  "content-security-policy": rules,
  "connection-allowlist": "(response-origin)",
  "access-control-allow-origin": "null", // a sandboxed page's origin: module scripts and fonts ask for it
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-dns-prefetch-control": "off",
  "cache-control": "no-store",
});

// Object.defineProperty, so that a page cannot set it again or delete its way back.
const NO_WEBRTC =
  '<script>for(const name of["RTCPeerConnection","webkitRTCPeerConnection"])' +
  "Object.defineProperty(window,name,{value:undefined,writable:false,configurable:false})</script>";

function decode(buf) {
  let encoding = "utf-8";
  if (buf[0] === 0xff && buf[1] === 0xfe) encoding = "utf-16le";
  else if (buf[0] === 0xfe && buf[1] === 0xff) encoding = "utf-16be";
  return new TextDecoder(encoding).decode(buf); // drops the byte order mark
}

/**
 * A page's text with the WebRTC script before anything of its own: right after
 * a doctype that only white space comes before, else at the very start. A
 * comment is never skipped to find the doctype: a browser ends `<!-->` at once,
 * so what looks like a comment here can hold a script that runs first.
 */
export function guardedHtml(buf) {
  const text = decode(buf);
  const doctype = /^[\t\n\f\r ]*<!doctype[^>]*>/i.exec(text)?.[0];
  if (doctype) return doctype + NO_WEBRTC + text.slice(doctype.length);
  return (/<!doctype/i.test(text) ? "<!doctype html>" : "") + NO_WEBRTC + text;
}

/* ------------------------------------------------------------- the files */

const endingOf = (file) => /\.([^./\\]+)$/.exec(file)?.[1].toLowerCase();

// A part starting with a dot is private, unless the page itself lives there.
const isHidden = (parts, own) => parts.some((part, i) => part.startsWith(".") && own[i] !== part);

// The real file a page may have, with its type, or null.
function fileFor(page, asked) {
  if (!Object.hasOwn(TYPES, endingOf(asked) ?? "")) return null;
  if (isHidden(asked.split("/"), page.path.split("/"))) return null;
  const file = projectFile(page.project, asked);
  const own = file && projectFile(page.project, page.path);
  if (!own) return null;
  // Again on the real path: a link or a Windows short name can spell either another way.
  const root = fs.realpathSync.native(path.resolve(page.project));
  const real = (f) => path.relative(root, f).split(path.sep);
  const type = Object.hasOwn(TYPES, endingOf(file) ?? "") && TYPES[endingOf(file)];
  return type && !isHidden(real(file), real(own)) ? { file, type } : null;
}

// One byte range of a file, as { start, end } with both included; null when the
// whole file is the answer, and { bad } when the range lies outside it.
function rangeIn(header, size) {
  const [, from, to] = /^bytes=(\d*)-(\d*)$/.exec(header ?? "") ?? [];
  if (!from && !to) return null;
  const start = from ? Number(from) : Math.max(0, size - Number(to));
  const end = from && to ? Math.min(Number(to), size - 1) : size - 1;
  if (from && to && Number(to) < Number(from)) return null; // not a range at all
  return start >= size || (!from && Number(to) === 0) ? { bad: true } : { start, end };
}

// Sound and video go out in ranges: without them a browser cannot jump to a
// place in one. They are read as the browser takes them, since one can be larger
// than there is memory for.
function sendMedia(req, res, { send, sendStream }, { file, type }) {
  const headers = { ...headersFor(FILE_RULES), "accept-ranges": "bytes" };
  const fd = fs.openSync(file, "r");
  let streaming = false;
  try {
    const { size } = fs.fstatSync(fd);
    const range = rangeIn(req.headers.range, size);
    if (range?.bad) return send(res, 416, "", "text/plain", { ...headers, "content-range": `bytes */${size}` });
    if (!size) return send(res, 200, "", type, headers);
    const { start, end } = range ?? { start: 0, end: size - 1 };
    const length = end - start + 1;
    sendStream(res, range ? 206 : 200, type, { ...headers, "content-length": length, ...(range && { "content-range": `bytes ${start}-${end}/${size}` }) });
    const source = fs.createReadStream(file, { fd, start, end }); // closes it
    streaming = true;
    source.on("error", () => res.destroy());
    // A file cut short since breaks the answer off, which a browser does not take for the whole of it.
    source.on("end", () => (source.bytesRead < length ? res.destroy() : res.end()));
    res.on("close", () => source.destroy()); // the browser may have gone away
    source.pipe(res, { end: false });
  } finally {
    if (!streaming) fs.closeSync(fd);
  }
}

/* ----------------------------------------------------------- the reports */

// What one report says was blocked: the older format holds one, the newer a list.
function addressesIn(text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return [];
  }
  const all = Array.isArray(body) ? body.map((r) => r?.body?.blockedURL) : [body?.["csp-report"]?.["blocked-uri"]];
  return all.filter((a) => typeof a === "string");
}

function takeReport(page, text, host) {
  for (const address of addressesIn(text)) {
    let url;
    try {
      url = new URL(address);
    } catch {
      continue; // "inline" and the like
    }
    // A data file of the project's own is not one from the web.
    if (!/^https?:$/.test(url.protocol) || url.host === host) continue;
    const short = address.slice(0, ADDRESS_MAX);
    if (page.blocked.length < BLOCKED_MAX && !page.blocked.includes(short)) page.blocked.push(short);
  }
}

/* ------------------------------------------------------------- the route */

// On the raw request line, where nothing was folded away yet.
const ADDRESS = /^\/page\/([a-f0-9]{32})\/([^?#]*)(?:\?.*)?$/;

/** The handler of every /page/ address, which routes.mjs runs before the sign-in check. */
export function pageRoute({ send, sendStream, readRaw }) {
  const nothing = (req, res) => {
    req.resume();
    return send(res, 404, "", "text/plain", headersFor(FILE_RULES));
  };

  return function runningPage(req, res) {
    const [, key, rest] = ADDRESS.exec(req.url) ?? [];
    const page = pageFor(key);
    if (!page) return nothing(req, res);

    if (req.method === "POST" && rest === "~blocked") {
      return readRaw(req, res, REPORT_MAX, (err, buf) => {
        if (!err && REPORT_TYPES.test(req.headers["content-type"] ?? "")) takeReport(page, buf.toString("utf8"), req.headers.host);
        return send(res, 204, "", "text/plain", headersFor(FILE_RULES));
      });
    }

    let found = null;
    try {
      if (req.method === "GET") found = fileFor(page, decodeURIComponent(rest));
      if (!found) return nothing(req, res);
      if (found.type === TYPES.html) {
        const rules = pageRules(`http://${req.headers.host}/page/${key}/`);
        return send(res, 200, guardedHtml(fs.readFileSync(found.file)), found.type, headersFor(rules));
      }
      if (/^(?:audio|video)\//.test(found.type)) return sendMedia(req, res, { send, sendStream }, found);
      return send(res, 200, fs.readFileSync(found.file), found.type, headersFor(FILE_RULES));
    } catch {
      return nothing(req, res); // a broken escape in the address, or a file gone since
    }
  };
}
