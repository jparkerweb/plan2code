// The page's pure logic: what the person answered, and what they asked for, in
// the words those things have to reach the agent as.
//
// Everything here is a pure function of an item and a value. That is the point
// of the file: app.js cannot be loaded outside a browser (it touches `document`
// at module scope and starts a session on import), so any logic that stays in
// it is logic no test can reach. Three defects in this exact code got as far as
// the screen before anyone noticed. It lives here so `node --test` can see it.
//
// No DOM, no `local`, no fetch. If a function in here needs any of those, it
// belongs in app.js instead.

import { NOT_CONNECTED } from "./labels.js";
import { FIXED_REASON, FLOW_SKILLS, SKILLS, isGeneric, labelFor, skillByName, skillFor } from "./skills.js";
import { SPEC_STATES, stateFor } from "./spec-states.js";

/* ----------------------------------------------------- the sent answer */

/**
 * The value an in-flight send carries, or null if it carries no answer.
 *
 * A send can be a note on its own: someone asks a question about the question
 * before answering it. That still goes in `local.sent`, because the note really
 * is on its way, but it must NOT make the page treat the question as answered
 * and lock the form. They have not answered it yet, and locking them out is how
 * an open question becomes unanswerable.
 */
export function sentAnswer(sent) {
  return sent && sent.value ? sent.value : null;
}

/**
 * What the person settled on, for a question that is no longer open.
 *
 * `answer` is what the agent recorded when it settled the question. `submitted`
 * is what the server wrote down the moment Send was pressed. The second exists
 * because the first depends on the agent remembering to do it, and a card that
 * says "Settled" above an empty form is the worst thing this page can show.
 */
export function recordedAnswer(item) {
  const a = item && item.answer && typeof item.answer === "object" ? item.answer : null;
  const s = item && item.submitted && typeof item.submitted === "object" ? item.submitted : null;
  if (!a && !s) return null;
  return { ...(s || {}), ...(a || {}) };
}

/**
 * True when the agent wrote in the item's thread after the person's last send
 * and has not settled it: the question is being asked again, so what they sent
 * belongs back on the form rather than gone.
 */
export function agentRepliedAfterSend(item) {
  const s = item && item.submitted;
  if (!s || typeof s !== "object" || (item.answer && typeof item.answer === "object")) return false;
  const thread = Array.isArray(item.thread) ? item.thread : [];
  return thread.some((m) => m && threadWho(m) === "agent" && (!s.at || !m.at || m.at >= s.at));
}

/**
 * A send the person made that the agent never settled, still sitting on an
 * OPEN question.
 *
 * `local.sent` covers this while the same tab is alive; `submitted` is the
 * server's own record of the send and survives a reload, a resume onto a new
 * port, and a second tab. An open item that carries one, and has had no agent
 * reply since, is "sent, waiting on Plan2Code" — not a question still
 * waiting for them, which is what it reads as when an agent takes the answer
 * and moves on without marking the item settled.
 *
 * Two ways out, both meaning the question is theirs again:
 *
 *   - an agent message in the item's thread AFTER the send means the question
 *     is being asked again — the person gets a live form back, not a locked
 *     record of what they already said;
 *   - a recorded `answer` means the agent did settle it at some point (the
 *     status is just stale or the question was re-asked), so the leftover
 *     `submitted` is the old send, not one in flight.
 */
export function submittedAwaiting(item) {
  const s = item && item.submitted;
  if (!s || typeof s !== "object") return null;
  if (item.answer && typeof item.answer === "object") return null;
  const thread = Array.isArray(item.thread) ? item.thread : [];
  const replied = thread.some((m) => m && threadWho(m) === "agent" && (!s.at || !m.at || m.at >= s.at));
  return replied ? null : s;
}

/**
 * The note (and its attachments) the person last sent on an item, while the
 * agent has yet to say anything after it. The server records it as `sentNote`
 * on every send, so the page can show it in the Notes pane and in the Sent
 * box instead of letting it vanish into a send that shows no sign of arriving.
 * Any agent message from the send onwards, or one with no clock to compare,
 * means it has been picked up. The person's own entries never count: the
 * server writes their note into the thread as it arrives.
 */
export function noteAwaiting(item) {
  const n = item && item.sentNote;
  if (!n || typeof n !== "object") return null;
  const thread = Array.isArray(item.thread) ? item.thread : [];
  const picked = thread.some((m) => m && threadWho(m) === "agent" && (!n.at || !m.at || m.at >= n.at));
  return picked ? null : n;
}

/**
 * Who said a thread entry and what they said. The contract is `{ who, text }`
 * and the server lifts anything else into it, but sessions written before that
 * hold `{ from, md }` replies, which would otherwise draw as empty bubbles.
 */
export function threadWho(m) {
  return m && (m.who || m.from || m.role) === "user" ? "user" : "agent";
}

export function threadText(m) {
  if (!m) return "";
  for (const k of ["text", "md", "body", "content"]) if (typeof m[k] === "string" && m[k].trim()) return m[k];
  return "";
}

/* -------------------------------------------------------------- labels */

// A key worth showing: one or two letters or digits (A, 2) a person can say
// back in the terminal. A word key (commit-first, yes) is an id for the agent,
// and as a chip beside its own label it is noise.
export function showKey(k, text) {
  if (k == null) return false;
  const key = String(k);
  return /^[A-Za-z0-9]{1,2}$/.test(key) && key.toLowerCase() !== String(text || "").trim().toLowerCase();
}

export function optionLabel(item, k) {
  const o = ((item && item.options) || []).find((x) => x.k === k);
  if (!o) return String(k);
  return showKey(o.k, o.text) ? `${o.k} · ${o.text}` : o.text;
}

export function verdictLabel(item, id) {
  const list = (item && item.verdicts) || [
    { id: "approve", label: "Looks good, go ahead" },
    { id: "changes", label: "I want changes" },
  ];
  const v = list.find((x) => x.id === id);
  return v ? verdictText(v) : String(id);
}

// A verdict's button text. `label` is the contract; `text` is what menu
// options use, and an agent that borrows it must not get blank buttons.
export function verdictText(v) {
  return v.label || v.text || v.id;
}

export const CHECK_STATE_LABEL = {
  done: "All done",
  blocked: "I am stuck",
  help: "I need help",
  defer: "Later",
};

/**
 * The answer as lines to show back, in the page's words rather than the
 * agent's shorthand: "A · Run the setup first", not "a".
 */
export function answerLines(item, v) {
  const out = [];
  if (!v) return out;
  if (v.skipped) out.push("Skipped");
  if (v.k) out.push(optionLabel(item, v.k));
  if (Array.isArray(v.ks)) for (const k of v.ks) out.push(optionLabel(item, k));
  // A card that opened ticked can be sent with nothing ticked: say so, so the
  // settled card is not blank. Other multis keep their record as it was.
  if (item && Array.isArray(v.ks) && v.ks.length === 0 && !v.skipped && startsTicked(item)) {
    out.push("None ticked");
  }
  if (typeof v.yes === "boolean") out.push(v.dontAsk ? "Don't ask again" : v.yes ? item.yesLabel || "Yes" : item.noLabel || "No");
  if (typeof v.ok === "boolean") {
    out.push(v.ok ? item.yesLabel || "Yes, that is right" : item.noLabel || "Not quite");
  }
  if (v.verdict) out.push(verdictLabel(item, v.verdict));
  if (v.state) out.push(CHECK_STATE_LABEL[v.state] || String(v.state));
  if (Array.isArray(v.done) && v.done.length) {
    out.push(`Steps done: ${v.done.map((n) => n + 1).join(", ")}`);
  }
  if (Array.isArray(v.rows) && v.rows.length) {
    out.push(item && item.kind === "list" && listUntouched(item, v.rows) ? "Kept as it is" : `${v.rows.length} steps, in the order you set`);
  }
  if (item && item.kind === "lessons") out.push(...lessonLines(item, v));
  if (item && item.kind === "sort") out.push(...sortLines(item, v));
  return out;
}

/* ------------------------------------------------------ the sort card */

// A choice's words on the button. `repo` moves the note into the file picked
// in the row's spot picker.
export const SORT_CHOICE_WORDS = {
  repo: "Move into the repo",
  personal: "Personal",
  leave: "Leave",
  delete: "Delete",
  soften: "Soften",
  keep: "Keep hard",
  "leave-for-now": "Leave for now",
  reword: "Reword",
};
// Only these start selected when they are the suggestion: nothing that deletes
// or rewrites words is picked until the person clicks it (FR-13).
const SORT_STARTS_PICKED = new Set(["repo", "personal", "leave", "leave-for-now"]);
// The choices that place words in a file the person names.
export const SORT_PLACED = new Set(["repo", "reword"]);

/** The choice a row starts on, or "". A secret row starts only on Leave; a flagged one on Personal. */
export function sortStart(row) {
  const choices = row.choices || [];
  // Any other pick keeps only the cut text, and the note goes.
  if (row.secret) return row.suggested === "leave" && choices.includes("leave") ? "leave" : "";
  if (row.flag && choices.includes("personal")) return "personal";
  return SORT_STARTS_PICKED.has(row.suggested) && choices.includes(row.suggested) ? row.suggested : "";
}

/** The whole note: its first lines and whatever the card holds past them. */
export const sortFullText = (row) => [row.text, row.more].filter(Boolean).join("\n");

/** What a row's editable box starts from: Soften the proposal, Keep hard the reason, Reword the words. */
export function sortBoxStart(row, choice) {
  if (choice === "soften") return row.proposal || "";
  if (choice === "keep") return row.reason || "";
  return sortFullText(row);
}

/** The row's pick: what the person chose, "" for none, else how it opened. */
export function sortPick(row, draft) {
  const picked = draft.picks[row.id];
  // A choice a re-posted row no longer offers is no pick.
  return picked === undefined || (picked && !(row.choices || []).includes(picked)) ? sortStart(row) : picked;
}

/** The spot a row is set to, the person's pick over the card's. */
export const sortSpot = (row, draft) => (draft.spots[row.id] === undefined ? row.spot || "" : draft.spots[row.id]);

/**
 * One row's decision as the reply carries it, and what it still lacks ("" when
 * nothing does). Null for a row with no choice.
 */
export function sortDecision(row, draft) {
  const choice = sortPick(row, draft);
  if (!choice) return null;
  const d = { id: row.id, choice };
  let missing = "";
  if (SORT_PLACED.has(choice)) {
    const spot = sortSpot(row, draft);
    if (spot) d.spot = spot;
    else missing = "a place for it";
  }
  if (choice === "reword" || choice === "soften" || choice === "keep") {
    const typed = (draft.texts[row.id] || {})[choice];
    const words = String(typed === undefined ? sortBoxStart(row, choice) : typed).trim();
    if (!words) missing = missing || (choice === "keep" ? "the reason to keep it hard" : "the new wording");
    else d[choice === "keep" ? "reason" : "text"] = words;
  }
  return { decision: d, missing };
}

