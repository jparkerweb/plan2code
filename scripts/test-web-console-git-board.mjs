// Web console tests, the tabbed git board's rules: next step, tabs, badges, busy.
// Run with: node --test scripts/test-web-console-git-board.mjs
//
// Every sample repo state the Pathfinder sketches moved between lives in
// scripts/fixtures/git-board-states.mjs, each with the next step it must
// produce. The rules are pure (git-board.js), so no browser is needed.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { JOURNEYS, NOW, STATES } from "./fixtures/git-board-states.mjs";
import {
  BRANCH_TYPES,
  GIT_TABS,
  PATH_STOPS,
  boardPath,
  busyMode,
  cardShowsFiles,
  commitAction,
  formSpent, commitLanded,
  commitTicks,
  controlAllowed,
  createSources,
  gitReply,
  nextStep,
  pickTab,
  readSuggestion,
  resultText,
  saveForm,
  tabBadges,
} from "../src/web-console/public/git-board.js";
import { drawGitBoard } from "../src/web-console/public/git-board-view.js";

const VIEW_SRC = fs.readFileSync(new URL("../src/web-console/public/git-board-view.js", import.meta.url), "utf8");
const SAVE_SRC = fs.readFileSync(new URL("../src/web-console/public/git-save-view.js", import.meta.url), "utf8");

const MODES = ["offline", "running", "card", "idle"];
const ROLES = ["nav", "action", "done"];
const TAB_IDS = GIT_TABS.map((t) => t.id);

const step = (id) => nextStep(STATES[id].git, { now: NOW });
const badges = (id) => tabBadges(STATES[id].git, { now: NOW });

test("git board rules: every sample state gives its expected primary, secondary and tab", () => {
  for (const [id, s] of Object.entries(STATES)) {
    const n = nextStep(s.git, { now: NOW });
    const got = [n.primary ? n.primary.op : null, n.secondary[0] ? n.secondary[0].op : null];
    assert.deepEqual(got, s.expect, `${id}: primary and secondary`);
    assert.equal(n.tab, s.expectTab, `${id}: owning tab`);
    if (s.expectLine) assert.equal(n.line, s.expectLine, `${id}: line`);
    assert.ok(n.secondary.length <= (n.primary ? 1 : 2), `${id}: at most one secondary beside a primary`);
    for (const st of [n.primary, ...n.secondary].filter(Boolean)) assert.ok(TAB_IDS.includes(st.tab), `${id}: ${st.op} has a tab`);
  }
});

test("git board rules: every journey names states that exist", () => {
  for (const j of JOURNEYS) for (const id of j.states) assert.ok(STATES[id], `${j.id} names ${id}`);
});

test("git board rules: held-back files never drive the step, and fill an empty secondary with the ignore offer", () => {
  const held = step("e-held-only");
  assert.equal(held.primary, null);
  assert.deepEqual(held.secondary.map((s) => s.op), ["ignore", "refresh"]);
  assert.equal(held.secondary[0].label, "Add `.env.local` to .gitignore");
  assert.deepEqual(held.secondary[0].files, [".env.local"]);
  assert.equal(held.held, "`.env.local` held back");
  assert.equal(held.tab, "changes");

  const dirty = step("cp-dirty");
  assert.equal(dirty.primary.why, "3 files changed on feature/ABC-12001-export-csv.", "4 changes minus the held-back .env.local");
  assert.equal(dirty.held, "`.env.local` held back");

  const two = nextStep({
    ...STATES["e-held-only"].git,
    changes: {
      count: 2,
      heldBack: 2,
      files: [
        { path: ".env.local", state: "new", untracked: true, risky: true },
        { path: "dump.sql", state: "new", untracked: true, risky: true },
      ],
      untrackedDirs: [],
    },
  }, { now: NOW });
  assert.equal(two.held, "2 files held back");
  assert.equal(two.secondary[0].label, "Add 2 held-back files to .gitignore");
  assert.equal(two.secondary[0].why, "Keep them out of every commit.");
  assert.equal(held.secondary[0].why, "Keep it out of every commit.");
});

test("git board rules: no default branch means no clean-up step or badge, as boardActions() offers none", () => {
  const git = STATES["e-gone"].git;
  assert.equal(step("e-gone").secondary[0].op, "cleanup");
  const noDefault = { ...git, defaultBranch: null, branches: git.branches.map((b) => ({ ...b, default: false, merged: false, gone: b.current ? b.gone : b.name === "chore/bump-deps" })) };
  const n = nextStep(noDefault, { now: NOW });
  assert.ok(![n.primary, ...n.secondary].some((s) => s && s.op === "cleanup"));
  assert.equal(tabBadges(noDefault, { now: NOW }).branches, null);
});

test("git board badges: no 'not published' badge before the first commit, even with a remote", () => {
  const git = { ...STATES["e-first-commit"].git, remotes: STATES["cp-dirty"].git.remotes, lastFetch: STATES["cp-dirty"].git.lastFetch };
  const n = nextStep(git, { now: NOW });
  assert.equal(n.primary.op, "commit");
  assert.equal(tabBadges(git, { now: NOW }).sync, null);
});

test("git board rules: the stale line never changes the step, and needs a remote", () => {
  const fresh = step("e-caught-up");
  const stale = step("e-stale");
  assert.equal(fresh.stale, null);
  assert.equal(stale.stale, "Checked 3 hr. ago — Refresh?");
  assert.deepEqual(stale.primary, fresh.primary);
  assert.deepEqual(stale.secondary.map((s) => s.op), fresh.secondary.map((s) => s.op));
  assert.equal(step("e-no-remote").stale, null);
  const never = nextStep({ ...STATES["e-caught-up"].git, lastFetch: null }, { now: NOW });
  assert.equal(never.stale, "Never checked — Refresh?");
});

test("git board rules: no remote reads 'Nothing to commit … no remote yet', and still offers Refresh", () => {
  const n = step("e-no-remote");
  assert.equal(n.line, "Nothing to commit on main · no remote yet");
  assert.deepEqual(n.secondary.map((s) => [s.op, s.label]), [["create", "New branch"], ["refresh", "Refresh"]]);
});

test("git board rules: a pushed branch on an unknown host gets no pull request step", () => {
  const git = STATES["pc-pushed"].git;
  const unknown = { ...git, remotes: git.remotes.map((r) => ({ ...r, kind: null })) };
  assert.equal(step("pc-pushed").primary.op, "pr");
  assert.ok(step("pc-pushed").primary.url.startsWith("https://"));
  const n = nextStep(unknown, { now: NOW });
  assert.notEqual(n.primary && n.primary.op, "pr");
  assert.ok(![n.primary, ...n.secondary].some((s) => s && s.op === "pr"));
});

test("git board rules: mid-operation, Fix the files while markers remain, then Continue, Abort once", () => {
  const fix = step("pc-conflict");
  assert.equal(fix.primary.label, "Fix the files");
  assert.equal(fix.secondary[0].label, "Abort the rebase");
  assert.equal(step("pc-resolved").primary.op, "continue");
  const am = nextStep({ ...STATES["pc-resolved"].git, inProgress: "am" }, { now: NOW });
  assert.equal(am.secondary[0].label, "Abort the git am");
});

test("git board rules: a Save step that commits is one step, and a push or pull that waits is the quieter one", () => {
  const main = step("nb-main-dirty");
  assert.deepEqual([main.primary.op, main.primary.label], ["create-commit", "Save your work"]);
  assert.notEqual(main.secondary[0].op, "commit", "no second way to commit");
  const git = STATES["nb-main-dirty"].git;
  const waiting = (head) => nextStep({ ...git, head: { ...git.head, ...head } }, { now: NOW }).secondary[0].op;
  assert.equal(waiting({ ahead: 2 }), "push");
  assert.equal(waiting({ ahead: 2, behind: 1 }), "pull");

  const detached = step("e-detached-dirty");
  assert.equal(detached.primary.label, "Save your work");
  assert.equal(detached.primary.why, "You're on commit a1b2c3d, not a branch. Your changes go on a new one.");
  assert.equal(step("cp-dirty").primary.label, "Save your work");
  assert.equal(step("e-first-commit").primary.label, "Make the first commit");
});

test("git board badges: each tab badges what it has waiting", () => {
  const dirty = badges("cp-dirty");
  assert.deepEqual([dirty.changes.text, dirty.changes.kind, dirty.changes.next], ["3", "count", false]);
  assert.equal(dirty.changes.label, "3 waiting");
  assert.equal(dirty.branches.text, "2");
  assert.equal(dirty.branches.next, false);
  assert.equal(dirty.sync, null);

  const held = badges("e-held-only");
  assert.deepEqual([held.changes.kind, held.changes.text, held.changes.next], ["dot", "·", false]);

  assert.equal(badges("e-many-branches").branches.text, "40");
  assert.equal(badges("pc-diverged").sync.text, "↑1 ↓3");
  assert.equal(badges("pc-diverged").sync.label, "1 to push, 3 to pull");
  assert.equal(badges("nb-unpublished").sync.text, "↑");
  assert.equal(badges("e-gone").sync.text, "↑");
  assert.equal(badges("e-stale").sync.text, "?");
  assert.equal(badges("e-caught-up").sync, null);

  const conflict = badges("pc-conflict");
  assert.equal(conflict.sync.kind, "warn");
  assert.equal(conflict.sync.text, "!");
  assert.equal(conflict.changes, null);
  assert.equal(conflict.branches, null);
});

