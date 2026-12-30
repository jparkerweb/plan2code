// Plan2Code Web Console - the sort card: an agent's notes (and hard-worded
// rules) in groups, one row each, decided on its own. A component of the cards
// screen: it draws and keeps its draft, and cards.js hands it the quiet
// staging and the note rule.

import { page, stage, setDraft } from "../../state.js";
import { el } from "../../render.js";
import {
  SORT_CHOICE_WORDS,
  SORT_PLACED,
  sortAnswer,
  sortBoxStart,
  sortFullText,
  sortName,
  sortPick,
  sortSpot,
} from "../../answers.js";

const draftKey = (item) => "sort-" + item.id;

// The secret patterns' names (secrets.mjs) in the person's words.
const SECRET_WORDS = {
  "private-key-block": "a private key",
  "aws-access-key": "an AWS key",
  "github-token": "a GitHub token",
  "slack-token": "a Slack token",
  "stripe-key": "a Stripe key",
  "google-api-key": "a Google API key",
  "sk-key": "an API key",
  jwt: "a sign-in token",
  "url-credentials": "a password in a web address",
  "assigned-secret": "a password or key",
};

const BOX_LABELS = {
  reword: "The note, reworded",
  soften: "The softer wording",
  keep: "Why it stays hard (required)",
};

const PREVIEW_LINES = 2;

function readDraft(item) {
  let d = null;
  try {
    d = JSON.parse(page.local.drafts[draftKey(item)] || "null");
  } catch {
    d = null;
  }
  const part = (key) => (d && d[key] && typeof d[key] === "object" ? d[key] : {});
  return { picks: part("picks"), spots: part("spots"), texts: part("texts"), open: part("open") };
}

/** Draw the card's groups and rows into `card`. */
export function buildSort(card, item, tools) {
  const draft = readDraft(item);
  // Taking a send back restores the staged answer but not the draft it came
  // from: rebuild the picks, so the card shows what Send would carry. A card
  // staged only because it opened that way keeps following the card.
  if (!page.local.drafts[draftKey(item)] && page.local.seeded?.[item.id] !== "sort") {
    for (const d of page.local.staged[item.id]?.sorted || []) {
      draft.picks[d.id] = d.choice;
      if (d.spot) draft.spots[d.id] = d.spot;
      const words = d.text ?? d.reason;
      if (words) draft.texts[d.id] = { [d.choice]: words };
    }
  }
  // A spot a re-posted card no longer lists is no pick: the row falls back to
  // the card's own, or back to "Pick a file".
  for (const [id, spot] of Object.entries(draft.spots)) {
    if (spot && !(item.spots || []).includes(spot)) delete draft.spots[id];
  }
  const summary = el("p", "lessons-summary");
  summary.setAttribute("role", "status");
  const error = el("p", "field-error lessons-error");

  // The staged answer is the whole set or nothing: a half-sorted card is held
  // back (a typed note still goes).
  const describe = () => {
    const { sorted, open, missing } = sortAnswer(item, draft);
    error.hidden = !missing;
    error.textContent = missing;
    const total = (item.rows || []).length;
    summary.textContent = open ? `${open} of ${total} still to choose.` : `All ${total} chosen.`;
    return tools.withNote(item, sorted ? { type: "answer", kind: "sort", sorted } : null);
  };
  // A pick redraws the card; typing does not, so the caret stays put.
  const commit = (redraw) => {
    if (page.local.seeded) delete page.local.seeded[item.id];
    setDraft(draftKey(item), JSON.stringify(draft));
    const value = describe();
    if (redraw) return stage(item.id, value);
    tools.stageQuiet(item.id, value);
    tools.stagedChanged();
  };
  // Redraw and put the keyboard back on the control that was replaced.
  const pressed = (id) => {
    commit(true);
    document.getElementById(id)?.focus();
  };

  for (const group of item.groups || []) {
    const rows = (item.rows || []).filter((r) => r.group === group.id);
    if (!rows.length) continue;
    const section = el("section", "sort-group");
    section.dataset.group = group.id;
    const head = el("div", "sort-group-head");
    head.appendChild(el("h3", "sort-group-title", group.title));
    const bulk = el("button", "btn xs soft sort-bulk", group.bulk);
    bulk.type = "button";
    bulk.id = `sort-bulk-${item.id}-${group.id}`;
    // The person's click, so a suggested delete or rewrite is picked too.
    bulk.addEventListener("click", () => {
      for (const row of rows) draft.picks[row.id] = row.suggested;
      pressed(bulk.id);
    });
    head.appendChild(bulk);
    const list = el("ul", "lessons-rows");
    for (const row of rows) list.appendChild(sortRow(item, row, draft, commit, pressed));
    section.append(head, list);
    card.appendChild(section);
  }

  const value = describe();
  card.appendChild(error);
  card.appendChild(summary);
  // What is staged always matches what is drawn: a card that opens with every
  // row picked is ready as it stands, and a re-posted one drops stale picks. No
  // draft is written here, so Clear's Undo can bring the person's picks back.
  const cur = page.local.staged[item.id];
  if (cur?.skipped || JSON.stringify(cur?.sorted) === JSON.stringify(value?.sorted)) return;
  if (!page.local.drafts[draftKey(item)]) (page.local.seeded = page.local.seeded || {})[item.id] = "sort";
  tools.stageQuiet(item.id, value);
  tools.stagedChanged();
}

