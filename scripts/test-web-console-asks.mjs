// The ready-made asks and starters about canvas boards: which ones show where,
// and their exact words. Pure rules, no server and no page.
// Run with:
// node scripts/node-test.mjs scripts/test-web-console-asks.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { boardAsks, consoleAsks, starterLabel, starterText, startersOffered } from "../src/web-console/public/canvas/asks.js";
import { STARTER_IDS } from "../src/web-console/public/canvas/board-core.js";
import { WORKFLOWS } from "../src/web-console/public/skills.js";

const SPEC = "specs/export/";
const STEP = {
  pathfinder: "Put the open decisions for this feature on its board, with arrows for what depends on what.",
  plan: "Add the phases of this plan to the feature's board as cards, in order.",
  "revise-plan": "Show on the feature's board what this revision changes.",
  xray: "Lay out how this area fits together on a board.",
  diagnose: "Start an evidence board for this bug: what we know, what we ruled out and what is left to check.",
  "quick-task": "Sketch this change on a board before building it.",
  implement: "Add a note to the feature's board about what this phase changed.",
  "implement-review": "Add a note to the feature's board about what this phase changed.",
  review: "Pin the findings next to their phase on the feature's board.",
  finalize: "Add a card to the feature's board summing up what was built.",
  dashboard: "Lay out this project's features on a board, with where each one stands.",
};
const NEEDS_SPEC = ["pathfinder", "plan", "revise-plan", "implement", "implement-review", "review", "finalize"];
const GROUP = "Group these cards into regions.";
const ARROWS = "Add arrows for what depends on what.";
const SUMMARIZE = "Summarize the selected cards in a note.";
const UPDATE = "Bring this board up to date with what is new in the project.";
const KEY_DOCS = "Look through the docs, plans and designs we have already built in this project, and lay out the most important ones on a new board for me.";

const texts = (list) => list.map((a) => a.text);
const board = (more = {}) => ({ nodes: [{ id: "a" }], readOnly: false, ...more });

test("the starters say their words, on this board when it is empty and on a new board otherwise", () => {
  assert.equal(starterText("key-docs"), KEY_DOCS);
  assert.equal(starterText("key-docs", { onBoard: true }), KEY_DOCS.replace("on a new board", "on this board"));
  assert.equal(
    starterText("feature-glance", { onBoard: true, feature: "export" }),
    "Lay out export at a glance on this board: its decisions, plan phases, prototypes and overviews, with arrows for the order.",
  );
  assert.equal(
    starterText("project-map"),
    "Lay out how this project fits together on a new board: only the main parts, grouped in regions, with arrows for what talks to what, each one linking the doc that explains it.",
  );
  assert.deepEqual(STARTER_IDS.map(starterLabel), ["The project's key docs", "This feature at a glance", "How the project fits together"]);
  assert.deepEqual(startersOffered(SPEC), STARTER_IDS);
  assert.deepEqual(startersOffered(""), ["key-docs", "project-map"]);
});

test("the console offers the step's ask and one starter, and nothing for a workflow with no ask of its own", () => {
  for (const workflow of WORKFLOWS) {
    const withSpec = consoleAsks({ workflow, specDir: SPEC });
    const without = consoleAsks({ workflow, specDir: "" });
    if (!Object.hasOwn(STEP, workflow)) {
      assert.deepEqual([withSpec, without], [[], []], workflow);
      continue;
    }
    assert.deepEqual(texts(withSpec), [STEP[workflow], starterText("feature-glance", { feature: "export" })], workflow);
    assert.deepEqual(texts(without), NEEDS_SPEC.includes(workflow) ? [KEY_DOCS] : [STEP[workflow], KEY_DOCS], workflow);
    assert.equal(withSpec[1].starter, "feature-glance");
    assert.equal(without.at(-1).starter, "key-docs");
  }
});

test("an empty board offers the starters, for this board", () => {
  const empty = board({ nodes: [] });
  assert.deepEqual(boardAsks({ workflow: "plan", specDir: SPEC, board: empty }).map((a) => a.starter), STARTER_IDS);
  assert.deepEqual(boardAsks({ workflow: "plan", specDir: "", board: empty }).map((a) => a.starter), ["key-docs", "project-map"]);
  assert.match(boardAsks({ workflow: "git", board: empty })[0].text, /on this board for me\.$/);
});

test("a board with cards offers three at most, the selection and the update first", () => {
  const ask = (more, selectedCount = 0, workflow = "plan", specDir = SPEC) => texts(boardAsks({ workflow, specDir, board: board(more), selectedCount }));
  assert.deepEqual(ask({}), [GROUP, ARROWS, STEP.plan]);
  assert.deepEqual(ask({}, 2), [SUMMARIZE, GROUP, ARROWS]);
  assert.deepEqual(ask({ starter: "project-map" }), [UPDATE, GROUP, ARROWS]);
  assert.deepEqual(ask({ starter: "project-map" }, 1), [SUMMARIZE, UPDATE, GROUP]);
  assert.deepEqual(ask({ starter: "someone-else's" }), [GROUP, ARROWS, STEP.plan], "an unknown starter counts as none");
  assert.deepEqual(ask({}, 0, "plan", ""), [GROUP, ARROWS]);
  assert.deepEqual(ask({}, 0, "git"), [GROUP, ARROWS]);
  for (const workflow of WORKFLOWS) {
    assert.ok(consoleAsks({ workflow, specDir: SPEC }).length <= 2, workflow);
    assert.ok(boardAsks({ workflow, specDir: SPEC, board: board({ starter: "key-docs" }), selectedCount: 3 }).length <= 3, workflow);
  }
});

test("a board that cannot be changed now, or no board, offers nothing", () => {
  for (const more of [{ readOnly: true }, { fixed: true }, { fixed: true, nodes: [] }]) {
    assert.deepEqual(boardAsks({ workflow: "plan", specDir: SPEC, board: board(more), selectedCount: 1 }), []);
  }
  assert.deepEqual(boardAsks({ workflow: "plan", specDir: SPEC, board: null }), []);
});