test("git board busy: offline beats running beats a waiting card", () => {
  for (let bits = 0; bits < 16; bits++) {
    const f = { running: Boolean(bits & 1), cardWaiting: Boolean(bits & 2), gone: Boolean(bits & 4), pending: Boolean(bits & 8) };
    const want = f.gone || f.pending ? "offline" : f.running ? "running" : f.cardWaiting ? "card" : "idle";
    assert.equal(busyMode(f), want, JSON.stringify(f));
  }
  assert.equal(busyMode(), "idle");
});

test("git board busy: nav always works, actions only when idle, Done with git while idle or a card waits", () => {
  const want = {
    nav: { offline: true, running: true, card: true, idle: true },
    action: { offline: false, running: false, card: false, idle: true },
    done: { offline: false, running: false, card: true, idle: true },
  };
  for (const role of ROLES) for (const mode of MODES) assert.equal(controlAllowed(mode, role), want[role][mode], `${role} in ${mode}`);
  assert.equal(controlAllowed("idle", "nonsense"), false);
});

test("git board tabs: a landed click and arriving go to the step's tab; reload and background keep yours", () => {
  for (const current of ["changes", "branches", "sync"]) {
    assert.equal(pickTab({ current, stepTab: "branches", reason: "landed" }), "branches");
    assert.equal(pickTab({ current, stepTab: "branches", reason: "arrival" }), "branches");
    assert.equal(pickTab({ current, stepTab: "branches", reason: "reload" }), current);
    assert.equal(pickTab({ current, stepTab: "branches", reason: "background" }), current);
  }
  for (const current of [null, "nonsense"]) {
    assert.equal(pickTab({ current, stepTab: "changes", reason: "reload" }), "changes");
    assert.equal(pickTab({ current, stepTab: "changes", reason: "background" }), "changes");
  }
  assert.equal(pickTab({ current: null, stepTab: null, reason: "arrival" }), "sync");
});

/* ------------------------------------------------------------ the view */

// The node API git-board-view.js may use (its header comment, phase 2 Task
// 2.1), and nothing else: touching any other property throws, so the view
// cannot drift onto something the real DOM has and this fake does not.
const NODE_API = new Set([
  "appendChild", "append", "replaceChildren", "setAttribute", "removeAttribute", "addEventListener", "classList",
  "className", "id", "type", "value", "checked", "disabled", "textContent", "placeholder", "title", "open", "href",
  "target", "rel", "tabIndex",
]);
// What the test itself reads off a recorded node.
const TEST_ONLY = new Set(["tag", "children", "attrs", "listeners", "parent", "classes", "text"]);

function fakeNode(tag) {
  const n = {
    tag, children: [], attrs: {}, listeners: {}, parent: null, classes: new Set(), text: "",
    id: "", type: "", value: "", checked: false, disabled: false, placeholder: "", title: "", open: false,
    href: "", target: "", rel: "", tabIndex: 0,
    appendChild(c) {
      c.parent = proxy;
      n.children.push(c);
      return c;
    },
    append(...cs) {
      for (const c of cs) proxy.appendChild(c);
    },
    replaceChildren(...cs) {
      n.children = [];
      n.text = "";
      proxy.append(...cs);
    },
    setAttribute(k, v) {
      n.attrs[k] = String(v);
    },
    removeAttribute(k) {
      delete n.attrs[k];
    },
    addEventListener(type, fn) {
      (n.listeners[type] ||= []).push(fn);
    },
    classList: {
      add: (...c) => c.forEach((x) => n.classes.add(x)),
      remove: (...c) => c.forEach((x) => n.classes.delete(x)),
      toggle: (c, force) => {
        const on = force === undefined ? !n.classes.has(c) : Boolean(force);
        if (on) n.classes.add(c);
        else n.classes.delete(c);
        return on;
      },
      contains: (c) => n.classes.has(c),
    },
  };
  const proxy = new Proxy(n, {
    get(t, key) {
      if (typeof key !== "string" || TEST_ONLY.has(key)) return t[key];
      if (!NODE_API.has(key)) throw new Error(`the view used .${key}, which is not in its node API`);
      if (key === "className") return [...t.classes].join(" ");
      if (key === "textContent") return t.text + t.children.map((c) => c.textContent).join("");
      return t[key];
    },
    set(t, key, v) {
      if (typeof key === "string" && !NODE_API.has(key) && !TEST_ONLY.has(key)) throw new Error(`the view set .${key}, which is not in its node API`);
      if (key === "className") t.classes = new Set(String(v || "").split(/\s+/).filter(Boolean));
      else if (key === "textContent") {
        t.children = [];
        t.text = v == null ? "" : String(v);
      } else t[key] = v;
      return true;
    },
  });
  return proxy;
}

/** The helpers the view is handed, recording every node made. */
function fakeH() {
  const all = [];
  const el = (tag, className, text) => {
    const n = fakeNode(tag);
    if (className) n.className = className;
    if (text != null) n.textContent = text;
    all.push(n);
    return n;
  };
  return { el, md: (text, cls) => el("div", cls, text), copyButton: (text, cls) => el("button", cls, "Copy"), all };
}

/** ctx.on, recording every call as [name, ...args]. */
function fakeOn() {
  const calls = [];
  const rec = (name) => (...args) => calls.push([name, ...args]);
  return {
    calls,
    send: rec("send"), redraw: rec("redraw"), pickTab: rec("pickTab"), openPanel: rec("openPanel"), toggleTools: rec("toggleTools"),
    closePanel: rec("closePanel"), pickPrHost: rec("pickPrHost"), persist: rec("persist"),
    setForm: rec("setForm"), setPicks: rec("setPicks"), commit: rec("commit"), openDiff: rec("openDiff"),
  };
}

// The Create prompt's fields as openCreate() in git-host.js seeds them.
const seedCreate = (git) => ({ from: createSources(git).preset, type: BRANCH_TYPES[0], description: "", name: null });

// The panels each tab can draw.
const PANELS = { changes: [null], branches: [null, "create", "cleanup"], sync: [null] };

// `save` is what the host holds of the Save form: { form, ticks, ignore }, plus the agent's `board`.
// `git` and `notice` stand in for the state's own.
function draw(id, { mode = "idle", tab = null, panel = null, create = null, tools = false, save = {}, git = STATES[id].git, notice = STATES[id].result || null } = {}) {
  const step = nextStep(git, { now: NOW });
  const board = {
    tab, tools, panel,
    create: create || (panel === "create" ? seedCreate(git) : null),
    sweep: null, query: "", showAll: false, remoteOpen: null, base: null,
  };
  const h = fakeH();
  const on = fakeOn();
  const form = saveForm(git, save);
  const out = drawGitBoard({
    git, board, form, now: NOW, mode, step, badges: tabBadges(git, { now: NOW }), notice, activity: STATES[id].busy || null,
    hasCard: false, offlineReason: "gone", h, on,
  });
  return { ...out, h, on, board, step, form };
}

function walk(node, out = []) {
  out.push(node);
  for (const c of node.children) walk(c, out);
  return out;
}

const isControl = (n) => ["button", "input", "select"].includes(n.tag) || (["a", "span"].includes(n.tag) && n.classes.has("git-pr-open"));
const controls = (node) => walk(node).filter(isControl);
const isOff = (n) => (n.tag === "span" ? n.attrs["aria-disabled"] === "true" : Boolean(n.disabled));
// A control's words: its own text, or for a bare box, the label around it.
const words = (n) => n.textContent.trim() || (n.parent && n.parent.tag === "label" ? n.parent.textContent.trim() : "");

function* everyRender(modes = ["idle", "running", "card", "offline"]) {
  for (const id of Object.keys(STATES)) {
    for (const mode of modes) {
      for (const tab of TAB_IDS) for (const panel of PANELS[tab]) yield { id, mode, tab, panel, r: draw(id, { mode, tab, panel, tools: true }) };
      // The Save form's other branch, its select on show, and a name that is taken.
      for (const form of [{ where: "other" }, { where: "new", branchName: "chore/bump-deps" }]) {
        yield { id, mode, tab: "changes", panel: form.where, r: draw(id, { mode, tab: "changes", tools: true, save: { form } }) };
      }
    }
  }
}