function sortRow(item, row, draft, commit, pressed) {
  const pick = sortPick(row, draft);
  const li = el("li", "lessons-row sort-row" + (pick ? " is-chosen" : ""));
  li.dataset.row = row.id;
  const base = `sort-${item.id}-${row.id}`;

  const lines = sortFullText(row).split("\n");
  const open = Boolean(draft.open[row.id]);
  const long = lines.length > PREVIEW_LINES;
  li.appendChild(el("p", "lessons-text sort-text", (long && !open ? lines.slice(0, PREVIEW_LINES) : lines).join("\n")));
  if (long) {
    const more = el("button", "btn xs soft sort-more", open ? "Show less" : "Show all");
    more.type = "button";
    more.id = base + "-more";
    more.setAttribute("aria-expanded", String(open));
    more.addEventListener("click", () => {
      if (open) delete draft.open[row.id];
      else draft.open[row.id] = true;
      pressed(more.id);
    });
    li.appendChild(more);
  }
  const from = [row.agent, row.file].filter(Boolean).join(" · ");
  if (from) li.appendChild(el("p", "lessons-origin", from));
  if (row.evidence) li.appendChild(el("p", "lessons-why", row.evidence));
  if (row.secret) {
    const kind = SECRET_WORDS[row.secret.kind] || row.secret.kind;
    li.appendChild(el("p", "callout is-warn lessons-refused", `Looks like ${kind} (“${row.secret.part}”). It cannot go into a checked-in file as written.`));
  }
  if (row.flag) li.appendChild(el("p", "callout is-stage lessons-flag", row.flag.reason));
  if (row.proposal && pick !== "soften") li.appendChild(el("p", "lessons-why sort-proposal", "Proposed: " + row.proposal));

  const group = el("div", "lessons-choices");
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "Choices for: " + sortName(row));
  for (const choice of row.choices || []) {
    const on = pick === choice;
    const hint = row.suggested === choice;
    const b = el("button", "btn sm" + (on ? " primary" : "") + (hint ? " is-suggested" : ""), SORT_CHOICE_WORDS[choice] || choice);
    b.type = "button";
    b.id = `${base}-${choice}`;
    b.dataset.choice = choice;
    b.setAttribute("aria-pressed", String(on));
    if (hint) {
      b.title = "Suggested by Plan2Code";
      b.setAttribute("aria-description", "Suggested");
    }
    b.addEventListener("click", () => {
      draft.picks[row.id] = on ? "" : choice;
      pressed(b.id);
    });
    group.appendChild(b);
  }
  li.appendChild(group);

  if (SORT_PLACED.has(pick)) li.appendChild(spotPicker(item, row, draft, commit, base));
  if (pick in BOX_LABELS) li.appendChild(wordsBox(row, pick, draft, commit, base));
  return li;
}

function spotPicker(item, row, draft, commit, base) {
  const wrap = el("div", "field lessons-field sort-spot");
  const label = el("label", null, "Where it goes");
  label.htmlFor = base + "-spot";
  const sel = el("select", "lessons-select");
  sel.id = base + "-spot";
  const current = sortSpot(row, draft);
  const blank = el("option", null, "Pick a file");
  blank.value = "";
  sel.appendChild(blank);
  for (const spot of item.spots || []) {
    const o = el("option", null, spot);
    o.value = spot;
    if (spot === current) o.selected = true;
    sel.appendChild(o);
  }
  sel.addEventListener("change", () => {
    draft.spots[row.id] = sel.value;
    commit(false);
  });
  wrap.append(label, sel);
  if (row.noCloseFit) wrap.appendChild(el("p", "help", "No close fit: check where it goes."));
  return wrap;
}

function wordsBox(row, choice, draft, commit, base) {
  const wrap = el("div", "field lessons-field sort-words");
  const id = `${base}-words`;
  const label = el("label", null, BOX_LABELS[choice]);
  label.htmlFor = id;
  const box = el("textarea", "lessons-input sort-box");
  box.id = id;
  box.rows = 3;
  const typed = (draft.texts[row.id] || {})[choice];
  box.value = typed === undefined ? sortBoxStart(row, choice) : typed;
  box.addEventListener("input", () => {
    draft.texts[row.id] = { ...(draft.texts[row.id] || {}), [choice]: box.value };
    commit(false);
  });
  wrap.append(label, box);
  return wrap;
}
