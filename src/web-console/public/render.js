// Markdown to DOM, safely.
//
// The rule this file exists to enforce: NO HTML STRING IS EVER PRODUCED.
// We take marked's token tree and build nodes with createElement/textContent.
//
// Why that matters more than it looks: this page is same-origin with a server
// that reads and writes the user's files and holds the session cookie. Script
// running here could post arbitrary answers back to the agent, which would then
// act on them with the agent's full tool permissions. And the markdown is only
// nominally agent-authored: in practice the agent is summarizing a dependency
// README, a scraped page, a PR description, a log. Treat it as hostile.
//
// Building nodes rather than parsing a string makes injection structurally
// impossible instead of filtered, so there is nothing for a sanitizer bypass to
// bypass. `html` tokens render as visible text, on purpose.

import { marked } from "./vendor/marked.esm.js";
import { APPROVAL_TIP } from "./answers.js";

// A bare `/` path stays on this origin; `//host` (and `/\host`, which browsers
// read the same way) is protocol-relative and would not, so it is refused.
const SAFE_PROTOCOL = /^(https?:|mailto:|#|\/(?![/\\]))/i;

// A note attachment kept into the spec (`console.mjs keep`) is cited by a
// relative path ending in attachments/<slug>-<id8>.<ext>; the server serves
// exactly those from the session's spec, so the link and the image work.
const KEPT_ATTACHMENT = /^(?:\.{0,2}\/)*(?:[\w.-]+\/)*attachments\/([a-z0-9-]{1,40}-[0-9a-f-]{8}\.[a-z0-9]{1,5})$/i;

// A link or image the page cannot follow (a relative path into the project,
// a remote image the CSP refuses) still says where it points.
function unreachable(parent, href) {
  const where = String(href || "").trim();
  if (!where || /^(javascript|data|vbscript):/i.test(where)) return;
  parent.appendChild(document.createTextNode(" ("));
  parent.appendChild(el("code", null, where));
  parent.appendChild(document.createTextNode(")"));
}

// An html token that is only an HTML comment: it renders as nothing, as it
// would in any markdown viewer. Anything else html stays literal text.
function isComment(t) {
  return t.type === "html" && /^\s*<!--[\s\S]*?-->\s*$/.test(String(t.raw ?? t.text ?? ""));
}

const TASK_MARKERS = {
  "/": { mark: "◐", label: "in progress", cls: "is-doing" },
  "!": { mark: "!", label: "blocked", cls: "is-blocked" },
  "?": { mark: "?", label: "assumed", cls: "is-assumed" },
};

// A list item opening with one of TASK_MARKERS: the marker comes off its
// first text token (so it is not drawn twice) and its look comes back.
function takeMarker(item) {
  const first = item.tokens && item.tokens[0];
  const leaf = first && Array.isArray(first.tokens) && first.tokens[0];
  const m = /^\[([/!?])\]\s+/.exec((first && first.text) || "");
  if (!m || !leaf || leaf.type !== "text" || !String(leaf.text || "").startsWith(m[0])) return null;
  first.text = first.text.slice(m[0].length);
  leaf.text = leaf.text.slice(m[0].length);
  if (typeof leaf.raw === "string" && leaf.raw.startsWith(m[0])) leaf.raw = leaf.raw.slice(m[0].length);
  if (Array.isArray(leaf.tokens) && leaf.tokens[0] && leaf.tokens[0].type === "text") {
    leaf.tokens[0].text = String(leaf.tokens[0].text || "").replace(m[0], "");
  }
  return TASK_MARKERS[m[1]];
}

// While md() runs with a `link` option: a function that takes a link's href and
// returns a click handler to make it an in-page link, false to leave it as text,
// or null to leave it to the usual rules. Set only for the duration of one md() call.
// Its `image` option goes the same way: a function that takes an image's href and
// returns the address to load it from, false to leave it as text, or null for the usual rules.
let linkHook = null;
let imageHook = null;

function safeHref(href) {
  if (!href) return null;
  const trimmed = String(href).trim();
  const kept = KEPT_ATTACHMENT.exec(trimmed);
  if (kept) return "attachments/" + kept[1].toLowerCase();
  // Blocks javascript: and data: hrefs before they can reach the DOM, and a
  // protocol-relative `//host` (or `/\host`), which leaves the page for another site.
  return SAFE_PROTOCOL.test(trimmed) ? trimmed : null;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function inlineInto(parent, tokens) {
  for (const t of tokens || []) {
    switch (t.type) {
      case "text":
        // Nested inline tokens (a link inside emphasis, say) arrive here.
        if (t.tokens && t.tokens.length) inlineInto(parent, t.tokens);
        else parent.appendChild(document.createTextNode(t.text ?? t.raw ?? ""));
        break;
      case "escape":
        parent.appendChild(document.createTextNode(t.text));
        break;
      case "strong": {
        const n = el("strong");
        inlineInto(n, t.tokens);
        parent.appendChild(n);
        break;
      }
      case "em": {
        const n = el("em");
        inlineInto(n, t.tokens);
        parent.appendChild(n);
        break;
      }
      case "del": {
        const n = el("s");
        inlineInto(n, t.tokens);
        parent.appendChild(n);
        break;
      }
      case "codespan":
        parent.appendChild(el("code", "md-code", t.text));
        break;
      case "br":
        parent.appendChild(document.createElement("br"));
        break;
      case "link": {
        const onOpen = linkHook && linkHook(String(t.href || "").trim());
        if (onOpen === false) {
          inlineInto(parent, t.tokens);
          unreachable(parent, t.href);
          break;
        }
        if (onOpen) {
          const a = el("a");
          a.href = "#";
          a.addEventListener("click", (e) => {
            e.preventDefault();
            onOpen();
          });
          if (t.title) a.title = t.title;
          inlineInto(a, t.tokens);
          parent.appendChild(a);
          break;
        }
        const href = safeHref(t.href);
        if (!href) {
          inlineInto(parent, t.tokens);
          unreachable(parent, t.href);
          break;
        }
        const a = el("a");
        a.href = href;
        a.rel = "noopener noreferrer";
        if (/^https?:/i.test(href)) a.target = "_blank";
        if (t.title) a.title = t.title;
        inlineInto(a, t.tokens);
        parent.appendChild(a);
        break;
      }
      case "image": {
        const own = imageHook ? imageHook(String(t.href || "").trim()) : null;
        const src = own ?? safeHref(t.href);
        // Only same-origin images load (the CSP's img-src is 'self'), so a
        // remote one gets the text-and-path treatment rather than a broken
        // image and a console error.
        if (!src || /^https?:/i.test(src)) {
          parent.appendChild(document.createTextNode(t.text || ""));
          unreachable(parent, t.href);
          break;
        }
        const img = el("img", "md-img");
        img.src = src;
        img.alt = t.text || "";
        parent.appendChild(img);
        break;
      }
      default:
        // A comment is a note to tools (a spec's METRICS_JSON), never shown.
        if (isComment(t)) break;
        // Includes `html`: rendered as literal text, never parsed.
        parent.appendChild(document.createTextNode(t.raw ?? t.text ?? ""));
    }
  }
}

// What a fenced code block offers beside Copy, from its first non-empty line:
// `'hint'` a muted note that pasting it into Ask may get the agent to run it,
// and `null` nothing extra. A leading `/` is a skill command for a new
// conversation, never a terminal command, so it gets nothing.
const COMMAND_WORDS =
  /^(git|node|npm|npx|pnpm|yarn|bun|deno|python3?|pip3?|brew|curl|wget|docker|kubectl|terraform|make|cmake|cargo|go|java|mvn|gradle|gh|aws|az|gcloud|jq|ssh|scp|rsync|chmod|chown|mkdir|cp|mv|rm|ls|cd|cat|echo|export|source|bash|sh|zsh|fish|pwsh|powershell|cmd|systemctl|service|apt|apt-get|dnf|yum|pacman|tar|unzip|zip)\b/i;

export function runHint(text) {
  const firstLine = (text || "")
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine || firstLine.startsWith("/")) return null;
  if (firstLine.startsWith("#!")) return "hint";
  return COMMAND_WORDS.test(firstLine) ? "hint" : null;
}

const ALERT_MARK = /^\[!(CAUTION|TIP)\][ \t]*\n?/;

/**
 * "caution" or "tip" when a blockquote's first words are `[!CAUTION]` or
 * `[!TIP]`, and the marker is taken out of the tokens so it is not drawn;
 * null for an ordinary quote.
 */
function alertKind(tokens) {
  const first = Array.isArray(tokens) ? tokens[0] : null;
  if (!first || first.type !== "paragraph" || !Array.isArray(first.tokens)) return null;
  const lead = first.tokens[0];
  if (!lead || lead.type !== "text" || typeof lead.text !== "string") return null;
  const found = ALERT_MARK.exec(lead.text);
  if (!found) return null;
  lead.text = lead.text.slice(found[0].length);
  if (!lead.text) first.tokens.shift();
  return found[1].toLowerCase();
}

function blockInto(parent, tokens) {
  for (const t of tokens || []) {
    switch (t.type) {
      case "space":
        break;
      case "heading": {
        const level = Math.min(6, Math.max(2, (t.depth || 1) + 1)); // never an h1: the page owns that
        const h = el("h" + level, "md-h");
        inlineInto(h, t.tokens);
        parent.appendChild(h);
        break;
      }
      case "paragraph": {
        const p = el("p", "md-p");
        inlineInto(p, t.tokens);
        parent.appendChild(p);
        break;
      }
      case "text": {
        const p = el("p", "md-p");
        if (t.tokens) inlineInto(p, t.tokens);
        else p.textContent = t.text || "";
        parent.appendChild(p);
        break;
      }
      case "blockquote": {
        // A quote that opens with `[!CAUTION]` or `[!TIP]` is a colored alert box.
        const alert = alertKind(t.tokens);
        const q = el("blockquote", alert ? `md-quote md-alert md-alert-${alert} callout ${alert === "caution" ? "is-warn" : "is-info"}` : "md-quote");
        blockInto(q, t.tokens);
        parent.appendChild(q);
        break;
      }
      case "code": {
        const wrap = el("div", "md-pre-wrap");
        const pre = el("pre", "md-pre");
        // textContent, so a fenced block containing markup is inert.
        pre.appendChild(el("code", null, t.text));
        wrap.appendChild(copyButton(t.text, "md-copy"));
        wrap.appendChild(pre);
        if (runHint(t.text) === "hint") {
          wrap.appendChild(el("p", "md-run-hint", "The agent may be able to run this — paste it into the Ask tab"));
        }
        parent.appendChild(wrap);
        break;
      }
      case "hr":
        parent.appendChild(el("hr", "md-hr"));
        break;
      case "list": {
        const list = el(t.ordered ? "ol" : "ul", "md-list");
        if (t.ordered && typeof t.start === "number" && t.start !== 1) list.start = t.start;
        for (const item of t.items || []) {
          // The spec's other task markers ([/] in progress, [!] blocked,
          // [?] assumed), which marked does not know: drawn like a task box
          // rather than left as a bullet reading "[!]".
          const other = !item.task && takeMarker(item);
          const li = el("li", "md-li" + (item.task || other ? " is-task" : ""));
          if (item.task) {
            const box = el("span", "md-task" + (item.checked ? " is-done" : ""));
            box.textContent = item.checked ? "✓" : "·";
            box.setAttribute("aria-label", item.checked ? "done" : "not done");
            li.appendChild(box);
          } else if (other) {
            const box = el("span", "md-task " + other.cls);
            box.textContent = other.mark;
            box.setAttribute("aria-label", other.label);
            li.appendChild(box);
          }
          blockInto(li, item.tokens);
          list.appendChild(li);
        }
        parent.appendChild(list);
        break;
      }
      case "table": {
        const scroll = el("div", "md-table-wrap");
        const table = el("table", "md-table");
        const thead = el("thead");
        const hr = el("tr");
        (t.header || []).forEach((cell, i) => {
          const th = el("th");
          if (t.align && t.align[i]) th.style.textAlign = t.align[i];
          inlineInto(th, cell.tokens);
          hr.appendChild(th);
        });
        thead.appendChild(hr);
        table.appendChild(thead);
        const tbody = el("tbody");
        for (const row of t.rows || []) {
          const tr = el("tr");
          row.forEach((cell, i) => {
            const td = el("td");
            if (t.align && t.align[i]) td.style.textAlign = t.align[i];
            inlineInto(td, cell.tokens);
            tr.appendChild(td);
          });
          tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        scroll.appendChild(table);
        parent.appendChild(scroll);
        break;
      }
      default: {
        if (isComment(t)) break;
        // Unknown or raw html block: show the source, do not interpret it.
        const p = el("p", "md-p");
        p.textContent = t.raw ?? t.text ?? "";
        parent.appendChild(p);
      }
    }
  }
}

// The token trees of recent md() sources, newest last, so a redraw that draws
// the same Markdown again (every agent post redraws every card) skips the
// lexer. Only the tokens are kept, never the DOM: md() still builds fresh
// nodes with their own listeners each call, so a caller may change what it
// gets back. Bounded by count and by total source length; a source over the
// length cap on its own is never kept.
const MD_CACHE_ENTRIES = 200;
const MD_CACHE_CHARS = 2_000_000;
const mdCache = new Map();
let mdCacheChars = 0;

function lexed(text) {
  const hit = mdCache.get(text);
  if (hit) {
    mdCache.delete(text);
    mdCache.set(text, hit);
    // A copy: drawing takes a task marker off its token (takeMarker), and the
    // kept tree must stay as the lexer made it.
    return structuredClone(hit);
  }
  const tokens = marked.lexer(text);
  if (text.length <= MD_CACHE_CHARS) {
    mdCache.set(text, structuredClone(tokens));
    mdCacheChars += text.length;
    for (const [key] of mdCache) {
      if (mdCache.size <= MD_CACHE_ENTRIES && mdCacheChars <= MD_CACHE_CHARS) break;
      mdCache.delete(key);
      mdCacheChars -= key.length;
    }
  }
  return tokens;
}

/** Render markdown into a fresh element. Returns the element. */
export function md(source, className = "md", options = {}) {
  const host = el("div", className);
  if (!source) return host;
  let tokens;
  try {
    tokens = lexed(String(source));
  } catch {
    host.appendChild(el("p", "md-p", String(source)));
    return host;
  }
  // `options.link`: see linkHook above.
  linkHook = typeof options.link === "function" ? options.link : null;
  imageHook = typeof options.image === "function" ? options.image : null;
  try {
    blockInto(host, tokens);
  } finally {
    linkHook = null;
    imageHook = null;
  }
  return host;
}

/** Render markdown into an existing element, replacing its contents. */
export function mdInto(node, source) {
  node.replaceChildren();
  const rendered = md(source);
  while (rendered.firstChild) node.appendChild(rendered.firstChild);
  return node;
}

// The page's only clipboard action, in one place. writeText can be refused --
// a browser that has not granted the permission, a page that was not focused
// when the click landed -- and a button that silently does nothing is worse
// than one that says what to press instead.
//
// It lives here rather than in app.js because app.js imports this file and not
// the other way round, and a fenced code block needed it first.
//
// copyText() is the action itself: `button` reads "Copied" for a moment, then
// `label` again. `label` may be a function, read when the moment is up, for a
// button whose text can change in the meantime. `onRefused` is what the caller
// offers instead when the browser says no -- usually a selection to press
// Ctrl+C on.
async function copyText(text, button, label, onRefused) {
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = "Copied";
    setTimeout(() => (button.textContent = typeof label === "function" ? label() : label), 1400);
  } catch {
    onRefused();
  }
}

function selectContents(node) {
  try {
    const range = document.createRange();
    range.selectNodeContents(node);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  } catch {}
}

function copyButton(text, className, source) {
  const b = el("button", className || "btn sm", "Copy");
  b.type = "button";
  b.addEventListener("click", () =>
    copyText(text, b, "Copy", () => {
      // "Press Ctrl+C" on its own asks them to copy a selection that does not
      // exist. Select the text for them, so the instruction is one they can
      // actually follow.
      const node = source || b.parentNode.querySelector("pre, code");
      if (node) selectContents(node);
      b.textContent = "Press Ctrl+C";
    })
  );
  return b;
}

export { el, copyButton, copyText, selectContents };

// A line whose backticked commands read as code; everything else is text.
export function textWithCode(tag, className, text) {
  const node = el(tag, className);
  text.split("`").forEach((part, n) => {
    if (part) node.appendChild(n % 2 ? el("code", "md-code", part) : document.createTextNode(part));
  });
  return node;
}

export const RELEASES_URL = "https://github.com/jparkerweb/plan2code/releases/";

export function releasesLink(text) {
  const a = el("a", null, text);
  a.href = RELEASES_URL;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}

// A quiet line under the menu and the starting screen: the page cannot see a
// terminal approval prompt, so it says up front how to avoid one. Backticked
// spans become <code>, built as nodes like everything else here.
export function approvalTip() {
  return textWithCode("p", "approval-tip", APPROVAL_TIP);
}

export const SVG_NS = "http://www.w3.org/2000/svg";

// One symbol from the icon sheet in index.html (`ci-<name>`), drawn at the
// size of its text. Always aria-hidden: whatever it means is said by text.
export function icon(name, className = "mark-icon") {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", className);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const use = document.createElementNS(SVG_NS, "use");
  use.setAttribute("href", "#ci-" + name);
  svg.appendChild(use);
  return svg;
}

// Text only assistive tech reads ("ready to send" beside a mark).
export function hiddenText(text) {
  return el("span", "sr-only", text);
}

// A state mark: the symbol, hidden from assistive tech, and its meaning as
// hidden text. The title stays for the pointer.
export function stateMark(className, name, label) {
  const mark = el("span", className);
  mark.title = label;
  mark.appendChild(icon(name));
  mark.appendChild(hiddenText(label));
  return mark;
}

// A time of day for a chat message; empty when the stamp does not parse.
export function shortTime(iso) {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

export function isMac() {
  return /mac/i.test(navigator.platform || navigator.userAgent);
}

// A click on the backdrop closes a dialog that holds nothing to lose. The
// backdrop is the <dialog> itself to the event, and so is its own padding, so
// the point has to fall outside its box -- for the press as well as the
// release, or selecting text inside and letting go outside would close it.
export function lightDismiss(dlg, beforeClose) {
  const outside = (e) => {
    const r = dlg.getBoundingClientRect();
    return e.target === dlg && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom);
  };
  let pressedOutside = false;
  dlg.addEventListener("pointerdown", (e) => (pressedOutside = outside(e)));
  dlg.addEventListener("click", (e) => {
    if (pressedOutside && outside(e)) {
      // `beforeClose` may hold the close: false, or a Promise of false.
      if (!beforeClose) dlg.close();
      else Promise.resolve(beforeClose()).then((go) => go !== false && dlg.close());
    }
    pressedOutside = false;
  });
}