/** A row's first words, short enough to name it on one line. */
export function sortName(row) {
  const first = String((row && (row.text || row.id)) || "").split("\n")[0];
  return first.length > 60 ? first.slice(0, 57).trimEnd() + "..." : first;
}

/**
 * The whole answer the draft stands for: `sorted` once every row has a choice
 * and nothing is missing, else null with what is still to do.
 */
export function sortAnswer(item, draft) {
  const sorted = [];
  let open = 0;
  let missing = "";
  for (const row of item.rows || []) {
    const got = sortDecision(row, draft);
    if (!got) {
      open++;
      continue;
    }
    if (got.missing && !missing) missing = `“${sortName(row)}” needs ${got.missing}.`;
    sorted.push(got.decision);
  }
  return { sorted: open || missing ? null : sorted, open, missing };
}

/** Whether staged picks still cover exactly the card's rows, choices and spots. */
export function sortStillFits(item, sorted) {
  const rows = new Map((item.rows || []).map((r) => [r.id, r]));
  return (
    sorted.length === rows.size &&
    sorted.every((d) => (rows.get(d.id)?.choices || []).includes(d.choice) && (!d.spot || (item.spots || []).includes(d.spot)))
  );
}

/** The sort card's answer as lines, one per row. */
export function sortLines(item, v) {
  if (!v || !Array.isArray(v.sorted)) return [];
  const rows = new Map((Array.isArray(item && item.rows) ? item.rows : []).map((r) => [r.id, r]));
  return v.sorted.map((d) => {
    const word =
      d.choice === "repo" ? `Move to ${d.spot}` :
      d.choice === "reword" ? `Reword and move to ${d.spot}` :
      d.choice === "personal" ? "Move to the personal file" :
      SORT_CHOICE_WORDS[d.choice] || d.choice;
    return `${word}: ${sortName(rows.get(d.id) || { id: d.id })}`;
  });
}

/**
 * What the agent reads for the sort card: a line per row, then every pick on
 * one `Sorted:` line as JSON, then the person's note.
 */
export function sortReply(item, v) {
  if (!v) return "";
  const lines = sortLines(item, v);
  if (Array.isArray(v.sorted)) lines.push(`Sorted: ${JSON.stringify(v.sorted)}`);
  if (v.text) lines.push(v.text);
  return lines.join("\n");
}

/* ------------------------------------------------------ the lessons card */

// The choice that keeps a row as it stands, per row type (FR-15). A refused
// row cannot take it until it is reworded.
export const LESSON_KEEP_WORD = { lesson: "Keep", doubt: "Keep", gone: "Keep", "agents-fix": "Apply", tidy: "Apply", "log-line": "Move", area: "Create" };
// The choices that open the row for editing.
export const LESSON_EDIT_WORDS = new Set(["Reword", "Reword and move", "Rename"]);
// The edit word per row type: what a refused row's keep word goes back to.
export const LESSON_EDIT_WORD = { lesson: "Reword", doubt: "Reword", gone: "Reword", "agents-fix": "Reword", tidy: "Reword", "log-line": "Reword and move", area: "Rename" };
// The first ask's answers, as the agent reads them.
export const FIRST_ASK_WORDS = { yes: "Switch Learning on", no: "Not for this project" };

/** The field a row's edit must fill, and the label that names it. */
export function lessonEditField(row) {
  if (row && row.type === "agents-fix") return { key: "after", label: "The new wording" };
  if (row && row.type === "area") return { key: "name", label: "The area's name" };
  if (row && row.type === "log-line") return { key: "lessons", label: "The lesson" };
  return { key: "text", label: "The lesson" };
}

// The lessons a failure log line would become, or the line itself when the
// list gave none (a refused line comes masked and with none).
const logLessons = (row) => (Array.isArray(row.lessons) && row.lessons.length ? row.lessons.map(String) : [row.text || ""]);

/**
 * The edit fields' first values: the row as it stands, or its text replaced by
 * `prefill` (a suggested wording) when one is given.
 */
export function lessonEditStart(row, prefill) {
  const given = typeof prefill === "string" && prefill.trim() ? prefill : null;
  if (row.type === "agents-fix") return { after: given ?? lessonOriginal(row) };
  if (row.type === "area") return { name: given ?? lessonOriginal(row), paths: [...(row.paths || [])] };
  if (row.type === "log-line") return { lessons: given ? [given] : logLessons(row), why: row.why || "", area: row.area || "" };
  if (row.type === "tidy") return { text: given ?? lessonOriginal(row), why: row.wordingWhy || "", area: row.area || "" };
  return { text: given ?? lessonOriginal(row), why: row.why || "", area: row.area || "" };
}

/**
 * The row's own words, the ones its edit starts from and is compared with to
 * tell whether it was reworded. A log line's lessons are joined by newlines.
 */
export function lessonOriginal(row) {
  if (row.type === "agents-fix") return row.after || row.text || "";
  if (row.type === "area") return row.name || row.text || "";
  if (row.type === "log-line") return logLessons(row).join("\n");
  // A tidy row's words are the new wording, not the sentence describing the change.
  if (row.type === "tidy") return row.wording || "";
  return row.text || "";
}

/**
 * The agent's suggestion for a row (Ask for suggestions): `{ choice, text, why }`
 * from either form `suggested` takes, a bare choice word or an object. The
 * words are kept only for a choice that opens an edit; null without one.
 */
export function lessonSuggestion(item, row) {
  const all = item && item.suggested && typeof item.suggested === "object" ? item.suggested : null;
  const given = all && row ? all[row.id] : null;
  if (typeof given === "string") return { choice: given, text: "", why: "" };
  if (!given || typeof given !== "object" || typeof given.choice !== "string") return null;
  const edit = LESSON_EDIT_WORDS.has(given.choice);
  const words = (v) => (edit && typeof v === "string" && v.trim() ? v.trim() : "");
  return { choice: given.choice, text: words(given.text), why: words(given.why) };
}

/** The edit's words in the same form as lessonOriginal, or the original when untouched. */
function lessonTyped(row, edit) {
  const field = lessonEditField(row).key;
  if (field === "lessons") return Array.isArray(edit.lessons) ? edit.lessons.map((t) => String(t).trim()).join("\n") : lessonOriginal(row);
  return typeof edit[field] === "string" ? edit[field].trim() : lessonOriginal(row);
}

/** Whether a row's edit changed its words. */
export function lessonReworded(row, edit = {}) {
  return lessonTyped(row, edit) !== lessonOriginal(row);
}

/**
 * One decision as lessons.mjs decide takes it: `{ id, choice }` plus what the
 * choice needs from the row's edits (`edit`, the person's typed values). A
 * refused row kept after a reword goes as a Reword, since its words changed.
 * Only values that differ from the row are sent for an area's paths or a
 * lesson's area; `why` goes whenever it is not empty or was emptied. A log
 * line's "Reword and move" goes as `lessons: [{ text, why?, area? }]`; the
 * agent adds each `about` (End step 6).
 */
export function lessonDecision(row, choice, edit = {}) {
  const typed = lessonTyped(row, edit);
  const keepWord = LESSON_KEEP_WORD[row.type];
  let pick = choice;
  if (row.refused && choice === keepWord && typed !== lessonOriginal(row)) pick = LESSON_EDIT_WORD[row.type];
  const d = { id: row.id, choice: pick };
  if (!LESSON_EDIT_WORDS.has(pick)) return d;
  if (row.type === "agents-fix") return { ...d, after: typed };
  if (row.type === "area") {
    const out = { ...d, name: typed };
    if (Array.isArray(edit.paths)) {
      const paths = edit.paths.map((p) => String(p).trim()).filter(Boolean);
      if (paths.join(",") !== (row.paths || []).join(",")) out.paths = paths;
    }
    return out;
  }
  const baseWhy = row.type === "tidy" ? row.wordingWhy || "" : row.why || "";
  const why = typeof edit.why === "string" ? edit.why.trim() : baseWhy;
  const area = typeof edit.area === "string" && edit.area && edit.area !== (row.area || "") ? edit.area : "";
  if (row.type === "log-line") {
    const texts = typed.split("\n");
    return { ...d, lessons: texts.map((text) => ({ text, ...(why ? { why } : {}), ...(area ? { area } : {}) })) };
  }
  const out = { ...d, text: typed };
  // An emptied Why is sent as "", so decide does not keep the old one.
  if (why || (typeof edit.why === "string" && baseWhy)) out.why = why;
  if (area) out.area = area;
  return out;
}

/** What is still missing before a row's decision can go, or "" when nothing is. */
export function lessonMissing(row, decision) {
  if (!decision || !LESSON_EDIT_WORDS.has(decision.choice)) return "";
  const { key, label } = lessonEditField(row);
  if (key === "lessons") {
    const list = Array.isArray(decision.lessons) ? decision.lessons : [];
    return list.length && list.every((l) => String((l && l.text) || "").trim()) ? "" : label;
  }
  return String(decision[key] || "").trim() ? "" : label;
}

/** The words one decision reads as: "Keep: <text>", "Reword: <new text>", "Apply: <file>". */
export function lessonDecisionLine(row, d) {
  const shown =
    d.choice === "Apply" && !(row && row.type === "tidy")
      ? (row && row.file) || "AGENTS.md"
      : Array.isArray(d.lessons)
        ? d.lessons.map((l) => (l && l.text) || "").join(" / ")
        : d.after || d.name || d.text || (row ? (row.type === "area" ? row.name || row.text : row.text) : "") || d.id;
  return `${d.choice}: ${shown}`;
}

/**
 * The lessons card's answer as lines: one per decision, then how many were
 * left waiting; or the first ask's answer.
 */
export function lessonLines(item, v) {
  if (!v) return [];
  if (v.firstAsk === "yes" || v.firstAsk === "no") return [FIRST_ASK_WORDS[v.firstAsk]];
  if (!Array.isArray(v.decisions)) return [];
  const rows = Array.isArray(item && item.rows) ? item.rows : [];
  const byRow = new Map(rows.map((r) => [r.id, r]));
  const out = v.decisions.map((d) => lessonDecisionLine(byRow.get(d.id), d));
  const left = rows.filter((r) => !v.decisions.some((d) => d.id === r.id)).length;
  if (left) out.push(`${left} left waiting`);
  else if (!out.length) out.push("Nothing chosen");
  return out;
}