test("git board view: no control leaks the busy lock, in any state, mode, tab or panel", () => {
  let checked = 0;
  for (const { id, mode, tab, panel, r } of everyRender()) {
    const where = `${id} · ${mode} · ${tab} · ${panel}`;
    const all = controls(r.node);
    for (const c of all) {
      const gate = c.attrs["data-gate"];
      assert.ok(["nav", "action", "done"].includes(gate), `${where}: "${words(c)}" (${c.tag}) has no data-gate`);
      const own = c.attrs["data-own"] === "true";
      if (!controlAllowed(mode, gate)) assert.ok(isOff(c), `${where}: "${words(c)}" is live while busy`);
      else assert.equal(isOff(c), own, `${where}: "${words(c)}" is ${isOff(c) ? "grayed with no reason of its own" : "live despite its own reason"}`);
      checked++;
    }
    const done = all.filter((c) => c.textContent === "Done with git");
    assert.equal(done.length, 1, `${where}: exactly one Done with git`);
    assert.equal(!done[0].disabled, mode === "idle" || mode === "card", `${where}: Done with git live only while idle or a card waits`);
  }
  assert.ok(checked > 1000, "the guard looked at the board's controls");
});

test("git board view: every function of today's board is reachable in the card or the tools", () => {
  const texts = new Set();
  const ids = { select: new Set(), input: new Set() };
  const take = (r) => {
    for (const c of controls(r.node)) {
      texts.add(words(c));
      if (c.id && ids[c.tag]) ids[c.tag].add(c.id);
    }
  };
  for (const { r } of everyRender(["idle"])) take(r);
  take(draw("nb-main-dirty", { save: { form: { where: "other" } } }));
  // A name that is taken offers Switch to it.
  take(draw("cp-dirty", { tools: true, tab: "branches", panel: "create", create: { ...seedCreate(STATES["cp-dirty"].git), name: "main" } }));

  // Exact, except the labels that carry a count ("Commit 3 files", "Show all 179").
  const has = (want, prefix = false) => [...texts].some((t) => t === want || (prefix && t.startsWith(`${want} `)));
  for (const want of [
    "Add to .gitignore", "Commit and push", "New branch", "Create", "Switch", "Delete", "Choose which to clean up…",
    "Refresh", "Pull", "Publish", "Open pull request", "Copy", "Abort the rebase", "Continue", "Done with git",
    "Switch to it",
  ]) {
    assert.ok(has(want), `"${want}" is drawn somewhere`);
  }
  for (const want of ["Commit", "Show all", "Clean up", "Push"]) assert.ok(has(want, true), `"${want} …" is drawn somewhere`);
  for (const id of ["git-pr-base", "git-new-from", "git-new-type", "git-save-other"]) assert.ok(ids.select.has(id), `select #${id}`);
  for (const id of ["git-search", "git-new-desc", "git-new-name", "git-subject", "git-save-name", "git-where-new", "git-where-here", "git-where-other"]) assert.ok(ids.input.has(id), `input #${id}`);

  for (const [id, s] of Object.entries(STATES)) {
    const head = draw(id).node.children.find((c) => c.tag === "header");
    if (s.git.head.branch) assert.ok(head.textContent.includes(s.git.head.branch), `${id}: the header names the branch`);
  }
  // A pushed branch's name is a link to it on its host, in every mode; an unpublished one is plain text.
  const branchLink = (id, mode) => walk(draw(id, { mode }).node).find((n) => n.tag === "a" && n.classes.has("git-branch-link"));
  for (const mode of MODES) {
    const a = branchLink("cp-pushed", mode);
    assert.equal(a.href, `https://github.com/jparkerweb/plan2code/tree/${STATES["cp-pushed"].git.head.branch}`, `cp-pushed · ${mode}`);
    assert.equal(a.target, "_blank");
    assert.equal(a.rel, "noopener");
    assert.equal(a.textContent, STATES["cp-pushed"].git.head.branch);
  }
  assert.equal(branchLink("e-gone", "idle"), undefined, "no link once the remote copy is deleted");
  assert.equal(branchLink("e-no-remote", "idle"), undefined, "no link with no remote");
  assert.ok(draw("e-no-remote").node.children[0].textContent.includes("git remote add origin <url>"));
});

