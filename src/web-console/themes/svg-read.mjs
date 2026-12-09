// svg-read.mjs: a strict reader and writer for the SVG art inside a theme.
//
// It reads elements, attributes and character text, and nothing else: a
// DOCTYPE, any entity but the five XML ones and numeric references, CDATA,
// processing instructions (<?xml ...?> included: the Themes skill's script strips
// that line before checking) and comments are refused, as are unclosed or
// mismatched tags, a duplicate attribute and more than one root. Written by hand
// with no regular expression over the whole document, and capped in depth and
// node count, so a crafted file cannot exhaust memory.
//
// readSvg(text) gives { ok: true, root } or { ok: false, part, reason }. Each
// element node is { name, attrs: [[name, value]], children, text }, where text is
// the element's own character text joined; character text also sits in children,
// in order, as { name: "#text", attrs: [], children: [], text }, so writeSvg()
// puts it back where it was.
//
// Plain ESM with no imports.

export const MAX_DEPTH = 64;
export const MAX_NODES = 5000;

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

const isNameStart = (c) => /[A-Za-z_:]/.test(c);
const isNameChar = (c) => /[A-Za-z0-9_.:-]/.test(c);
const isSpace = (c) => c === " " || c === "\t" || c === "\n" || c === "\r";

class Refusal extends Error {
  constructor(part, reason) {
    super(reason);
    this.part = part;
    this.reason = reason;
  }
}

function refuse(part, reason) {
  throw new Refusal(part, reason);
}

// Decodes the five XML entities and numeric references in text or an attribute
// value; any other "&" is refused.
function decode(raw) {
  if (!raw.includes("&")) return raw;
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const c = raw[i];
    if (c !== "&") {
      out += c;
      i += 1;
      continue;
    }
    const end = raw.indexOf(";", i);
    if (end === -1 || end - i > 12) refuse("&", "a bare & is not allowed (write &amp;)");
    const body = raw.slice(i + 1, end);
    if (Object.hasOwn(ENTITIES, body)) {
      out += ENTITIES[body];
    } else if (/^#[0-9]{1,7}$/.test(body) || /^#x[0-9A-Fa-f]{1,6}$/.test(body)) {
      const code = body[1] === "x" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        refuse(`&${body};`, `the character reference &${body}; is not a character`);
      }
      out += String.fromCodePoint(code);
    } else {
      refuse(`&${body};`, `the entity &${body}; is not allowed`);
    }
    i = end + 1;
  }
  return out;
}

// The first character XML does not allow in text (a control character other
// than tab, line feed and carriage return, a lone surrogate, U+FFFE or U+FFFF),
// or null. Such a character would pass the allow list and later break the
// builder's data: address.
function badChar(s) {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) return c;
    if (c === 0xfffe || c === 0xffff) return c;
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
      else return c;
    } else if (c >= 0xdc00 && c <= 0xdfff) return c;
  }
  return null;
}

const charName = (c) => `U+${c.toString(16).toUpperCase().padStart(4, "0")}`;

function cleanChars(value, where) {
  const c = badChar(value);
  if (c !== null) refuse(charName(c), `${where} holds the character ${charName(c)}, which is not allowed`);
  return value;
}