/**
 * What the agent reads for the lessons card: the lines above, and the
 * decisions exactly as lessons.mjs decide takes them, on one `Decisions:`
 * line, so the console and the terminal write the same decisions file.
 */
export function lessonsReply(item, v) {
  if (!v) return "";
  if (!Array.isArray(v.decisions)) return [...lessonLines(item, v), ...(v.text ? [v.text] : [])].join("\n");
  const rows = Array.isArray(item && item.rows) ? item.rows : [];
  const byRow = new Map(rows.map((r) => [r.id, r]));
  const left = rows.filter((r) => !v.decisions.some((d) => d.id === r.id)).length;
  // The count leads, so each decision starts a line of its own under the card's title.
  const lines = [`${v.decisions.length} decided${left ? `, ${left} left waiting` : ""}`];
  for (const d of v.decisions) lines.push(lessonDecisionLine(byRow.get(d.id), d));
  lines.push(`Decisions: ${JSON.stringify(v.decisions)}`);
  if (v.text) lines.push(v.text);
  return lines.join("\n");
}

/**
 * A single-choice answer, which is one thing or the other and never both.
 *
 * Picking an option and then writing "none of these, because…" used to send
 * both, joined, with the pick first: an answer that argued with itself. The
 * rule lives here rather than in the two click handlers that apply it, so it
 * is one statement that a test can hold to.
 *
 * Returns null when there is nothing to stage, which is what "they have not
 * answered yet" looks like everywhere else in the page.
 */
export function choiceAnswer({ k, text } = {}) {
  if (k) return { type: "answer", kind: "choice", k };
  const said = String(text || "").trim();
  return said ? { type: "answer", kind: "choice", text: said } : null;
}

/* -------------------------------------------------------- the brief ask */

/**
 * The words a brief request reaches the agent as.
 *
 * This is not an answer, but it is the same kind of thing and it belongs to the
 * same rule: a string the agent parses, so it has to be exactly right, so it
 * has to be somewhere a test can see it. `range` is the Pathfinder brief
 * playbook's own grammar -- `today`, `this week`, `since <YYYY-MM-DD>`, `full`.
 */
export function briefPhrase(range) {
  const r = String(range || "today").trim();
  if (r === "full") return "Write a full brief.";
  if (r.startsWith("since ")) return `Write a brief covering everything ${r}.`;
  return `Write a brief for ${r}.`;
}

/* ---------------------------------------------------- the autofill text */

// A placeholder is a suggestion nobody can edit, and it vanishes the moment you
// type. On a question whose example is most of a good answer, retyping it is
// busywork, so offer it as a value instead. The lead-in ("For example:") is the
// agent talking about the example, not part of it, so it is stripped.
//
// Two rules keep the stripping from mangling a real answer:
//
//   The lead-in must be FOLLOWED by a separator. Without that, "Egypt office"
//   loses its "Eg" and "Exampled output" loses its "Example".
//
//   A bare hyphen only separates when it has space around it. "For example - a"
//   is a lead-in; the hyphen in "example-name-here" is part of the name, and a
//   kebab-case suggestion must survive intact for a field with a `pattern`.
//
// "Say" is deliberately not in the list: "Say when you need it by" is a
// question far more often than it is a preamble.
const EXAMPLE_LEAD =
  /^\s*(?:for\s+(?:example|instance)|examples?|such\s+as|e\.?\s?g\.?|i\.?\s?e\.?)(?:\s+-\s+|\s*[:,.]\s*|\s+)/i;

/**
 * The placeholder, as a value someone could accept as their own answer.
 * Empty string when there is nothing worth offering.
 */
export function suggestionFrom(item) {
  const raw = String((item && item.placeholder) || "").trim();
  if (!raw) return "";
  const stripped = raw.replace(EXAMPLE_LEAD, "").trim();
  if (!stripped) return "";
  // Recapitalize only when a lead-in was actually removed, and never on a
  // field with a shape to match: "audit-export" must not become "Audit-export".
  if (stripped !== raw && !item.pattern && /^[a-z]/.test(stripped)) {
    return stripped[0].toUpperCase() + stripped.slice(1);
  }
  return stripped;
}

/* ------------------------------------------------------ the hand-off */

// The badge each workflow wears. Shared with the server, which writes it into
// the page it serves so the first paint already names the session instead of
// flashing a placeholder until the script arrives. Derived from skills.js.
export const WORKFLOW_LABEL = Object.fromEntries(FLOW_SKILLS.map((s) => [s.workflow, s.label]));

export function workflowLabel(workflow) {
  return labelFor(workflow) || workflow || "Session";
}

// The workflows that ship the console (install.js bundles it into every
// skill as `additionalReferences`). Any other next step has no browser page
// to open, and asking for one would send the next session looking for
// something that is not there. Derived from skills.js: every entry is one.
export const CONSOLE_WORKFLOWS = FLOW_SKILLS.map((s) => s.command).filter(Boolean);

// Rides on the end of the command as part of the skill's argument. Every
// console skill takes it as a one-session cue for the web console, ahead of
// the person's saved default. It must stay clear of "brief", "recap" and "minutes":
// pathfinder reads any of those in its argument as a request for a brief.
export const CONTINUE_IN_CONSOLE = "--web";

// The long form the skills still accept. A command that carries it is copied
// with the flag instead, which is shorter and reads as the parameter it is.
const CONSOLE_SENTENCE = /\s*Use the web console for this session\.?/gi;

/**
 * What the Copy button on the finished screen puts on the clipboard.
 *
 * Someone who worked the whole session in the browser should land back in the
 * browser, even when their saved default is the terminal. The
 * `--web` flag goes on the same line as the command, because what follows a
 * slash command is its argument, and a pasted second line is not reliably that.
 * A command written with the long sentence is copied with the flag instead.
 *
 * `fin.console` overrides the inference either way; otherwise it follows from
 * whether the next step is a workflow that has a console at all.
 */
export function handoffText(fin) {
  const raw = String((fin && fin.command) || "").trim();
  if (!raw) return "";
  const cmd = raw.replace(CONSOLE_SENTENCE, "").trim();
  const capable =
    typeof fin.console === "boolean"
      ? fin.console
      : cmd !== raw || CONSOLE_WORKFLOWS.some((w) => cmd === w || cmd.startsWith(w + " "));
  // An agent that already wrote the flag should not get it twice.
  if (!capable || /(^|\s)--web\b/.test(cmd)) return cmd;
  return `${cmd} ${CONTINUE_IN_CONSOLE}`;
}

/**
 * A finish is a pause when its headline says so. There is no flag to read:
 * the stop playbook asks the agent to write "a headline that says it is
 * paused rather than done", so the page reads the same words the person
 * does. A session that ends on its own says nothing of the sort.
 */
export function finishPaused(fin) {
  return /^\s*paused\b/i.test(String((fin && fin.headline) || ""));
}

// The line a finished session shows when it has nothing left to run. Split so
// the page can render the backticked command as code; joined with a space they
// read as one sentence.
export const ALL_DONE_LEAD = "All done, nothing left to run.";
// In place of the lead when a next slice waits: there is something left to run.
export const SLICE_DONE_LEAD = "This slice is finished.";
export const ALL_DONE_REST = "To start something else, run `/plan2code` in a new conversation to open the dashboard.";
// The same line for the desktop app: there is no separate "new conversation"
// to paste this into, only the one terminal panel the agent already runs in.
export const ALL_DONE_REST_IN_APP = "To start something else, paste `/plan2code` into the terminal panel below to open the dashboard.";
export const DASHBOARD_COMMAND = "/plan2code";

// The finish of an ended session, above its command: nothing on the page can
// reach an agent any more, so the way on is a new conversation.
export const ENDED_LINE = "This session has ended. To carry on, run this in the terminal, in a new conversation:";
// The same under the app, whose terminal panel runs the agent itself.
export const ENDED_LINE_IN_APP = "This session has ended. To carry on, paste this into the terminal panel below:";

/**
 * Which hand-off a finish gets: a pause always offers its resume command, a
 * finish with a command offers it as the next step, and one without has
 * nothing left to run.
 */
export function handoffShape(fin) {
  if (finishPaused(fin)) return "paused";
  return String((fin && fin.command) || "").trim() ? "next" : "all-done";
}

/* ------------------------------------------------------------ stopping */

// What a stop request reads as, the way a typed message would. It goes to the
// agent as part of `reply`, so the same caution applies as to the hand-off
// sentence: nothing Pathfinder would read as asking for a brief.
export const STOP_REPLY = "Stop here and save my place, so I can pick this up later.";

// The same request, with a handoff note written first. Same plain voice: the
// reply is read by the agent, and a word like "brief" would send Pathfinder
// off to write one.
export const STOP_HANDOFF_REPLY = "Stop here, save my place and write a handoff, so the dashboard can pick this up later.";

/** The `__stop` action; `handoff: true` only when the handoff choice was pressed. */
export function stopAction({ handoff } = {}) {
  return handoff ? { i: "__stop", type: "stop", handoff: true } : { i: "__stop", type: "stop" };
}

/**
 * Why a session-level button (Stop, Dashboard) cannot be
 * pressed right now, or null when it can. Both wait for the person's turn:
 * while Plan2Code has the ball it may be halfway through writing their last
 * answers into the files, and a request landing then is how a question ends up
 * half recorded. `waiting` is the caller's "the agent is working or a reply is
 * owed, and it has not gone adrift" -- an agent that has stopped checking in
 * never replies, and a button grayed out forever would lock the person in. An
 * uncollected send still blocks even then, because the server takes one at a
 * time.
 */
export function turnGate({ gone = false, pendingResult = false, waiting = false } = {}) {
  if (gone) return "gone";
  if (pendingResult) return "pending";
  if (waiting) return "waiting";
  return null;
}

// What the top bar's Back to the dashboard button reads as to the agent. It
// goes in `reply` like the stop, so the same caution applies: nothing
// Pathfinder would read as asking for a brief.
export const HOME_REPLY = "Save my place and take me back to the dashboard, right here in this session.";

const HOME_TITLES = {
  gone: NOT_CONNECTED,
  pending: "Your last answers are still being picked up. You can leave once they have been.",
  waiting: "Plan2Code is working on your answers. You can leave once it replies.",
};

// Why the Dashboard button is off where it used to be hidden: each says what
// is going on and what to do instead, since a grayed button with no reason
// reads as broken.
export const HOME_OFF_TITLES = {
  stopping: "A stop is under way. Its screen says when your place is saved and how to pick it up.",
  paused: "This session is stopped. To pick it up, run the resume command on this page.",
  gone: "Not connected to Plan2Code. Run /plan2code in a new conversation to open the dashboard.",
  closed: "This session has closed. Run /plan2code in a new conversation to open the dashboard.",
  // Inside the desktop app there is no new conversation to run it in: the
  // app's bar reconnects, and the terminal panel takes the command.
  goneApp: "Not connected to Plan2Code. Reconnect the console from the app's bar.",
  closedApp: "This session has closed. Paste /plan2code into the terminal panel below to open the dashboard.",
};

