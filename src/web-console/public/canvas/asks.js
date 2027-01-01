// Plan2Code Web Console - the ready-made asks and starters about canvas boards, and the rules for which ones show. Both Ask panels, the empty board and New board's menu read it.
//
// Pure: data and rules, no page object. Pressing one only fills the Ask box.

import { STARTER_IDS } from "./board-core.js";
import { defaultFeature } from "./board-list.js";

const IMPLEMENT = "Add a note to the feature's board about what this phase changed.";

// Each workflow's own ask; `spec` marks the ones that say "the feature" and so need one.
const STEP_ASKS = Object.freeze({
  pathfinder: { spec: true, text: "Put the open decisions for this feature on its board, with arrows for what depends on what." },
  plan: { spec: true, text: "Add the phases of this plan to the feature's board as cards, in order." },
  "revise-plan": { spec: true, text: "Show on the feature's board what this revision changes." },
  xray: { spec: false, text: "Lay out how this area fits together on a board." },
  diagnose: { spec: false, text: "Start an evidence board for this bug: what we know, what we ruled out and what is left to check." },
  "quick-task": { spec: false, text: "Sketch this change on a board before building it." },
  implement: { spec: true, text: IMPLEMENT },
  "implement-review": { spec: true, text: IMPLEMENT },
  review: { spec: true, text: "Pin the findings next to their phase on the feature's board." },
  finalize: { spec: true, text: "Add a card to the feature's board summing up what was built." },
  dashboard: { spec: false, text: "Lay out this project's features on a board, with where each one stands." },
});

const GROUP = "Group these cards into regions.";
const ARROWS = "Add arrows for what depends on what.";
const SUMMARIZE = "Summarize the selected cards in a note.";
const UPDATE = "Bring this board up to date with what is new in the project.";

const STARTERS = Object.freeze({
  "key-docs": {
    label: "The project's key docs",
    text: (where) => `Look through the docs, plans and designs we have already built in this project, and lay out the most important ones ${where} for me.`,
  },
  "feature-glance": {
    label: "This feature at a glance",
    text: (where, feature) => `Lay out ${feature} at a glance ${where}: its decisions, plan phases, prototypes and overviews, with arrows for the order.`,
  },
  "project-map": {
    label: "How the project fits together",
    text: (where) => `Lay out how this project fits together ${where}: only the main parts, grouped in regions, with arrows for what talks to what, each one linking the doc that explains it.`,
  },
});

/** A starter's button label. */
export const starterLabel = (id) => STARTERS[id].label;

/** The words a starter puts in the Ask box. `onBoard`: the open board is empty and is the one to fill. */
export function starterText(id, { onBoard = false, feature = "" } = {}) {
  return STARTERS[id].text(onBoard ? "on this board" : "on a new board", feature);
}

// `starter` is the starter's id on an ask that builds a board, else absent.
const ask = (id, text) => ({ id, text });
const starterAsk = (id, opts) => ({ id, starter: id, text: starterText(id, opts) });

/** The starters that can be offered: the one about a feature only with a spec in play. */
export const startersOffered = (specDir) => STARTER_IDS.filter((id) => id !== "feature-glance" || defaultFeature({ specDir }));

function stepAsk(workflow, feature) {
  const step = Object.hasOwn(STEP_ASKS, workflow) ? STEP_ASKS[workflow] : null;
  return step && (!step.spec || feature) ? ask("step", step.text) : null;
}

/** The console's Ask: the step's own ask, then one starter. None for a workflow with no ask of its own. */
export function consoleAsks({ workflow, specDir } = {}) {
  if (!Object.hasOwn(STEP_ASKS, workflow)) return [];
  const feature = defaultFeature({ specDir });
  const starter = starterAsk(feature ? "feature-glance" : "key-docs", { feature });
  return [stepAsk(workflow, feature), starter].filter(Boolean);
}

/**
 * The canvas's Ask, three at most, about the open board: { nodes, starter,
 * readOnly, fixed }. `fixed` is a board that cannot be changed now.
 */
export function boardAsks({ workflow, specDir, board, selectedCount = 0 } = {}) {
  if (!board || board.readOnly || board.fixed) return [];
  const feature = defaultFeature({ specDir });
  if (!board.nodes.length) return startersOffered(specDir).map((id) => starterAsk(id, { onBoard: true, feature }));
  return [
    selectedCount > 0 && ask("summarize", SUMMARIZE),
    STARTER_IDS.includes(board.starter) && ask("update", UPDATE),
    ask("group", GROUP),
    ask("arrows", ARROWS),
    stepAsk(workflow, feature),
  ]
    .filter(Boolean)
    .slice(0, 3);
}