export function readSvg(text) {
  if (typeof text !== "string") return { ok: false, part: "svg", reason: "the art is not text" };
  let pos = 0;
  let nodes = 0;
  const len = text.length;
  const stack = [];
  let root = null;

  const count = () => {
    nodes += 1;
    if (nodes > MAX_NODES) refuse("svg", `more than ${MAX_NODES} parts`);
  };

  const readName = () => {
    const start = pos;
    if (pos >= len || !isNameStart(text[pos])) return "";
    pos += 1;
    while (pos < len && isNameChar(text[pos])) pos += 1;
    return text.slice(start, pos);
  };

  const skipSpace = () => {
    while (pos < len && isSpace(text[pos])) pos += 1;
  };

  const addText = (raw) => {
    if (!raw) return;
    if (!stack.length) {
      if (raw.trim()) refuse("text", "text outside the <svg> element is not allowed");
      return;
    }
    const value = cleanChars(decode(raw), "the text");
    count();
    const parent = stack[stack.length - 1];
    parent.children.push({ name: "#text", attrs: [], children: [], text: value });
    parent.text += value;
  };

  try {
    // A byte order mark is the one thing allowed before the first tag.
    if (text.charCodeAt(0) === 0xfeff) pos = 1;
    while (pos < len) {
      const lt = text.indexOf("<", pos);
      if (lt === -1) {
        addText(text.slice(pos));
        pos = len;
        break;
      }
      addText(text.slice(pos, lt));
      pos = lt;
      if (text.startsWith("<!--", pos)) refuse("<!-- -->", "a comment is not allowed");
      if (text.startsWith("<![CDATA[", pos)) refuse("<![CDATA[", "CDATA is not allowed");
      if (/^<!DOCTYPE/i.test(text.slice(pos, pos + 9))) refuse("<!DOCTYPE>", "<!DOCTYPE> is not allowed");
      if (text.startsWith("<!", pos)) refuse("<!", "a markup declaration is not allowed");
      if (text.startsWith("<?", pos)) {
        pos += 2;
        const target = readName() || "?";
        refuse(`<?${target}?>`, `the processing instruction <?${target}?> is not allowed`);
      }
      if (text[pos + 1] === "/") {
        pos += 2;
        const name = readName();
        skipSpace();
        if (!name || text[pos] !== ">") refuse("</", "a closing tag is malformed");
        pos += 1;
        const open = stack.pop();
        if (!open) refuse(`</${name}>`, `the closing tag </${name}> has no opening tag`);
        if (open.name !== name) refuse(`</${name}>`, `<${open.name}> is closed by </${name}>`);
        continue;
      }
      pos += 1;
      const name = readName();
      if (!name) refuse("<", "a tag has no name");
      if (!stack.length && root) refuse(`<${name}>`, "more than one root element is not allowed");
      if (stack.length >= MAX_DEPTH) refuse(`<${name}>`, `parts nested more than ${MAX_DEPTH} deep`);
      count();
      const node = { name, attrs: [], children: [], text: "" };
      const seen = new Set();
      let selfClosing = false;
      for (;;) {
        const before = pos;
        skipSpace();
        if (pos >= len) refuse(`<${name}>`, `the tag <${name}> is never finished`);
        if (text[pos] === ">") {
          pos += 1;
          break;
        }
        if (text[pos] === "/" && text[pos + 1] === ">") {
          pos += 2;
          selfClosing = true;
          break;
        }
        if (pos === before) refuse(`<${name}>`, `the tag <${name}> needs a space between attributes`);
        const attr = readName();
        if (!attr) refuse(`<${name}>`, `the tag <${name}> holds something that is not an attribute`);
        skipSpace();
        if (text[pos] !== "=") refuse(attr, `the attribute ${attr} has no value`);
        pos += 1;
        skipSpace();
        const quote = text[pos];
        if (quote !== '"' && quote !== "'") refuse(attr, `the attribute ${attr} is not quoted`);
        const close = text.indexOf(quote, pos + 1);
        if (close === -1) refuse(attr, `the attribute ${attr} is never closed`);
        const raw = text.slice(pos + 1, close);
        if (raw.includes("<")) refuse(attr, `the attribute ${attr} holds a <`);
        if (seen.has(attr)) refuse(attr, `the attribute ${attr} appears twice`);
        seen.add(attr);
        node.attrs.push([attr, cleanChars(decode(raw), `the attribute ${attr}`)]);
        pos = close + 1;
      }
      if (stack.length) stack[stack.length - 1].children.push(node);
      else root = node;
      if (!selfClosing) stack.push(node);
    }
    if (stack.length) refuse(`<${stack[stack.length - 1].name}>`, `the tag <${stack[stack.length - 1].name}> is never closed`);
    if (!root) refuse("svg", "there is no <svg> element");
    if (root.name !== "svg") refuse(`<${root.name}>`, `the root element must be <svg>, not <${root.name}>`);
    return { ok: true, root };
  } catch (err) {
    if (err instanceof Refusal) return { ok: false, part: err.part, reason: err.reason };
    throw err;
  }
}

const escapeText = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeAttr = (s) => escapeText(s).replace(/"/g, "&quot;");

// The inverse of readSvg(): well formed by construction, whatever the tree holds.
export function writeSvg(node) {
  if (node.name === "#text") return escapeText(node.text);
  const attrs = node.attrs.map(([n, v]) => ` ${n}="${escapeAttr(v)}"`).join("");
  if (!node.children.length) return `<${node.name}${attrs}/>`;
  return `<${node.name}${attrs}>${node.children.map(writeSvg).join("")}</${node.name}>`;
}