/**
 * The top bar's Back to the dashboard button. Hidden only on the dashboard
 * itself (or with no workflow), and on an ended session, where nothing can
 * take the press: everywhere else it stays in its place, so the
 * buttons after it never slide. Mid-workflow it is pressable on the person's
 * turn, like Stop. On a finished screen it is live when the finish offers the
 * way home (`offered`, the page's dashboardLive()) and nothing is in flight;
 * otherwise it is off, with a title that says why and what to do. Once
 * pressed it waits for the page to turn, unless the agent has gone adrift:
 * then it comes back, and a second press is safe because the server refuses
 * a duplicate while the first is uncollected.
 */
export function homeButtonState({ workflow, ended = false, finished = false, offered = false, paused = false, inApp = false, stopping = false, homeward = false, adrift = false, warned = false, ...turn } = {}) {
  // An ended session has nobody to take the press: nothing to draw.
  if (!workflow || workflow === "dashboard" || ended) return { hidden: true, disabled: true, title: "" };
  const off = (title) => ({ hidden: false, disabled: true, title });
  if (finished) {
    if (paused) return off(HOME_OFF_TITLES.paused);
    if (turn.gone) return off(inApp ? HOME_OFF_TITLES.goneApp : HOME_OFF_TITLES.gone);
    if (!offered) return off(inApp ? HOME_OFF_TITLES.closedApp : HOME_OFF_TITLES.closed);
    if (turn.pendingResult) return off(HOME_TITLES.pending);
    return { hidden: false, disabled: false, title: "Back to the dashboard, right here in this session." };
  }
  if (stopping) return off(HOME_OFF_TITLES.stopping);
  if (homeward && !adrift) return { hidden: false, disabled: true, title: "Opening the dashboard…" };
  const gate = turnGate(turn);
  return {
    hidden: false,
    disabled: Boolean(gate),
    // With a stop warning up, the work since the last save is what leaving
    // loses: the tooltip says so rather than promising a saved place.
    title: gate ? HOME_TITLES[gate] : warned ? "Back to the dashboard. Work since the last save is not kept." : "Back to the dashboard. Your place is saved first.",
  };
}

/**
 * The resume command the PAGE can offer when the agent cannot: it stopped
 * listening, or went away without posting a finish. Built only from what the
 * session state says, never guessed.
 *
 * Pathfinder resumes from its folder, so it needs `specDir` (`specs/<idea>`),
 * which the workflow posts once the folder exists. Without one the bare
 * command still works: Pathfinder asks which idea. Planning finds its own
 * draft and takes no path. The implementation steps, Revision and
 * Finalization take the spec's overview.md, and without it they ask which
 * spec (or find the only one). A quick task keeps nothing on disk to resume
 * from, so its command starts it again.
 */