test("git board view: pins on its source and on a few states", () => {
  const sources = [
    ["git-board-view.js", VIEW_SRC, ["./git-board.js", "./git-save-view.js"]],
    ["git-save-view.js", SAVE_SRC, ["./git-board.js"]],
  ];
  for (const [file, src, allowed] of sources) {
    for (const word of ["document", "window", "querySelector", "getBoundingClientRect", ".style"]) {
      assert.ok(!src.includes(word), `${file} never names ${word}`);
    }
    const imports = [...src.matchAll(/\bfrom\s+["']([^"']+)["']/g)].map((m) => m[1]);
    assert.deepEqual(imports, allowed, `${file} imports only ${allowed.join(" and ")}`);
    assert.doesNotMatch(src, /\bimport\s*\(/, "and nothing dynamically");
  }

  const conflict = controls(draw("pc-conflict").node).filter((c) => c.textContent.startsWith("Abort"));
  assert.equal(conflict.length, 1, "mid-rebase, Abort is offered once");

  const held = draw("e-held-only");
  const strip = walk(held.node).find((n) => n.classes.has("git-step"));
  assert.ok(strip, "the task card is drawn");
  assert.ok(walk(strip).find((n) => n.classes.has("git-held")).textContent.includes("`.env.local` held back"));
  assert.ok(controls(strip).some((c) => c.textContent === "Add `.env.local` to .gitignore"), "the ignore offer is the secondary");
});

test("git board view: a working line carries the spinner, and only while running", () => {
  const lines = (r) => walk(r.node).filter((n) => n.classes.has("git-activity"));
  const spun = (n) => n.children.some((c) => c.classes.has("spinner") && c.classes.has("tiny"));

  const busy = lines(draw("cp-committing", { mode: "running", tab: "changes" }));
  assert.equal(busy.length, 2, "the header and the task card both say what is under way");
  for (const n of busy) {
    assert.ok(spun(n), `"${n.textContent}" has a spinner`);
    assert.equal(n.textContent, "Committing 3 files on feature/ABC-12001-export-csv");
  }

  const quiet = lines(draw("cp-dirty", { mode: "running", tab: "changes" }));
  assert.equal(quiet.length, 1, "with no activity, only the task card speaks");
  assert.ok(spun(quiet[0]));
  assert.equal(quiet[0].textContent, "Plan2Code is working on it.");

  assert.equal(lines(draw("cp-committing", { mode: "idle", tab: "changes" })).length, 0, "idle shows no working line");
});

// As in a browser, a disabled button does nothing.
const click = (n) => !n.disabled && n.listeners.click.forEach((fn) => fn());
// A file name that opens the file's changes.
const isName = (c) => c.classes.has("git-open");

// The card's buttons (and links), not the file table's ticks and names inside it.
const stepButtons = (r) => controls(walk(r.node).find((n) => n.classes.has("git-step"))).filter((c) => c.tag !== "input" && !isName(c));

test("git board view: each step's click goes out as the board offers it", () => {
  const held = draw("e-held-only");
  click(stepButtons(held).find((c) => c.textContent.startsWith("Add ")));
  assert.deepEqual(held.on.calls, [["openPanel", "commit", { ignore: [".env.local"], ticks: [] }]]);

  const unpublished = draw("nb-unpublished");
  click(stepButtons(unpublished).find((c) => c.textContent === "Publish"));
  assert.deepEqual(unpublished.on.calls, [["send", "publish", { remote: "origin" }]]);

  // On a Save stop the form's buttons are the card's only ones.
  const main = draw("nb-main-dirty");
  assert.deepEqual(stepButtons(main).filter((c) => !c.classes.has("git-stale-refresh")).map(words), ["Commit 2 files", "Commit and push"]);
  stepButtons(main).forEach(click);
  assert.deepEqual(main.on.calls, [], "with no name for the branch yet, neither is live");

  const dirty = draw("cp-dirty", { tab: "changes" });
  stepButtons(dirty).forEach(click);
  assert.deepEqual(dirty.on.calls, [["commit", { push: false }], ["commit", { push: true }]]);

  const fix = draw("pc-conflict");
  assert.ok(!walk(fix.node).some((n) => n.classes.has("git-hint")), "no hint pointing at another tab");

  const op = draw("pc-conflict");
  const opButtons = controls(walk(op.node).find((n) => n.classes.has("git-op")));
  opButtons.forEach(click);
  assert.deepEqual(op.on.calls, [["send", "continue", {}, { operation: "rebase" }], ["send", "abort", {}, { operation: "rebase" }]]);
});

test("git board view: with only held-back files left, the Changes tab draws the same form, and never commits onto a detached HEAD", () => {
  const save = { form: { where: "here" }, ticks: new Set(), ignore: new Set([".env.local"]) };
  const main = draw("e-held-only", { tools: true, tab: "changes", save });
  const panel = walk(main.node).find((n) => n.id === "git-panel-changes");
  const add = controls(panel).find((c) => c.textContent === "Add 1 to .gitignore");
  assert.ok(add && !add.disabled);
  click(add);
  assert.deepEqual(main.on.calls, [["commit", { push: false }]]);
  assert.equal(commitAction(STATES["e-held-only"].git, main.form).op, "commit");

  const git = { ...STATES["e-detached"].git, changes: STATES["e-held-only"].git.changes };
  const detached = draw("e-detached", { tools: true, tab: "changes", save, git });
  assert.equal(detached.step.primary.op, "create", "nothing to save: the step is only the branch");
  assert.equal(detached.form.where, "new", "the branch comes first, .gitignore pick and all");
  assert.ok(!controls(detached.node).some((c) => c.id === "git-where-here"));

  assert.equal(gitReply("commit", { files: [], ignore: [".env.local"] }), "Add .env.local to .gitignore and commit just .gitignore.");
  assert.equal(
    gitReply("create", { name: "fix/x", from: "a1b2c3d", then: "commit", files: [], ignore: [".env.local"] }),
    "Create fix/x from a1b2c3d. Then add .env.local to .gitignore and commit just .gitignore."
  );
  assert.equal(gitReply("commit", { files: ["a.js"], ignore: ["dist/"] }), "Commit this file: a.js. Add dist/ to .gitignore.");
});

test("git board host: the host draws the board only through drawGitBoard, and the server serves the view", () => {
  const host = fs.readFileSync(new URL("../src/web-console/public/screens/git-host.js", import.meta.url), "utf8");
  for (const gone of ["gitActionBar", "gitBranches", "smallButton", "gitHeader", "gitCommitPanel"]) {
    assert.ok(!host.includes(`function ${gone}(`), `git-host.js no longer defines ${gone}()`);
  }
  const drawCalls = [...host.matchAll(/\bdrawGitBoard\(/g)].length;
  assert.equal(drawCalls, 1, "one call to drawGitBoard");
  const body = host.slice(host.indexOf("function renderGitBoard("), host.indexOf("function rememberGitTabScroll("));
  assert.ok(body.includes("drawGitBoard("), "renderGitBoard is the one that calls it");
  const server = fs.readFileSync(new URL("../src/web-console/static.mjs", import.meta.url), "utf8");
  const servable = server.slice(server.indexOf("const SERVABLE = new Set(["), server.indexOf("]);", server.indexOf("const SERVABLE = new Set([")));
  assert.ok(servable.includes('"git-board-view.js"'), "SERVABLE includes git-board-view.js");
  assert.ok(servable.includes('"screens/git-host.js"'), "SERVABLE includes screens/git-host.js");
});

test("git board docs: the agent prose, Help topic and readme describe the tabbed board", () => {
  const read = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");
  const notes = read("../src/web-console/notes/git.md");
  const finishing = notes.slice(notes.indexOf("**Finishing"));
  assert.ok(finishing.includes("Done with git"), "notes/git.md Finishing names Done with git");
  assert.ok(finishing.includes("cancel"), "notes/git.md Finishing cancels an open card");
  assert.ok(!finishing.includes('"settle": ["<id>"]'), "the cancel rule never settles a card nothing was sent to");
  assert.ok(notes.includes("`files[]` may be empty"), "notes/git.md allows a .gitignore-only commit");
  assert.ok(read("../src/plan2code-git.md").includes("Done with git"), "plan2code-git.md names Done with git");
  const html = read("../src/web-console/public/index.html");
  const start = html.indexOf('<section class="help-panel" data-tab="git">');
  const help = html.slice(start, html.indexOf("</section>", start));
  for (const word of ["Changes", "Branches", "Sync", "Done with git"]) assert.ok(help.includes(word), `Help's git topic mentions ${word}`);
  // Help's text wraps inside a sentence, so it is read with the line breaks taken out.
  const words = help.replace(/\s+/g, " ");
  for (const button of ["Commit and push", "Add to .gitignore"]) assert.ok(words.includes(button), `Help's git topic names ${button}`);
  for (const old of ["one board", "one page", "Start a branch and commit"]) assert.ok(!words.includes(old), `Help's git topic no longer says "${old}"`);
  assert.ok(!read("../.readme/web-console.md").includes("commits on one page"), "the readme no longer says commits on one page");
});

test("git board view: a landed result splits the task card into Just landed and Still on the tree", () => {
  const landed = (id, notice) => draw(id, { notice });
  const notice = { id: "git-result", kind: "notice", op: "commit", title: "Committed 1eef797", body: "Mark the last-used model in the launcher menu (3 files, +845/-71)." };

  const r = landed("cp-dirty", notice);
  const duo = walk(r.node).find((n) => n.classes.has("git-duo"));
  assert.ok(duo, "a landed notice draws the two zones");
  const left = walk(duo).find((n) => n.classes.has("git-landed"));
  const rest = walk(duo).find((n) => n.classes.has("git-left"));
  assert.ok(left, "the landed zone is there");
  assert.ok(rest, "the still-on-the-tree zone is there");
  assert.ok(left.textContent.includes("Committed 1eef797"), "the landed zone carries the notice");
  assert.ok(rest.textContent.includes("Still on the tree"));
  assert.equal(walk(rest).filter((n) => n.classes.has("git-save")).length, 1, "the form replaces the table and its button");
  assert.ok(!walk(r.node).some((n) => n.classes.has("git-result")), "no thin result line beside the zones");
  click(controls(rest).find((c) => c.textContent === "Commit 3 files"));
  assert.deepEqual(r.on.calls[0], ["commit", { push: false }]);
  assert.equal(controls(left).length, 1, "the landed zone keeps its one follow-through");
  const onMain = STATES["nb-main-dirty"].git;
  const ahead = draw("nb-main-dirty", { notice, git: { ...onMain, head: { ...onMain.head, ahead: 1 } } });
  const push = controls(walk(ahead.node).find((n) => n.classes.has("git-landed")));
  assert.deepEqual(push.map(words), ["Push 1"], "on the default branch too");

  const plain = landed("cp-dirty", { id: "git-result", kind: "notice", title: "Committed 1eef797", body: "no op marker" });
  assert.ok(walk(plain.node).some((n) => n.classes.has("git-result")), "a notice with no op keeps the thin line");
  assert.ok(!walk(plain.node).some((n) => n.classes.has("git-duo")), "and no zones");

  const clean = landed("nb-unpublished", notice);
  const duoClean = walk(clean.node).find((n) => n.classes.has("git-duo"));
  assert.ok(duoClean, "zones still draw when nothing is left to commit");
});

/* ------------------------------------------------- the guided path */

// Where each sample state sits on the path: the current stop, or null when
// nothing is left (every stop done) or an operation has paused the path.
const PATH_AT = {
  "cp-dirty": "save", "cp-committing": "save", "cp-ahead": "share", "cp-pushing": "share", "cp-pushed": "review",
  "nb-main-dirty": "save", "nb-creating": "save", "nb-unpublished": "share", "nb-publishing": "share", "nb-published": "review",
  "pc-diverged": "share", "pc-pulling": "share", "pc-conflict": null, "pc-resolved": null, "pc-continuing": null,
  "pc-rebased": "share", "pc-pushing": "share", "pc-pushed": "review",
  "e-caught-up": null, "e-stale": null, "e-held-only": null, "e-gone": "share", "e-no-remote": null,
  "e-first-commit": "save", "e-detached": "save", "e-detached-dirty": "save", "e-many-branches": "tidy",
};

test("git board path: four stops, Save, Share, Review and Tidy, in that order", () => {
  assert.deepEqual(PATH_STOPS.map((s) => [s.id, s.label]), [["save", "Save"], ["share", "Share"], ["review", "Review"], ["tidy", "Tidy"]]);
  for (const s of PATH_STOPS) assert.ok(typeof s.hint === "string" && s.hint.length > 0, `${s.id} has a hint`);
});

test("git board path: every sample state lands on its stop; stops before it are done, after it still to do", () => {
  assert.deepEqual(Object.keys(PATH_AT).sort(), Object.keys(STATES).sort(), "every sample state has an expected stop");
  const ids = PATH_STOPS.map((s) => s.id);
  for (const [id, s] of Object.entries(STATES)) {
    const p = boardPath(s.git, nextStep(s.git, { now: NOW }));
    assert.equal(p.current, PATH_AT[id], `${id}: current stop`);
    assert.equal(p.paused, Boolean(s.git.inProgress), `${id}: paused only mid-operation`);
    assert.deepEqual(p.stops.map((x) => x.id), ids, `${id}: stops in order`);
    const at = ids.indexOf(p.current);
    p.stops.forEach((x, i) => {
      const want = p.paused ? "todo" : p.current === null ? "done" : i < at ? "done" : i === at ? "now" : "todo";
      assert.equal(x.state, want, `${id}: ${x.id} is ${want}`);
    });
  }
});

test("git board path: the card shows the file table only on a Save stop that commits", () => {
  const shows = (id) => cardShowsFiles(STATES[id].git, nextStep(STATES[id].git, { now: NOW }));
  for (const id of ["cp-dirty", "nb-main-dirty", "e-first-commit", "e-detached-dirty"]) assert.equal(shows(id), true, id);
  for (const id of ["e-detached", "e-held-only", "pc-conflict", "cp-ahead", "e-caught-up"]) assert.equal(shows(id), false, id);
});

test("git board badges: no tab is marked as the next step any more", () => {
  for (const id of Object.keys(STATES)) {
    const b = tabBadges(STATES[id].git, { now: NOW });
    for (const t of TAB_IDS) assert.ok(!b[t] || b[t].next === false, `${id}: ${t} is not marked next`);
  }
  assert.equal(tabBadges(STATES["cp-pushed"].git, { now: NOW }).sync, null, "a tab with nothing of its own has no badge");
});

test("git board view: the path, one task card and a closed tools fold-out lead the board", () => {
  for (const id of Object.keys(STATES)) {
    const r = draw(id);
    const nodes = walk(r.node);
    const path = nodes.find((n) => n.classes.has("git-route"));
    assert.ok(path, `${id}: the path is drawn`);
    assert.equal(path.children.length, 4, `${id}: four stops`);
    const now = path.children.filter((c) => c.classes.has("is-now"));
    assert.equal(now.length, PATH_AT[id] ? 1 : 0, `${id}: one current stop at most`);
    if (PATH_AT[id]) assert.ok(now[0].textContent.includes(PATH_STOPS.find((s) => s.id === PATH_AT[id]).label), `${id}: the right stop is current`);
    assert.equal(nodes.filter((n) => n.classes.has("git-step")).length, 1, `${id}: exactly one task card`);
    assert.ok(!nodes.some((n) => n.classes.has("git-hint")), `${id}: no "Next step is on" hint`);
    const tools = nodes.find((n) => n.classes.has("git-toolbox"));
    assert.ok(tools, `${id}: the tools fold-out is there`);
    const toggle = controls(tools).find((c) => c.classes.has("git-toolbox-toggle"));
    assert.equal(toggle.attrs["aria-expanded"], "false", `${id}: closed by default`);
    assert.equal(toggle.attrs["data-gate"], "nav", `${id}: opening it is never locked`);
    assert.ok(!nodes.some((n) => n.classes.has("git-tabs")), `${id}: no tab strip while closed`);
    const head = r.node.children.find((c) => c.tag === "header");
    assert.ok(controls(head).some((c) => c.textContent === "Done with git"), `${id}: Done with git sits in the header`);
  }
  const paused = walk(draw("pc-conflict").node).find((n) => n.classes.has("git-route"));
  assert.ok(paused.classes.has("is-paused"), "mid-rebase the path is paused");
});

test("git board view: opening the fold-out shows the tabs and the active tab's panel", () => {
  const r = draw("cp-ahead", { tools: true, tab: "branches" });
  const nodes = walk(r.node);
  const toggle = nodes.find((n) => n.classes.has("git-toolbox-toggle"));
  assert.equal(toggle.attrs["aria-expanded"], "true");
  assert.ok(nodes.some((n) => n.classes.has("git-tabs")), "the tab strip is inside");
  assert.ok(nodes.some((n) => n.id === "git-panel-branches"), "the Branches panel is drawn");
  click(toggle);
  assert.deepEqual(r.on.calls, [["toggleTools"]], "the toggle asks the host to flip it");
});

test("git board view: on a Save stop the file table sits in the task card, in the one commit form", () => {
  const main = draw("nb-main-dirty", { tools: true, tab: "changes" });
  const card = walk(main.node).find((n) => n.classes.has("git-step"));
  assert.ok(walk(card).some((n) => n.classes.has("git-files")), "the file table is in the card");
  assert.equal(walk(main.node).filter((n) => n.classes.has("git-save")).length, 1, "one form on the whole board, tools open");
  const changes = walk(main.node).find((n) => n.id === "git-panel-changes");
  assert.ok(!walk(changes).some((n) => n.classes.has("git-files")), "the Changes tab does not draw the table twice");
  assert.ok(changes.textContent.includes("in the Save step above"), "the Changes tab points at the card");

  const dirty = draw("cp-dirty", { tools: true, tab: "changes" });
  assert.equal(controls(dirty.node).filter((c) => /^Commit \d+ files?$/.test(c.textContent)).length, 1, "one Commit N files button");

  const detached = draw("e-detached", { tools: true, tab: "changes" });
  const dCard = walk(detached.node).find((n) => n.classes.has("git-step"));
  assert.ok(!walk(dCard).some((n) => n.classes.has("git-files")), "no table in a card that is not committing");
});

test("git board view: mid-operation the card is the operation, and Sync does not repeat it", () => {
  const r = draw("pc-conflict", { tools: true, tab: "sync" });
  const card = walk(r.node).find((n) => n.classes.has("git-step"));
  assert.ok(card.classes.has("git-op"), "the card lists the files and the two buttons");
  assert.equal(controls(r.node).filter((c) => c.textContent.startsWith("Abort")).length, 1, "Abort once, tools open or not");
  assert.equal(controls(r.node).filter((c) => c.textContent === "Continue").length, 1, "Continue once");
});

test("git board view: with only .gitignore picks the button says so, and with nothing picked it is off and says why", () => {
  const form = (save) => walk(draw("cp-dirty", { save }).node).find((n) => n.classes.has("git-save"));
  const main = (node) => controls(node).find((c) => c.classes.has("primary"));
  const only = form({ ticks: new Set(), ignore: new Set([".env.local"]) });
  assert.equal(main(only).textContent, "Add 1 to .gitignore");
  assert.ok(!main(only).disabled);

  const none = form({ ticks: new Set() });
  assert.equal(main(none).textContent, "Commit 0 files");
  assert.ok(main(none).disabled);
  assert.equal(main(none).title, "Tick a file, or add one to .gitignore.");
  assert.ok(none.textContent.includes("Tick a file, or add one to .gitignore."), "beside the buttons too");
});

test("git board view: the form says when .gitignore edits go along unticked, and when its message is not used", () => {
  const git = { ...onFeature, changes: { ...onFeature.changes, files: [...onFeature.changes.files, { path: ".gitignore", state: "modified" }] } };
  const text = (save) => formIn(draw("cp-dirty", { git, save })).textContent;
  const ALONG = "Your other changes in .gitignore go with it.";
  const UNUSED = "This message is about other files, so Plan2Code will suggest one for .gitignore.";
  const ignore = new Set([DIR]);
  assert.ok(text({ ticks: new Set([MINE]), ignore }).includes(ALONG));
  assert.ok(!text({ ticks: new Set([MINE, ".gitignore"]), ignore }).includes(ALONG), "ticked: they chose it");
  assert.ok(!text({ ticks: new Set([MINE]) }).includes(ALONG), "nothing to ignore: .gitignore stays out");

  const board = suggest([MINE]);
  assert.ok(text({ board, ticks: new Set(), ignore }).includes(UNUSED));
  assert.ok(!text({ board, ticks: new Set([MINE]), ignore }).includes(UNUSED));
  assert.ok(!text({ board, ticks: new Set() }).includes(UNUSED), "nothing is going at all");
  assert.ok(!text({ ticks: new Set(), ignore, form: { subject: "Ignore the fixtures" } }).includes(UNUSED), "typed: it is used");
});

test("git board rules: a kept form is spent once its files are committed, not on an empty pick, ignore picks or an unread tree", () => {
  const spent = (git, ticks, more = {}) => formSpent(git, ticks, saveForm(git, { ticks, ...more }));
  assert.equal(spent(onFeature, new Set(["gone.js"])), true);
  assert.equal(spent(onFeature, new Set(["gone.js", MINE])), false);
  assert.equal(spent(onFeature, new Set()), false, "they unticked everything");
  assert.equal(spent(onFeature, null), false);
  assert.equal(spent(onFeature, new Set([".gitignore"]), { ignore: new Set([DIR]) }), false);
  assert.equal(spent({ ...onFeature, changes: { files: [], untrackedDirs: [] } }, null), true, "a clean tree");
  assert.equal(spent({ ...onFeature, changes: null }, new Set([MINE])), false);
});

/* ------------------------------------------------- the form as drawn */

const SAVE_STATES = ["cp-dirty", "nb-main-dirty", "e-first-commit", "e-detached-dirty"];
const formIn = (r) => walk(r.node).find((n) => n.classes.has("git-save"));
const byIdIn = (node, id) => walk(node).find((n) => n.id === id);
const radios = (node) => walk(node).filter((n) => n.type === "radio");
const type = (input, value) => {
  input.value = value;
  input.listeners.input.forEach((fn) => fn());
};
const change = (input, value) => {
  if (typeof value === "boolean") input.checked = value;
  else if (value !== undefined) input.value = value;
  input.listeners.change.forEach((fn) => fn());
};
const button = (node, name) => controls(node).find((c) => c.tag === "button" && words(c) === name);

test("git board view: the form runs message, branch, buttons, files, and offers the branches each case allows", () => {
  const order = (id) => radios(formIn(draw(id))).map((n) => n.id.replace("git-where-", ""));
  assert.deepEqual(order("nb-main-dirty"), ["new", "here", "other"], "a new branch first on the default one");
  assert.deepEqual(order("cp-dirty"), ["here", "new", "other"], "the branch they are on first elsewhere");
  assert.deepEqual(order("e-detached-dirty"), ["new"], "only a new branch from a detached HEAD");
  assert.deepEqual(order("e-first-commit"), [], "no choice before the first commit");
  assert.ok(!walk(draw("e-first-commit").node).some((n) => n.tag === "fieldset"));

  const main = formIn(draw("nb-main-dirty"));
  assert.deepEqual(main.children.map((c) => c.tag), ["div", "fieldset", "div", "table"]);
  assert.ok(byIdIn(main.children[0], "git-subject"));
  assert.ok(main.children[2].classes.has("git-step-actions"));
  for (const r of radios(main)) assert.equal(r.attrs.name, "git-where", "one radio group");
  assert.ok(main.textContent.includes("Starts from main, your changes come along"));
  assert.ok(formIn(draw("e-detached-dirty")).textContent.includes("Starts from a1b2c3d, your changes come along"));

  const git = STATES["nb-main-dirty"].git;
  const lone = draw("nb-main-dirty", { git: { ...git, branches: git.branches.filter((b) => b.current || b.remote) } });
  assert.deepEqual(radios(formIn(lone)).map((n) => n.id), ["git-where-new", "git-where-here"], "no other local branch, no third choice");
  assert.ok(button(formIn(draw("nb-main-dirty")), "Commit and push"));
  assert.ok(!button(formIn(draw("e-first-commit")), "Commit and push"), "no remote, no push");
  assert.ok(!formIn(draw("pc-conflict")), "no form mid-rebase");
});

test("git board view: the message line hints, counts and says what is wrong, without a redraw", () => {
  const save = { board: suggest([LOGIN_JS], { branch: "fix/login" }) };
  const r = draw("nb-main-dirty", { save });
  const form = formIn(r);
  const box = byIdIn(form, "git-subject");
  const note = byIdIn(form, "git-subject-note");
  const count = walk(form).find((n) => n.classes.has("git-save-count"));
  assert.equal(box.value, "Add the export");
  assert.equal(note.textContent, "Suggested for these files. Edit it freely.");
  assert.equal(note.attrs["aria-live"], "polite");
  assert.equal(box.attrs["aria-describedby"], "git-subject-note");
  assert.equal(count.textContent, "14 of 100");
  const commit = button(form, "Commit 1 file");
  assert.ok(!commit.disabled);

  type(box, "It works!");
  assert.match(note.textContent, /^Leave out the !/);
  assert.equal(box.attrs["aria-invalid"], "true");
  assert.equal(count.textContent, "9 of 100");
  assert.ok(commit.disabled);
  assert.match(commit.title, /^Leave out the !/);
  type(box, "It works");
  assert.ok(!commit.disabled);
  assert.equal(box.attrs["aria-invalid"], undefined);
  assert.deepEqual(r.on.calls, [["setForm", { subject: "It works!" }], ["setForm", { subject: "It works" }]], "saved, never redrawn");

  const second = formIn(draw("nb-main-dirty", { save: { board: suggest([LOGIN_JS], { part: 1, of: 2 }) } }));
  assert.equal(byIdIn(second, "git-subject-note").textContent, "Commit 1 of 2, suggested for these files. Edit it freely.");
  const bare = formIn(draw("cp-dirty"));
  assert.equal(byIdIn(bare, "git-subject-note").textContent, "", "no suggestion, no hint");
  assert.equal(byIdIn(bare, "git-subject").placeholder, "Leave empty and Plan2Code suggests one");
});

test("git board view: the branch name line says whether it is free, and a taken one can be picked", () => {
  const r = draw("nb-main-dirty", { save: { board: suggest([LOGIN_JS], { branch: "fix/login" }) } });
  const form = formIn(r);
  const name = byIdIn(form, "git-save-name");
  const line = byIdIn(form, "git-save-name-note");
  assert.equal(line.textContent, "That name is free.");
  type(name, "chore/bump-deps");
  assert.match(line.textContent, /^chore\/bump-deps already exists here\./);
  assert.ok(button(form, "Commit 1 file").disabled);
  click(button(line, "Commit to it"));
  assert.deepEqual(r.on.calls.slice(1), [["setForm", { where: "other", otherBranch: "chore/bump-deps" }], ["redraw"]]);
  r.on.calls.length = 0;
  type(name, "main");
  click(button(line, "Commit to it"));
  assert.deepEqual(r.on.calls.slice(1), [["setForm", { where: "here" }], ["redraw"]], "the branch they are on is no other branch");
  type(name, "docs/readme-console");
  assert.equal(line.textContent, "origin/docs/readme-console already exists on origin. Pick another name.");
  assert.ok(!button(line, "Commit to it"), "a branch only on the remote is not committed to from here");
  type(name, "");
  assert.equal(line.textContent, "Name the new branch.");
  type(name, "fix/one");
  const said = line.children[0];
  type(name, "fix/ones");
  assert.equal(line.children[0], said, "the same words are not said again");

  const detached = formIn(draw("e-detached-dirty"));
  type(byIdIn(detached, "git-save-name"), "main");
  const taken = byIdIn(detached, "git-save-name-note");
  assert.equal(taken.textContent, "main already exists here. Pick another name.");
  assert.ok(!button(taken, "Commit to it"), "no button for a branch the form cannot pick");
});

test("git board view: a new branch can be picked when its suggested name is the branch they are on", () => {
  const current = STATES["cp-dirty"].git.head.branch;
  const board = suggest([MINE], { branch: current });
  const r = draw("cp-dirty", { save: { board } });
  change(byIdIn(r.node, "git-where-new"), true);
  assert.deepEqual(r.on.calls[0], ["setForm", { where: "new", branchName: "" }]);
  const picked = draw("cp-dirty", { save: { board, form: r.on.calls[0][1] } });
  assert.equal(picked.form.where, "new");
  assert.equal(byIdIn(picked.node, "git-save-name-note").textContent, "Name the new branch.");
});

test("git board view: a folder with a held-back file inside says why it is not ticked", () => {
  const base = STATES["cp-dirty"].git;
  const git = { ...base, changes: { ...base.changes, untrackedDirs: [{ path: DIR, files: 6, held: true }] } };
  const row = walk(draw("cp-dirty", { git }).node).find((n) => n.tag === "tr" && n.children[1] && n.children[1].textContent === DIR);
  assert.ok(row.textContent.includes("has held-back files"));
  assert.ok(!byIdIn(row, "git-tick-d0").checked);
});

test("git board view: picking a branch redraws, and another branch goes out by name", () => {
  const r = draw("nb-main-dirty");
  const other = r.form.others[0];
  change(byIdIn(r.node, "git-where-other"), true);
  change(byIdIn(r.node, "git-where-here"), true);
  assert.deepEqual(r.on.calls, [["setForm", { where: "other", otherBranch: other }], ["redraw"], ["setForm", { where: "here" }], ["redraw"]]);

  const picked = draw("nb-main-dirty", { save: { form: { where: "other", otherBranch: other } } });
  const select = byIdIn(picked.node, "git-save-other");
  assert.deepEqual(select.children.map((o) => o.value), picked.form.others);
  assert.equal(select.value, other);
  assert.ok(!byIdIn(picked.node, "git-save-name"), "the name box shows only for a new branch");
  change(select, picked.form.others[1]);
  assert.deepEqual(picked.on.calls, [["setForm", { where: "other", otherBranch: picked.form.others[1] }], ["redraw"]]);
});

test("git board view: the files come in groups, and only what git does not track can go to .gitignore", () => {
  for (const id of SAVE_STATES) {
    const { changes } = STATES[id].git;
    const form = formIn(draw(id));
    const can = walk(form).filter((n) => n.id.startsWith("git-ignore-")).map((n) => n.attrs["aria-label"]);
    const want = [...changes.files.filter((f) => f.untracked), ...changes.untrackedDirs].map((f) => `Add to .gitignore: ${f.path}`);
    assert.deepEqual(can, want, id);
    assert.equal(walk(form).filter((n) => n.id.startsWith("git-tick-")).length, changes.files.length + changes.untrackedDirs.length, `${id}: every file has a tick`);
  }
  const r = draw("cp-dirty", { save: { board: suggest([MINE]), ignore: new Set([".env.local"]) } });
  const groups = walk(r.node).filter((n) => n.classes.has("git-files-group")).map((n) => n.textContent);
  assert.deepEqual(groups, ["Suggested files (1)", "Other changes, left out unless you tick them (3)"]);
  const row = (path) => walk(r.node).find((n) => n.tag === "tr" && n.children[1] && n.children[1].textContent === path);
  assert.ok(row(".env.local").classes.has("is-ignored"));
  assert.ok(!row(MINE).classes.has("is-ignored"));

  // Either box clears the other, on new sets: the ones drawn from stay as they were.
  change(byIdIn(r.node, "git-ignore-d0"), true);
  change(byIdIn(r.node, "git-tick-f2"), true);
  change(byIdIn(r.node, "git-tick-f0"), false);
  assert.deepEqual(r.on.calls, [
    ["setPicks", { ticks: new Set([MINE]), ignore: new Set([".env.local", DIR]) }],
    ["setPicks", { ticks: new Set([MINE, ".env.local"]), ignore: new Set() }],
    ["setPicks", { ticks: new Set(), ignore: new Set([".env.local"]) }],
  ]);
  assert.deepEqual([...r.form.ticks], [MINE]);
});

test("git board view: an open question says why the card is locked, and only then", () => {
  for (const id of Object.keys(STATES)) {
    for (const mode of MODES) {
      for (const notice of [null, { id: "git-result", kind: "notice", op: "commit", title: "Committed" }]) {
        const lines = walk(draw(id, { mode, notice }).node).filter((n) => n.classes.has("git-locked"));
        assert.deepEqual(lines.map((n) => n.textContent), mode === "card" ? ["Answer the question above to use this."] : [], `${id} · ${mode}`);
      }
    }
  }
});

test("git board view: while the agent works, one line stands where the form's buttons were", () => {
  for (const notice of [null, { id: "git-result", kind: "notice", op: "commit", title: "Committed" }]) {
    const r = draw("cp-dirty", { mode: "running", notice });
    assert.ok(!button(formIn(r), "Commit 3 files"));
    assert.equal(walk(r.node).filter((n) => n.classes.has("git-activity")).length, 1);
  }
});

test("git board view: a first commit with nothing on the tree has a grayed button and no form", () => {
  const git = { ...STATES["e-first-commit"].git, changes: { count: 0, heldBack: 0, files: [], untrackedDirs: [] } };
  const r = draw("e-first-commit", { git });
  assert.ok(!formIn(r));
  assert.ok(button(r.node, "Make the first commit").disabled);
});

test("git board view: mid-operation the Changes tab lists the files, every box grayed, with no form", () => {
  const git = { ...STATES["pc-conflict"].git, changes: STATES["cp-dirty"].git.changes };
  const r = draw("pc-conflict", { git, tools: true, tab: "changes" });
  const panel = walk(r.node).find((n) => n.id === "git-panel-changes");
  assert.ok(!formIn(r));
  const boxes = controls(panel).filter((c) => !isName(c));
  assert.ok(boxes.length > 0 && boxes.every((c) => c.disabled));
});

// One file of each state git gives, and an untracked folder.
const EVERY_STATE = {
  count: 5,
  heldBack: 0,
  files: [
    { path: "src/changed.js", state: "modified" },
    { path: "src/new name.js", state: "renamed" },
    { path: "src/added.js", state: "new", untracked: true },
    { path: "src/gone.js", state: "deleted" },
  ],
  untrackedDirs: [{ path: "drafts/", files: 2 }],
};
const OPENS = ["src/changed.js", "src/new name.js"];

test("git board view: a modified or renamed file's name opens its changes, in every busy mode; every other name is plain text", () => {
  const git = { ...STATES["cp-dirty"].git, changes: EVERY_STATE };
  for (const mode of MODES) {
    const r = draw("cp-dirty", { git, mode });
    const cells = walk(r.node).filter((n) => n.tag === "td" && n.classes.has("git-path"));
    assert.deepEqual(cells.map((c) => c.textContent).sort(), [...OPENS, "drafts/", "src/added.js", "src/gone.js"].sort(), `${mode}: every name is there`);
    const names = walk(r.node).filter(isName);
    assert.deepEqual(names.map((b) => b.textContent), OPENS, mode);
    for (const b of names) {
      assert.equal(b.tag, "button");
      assert.ok(b.parent.classes.has("git-path"), "the button sits in the path cell");
      assert.equal(b.attrs["aria-label"], `Show changes in ${b.textContent}`);
      assert.equal(b.attrs["data-path"], b.textContent);
      assert.equal(b.disabled, false, `${mode}: ${b.textContent} stays live`);
      click(b);
    }
    assert.deepEqual(r.on.calls, OPENS.map((path) => ["openDiff", path]), mode);
  }
});

test("git board view: a file's name stays live in the frozen table of a stopped operation", () => {
  const r = draw("pc-conflict", { git: { ...STATES["pc-conflict"].git, changes: EVERY_STATE }, tools: true, tab: "changes" });
  const names = walk(walk(r.node).find((n) => n.id === "git-panel-changes")).filter(isName);
  assert.deepEqual(names.map((b) => [b.textContent, b.disabled]), OPENS.map((path) => [path, false]));
  names.forEach(click);
  assert.deepEqual(r.on.calls, OPENS.map((path) => ["openDiff", path]));
});

test("git board rules: a commit landed when a new result names it, whatever was on show before", () => {
  const done = { op: "commit", title: "Committed 2 files", body: "`abc1234`" };
  const sent = { at: 1, result: null };
  for (const op of ["commit", "push", "publish"]) assert.equal(commitLanded(sent, { ...done, op }), true, op);
  for (const op of ["switch", "create", "refresh", undefined]) assert.equal(commitLanded(sent, { ...done, op }), false, String(op));
  assert.equal(commitLanded(sent, null), false);
  assert.equal(commitLanded(null, done), false);
  const again = { at: 1, result: resultText(done) };
  assert.equal(commitLanded(again, done), false, "the result on show at the press answers an older one");
  assert.equal(commitLanded(again, { ...done, body: "`def5678`" }), true);
  assert.equal(resultText(null), null);
});

test("git board rules: a held-back file git tracks gets the held line and no .gitignore offer", () => {
  const base = STATES["e-held-only"].git;
  const file = { path: ".env", state: "modified", staged: false, risky: true };
  const n = nextStep({ ...base, changes: { count: 1, heldBack: 1, files: [file], untrackedDirs: [] } }, { now: NOW });
  assert.equal(n.held, "`.env` held back");
  assert.ok(!n.secondary.some((s) => s.op === "ignore"));
});

/* ----------------------------------------------------------- the Save form */

const onFeature = STATES["cp-dirty"].git; // two edits, a held-back .env.local, a new folder
const onMain = STATES["nb-main-dirty"].git; // login.js edited, test-login.mjs new
const MINE = "src/web-console/public/audit-export.js";
const CSS = "src/web-console/public/app.css";
const DIR = "scripts/fixtures/audit/";
const LOGIN_JS = "src/web-console/public/login.js";
const LOGIN_TEST = "scripts/test-login.mjs";
const suggest = (files, more = {}) => ({ suggest: { subject: "Add the export", files, ...more } });
const paths = (rows) => rows.map((r) => r.path);
const titles = (view) => view.groups.map((g) => g.title);

test("git board rules: readSuggestion keeps what is left of the suggestion, never a held-back file", () => {
  for (const bad of [undefined, null, "x", 7, [], {}, { subject: "", files: [MINE] }, { subject: "x" }, { subject: "x", files: "a" }, { subject: "x", files: [null, 3] }]) {
    assert.equal(readSuggestion(onFeature, bad), null, JSON.stringify(bad));
  }
  assert.equal(readSuggestion(null, suggest([MINE]).suggest), null);
  assert.equal(readSuggestion(onFeature, suggest(["gone.js", ".env.local"]).suggest), null, "nothing left");
  const got = readSuggestion(onFeature, suggest([MINE, ".env.local", "gone.js", `${DIR}a.json`, `${DIR}b.json`], { branch: "feature/x", part: 1, of: 2 }).suggest);
  assert.deepEqual(paths(got.files), [MINE, DIR], "the folder once, the held-back file dropped");
  assert.deepEqual([got.subject, got.branch, got.part, got.of], ["Add the export", "feature/x", 1, 2]);
  assert.deepEqual(paths(readSuggestion(onFeature, suggest(["scripts/fixtures/audit"]).suggest).files), [DIR]);
  const half = readSuggestion(onFeature, suggest([MINE], { part: 1 }).suggest);
  assert.deepEqual([half.branch, half.part, half.of], [null, null, null]);
});

test("git board rules: a suggested folder that a failed commit had added still counts as suggested, file by file", () => {
  const added = [`${DIR}one.json`, `${DIR}deep/two.json`];
  const files = [{ path: MINE, state: "modified" }, ...added.map((path) => ({ path, state: "new" })), { path: `${DIR}.env`, state: "new", risky: true }];
  const git = { ...onFeature, changes: { ...onFeature.changes, files, untrackedDirs: [] } };
  assert.deepEqual(paths(readSuggestion(git, suggest([DIR], { part: 1, of: 2 }).suggest).files), added, "only a folder: kept, less what is held back");
  const view = saveForm(git, { board: suggest([MINE, DIR]) });
  assert.deepEqual(titles(view), ["Suggested files (3)", "Other changes, left out unless you tick them (1)"]);
  assert.deepEqual([...view.ticks], [MINE, ...added]);
  assert.equal(readSuggestion(git, suggest(["scripts/fixtures/aud/"]).suggest), null, "another folder is not it");
});

test("git board rules: saveForm on main presets a new branch and the suggestion's files", () => {
  const board = { describe: "login redirect", ...suggest([LOGIN_JS]) };
  const view = saveForm(onMain, { board });
  assert.equal(view.where, "new");
  assert.deepEqual(view.choices, ["new", "here", "other"]);
  assert.equal(view.branchName, "feature/login-redirect");
  assert.equal(view.subject, "Add the export");
  assert.deepEqual([...view.ticks], [LOGIN_JS]);
  assert.equal(view.from, "main");
  assert.equal(view.canPush, true);
  assert.ok(!view.others.includes("main"));
  assert.equal(view.otherBranch, view.others[0]);
  assert.deepEqual(titles(view), ["Suggested files (1)", "Other changes, left out unless you tick them (1)"]);
  const act = commitAction(onMain, view, { push: true });
  assert.deepEqual(act, {
    op: "create",
    fields: { name: "feature/login-redirect", from: "main", then: "commit", files: [LOGIN_JS], ignore: [], subject: "Add the export", push: true },
    problem: null,
  });
});

test("git board rules: saveForm on a feature branch, without a suggestion, commits here as before", () => {
  const view = saveForm(onFeature);
  assert.equal(view.suggestion, null);
  assert.equal(view.subject, "");
  assert.equal(view.where, "here");
  assert.equal(view.branchName, "");
  assert.deepEqual([...view.ticks].sort(), [...commitTicks(onFeature.changes)].sort());
  assert.ok(!view.ticks.has(".env.local"));
  assert.deepEqual(titles(view), ["Changed files (4)"]);
  const act = commitAction(onFeature, view);
  assert.equal(act.op, "commit");
  assert.deepEqual(Object.keys(act.fields), ["files", "ignore"], "no message, no push");
  assert.equal(act.problem, null);
  const all = saveForm(onFeature, { board: suggest([MINE, CSS, DIR]) });
  assert.deepEqual(titles(all), ["Suggested files (3)", "Other changes, left out unless you tick them (1)"]);
});

test("git board rules: saveForm detached, before the first commit, with no remote and with one branch", () => {
  const dirty = onMain.changes;
  const detached = { ...onMain, head: { branch: null, detached: "9f3c2ab" } };
  const d = saveForm(detached, { board: suggest([LOGIN_JS], { branch: "fix/login" }) });
  assert.deepEqual([d.choices, d.where, d.from], [["new"], "new", "9f3c2ab"]);
  assert.equal(commitAction(detached, d).fields.from, "9f3c2ab");

  const first = { ...onMain, hasCommits: false, branches: [] };
  const f = saveForm(first, { board: suggest([LOGIN_JS]) });
  assert.deepEqual(f.choices, []);
  assert.equal(commitAction(first, f).op, "commit");

  assert.equal(saveForm({ ...onMain, remotes: [] }).canPush, false);
  const lone = saveForm({ ...onMain, branches: onMain.branches.filter((b) => b.current), changes: dirty });
  assert.deepEqual([lone.choices, lone.others, lone.otherBranch], [["new", "here"], [], null]);
});

test("git board rules: .gitignore picks alone go without the suggested message", () => {
  const view = saveForm(onFeature, { board: suggest([MINE]), ticks: new Set(), ignore: new Set([".env.local", "gone"]) });
  assert.deepEqual([...view.ignore], [".env.local"]);
  assert.deepEqual(commitAction(onFeature, view).fields, { files: [], ignore: [".env.local"] });
  assert.equal(commitAction(onFeature, view, { subjectTyped: true }).fields.subject, "Add the export");
  const seeded = saveForm(onFeature, { ignore: [DIR] });
  assert.ok(!seeded.ticks.has(DIR), "null ticks leave out what is going into .gitignore");
});

test("git board rules: an accepted message kept after a failed commit still counts as suggested", () => {
  const save = { ticks: new Set(), ignore: new Set([".env.local"]) };
  const kept = saveForm(onFeature, { ...save, form: { subject: "Add the export", accepted: true } });
  assert.equal(kept.subject, "Add the export");
  assert.deepEqual(commitAction(onFeature, kept).fields, { files: [], ignore: [".env.local"] });
  const typed = saveForm(onFeature, { ...save, form: { subject: "Ignore the keys", accepted: false } });
  assert.equal(commitAction(onFeature, typed).fields.subject, "Ignore the keys");
});

test("git board rules: a .gitignore written before a failed commit goes without the suggested message, unless it is about that file", () => {
  const written = { path: ".gitignore", state: "modified" };
  const git = { ...onFeature, changes: { ...onFeature.changes, files: [...onFeature.changes.files, written] } };
  const ticks = new Set([".gitignore"]);
  const kept = { subject: "Add the export", accepted: true };
  assert.deepEqual(commitAction(git, saveForm(git, { ticks, form: kept })).fields, { files: [".gitignore"], ignore: [] });
  const both = saveForm(git, { ticks: new Set([MINE, ".gitignore"]), form: kept });
  assert.equal(commitAction(git, both).fields.subject, "Add the export");
  const about = saveForm(git, { board: suggest([".gitignore"], { subject: "Ignore the keys" }) });
  assert.deepEqual(commitAction(git, about).fields, { files: [".gitignore"], ignore: [], subject: "Ignore the keys" });
});

test("git board rules: an emptied message stays empty over its own suggestion, and takes a different one", () => {
  const form = { subject: "", emptiedOver: "Add the export" };
  assert.equal(saveForm(onFeature, { board: suggest([MINE]), form }).subject, "");
  const next = saveForm(onFeature, { board: suggest([MINE], { subject: "Export as CSV" }), form });
  assert.deepEqual([next.subject, next.subjectTyped], ["Export as CSV", false]);
  assert.equal(saveForm(onFeature, { board: suggest([MINE], { subject: "Export as CSV" }), form: { subject: "" } }).subject, "", "emptied, not sent yet");
  assert.equal(saveForm(onFeature, { board: suggest([MINE]), form: { ...form, subject: "Mine" } }).subject, "Mine");
});

test("git board rules: a ticked folder that a failed commit had added stays ticked, file by file", () => {
  const added = [`${DIR}one.json`, `${DIR}deep/two.json`];
  const files = [
    { path: MINE, state: "modified" },
    ...added.map((path) => ({ path, state: "added" })),
    { path: `${DIR}.env`, state: "added", risky: true },
    { path: "scripts/fixtures/audit-old.json", state: "modified" },
  ];
  const git = { ...onFeature, changes: { ...onFeature.changes, files, untrackedDirs: [] } };
  assert.deepEqual([...saveForm(git, { ticks: new Set([MINE, DIR]) }).ticks], [MINE, ...added]);
  assert.deepEqual([...saveForm(git, { ticks: new Set([MINE]) }).ticks], [MINE], "an unticked folder's files stay out");
});

test("git board rules: commitAction says why it cannot go", () => {
  const nothing = saveForm(onFeature, { ticks: new Set() });
  assert.equal(commitAction(onFeature, nothing).problem, "Tick a file, or add one to .gitignore.");
  const loud = saveForm(onFeature, { form: { subject: "It works!" } });
  assert.match(commitAction(onFeature, loud).problem, /Leave out the !/);
  const taken = saveForm(onMain, { form: { where: "new", branchName: "chore/bump-deps" } });
  assert.equal(commitAction(onMain, taken).problem, "chore/bump-deps already exists here.");
  const unnamed = saveForm(onMain);
  assert.equal(commitAction(onMain, unnamed).problem, "Name the new branch.");
  const other = saveForm(onMain, { form: { where: "other", otherBranch: "chore/bump-deps" } });
  assert.deepEqual([commitAction(onMain, other).op, commitAction(onMain, other).fields.branch], ["switch", "chore/bump-deps"]);
});

test("git board rules: a failed commit on a branch that now exists commits there", () => {
  const made = saveForm(onFeature, { form: { where: "new", branchName: onFeature.head.branch } });
  assert.equal(made.where, "here");
  const switched = saveForm(onFeature, { form: { where: "other", otherBranch: onFeature.head.branch } });
  assert.equal(switched.where, "here");
  assert.equal(commitAction(onFeature, switched).op, "commit");
});

test("git board rules: a changed field outlives a second suggestion, and the input is not touched", () => {
  const input = {
    board: suggest([LOGIN_JS], { branch: "fix/one" }),
    form: { subject: "Mine", where: null, branchName: "fix/mine", otherBranch: null },
    ticks: new Set([LOGIN_TEST, "gone"]),
    ignore: new Set(),
  };
  const before = structuredClone(input);
  saveForm(onMain, input);
  const view = saveForm(onMain, { ...input, board: { suggest: { subject: "Theirs", files: [LOGIN_JS], branch: "fix/two" } } });
  assert.deepEqual([view.subject, view.branchName, [...view.ticks]], ["Mine", "fix/mine", [LOGIN_TEST]]);
  assert.deepEqual(input, before);
});

test("git board rules: the default other branch, stored with the pick, lands on here after its switch", () => {
  const first = saveForm(onFeature, { form: { where: "other" } });
  const stored = { where: "other", otherBranch: first.otherBranch };
  const switched = {
    ...onFeature,
    head: { ...onFeature.head, branch: first.otherBranch },
    branches: onFeature.branches.map((b) => ({ ...b, current: !b.remote && b.name === first.otherBranch })),
  };
  assert.equal(saveForm(switched, { form: stored }).where, "here");
});

test("git board rules: a folder with a held-back file inside is never ticked by default", () => {
  const git = { ...onFeature, changes: { ...onFeature.changes, untrackedDirs: [{ path: DIR, files: 6, held: true }] } };
  assert.ok(!saveForm(git).ticks.has(DIR));
  assert.ok(!saveForm(git, { board: suggest([MINE, DIR]) }).ticks.has(DIR));
  assert.ok(saveForm(git, { ticks: new Set([DIR]) }).ticks.has(DIR), "the person's own tick stands");
});

