// secrets.mjs: the one secret and personal-detail check, shared by the lessons
// script and Update AGENTS.md's memory step. A module, not a command: nothing
// here reads or writes a file.

/** The text with every `code span` blanked, keeping its length. */
export const blankCode = (s) => String(s).replace(/`[^`]*`/g, (m) => " ".repeat(m.length));

// Refused outright, wherever they appear (code spans too): nothing matching
// one of these is ever written to the waiting store or to a lesson file.
export const SECRET_PATTERNS = [
  { name: "private-key-block", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { name: "aws-access-key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: "github-token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/ },
  { name: "slack-token", re: /\bxox[a-z]-[A-Za-z0-9-]{8,}/ },
  { name: "stripe-key", re: /\b[rs]k_live_[A-Za-z0-9]{10,}/ },
  { name: "google-api-key", re: /\bAIza[0-9A-Za-z_-]{35}/ },
  // A digit or capital lets the key hold dashes and underscores anywhere; a long
  // lowercase name such as sk-loading-spinner-container is left alone.
  { name: "sk-key", re: /\bsk-(?:(?=[A-Za-z0-9_-]*[0-9A-Z])[A-Za-z0-9_-]{20,}|(?:[A-Za-z0-9]+-)*[A-Za-z0-9_]{20,})/ },
  { name: "jwt", re: /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/ },
  { name: "url-credentials", re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]*:[^\s/@]+@/i },
  // The keyword may end a longer name (DB_PASSWORD=, dbPassword=, authToken=,
  // AWS_SECRET_ACCESS_KEY=); the \b after it keeps tokenizer: and PASSWORD_FILE= out.
  { name: "assigned-secret", re: /(?:password|passwd|secret(?:[ _-]?(?:access[ _-]?)?key)?|private[ _-]?key|access[ _-]?key|token|api[ _-]?key)\b["'`]?\s*[=:]\s*["'`]?([^\s"'`]{8,})/gi, value: true },
];

// A value after `password =` that only stands in for one: <...>, xxx, ***,
// ..., an environment variable name, or a reference to one.
function placeholder(value) {
  const v = value.replace(/[.,;)]+$/, "");
  if (/^<[^>]*>$/.test(v) || /^\{\{.*\}\}$/.test(v) || /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(v)) return true;
  // Only when the whole value is filler: a real value that merely holds xxx or ... is a value.
  if (/^[x*._-]+$/i.test(v)) return true;
  // A variable's name: all letters, or words joined by `_` (GITHUB_TOKEN,
  // HOME). Uppercase letters mixed with digits (HUNTER2HUNTER2) are a value.
  if (/^[A-Z]+$/.test(v) || /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(v)) return true;
  if (/^(?:process\.env|os\.environ|env)[.[]/.test(v)) return true;
  return false;
}

/** The matched text cut to its first four characters, so output never repeats a secret. */
export const maskPart = (s) => (String(s).length > 4 ? String(s).slice(0, 4) + "…" : String(s));

export function findSecret(text) {
  for (const p of SECRET_PATTERNS) {
    if (p.value) {
      for (const m of String(text).matchAll(p.re)) {
        if (!placeholder(m[1])) return { pattern: p.name, match: m[0] };
      }
      continue;
    }
    const m = String(text).match(p.re);
    if (m) return { pattern: p.name, match: m[0] };
  }
  return null;
}

// Raised for the person to look at, never refused. Never inside a code span.
export const FLAG_PATTERNS = [
  { name: "email", re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g },
  // Ten digits or more, written the way numbers are. A leading + already marks a
  // number, so its groups may be any size; without it they need the shape of
  // area, exchange and line. Dates, versions, hashes and line ranges have neither.
  // No country code starts with 0, and no group starts a real date, so a UTC offset
  // beside a date ("+0100 2026-12-19") is not one either.
  { name: "phone", re: /(?<![\w.+-])(?:\+[1-9]\d{9,14}|\+[1-9]\d{0,2}(?:[ .-]?(?!(?:(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|(?:0?[1-9]|[12]\d|3[01])\.(?:0?[1-9]|1[0-2])\.(?:19|20)\d{2})(?!\d))(?:\(\d{1,4}\)|\d{1,8})){2,5}|(?:1[ .-]?)?(?:\(\d{2,4}\)[ .-]?|\d{2,4}[ .-])\d{3,4}[ .-]\d{3,4})(?![\w-]|\.\d)/g, minDigits: 10 },
  { name: "handle", re: /(?<![\w@.])@[A-Za-z0-9][A-Za-z0-9_-]*/g },
  // A run of capitalized words; the first word of a sentence does not count
  // ("Ask Jane Doe" flags "Jane Doe"), and what is left must be two or more.
  { name: "person-name", re: /\b[A-Z][a-z]+(?: [A-Z][a-z]+)+\b/g, names: true },
];

// The person-name part of a run, without a sentence's first word; null when
// fewer than two words are left.
function namePart(prose, m) {
  let words = m[0].split(" ");
  const before = prose.slice(0, m.index);
  if (!before.trim() || /[.!?:]\s*$/.test(before)) words = words.slice(1);
  return words.length >= 2 ? words.join(" ") : null;
}

/** `{ refused: { pattern, part } | null, flags: [{ pattern, part }] }` for one piece of text. */
export function checkText(text) {
  const s = String(text ?? "");
  const hit = findSecret(s);
  const refused = hit ? { pattern: hit.pattern, part: maskPart(hit.match) } : null;
  // Flags read the masked text, so a flag never shows what the refusal cut
  // (an email flag on the password half of a credential URL).
  const prose = blankCode(hit ? masked(s) : s);
  const flags = [];
  const emails = [];
  for (const f of FLAG_PATTERNS) {
    for (const m of prose.matchAll(f.re)) {
      // An email's own @domain is not a second, handle flag.
      if (f.name === "handle" && emails.some(([a, b]) => m.index >= a && m.index < b)) continue;
      if (f.name === "email") emails.push([m.index, m.index + m[0].length]);
      if (f.minDigits && m[0].replace(/\D/g, "").length < f.minDigits) continue;
      const part = f.names ? namePart(prose, m) : m[0];
      if (part && !flags.some((x) => x.pattern === f.name && x.part === part)) flags.push({ pattern: f.name, part });
    }
  }
  return { refused, flags };
}

// The rest of a token a pattern stopped part way through.
const TOKEN_REST = /^[A-Za-z0-9_+/=-]*(?:\.[A-Za-z0-9_+/=-]+)*/;

/** The text with every secret match, and the rest of its token, cut down by `cut`. */
export function masked(text, cut = maskPart) {
  let s = String(text ?? "");
  // One at a time: the same text may open a longer secret, whose end must go too.
  for (let hit = findSecret(s), guard = 0; hit && guard < 10000; hit = findSecret(s), guard++) {
    const at = s.indexOf(hit.match);
    let end = at + hit.match.length;
    if (/[A-Za-z0-9_-]$/.test(hit.match)) end += TOKEN_REST.exec(s.slice(end))[0].length;
    const whole = s.slice(at, end);
    const short = cut(whole);
    if (short === whole) break;
    s = s.slice(0, at) + short + s.slice(end);
  }
  return s;
}