export function resumeCommand({ workflow, specDir } = {}) {
  const raw = String(specDir || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
  // Only a real relative specs/ path. Anything else would be run verbatim by
  // someone with no way to tell it was wrong.
  const dir = /^specs\/[a-z0-9][a-z0-9._-]*$/i.test(raw) ? raw : "";
  // What follows the command is the entry's `resume` (skills.js). A workflow
  // the console does not know (an old session's, or an agent-less one like
  // setup, which has no command) resumes as Pathfinder. A generic one (a local
  // skill) goes back to the dashboard, where its card is.
  let entry = skillFor(workflow);
  if (!entry || !entry.command) entry = isGeneric(workflow) ? { command: DASHBOARD_COMMAND } : skillFor("pathfinder");
  if (dir && entry.resume === "overview") return `${entry.command} ${dir}/overview.md`;
  if (dir && entry.resume === "folder") return `${entry.command} ${dir}/pathfinder`;
  return entry.command;
}

/* ------------------------------------------------ after a build is done */

// What the two buttons on a finished build's hand-off reach the agent as. They
// go in `reply` like any typed message, so the same caution applies as to the
// other session phrases: plain words, nothing Pathfinder would read as a brief.
export const REVIEW_REPLY =
  "Review what was just built before I go: run the focused code review on this session's changes, here on the page.";
export const DONE_REPLY = "No review, thanks. I am done: close the session.";
export const DASHBOARD_REPLY = "Take me back to the dashboard, right here in this session.";
export const COMMIT_REPLY = "Commit what was just built: open Git's commit flow, right here in this session.";
export const CHANGELOG_REPLY = "Update the CHANGELOG before I commit: open Changelog, right here in this session.";

// Shown under the Back to the dashboard button: the press picks up in the same
// conversation, which carries a long skill's context into the next one.
export const DASHBOARD_NOTE =
  "This picks up in the same conversation. That's fine after a quick or small skill; after a long one, type `/clear` in your terminal and run `/plan2code` for a clean start.";
// Under the app, a clean start is New Session, not typing `/clear` by hand:
// it also leaves the dashboard a handoff brief of where this step left off.
export const DASHBOARD_NOTE_IN_APP =
  "This picks up in the same conversation. That's fine after a quick or small skill; after a long one, press New Session at the top of the window for a clean start instead.";

/**
 * Whether a finish offers the way back to the dashboard. The agent opts in
 * with `finish.dashboard: true`, so a skill that predates the button never
 * shows one nobody answers; a pause never offers it.
 */
export function dashboardOffer(fin) {
  return Boolean(fin && fin.dashboard === true && !finishPaused(fin));
}

/**
 * Whether a finish offers to commit what was just built from this page. The
 * agent opts in with `finish.commit: true` on a build that ended with a git
 * command; the press starts Git's commit flow in the same session, as the dashboard's
 * card does. A pause never offers it.
 */
export function commitOffer(fin) {
  return Boolean(fin && fin.commit === true && !finishPaused(fin));
}

/**
 * Whether a finish offers to update the CHANGELOG before the commit. The agent
 * opts in with `finish.changelog: true` on a finished quick task or finalize;
 * the press opens Changelog in the same session, whose "Commit this now?" yes
 * carries on to Git. A pause never offers it.
 */
export function changelogOffer(fin) {
  return Boolean(fin && fin.changelog === true && !finishPaused(fin));
}

/**
 * The skill a finish's next step names, when it is one the page can start in
 * this session: `{ skill, workflow, spec }`, or null. The agent writes nothing
 * new for it. The command's leading `/plan2code-...` is looked up in skills.js
 * (a trailing `--web` and any other argument are ignored), and `spec` is the
 * `specs/<name>` folder the command mentions, when it does. A pause, the
 * dashboard's own `/plan2code` and any command that is not a skill (a git
 * commit) offer nothing.
 */
export function continueOffer(fin) {
  if (!fin || finishPaused(fin)) return null;
  const first = String(fin.command || "").trim().split(/\s+/)[0];
  if (!first.startsWith("/")) return null;
  const entry = skillByName(first.slice(1));
  if (!entry || entry.workflow === "dashboard") return null;
  const match = /(?:^|[\s"'])(specs\/[A-Za-z0-9][A-Za-z0-9._-]*)(?=[/\s"']|$)/.exec(String(fin.command));
  return { skill: entry.skill, workflow: entry.workflow, spec: match ? match[1] : undefined };
}

/**
 * The next slice a finished finalize leaves behind (`finish.nextSlice`, the
 * folder `next-slice` wrote), as a launch of Plan shaped like continueOffer()'s,
 * or null. A pause offers nothing.
 */
export function nextSliceOffer(fin) {
  if (!fin || finishPaused(fin) || !fin.nextSlice) return null;
  return { skill: "plan2code-1-plan", workflow: "plan", spec: fin.nextSlice };
}

/** What Continue here reaches the agent as: a launch's sentence, naming the skill. */
export function continueReply(offer) {
  const entry = SKILLS.find((s) => s.skill === offer.skill);
  const card = entry && entry.card ? entry.card.title : entry ? entry.name : offer.skill;
  return launchReply({ title: card, command: entry ? entry.command : `/${offer.skill}` }, offer.spec ? { dir: offer.spec } : null);
}

/**
 * Whether a finish carries the offer to review what was just built. The agent
 * posts `finish.review` as `true` or as `{ "label": "..." }` on a finished
 * quick task (an implementation phase offers the review earlier, as a verdict
 * on its sign-off card).
 */
export function reviewOffer(fin) {
  const r = fin && fin.review;
  if (!r) return null;
  const label = typeof r === "object" && typeof r.label === "string" ? r.label.trim() : "";
  return { label: label || "Review what was just built" };
}

/**
 * One offer button on a finish (review, done, commit, changelog, dashboard, launch). A press of
 * any of them is the session's one answer, so it locks every button until the
 * finish goes away, not just until the agent collects the send: `asked` is
 * the pressed one, which keeps its "requested…" label. On an ended session
 * (`ended`) every one is off: nothing is left to take a press.
 */
export function afterFinishButton(afterBuild, kind, pendingResult, ended = false) {
  if (ended) return { asked: false, disabled: true };
  return { asked: afterBuild === kind, disabled: Boolean(afterBuild) || Boolean(pendingResult) };
}

/* ------------------------------------------------------- the dashboard */

// The skills the dashboard offers, in the order it offers them. The page owns
// this list rather than the session state: the catalog is product UI, fixed
// for everyone, and the alternative — the agent posting it — would put a dozen
// cards of boilerplate through the patch channel every time the menu opened.
// `menu` in the state can still say what the agent knows: a `recommend` skill
// to highlight and a `details` line per card ("Phase 2 of 4 is next").
//
// `workflow` is the name the skill resumes the session under: the dashboard
// hands its session over, and this is what turns the page into that skill's
// console. A test holds this list against the skills install.js builds, so a
// new skill cannot ship without a card here.
export const CATALOG_GROUPS = [
  { id: "setup", title: "First, the project" },
  { id: "pipeline", title: "The steps, in order" },
  { id: "extra", title: "Useful any time" },
];

// `spec: true` marks the cards that take a spec folder as their target: when
// the picker has a spec selected, its `dir` rides along in the `__launch`
// action so the launched skill knows which spec it was picked for. Derived from
// skills.js: the entries with a card, in their order, each card's fields
// beside the skill's name, command and workflow.
export const SKILL_CATALOG = FLOW_SKILLS.filter((s) => s.card).map((s) => ({
  skill: s.skill,
  command: s.command,
  workflow: s.workflow,
  ...(s.review ? { review: s.review } : {}),
  ...(s.loop ? { loop: s.loop } : {}),
  ...s.card,
}));

export const OUTSIDE_APP_LINE = "Runs only in the Plan2Code desktop app.";
export const LOOP_RUNNING_LINE = "A loop is running. Stop it from the banner at the top of the window first.";

// The app-only entry a card's Loop box opens the setup screen for (the
// Implementation Loop on Implement, the Review Loop on Review), or null.
export function loopFor(entry) {
  return SKILLS.find((s) => s.appOnly && s.skill === entry.loop) || null;
}

// The Loop box on a confirm pane, as { on, reason }: off with the desktop-app
// line outside the app, off while a loop runs, else the loop entry's own
// availability for the picked spec.
export function loopBoxState(entry, scan, sel, { inApp, driving }) {
  if (!inApp) return { on: false, reason: OUTSIDE_APP_LINE };
  if (driving) return { on: false, reason: LOOP_RUNNING_LINE };
  return cardAvailability({ skill: entry.loop, appOnly: true }, scan, sel);
}

// A workflow by the name its dashboard card gives it ("Implement"), for the
// screens that speak of it as a thing being started rather than as a badge.
export function workflowTitle(workflow) {
  const entry = SKILL_CATALOG.find((e) => e.workflow === workflow);
  return entry ? entry.title : workflowLabel(workflow);
}

// Every skill gets its own Planny on the starting and waiting screens, drawn
// as a <template data-pose> in index.html. A skill that is a variant of
// another borrows its pose. Anything else (the dashboard) keeps the flight.
// Derived from skills.js: every pose an entry names, once.
export const START_POSES = [...new Set(SKILLS.map((s) => s.pose).filter(Boolean))];

export function startPose(workflow) {
  return skillFor(workflow)?.pose || null;
}

export function catalogEntry(skill) {
  const entry = skillByName(skill);
  if (!entry) return null;
  // A skill with no card of its own is launched from another's (Implement +
  // Review from Implement's Review box).
  const owner = entry.card ? entry : SKILLS.find((s) => s.review === entry.skill);
  return owner ? SKILL_CATALOG.find((e) => e.skill === owner.skill) : null;
}

/**
 * What a card launches: the card itself, or, when it has a Review box and the
 * box is ticked, the review skill's entry under the card's title.
 */
export function launchVariant(entry, withReview) {
  const alt = withReview && entry.review ? skillByName(entry.review) : null;
  return alt ? { ...entry, skill: alt.skill, workflow: alt.workflow, command: alt.command, title: alt.name } : entry;
}

/* ------------------------------------------- dashboard card availability */

// What the picker shows next to a spec's name — the pipeline position the
// server's scan worked out, in plain words. Derived from spec-states.js.
export const SPEC_STATE_LABELS = Object.fromEntries(Object.entries(SPEC_STATES).map(([name, s]) => [name, s.label]));

// The card each spec state exists to light up. Used as the fallback for the
// "Suggested" pill when the agent's menu payload names nothing. Derived from
// spec-states.js: the states that have one.
const NEXT_FOR_STATE = Object.fromEntries(
  Object.entries(SPEC_STATES)
    .filter(([, s]) => s.next)
    .map(([name, s]) => [name, s.next])
);

const ON = { on: true };
export const GIT_INIT_NOTE = "Not a git repository yet: it offers to start one";
const counted = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
/** The Git card's note: the files and, counted apart, the canvas boards to commit. */
export const pendingNote = (n, boards = 0) => `${[n > 0 && counted(n, "file"), boards > 0 && counted(boards, "board")].filter(Boolean).join(" and ")} to commit`;
const off = (reason) => ({ on: false, reason });
// Pathfinder's and Plan's reason on a fixed bug, kept on skills.js.
export { FIXED_REASON };

/**
 * The spec the picker opens on: the most recently touched one that is still
 * in play. A finished spec (a fixed bug) is never the default; with nothing
 * else on disk the picker opens on "start from scratch" (null). `lookup` is
 * stateFor unless a test hands in its own table.
 */
export function defaultSpec(specs, lookup = stateFor) {
  return (Array.isArray(specs) ? specs : []).find((s) => s && !lookup(s.state)?.finished) || null;
}

/**
 * The reassurance under "Starting up": a calm line at first, a pointer to the
 * terminal once the start has taken longer than ninety seconds.
 */
export function startingHint(elapsedMs) {
  return elapsedMs > 90000
    ? "Still getting ready. Your terminal has the play-by-play if you want to watch it there."
    : "This page fills in by itself the moment Plan2Code has something for you. No need to touch anything.";
}

/**
 * Whether the picker still shows the spec it opened on: `picked` is the
 * selected spec (or null for "start from scratch"), `first` the default one.
 * The agent's menu note describes that spec only, so another pick gets the
 * neutral line.
 */
export function onInitialPick(first, picked) {
  return first ? Boolean(picked && picked.dir === first.dir) : !picked;
}

/**
 * Which line the dashboard shows under its title: "agent" (the note the agent
 * posted), "looking" (the agent has not posted its menu yet and is working)
 * or "neutral".
 */
export function dashNoteKind({ menu, hasMenu, onInitial, working }) {
  if (menu && typeof menu.note === "string" && menu.note.trim() && onInitial) return "agent";
  if (!hasMenu && working) return "looking";
  return "neutral";
}

/**
 * Whether a catalog card is clickable for the current picker selection.
 *
 * `scan` is the server's project scan ({ hasAgents, isGit, pending, specs }); `sel` is the
 * picked spec object or null for "start from scratch". A spec whose files
 * match no pipeline shape ("unrecognized") behaves like no spec at all for
 * availability — but its folder still goes along on a Pathfinder or Plan
 * launch, since the files may be reference docs.
 *
 * Returns { on, reason?, note?, next? } — `reason` is the one line a grayed card
 * shows, `note` the one line a clickable card shows when there is something to
 * know before launching it, `next` marks the state's natural step. `lookup` is
 * stateFor unless a test hands in its own table.
 */
export function cardAvailability(entry, scan, sel, lookup = stateFor) {
  const hasAgents = Boolean(scan && scan.hasAgents);
  const state = sel && sel.state && sel.state !== "unrecognized" ? sel.state : null;
  const next = sel ? Boolean(state) && NEXT_FOR_STATE[state] === entry.skill : entry.skill === "plan2code-0-pathfinder";
  const rule = skillByName(entry.skill) || (entry.appOnly ? SKILLS.find((s) => s.appOnly && s.skill === entry.skill) : null);
  if (!rule || !rule.states) return ON;

  // The three cards whose rules read the scan rather than the spec.
  if (entry.skill === "plan2code-init") return hasAgents ? off(rule.greyed.default) : ON;
  if (entry.skill === "plan2code-init-update") return hasAgents ? ON : off(rule.greyed.default);
  if (entry.skill === "plan2code-git") {
    // Never grayed: a clean tree still has branches to switch, pull and push.
    if (scan && scan.isGit === false) return { on: true, note: GIT_INIT_NOTE };
    if (scan?.pending > 0 || scan?.boardsPending > 0) return { on: true, note: pendingNote(scan.pending, scan.boardsPending) };
    return ON;
  }

  // Always on; a diagnosed bug and an upgrade brief are the specs Quick Task is the next step for.
  if (rule.states === "any") return next ? { ...ON, next } : ON;
  // A building spec whose only unfinished tasks are blocked, each with a
  // written reason (the scan's finalizeReady), is ready for Finalize too.
  if (entry.skill === "plan2code-4-finalize" && state === "building" && sel.finalizeReady === true) return ON;
  // A state the table does not know is treated like files on disk.
  const taken = !sel || !sel.state ? "none" : lookup(sel.state) ? sel.state : "unrecognized";
  if (rule.states.includes(taken)) return rule.marksNext ? { ...ON, next } : ON;
  return off(rule.greyed[taken] || (lookup(taken)?.finished && rule.greyed.finished) || rule.greyed.default);
}

// The cards whose confirm pane offers "Start with a note from your Notebook"
// on Start fresh only: Pathfinder and Plan, which open on an idea box there
// (on a picked spec they resume its map or draft), and UI Prototype, whose
// request box it fills.
const NOTE_FRESH_CARDS = new Set(["plan2code-0-pathfinder", "plan2code-1-plan", "plan2code-ui-prototype"]);

/**
 * Whether a lit card's confirm pane offers the Notebook switch: Pathfinder,
 * Plan and UI Prototype on Start fresh (no spec picked), Diagnose whenever it
 * is lit (it launches untargeted, so a picked spec does not matter), Quick
 * Task whenever it is lit except on a folder of saved prototypes (every other
 * launch opens on its idea box; that one opens on a recap of the prototype),
 * and Revise plan on a picked spec with no plan change brief waiting (a
 * waiting brief is what that revision is about). Never on a grayed card,
 * never on any other card.
 */
export function noteSwitchShows(entry, scan, sel) {
  if (!entry || !cardAvailability(entry, scan, sel).on) return false;
  if (entry.skill === "plan2code-diagnose") return true;
  if (entry.skill === "plan2code-quick-task") {
    const target = launchTarget(entry, sel);
    return !(target && target.state === "unrecognized");
  }
  if (NOTE_FRESH_CARDS.has(entry.skill)) return !sel;
  if (entry.skill === "plan2code-1b-revise-plan") return Boolean(sel) && sel.planChange !== true;
  return false;
}

// A Notebook tab's text over this many UTF-8 bytes gets a "Long tab" note in
// the confirm pane's preview, so the person can trim it before it is sent.
export const NOTE_LONG_BYTES = 51200;

/** Whether a Notebook tab, as GET /notepad?tab= reads it, holds nothing to send. */
export function noteTabEmpty(tab) {
  const text = tab && typeof tab.text === "string" ? tab.text : "";
  const images = tab && Array.isArray(tab.images) ? tab.images : [];
  return text.trim() === "" && images.length === 0;
}

/** The pictures ticked when a tab is first picked: its first MAX_ATTACHMENTS, in its own order. */
export function defaultNoteTicks(images) {
  return (Array.isArray(images) ? images : []).slice(0, MAX_ATTACHMENTS).map((img) => img.id);
}

/**
 * The ticked ids after a click on `id`: unticked if it was ticked, else ticked
 * while fewer than MAX_ATTACHMENTS are; past that the click changes nothing.
 */
export function toggleNoteTick(ticked, id) {
  const list = Array.isArray(ticked) ? ticked : [];
  if (list.includes(id)) return list.filter((t) => t !== id);
  return list.length < MAX_ATTACHMENTS ? [...list, id] : list;
}

/**
 * The spec a card's launch carries: the picker's selection for the cards that
 * take a spec, and for Quick Task only a diagnosed bug or an upgrade brief
 * waiting to be applied, whose write-up it reads first, or a folder holding only saved prototypes (files on disk with a
 * `prototypes` count), which it builds from. A mid-pipeline spec with
 * prototypes is Implement's to build. Every other card launches untargeted.
 */
export function launchTarget(entry, sel) {
  if (!entry || !sel) return null;
  if (entry.spec) return sel;
  if (entry.skill !== "plan2code-quick-task") return null;
  const prototypeOnly = sel.state === "unrecognized" && sel.prototypes > 0;
  return sel.state === "diagnosed" || sel.state === "upgrade" || prototypeOnly ? sel : null;
}

export function cardPresentation(entry, scan, sel, menu = {}) {
  // A local skill is there because the scan found it: no spec, no
  // recommendation, and no rule written for a built-in of the same name.
  if (entry && entry.local === true) return { on: true, recommended: false, detail: "" };
  const availability = cardAvailability(entry, scan, sel);
  const first = defaultSpec(scan && scan.specs);
  const initial = first ? Boolean(sel && sel.dir === first.dir) : !sel;
  const requested = initial && typeof menu.recommend === "string" ? catalogEntry(menu.recommend) : null;
  const recommendation = requested && cardAvailability(requested, scan, sel).on ? requested.skill : null;
  const recommended = availability.on && (recommendation ? entry.skill === recommendation : availability.next);
  const supplied = initial && menu.details && typeof menu.details[entry.skill] === "string" ? menu.details[entry.skill] : "";
  const detail =
    availability.on && supplied
      ? supplied
      : availability.on && availability.note
        ? availability.note
        : !initial && availability.next && sel && sel.detail
          ? sel.detail
          : "";
  return { ...availability, recommended, detail };
}

/**
 * What a card click reaches the agent as, in `reply`. The action itself
 * carries `skill`, which is what the dashboard parses; this line is the
 * human-readable record of the ask. Like the other session phrases it keeps
 * clear of "brief", "recap" and "minutes", which Pathfinder would read as a
 * brief request.
 */
export function launchReply(entry, spec) {
  const target = spec && spec.dir ? ` for ${spec.dir}` : "";
  return `Start ${entry.title} (${entry.command})${target}, right here in this session.`;
}

/* ------------------------------------------------ the repo's local skills */

// The group the repository's own skills (the scan's `localSkills`) are drawn
// in, last on the dashboard and the rail. Not one of CATALOG_GROUPS, so the
// loops over the built-in cards stay as they are.
export const LOCAL_GROUP = { id: "local", title: "Local skills" };

// A description cut at the last space before `max` characters, with an
// ellipsis; one that fits comes back whole.
function trimmed(text, max) {
  const s = typeof text === "string" ? text.trim() : "";
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return (space > 0 ? cut.slice(0, space) : cut).trimEnd() + "…";
}

/**
 * One card entry per skill in the scan's `localSkills`, in the scan's order,
 * or [] when the scan has none. Each launches the generic `local-skill`
 * workflow on its own folder.
 */
export function localSkillCards(scan) {
  if (!scan || !Array.isArray(scan.localSkills)) return [];
  return scan.localSkills.map((s) => ({
    local: true,
    workflow: "local-skill",
    skill: s.name,
    dir: s.dir,
    title: s.name,
    blurb: trimmed(s.description, 300),
    fullBlurb: s.description,
    hint: s.hint,
    icon: "local",
    group: LOCAL_GROUP.id,
  }));
}

/** What a local skill's Start reaches the agent as: the line, plus the typed input when there is one. */
export function localLaunchReply(entry, input) {
  const line = `Start the local skill ${entry.title} (${entry.dir}), right here in this session.`;
  const typed = typeof input === "string" ? input.trim() : "";
  return typed ? `${line}\nWith: ${typed}` : line;
}

/**
 * Deleting a spec from the picker. The page only names the folder; the agent
 * deletes it (`console.mjs delete-spec`, which runs scan.mjs's removeSpec() on
 * this same rule), because the console never writes into a project (kept boards aside). A
 * deletable dir is exactly `specs/<one name>`: no deeper path, no `.` or `..`,
 * no dotfolder, no backslash, never specs--completed/.
 */
export function isDeletableSpecDir(dir) {
  return typeof dir === "string" && /^specs\/[^/\\]+$/.test(dir) && !/^specs\/\./.test(dir);
}

export function deleteAction(spec) {
  return { i: "__delete", type: "delete", spec: spec.dir };
}

export function deleteReply(spec) {
  return `Delete the spec folder ${spec.dir}/ for good, right here in this session.`;
}

// A Learning control on the dashboard (screens/learning-row.js and the
// waiting banner). No hop: the dashboard agent runs lessons.mjs for it. Plain
// wording, no em dashes: these lines are read by the agent.
export const LEARNING_ACTIONS = ["review", "switch-on", "switch-off", "move-log", "remove", "tidy"];
const LEARNING_REPLIES = {
  review: "Review the waiting lessons.",
  "switch-on": "Switch Learning on for this project.",
  "switch-off": "Switch Learning off for this project.",
  "move-log": "Move the failure log into lessons.",
  remove: "Remove all saved lessons from this project. Learning stays on.",
  tidy: "Tidy up the saved lessons: propose merges, rewords, retires and moves.",
};
export function learningAction(what) {
  if (!LEARNING_ACTIONS.includes(what)) throw new Error("unknown Learning action: " + what);
  return { i: "__learning", type: "learning", do: what };
}
export function learningReply(what) {
  return LEARNING_REPLIES[what] || "";
}
/**
 * The Implementation Loop's stop card's line about waiting lessons (FR-13),
 * from /learning/state, or "" when none wait or Learning is off or paused.
 */
export function loopLessonsLine(learning) {
  if (!learning || !(learning.waiting > 0) || (learning.state !== "on" && learning.state !== "not-set-up")) return "";
  const n = learning.waiting;
  return `${n} ${n === 1 ? "lesson is" : "lessons are"} waiting for your review. Open the dashboard to review them.`;
}

// The waiting banner's line, or "" when it shows nothing: lessons waiting and
// Learning on or not set up (hidden while paused or off).
export function learningBannerText(learning) {
  if (!learning || !(learning.waiting > 0) || (learning.state !== "on" && learning.state !== "not-set-up")) return "";
  const n = learning.waiting;
  const d = Number.isInteger(learning.oldestDays) ? learning.oldestDays : 0;
  return `${n} ${n === 1 ? "lesson is" : "lessons are"} waiting for your review (oldest ${d} ${d === 1 ? "day" : "days"}).`;
}

// The tidy-up nudge's line, or "" when it shows nothing: the saved lessons are
// near their limit (the scan's nearCap) and Learning is on.
export function learningNearCapText(learning) {
  if (!learning || learning.state !== "on" || learning.nearCap !== true) return "";
  return "Lessons are nearing their limit. Tidy up?";
}

// What the delete dialog says about the spec, from the scan alone. `touched`
// stays a number: the page formats it in the person's own locale.
// A handoff on the dashboard (scan.handoffs). The page sends only the id; the
// CLI reads the rest from the stored metadata. Plain wording, no em dashes:
// these lines are read by the agent.
// `review` is the preview's Review box, on a handoff for Implement or Implement
// + Review only: it picks which of the two starts.
export function pickupAction(h, review) {
  return { i: "__pickup", type: "pickup", handoff: h.id, ...(typeof review === "boolean" ? { review } : {}) };
}
export function pickupReply(h, title = "") {
  return `Pick up the handoff "${h.title}" right here in this session${title ? `, as ${title}` : ""}.`;
}
export function deleteHandoffAction(h) {
  return { i: "__delete", type: "delete", handoff: h.id };
}
export function deleteHandoffReply(h) {
  return `Delete the handoff "${h.title}" for good, right here in this session.`;
}
export function handoffCopyText(file) {
  return `Read the handoff at ${file} and carry on with its Next task.`;
}
/** "just now", "12 min ago", "6 h ago", "3 days ago" for an ISO time. */
export function handoffAge(written, now = Date.now()) {
  const t = Date.parse(written);
  if (!Number.isFinite(t)) return "";
  const mins = Math.max(0, Math.floor((now - t) / 60000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

// The line under a spec's name on its chip. A finished spec's label already
// says it ("Bug fixed"), so the scan's "bug fixed" detail would only repeat it.
export function chipDetail(spec) {
  return stateFor(spec.state)?.finished ? "" : spec.detail || "";
}

export function deleteSummary(spec) {
  const label = SPEC_STATE_LABELS[spec.state] || spec.state || "";
  const detail = chipDetail(spec);
  const n = spec.files;
  return {
    folder: `${spec.dir}/`,
    stage: detail ? `${label}: ${detail}` : label,
    files: Number.isInteger(n) ? `${n} file${n === 1 ? "" : "s"}` : "",
    touched: Number.isFinite(spec.touched) && spec.touched > 0 ? spec.touched : null,
  };
}

// `inApp`: the desktop app puts a Reconnect to agent button on the screen
// (starting.js), so the hint points at it; a browser has only the terminal.
// `closed`: the app saw the agent end, so the saved pick has nobody to collect it.
export function staleLaunchFeedback(title, adrift, inApp = false, closed = false, collected = false) {
  if (!adrift) return null;
  if (closed) {
    return {
      kicker: "Not started",
      title: `${title || "Your skill"} did not start`,
      quip: "The agent has closed.",
      hint: "Press New Session below, then pick it again on the fresh dashboard.",
    };
  }
  // Picked up, so nothing is saved for the agent to find: woken, it starts the
  // skill or puts the menu back (dropPresses() in dropped-presses.js).
  if (collected) {
    return {
      kicker: "Not started",
      title: `${title || "Your skill"} has not started`,
      quip: "Plan2Code took your pick, then stopped checking in.",
      hint: `${inApp ? "Press Reconnect to agent below." : "Return to the terminal and type continue web console."} If the menu comes back, pick it again.`,
    };
  }
  return {
    kicker: "Saved",
    title: `${title || "Your skill"} is saved and waiting`,
    quip: "Plan2Code is not running right now.",
    hint: inApp
      ? "Press Reconnect to agent below. Plan2Code will collect this launch and continue here."
      : "Return to the terminal and type continue web console. Plan2Code will collect this launch and continue here.",
  };
}

/* ------------------------------------------------------------ progress */

// The label must never read "7 of 5", whatever the agent posted: a build that
// grew tasks mid-phase can post a `cleared` past its `total`. Guarded here on
// the page only; the server takes the numbers as sent.
export function progressTotal(cleared, total) {
  return Math.max(Number(cleared) || 0, Number(total) || 0);
}

/* --------------------------------------------------------- attachments */

// Attachments on a note or a quick question: at most five, images and
// documents together. Images are re-encoded in the browser to a JPEG whose
// long edge fits IMAGE_LONG_EDGE, with a small data: URL copy for the tray.
// Documents upload byte for byte, and the server checks their contents itself.
export const MAX_ATTACHMENTS = 5;
export const MAX_NOTE_IMAGES = MAX_ATTACHMENTS;
export const MAX_DOC_BYTES = 10 * 1024 * 1024;

// The documents an agent can read with its own file tool, keyed by lower-case
// extension. A hard-coded list, like the server's TYPES: it is the picker's
// `accept`, the server's allow-list and the chip's label, so they can never
// disagree.
const textDoc = (label) => Object.freeze({ kind: "text", label });
export const DOC_TYPES = Object.freeze({
  md: textDoc("Markdown"),
  txt: textDoc("Text"),
  json: textDoc("JSON"),
  yaml: textDoc("YAML"),
  yml: textDoc("YAML"),
  toml: textDoc("TOML"),
  ini: textDoc("INI"),
  csv: textDoc("CSV"),
  tsv: textDoc("TSV"),
  log: textDoc("Log"),
  xml: textDoc("XML"),
  html: textDoc("HTML"),
  css: textDoc("CSS"),
  scss: textDoc("SCSS"),
  js: textDoc("JavaScript"),
  mjs: textDoc("JavaScript"),
  cjs: textDoc("JavaScript"),
  ts: textDoc("TypeScript"),
  tsx: textDoc("TypeScript"),
  jsx: textDoc("JavaScript"),
  py: textDoc("Python"),
  java: textDoc("Java"),
  cs: textDoc("C#"),
  go: textDoc("Go"),
  rs: textDoc("Rust"),
  rb: textDoc("Ruby"),
  php: textDoc("PHP"),
  sh: textDoc("Shell"),
  ps1: textDoc("PowerShell"),
  sql: textDoc("SQL"),
  pdf: Object.freeze({ kind: "pdf", label: "PDF" }),
});

// A file name's document extension, or null. A name whose only dot leads it
// (`.env`, `.gitignore`) has no extension: dotfiles are where secrets live.
export function docExt(name) {
  const s = String(name || "");
  const dot = s.lastIndexOf(".");
  if (dot <= 0 || dot === s.length - 1) return null;
  const ext = s.slice(dot + 1).toLowerCase();
  return Object.prototype.hasOwnProperty.call(DOC_TYPES, ext) ? ext : null;
}

// The file picker's `accept`: any image, plus every document extension.
export function pickerAccept() {
  return "image/*," + Object.keys(DOC_TYPES).map((ext) => "." + ext).join(",");
}

export function formatBytes(n) {
  const bytes = Number(n) || 0;
  if (bytes < 1024) return `${bytes} B`;
  const mb = bytes >= 1024 * 1024;
  return new Intl.NumberFormat(undefined, {
    style: "unit",
    unit: mb ? "megabyte" : "kilobyte",
    maximumFractionDigits: mb ? 1 : 0,
  }).format(mb ? bytes / (1024 * 1024) : bytes / 1024);
}

// An entry saved before documents existed has no `kind`: it is an image.
export function attachmentKind(entry) {
  return entry && entry.kind === "file" ? "file" : "image";
}

// Files the person picked, pasted or dropped, sorted by what they will be.
// The extension decides first: browsers report `""` for `.md` and
// `video/mp2t` for `.ts`, so `type` only settles what has no document
// extension. Each list keeps the order given.
export function sortAttachments(files) {
  const images = [];
  const docs = [];
  const refused = [];
  for (const file of files || []) {
    if (docExt(file.name)) {
      if (file.size > MAX_DOC_BYTES) refused.push({ name: file.name, reason: "too-large" });
      else docs.push(file);
    } else if (typeof file.type === "string" && file.type.startsWith("image/")) images.push(file);
    else refused.push({ name: file.name, reason: "type" });
  }
  return { images, docs, refused };
}

export const IMAGE_LONG_EDGE = 2000;
export const IMAGE_QUALITY = 0.85;
export const THUMB_EDGE = 160;

// Scaled so the longer side is at most `max`, aspect kept, never upscaled.
export function fitWithin(w, h, max) {
  const scale = Math.min(1, max / Math.max(w, h));
  return { w: Math.round(w * scale), h: Math.round(h * scale) };
}

// A note's action, its attachments split into `images` and `files`. Only
// `path` and `name` go: the page's own bookkeeping (`id`, `url`, `status`) is
// nothing the agent can use. A key with nothing in it is left out.
export function noteAction(id, text, attachments) {
  const action = { i: id, type: "comment", text };
  const list = attachments || [];
  const pick = (kind) => list.filter((a) => attachmentKind(a) === kind).map(({ path, name }) => ({ path, name }));
  const images = pick("image");
  const files = pick("file");
  if (images.length) action.images = images;
  if (files.length) action.files = files;
  return action;
}

// Typed text past its first line, indented, so only a real entry ever starts a
// reply line: a typed "Idea name: foo" or "  Image: C:\x" must not read as an
// answer or an attachment. Chat's lines already do this.
export function indentReply(text, pad = "  ") {
  return String(text).replace(/\r?\n/g, "\n" + pad);
}

// A note as `reply` lines, one indented `Image:` or `File:` line per
// attachment in the order attached, so the agent can open each path with its
// file-read tool. An image-only note reads exactly as it always did.
export function noteReplyLines(title, text, attachments) {
  const list = attachments || [];
  const anyFile = list.some((a) => attachmentKind(a) === "file");
  const said = text || (list.length ? (anyFile ? "(attachments only)" : "(images only)") : "");
  return [
    `Note on ${title}: ${indentReply(said)}`,
    ...list.map((a) => `  ${attachmentKind(a) === "file" ? "File" : "Image"}: ${a.path} (${a.name})`),
  ];
}

// A request for suggestions on a card: a note's action flagged `suggest`, so
// the server records it as one and the page can tell it from a plain note.
export function suggestAction(id, text, attachments) {
  return { ...noteAction(id, text, attachments), suggest: true };
}

// The same request as `reply` lines. Its lead differs from `Note on` on
// purpose: that is how the agent tells a request for suggestions from a note.
export function suggestReplyLines(title, text, attachments) {
  const list = attachments || [];
  return [
    `Suggestions wanted on ${title}: ${indentReply(text || "(no note)")}`,
    ...list.map((a) => `  ${attachmentKind(a) === "file" ? "File" : "Image"}: ${a.path} (${a.name})`),
  ];
}

/* ---------------------------------------------------- starting ticks */

/**
 * A multi with a row that starts ticked (`ticked: true`, never a locked one).
 * On such a card an empty pick is an answer ("none"), not
 * the absence of one, so the page stages it, the reply says it and the
 * settled card shows it. Every other card keeps today's behavior.
 */
export function startsTicked(item) {
  return Boolean(item) && item.kind === "multi" && (item.options || []).some((o) => o && o.ticked === true && o.locked !== true);
}

/**
 * Stage the ticks a multi card asks to start with. A row with `ticked: true`
 * (never a locked one) starts ticked the first time the card shows: the pick
 * is staged exactly as if the person had made it, so Send, drafts, the settled
 * record and the reply words all work on it as they do on any other pick.
 * The page does it, not the server, because an `answer` on the item would
 * settle the card. A card is seeded once: `seeded` remembers it, so a card the
 * person cleared is never ticked again by a redraw or a reload. Cards already
 * staged, already sent or no longer open are left alone. A list card is seeded
 * too, by its own rule (seedList, below). Returns new objects, never changing
 * the inputs: `{ staged, seeded, changed }`.
 */
export function seedStaged(items, staged, seeded, sent = {}) {
  const outStaged = { ...(staged || {}) };
  const outSeeded = { ...(seeded || {}) };
  let changed = false;
  for (const item of items || []) {
    if (!item || !item.id) continue;
    if (item.status !== "open" && item.status !== "reopened") continue;
    if (item.kind === "list") {
      if (seedList(item, outStaged, outSeeded, sent)) changed = true;
      continue;
    }
    if (item.kind !== "multi" || !Array.isArray(item.options)) continue;
    if (outStaged[item.id] || outSeeded[item.id] || (sent && sent[item.id])) continue;
    const ks = item.options.filter((o) => o && o.ticked === true && o.locked !== true).map((o) => o.k);
    if (!ks.length) continue;
    outStaged[item.id] = { type: "answer", kind: "multi", ks };
    outSeeded[item.id] = true;
    changed = true;
  }
  return { staged: outStaged, seeded: outSeeded, changed };
}

/**
 * A list card starts answered with its rows as sent, so a person happy with
 * the breakdown can just press Send (the note box under it says Optional).
 * Unlike a multi it is seeded again whenever nothing is staged (after Clear,
 * whose Undo still brings the cleared answer back: undoClearStaged), since an
 * untouched list is always a fair answer. Never while a send of it is with the
 * agent: the caller's `sent` holds this tab's sends and those the server still
 * shows in flight (core.js seedSent), so a reload on a new port or another
 * device never stages a list already sent. `seeded[id] === "list"` marks a
 * seed nobody has edited: a repost of the card with new rows (or new row
 * text) moves it to those rows, a note typed on it kept. The list card drops
 * the mark on the person's first edit, from which point the rows are theirs
 * and are never replaced. Changes `staged` and `seeded`; returns whether it did.
 */
function seedList(item, staged, seeded, sent) {
  const rows = Array.isArray(item.rows) ? item.rows : [];
  if (!rows.length || (sent && sent[item.id])) return false;
  const cur = staged[item.id];
  const copy = () => rows.map((r) => ({ ...r }));
  if (!cur) {
    staged[item.id] = { type: "answer", kind: "list", rows: copy() };
    seeded[item.id] = "list";
    return true;
  }
  if (seeded[item.id] !== "list" || cur.skipped || !Array.isArray(cur.rows) || sameRows(rows, cur.rows)) return false;
  staged[item.id] = { ...cur, rows: copy() };
  return true;
}

/**
 * Clear's Undo: the answers Clear set aside come back under anything staged
 * since, except a list card's fresh seed (`seeded[id] === "list"`), which a
 * state frame put there after the Clear and must not hide the person's edited
 * rows or note. Those take back their own seed mark too, and keep a note typed
 * on the seed during the Undo window. A Skip made in the window still wins.
 * Returns new objects: `{ staged, seeded }`.
 */
export function undoClearStaged(cleared, clearedSeeded, staged, seeded) {
  const outStaged = { ...(cleared || {}) };
  const outSeeded = { ...(seeded || {}) };
  for (const [id, v] of Object.entries(staged || {})) {
    if (id in outStaged && (outSeeded[id] === "list" || (seeded || {})[id] === "sort") && !(v && v.skipped)) {
      if (v && v.text) outStaged[id] = { ...outStaged[id], text: v.text };
      if (clearedSeeded && clearedSeeded[id] != null) outSeeded[id] = clearedSeeded[id];
      else delete outSeeded[id];
      continue;
    }
    outStaged[id] = v;
  }
  return { staged: outStaged, seeded: outSeeded };
}

// The same rows down to their text, so a repost that only rewrote a body
// still moves an untouched seed to it.
const sameRows = (a, b) => a.length === b.length && a.every((r, i) => r.id === b[i].id && (r.title || "") === (b[i].title || "") && (r.body || "") === (b[i].body || ""));

/**
 * Whether a staged value is only a list card's own seed (its rows as sent,
 * no note, not skipped): nothing the person chose, so never counted as an
 * answer they would lose (the finished screen's "never sent" line).
 */
export function bareListSeed(item, v, mark) {
  return Boolean(item && item.kind === "list" && mark === "list" && v && !v.text && !v.skipped && Array.isArray(v.rows) && listUntouched(item, v.rows));
}

/** Whether `rows` are a list card's own rows: the same ids, order and names. */
export function listUntouched(item, rows) {
  const own = (item && Array.isArray(item.rows) && item.rows) || [];
  if (!Array.isArray(rows) || rows.length !== own.length) return false;
  return rows.every((r, i) => r && own[i] && r.id === own[i].id && (r.title || "") === (own[i].title || ""));
}

/* --------------------------------------------------------- stale picks */

/**
 * Staged picks that a re-posted card no longer offers, dropped. A `choice`
 * loses a `k` its options no longer carry; a `multi` keeps only the `ks`
 * still there. An entry left with nothing meaningful goes. Every other kind,
 * and any id not among `items`, stays as it was. `dropped` lists the ids that
 * lost a pick. The inputs are never changed.
 */
export function pruneStaged(items, staged) {
  const out = { ...(staged || {}) };
  const dropped = [];
  const byId = new Map((items || []).filter((it) => it && it.id).map((it) => [it.id, it]));
  for (const [id, v] of Object.entries(out)) {
    const item = byId.get(id);
    if (!item || !v || typeof v !== "object") continue;
    // A sort card re-posted under a half-sorted or staged answer: picks that no
    // longer fit its rows go, the note stays. The card restages when drawn.
    if (item.kind === "sort") {
      if (!Array.isArray(v.sorted) || sortStillFits(item, v.sorted)) continue;
      dropped.push(id);
      const { sorted, ...rest } = v;
      if (rest.text || rest.skipped) out[id] = rest;
      else delete out[id];
      continue;
    }
    if (item.kind !== "choice" && item.kind !== "multi") continue;
    // A multi's locked option is shown, never picked: a tick staged before a
    // re-post locked it goes like a key the card no longer offers.
    const keys = new Set(
      (item.options || []).filter((o) => o && !(item.kind === "multi" && o.locked === true)).map((o) => o && o.k)
    );
    const next = { ...v };
    let lost = false;
    if (item.kind === "choice" && next.k && !keys.has(next.k)) {
      delete next.k;
      lost = true;
    }
    if (item.kind === "multi" && Array.isArray(next.ks)) {
      const kept = next.ks.filter((k) => keys.has(k));
      if (kept.length !== next.ks.length) {
        next.ks = kept;
        lost = true;
      }
    }
    if (!lost) continue;
    dropped.push(id);
    const left = next.k || (Array.isArray(next.ks) && next.ks.length) || next.text || next.verdict || next.skipped;
    if (left) out[id] = next;
    else delete out[id];
  }
  return { staged: out, dropped };
}

/* ------------------------------------------------------------ patience */

/**
 * How long the agent may go quiet before the page calls it stuck.
 *
 * Every workflow before the build steps was a conversation: the agent was
 * either thinking about a reply or sitting in `wait`, so two or three minutes
 * of silence really did mean something had gone wrong. A build is different.
 * One task can take twenty minutes of honest work with nothing to post, and a
 * page that said "has not checked in, look at your terminal" every time would
 * be crying wolf. So the agent says how long quiet is normal right now
 * (`agent.quietMinutes`), and it counts only while the agent is `working`: a
 * waiting agent is polling, and a silent poller is still a stuck one. Never
 * below the page's own threshold, and capped at an hour so a typo cannot hide
 * a dead session.
 */
export function quietLimitMs(agent, baseMs, agentless = false) {
  // An agent-less session has nobody to go quiet: the limit is infinite.
  if (agentless) return Number.POSITIVE_INFINITY;
  if (!agent || agent.status !== "working") return baseMs;
  const m = Number(agent.quietMinutes);
  if (!Number.isFinite(m) || m <= 0) return baseMs;
  return Math.max(baseMs, Math.min(m, 60) * 60 * 1000);
}

/* ---------------------------------------------------------- skip moves on */

// "Skip this one" moves the person on by itself. `staged` and `sent` are maps
// keyed by item id: a card staged or already sent no longer needs them.
const needsPerson = (id, staged, sent) => !(staged && staged[id]) && !(sent && sent[id]);

/** True when no open card other than `currentId` still needs the person. */
export function lastOpenCard(openIds, staged, sent, currentId) {
  return openIds.every((id) => id === currentId || !needsPerson(id, staged, sent));
}

/**
 * The next open card after `currentId` that still needs the person, wrapping
 * to the start; null when there is none.
 */
export function nextOpenAfter(openIds, staged, sent, currentId) {
  const at = openIds.indexOf(currentId);
  for (let step = 1; step <= openIds.length; step++) {
    const id = openIds[(at + step) % openIds.length];
    if (id !== currentId && needsPerson(id, staged, sent)) return id;
  }
  return null;
}

/**
 * The rail's groups: items by topic (`"_"` for none), the groups in the order
 * their first item came, each group in the order sent. The rail draws these,
 * and railOrder() reads them, so where the page lands always matches the list.
 */
export function groupByTopic(items) {
  const groups = new Map();
  for (const item of items) {
    const key = item.topic || "_";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
}

/** The rail's order of item ids, top to bottom. `items` is the asked list. */
export function railOrder(items) {
  return [...groupByTopic(items).values()].flat().map((item) => item.id);
}

/**
 * Where the page lands when questions arrive: the first waiting card at or
 * after `fromId` in `orderIds` (the rail's order), wrapping; from the top when
 * `fromId` is not in the list; null when nothing waits. A question waiting
 * since before the send comes ahead of one that just arrived below it.
 */
export function landingAfter(orderIds, waitingIds, fromId) {
  const waiting = new Set(waitingIds);
  const at = Math.max(0, orderIds.indexOf(fromId));
  for (let step = 0; step < orderIds.length; step++) {
    const id = orderIds[(at + step) % orderIds.length];
    if (waiting.has(id)) return id;
  }
  return null;
}

/**
 * Where the page lands when questions arrive and the person is not typing.
 * `order` is the rail's order, `mine` the ids theirs to answer (myTurn),
 * `staged` the answers on the form, `arrived` the ids that just became theirs,
 * `selected` the card they were on. Done with that card (sent, answered or
 * settled)? The next question still waiting in the rail from there, so one
 * waiting above a new arrival comes first. Still on an unanswered card, the
 * first arrival, as before. A re-asked question is waiting even with their old
 * answer put back on the form: on it, they stay; elsewhere, it can be landed on.
 * `known` holds the ids the rail had before this update. Returns
 * `{ land, waiting, inView }`: where to land, the ids still waiting on the
 * person (what the arrival overlay counts), and whether the landed card was
 * already in the rail (an older or re-asked one, brought into view; brand-new
 * ones are shown by gliding the rail to its end).
 */
export function arrivalLanding({ order, mine, staged, arrived, selected, known }) {
  const fresh = new Set(arrived);
  const waiting = mine.filter((id) => !(staged && staged[id]) || fresh.has(id));
  const doneHere = !fresh.has(selected) && !waiting.includes(selected);
  const land = fresh.has(selected) ? selected : (doneHere && landingAfter(order, waiting, selected)) || arrived[0] || null;
  return { land, waiting, inView: Boolean(known && known.has(land)) };
}

/* ------------------------------------------------------------ approvals */

// The page cannot see a harness's permission prompt, so it nudges instead: a
// quiet tip line where a session starts, and a soft line beside Planny once a
// working agent has gone quiet for a while. Mode names verified 2026-09-23.
export const APPROVAL_TIP =
  "Your agent may pause for approvals in the terminal. A hands-off mode (e.g. `auto` mode in Claude Code, `smart` mode in Devin) can help avoid that, but additional attention may still be required.";
export const APPROVAL_HINT = "Still working, or waiting on an approval in your terminal?";
// The same line under the desktop app, where the terminal is the window's own panel.
export const APPROVAL_HINT_IN_APP = "Still working, or waiting on an approval in the terminal panel?";
export const APPROVAL_HINT_MS = 30_000;
// When a working agent's silence turns into "has not checked in".
export const STALE_MS = 2 * 60 * 1000;

// The soft line, shown before the stale message takes over. It sits at a fixed
// share of the stale limit (30 s of 2 min) rather than stretching on its own:
// stretched separately, a build's quietMinutes lifted both to the same moment
// and the soft line never showed where approvals stall most.
export function approvalHint(agent, quietMs) {
  if (!agent || agent.status !== "working") return "";
  const at = quietLimitMs(agent, STALE_MS) * (APPROVAL_HINT_MS / STALE_MS);
  return quietMs >= at ? APPROVAL_HINT : "";
}

// Which theme preview the page should be on ({ id, name }), or null: the pick
// with a `preview` on an open choice card. Nothing once the session has
// finished, and nothing for a pick the person left by choosing a theme
// elsewhere (`muted`, "id:name"). `answerOf` gives a card's sent or staged answer.
export function previewWanted(items, { answerOf, finished = false, muted = null }) {
  if (finished) return null;
  let want = null;
  for (const item of items || []) {
    if (item.kind !== "choice" || (item.status !== "open" && item.status !== "reopened")) continue;
    const pick = answerOf(item);
    const o = pick && pick.k ? (item.options || []).find((x) => x.k === pick.k) : null;
    if (o && o.preview) want = { id: item.id, name: o.preview };
  }
  return want && muted !== `${want.id}:${want.name}` ? want : null;
}
