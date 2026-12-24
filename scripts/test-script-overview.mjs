// Tests for the shared overview.mjs skill script (Visual overview): a fixture
// runner over every folder in scripts/fixtures/overview/ that holds a
// case.json, plus direct tests of the layout, the freehand sanitizer, the
// escaping, the status colors, the frozen tokens and `move`. See
// skill-script-helpers.mjs for how these run (from the built skills/ tree).
//
// A fixture folder: case.json, the data file it names, and project/ (the
// project root). case.json:
//   { picture, args, spec?, sources?, env?, expect: { exit, error?, tags?,
//     gaps?, columns?, contains?, absent?, problems?, where?, moved? } }
// `args` may hold {fixture} (the temp copy of the fixture folder), {root} and
// {machine} (this project's folder on this machine, inside the temp
// PLAN2CODE_OVERVIEWS_DIR). A `move` case checks `moved`: each file arrived
// under the project root and left the folder on this machine.
// `spec` names a spec folder to create (specs/ is gitignored, so a fixture
// cannot carry one); a spec/ folder beside project/ is copied into it, so a
// fixture can seed the spec's files. An overviews/ folder beside project/ is copied into the
// temp PLAN2CODE_OVERVIEWS_DIR, with a folder named PROJECT_KEY renamed to
// the temp root's project key. Later phases add fixture folders only.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, SKILLS, runScript, tmp, copyFixture, fixtureCleanup } from "./skill-script-helpers.mjs";

const madeDirs = [];
after(() => {
  fixtureCleanup();
  for (const dir of madeDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const scratch = (name) => {
  const dir = tmp(name);
  madeDirs.push(dir);
  return dir;
};

const SCRIPTS = path.join(SKILLS, "plan2code-1-plan", "scripts");
const load = (file) => import(pathToFileURL(path.join(SCRIPTS, file)).href);
const { scanTags, checkPage, unknownSources } = await load("overview-check.mjs");
const { layoutFlow } = await load("overview-layout.mjs");
const { sanitizeSvg, renderPage, renderBlock, defaultBlocks, flowBlock, timelineBlock, treeBlock, STATES, TOKENS } = await load("overview-page.mjs");
const { projectKey } = await load("ui-prototype-drafts.mjs");
const { PICTURES: MAP_PICTURES } = await load("overview-map.mjs");
const { PICTURES: PLAN_PICTURES, readDraft, readSpec } = await load("overview-plan.mjs");
const { checkData } = await load("overview-data.mjs");
const buildModule = await load("overview-build.mjs");
const { readAnswer, readSpots, PICTURES: XRAY_PICTURES } = await load("overview-xray.mjs");
const { readDiagnosis, PICTURES: DIAGNOSE_PICTURES } = await load("overview-diagnose.mjs");

const FIXTURES = path.join(ROOT, "scripts", "fixtures", "overview");
const FIXTURE_NOW = "2026-12-06 10:00";
const overview = (args, opts) => runScript("plan2code-1-plan", "overview.mjs", args, opts);

/* --------------------------------------------------------- fixture runner */

const cases = fs
  .readdirSync(FIXTURES, { withFileTypes: true })
  .filter((e) => e.isDirectory() && fs.existsSync(path.join(FIXTURES, e.name, "case.json")))
  .map((e) => e.name)
  .sort();

test("the fixture folder holds the five Phase 1 cases", () => {
  for (const name of ["generic-ok", "generic-gap", "bad-data", "no-spec-map", "machine-plan"]) assert.ok(cases.includes(name), name);
});

test("the fixture folder holds the build picture cases", () => {
  for (const name of ["build-ok", "build-gap", "build-no-spec", "build-bad-source"]) assert.ok(cases.includes(name), name);
});

test("the build picture knows the spec's phases and its draft's ids, and counts tasks from the phase files", () => {
  const { PICTURES: BUILD_PICTURES } = buildModule;
  const build = BUILD_PICTURES.build;
  const model = { phases: [{ n: 1 }, { n: 2 }], draft: { frs: [{ id: "FR-1" }], nfrs: [{ id: "NFR-1" }], risks: [{ n: 1 }], criteria: ["a"] } };
  for (const src of ["phase-1", "phase-2", "FR-1", "NFR-1", "risk-1", "sc-1"]) assert.equal(build.knows(src, model), true, src);
  for (const src of ["phase-3", "FR-2", "risk-2", "sc-2", "step-1", "q:01"]) assert.equal(build.knows(src, model), false, src);
  assert.equal(build.knows("FR-1", { phases: [], draft: null }), false);
  assert.equal(build.ring({}, { totals: { done: 0, total: 0 } }), null);
  assert.deepEqual(build.ring({}, { totals: { done: 4, total: 8 } }), { done: 4, of: 8, label: "Tasks done" });
});

test("checkData refuses the fields a build picture does not take", () => {
  const data = { picture: "build", title: "x", banner: { kind: "summary", text: "x" }, rail: ["a"], links: [] };
  const problems = checkData(data, "build").map((p) => p.path);
  assert.ok(problems.includes("rail"), problems.join());
  const bad = checkData({ picture: "build", title: "x", cards: [{ id: "c", src: "FR-1", state: "open", title: "t" }] }, "build");
  assert.ok(bad.some((p) => p.path === "cards[0].src"), JSON.stringify(bad));
});

/** Copy a fixture into a temp project; returns { fixture, root, overviewsDir }. */
function setUp(name, spec) {
  const fixture = copyFixture("overview", name, (into) => fs.cpSync(path.join(FIXTURES, name), into, { recursive: true }));
  const root = path.join(fixture, "project");
  fs.mkdirSync(root, { recursive: true });
  if (spec) fs.mkdirSync(path.join(root, spec), { recursive: true });
  const specSeed = path.join(fixture, "spec");
  if (spec && fs.existsSync(specSeed)) fs.cpSync(specSeed, path.join(root, spec), { recursive: true });
  const overviewsDir = scratch(`overviews-${name}`);
  const seed = path.join(fixture, "overviews");
  if (fs.existsSync(seed)) {
    fs.cpSync(seed, overviewsDir, { recursive: true });
    const keyed = path.join(overviewsDir, "PROJECT_KEY");
    if (fs.existsSync(keyed)) fs.renameSync(keyed, path.join(overviewsDir, projectKey(root)));
  }
  return { fixture, root, overviewsDir };
}

/** Every .html file under the project's specs/ and the overviews home, sorted. */
function pagesIn(...dirs) {
  const found = [];
  const walk = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.name.endsWith(".html")) found.push(p);
    }
  };
  walk(path.join(dirs[0], "specs"));
  for (const dir of dirs.slice(1)) walk(dir);
  return found.sort();
}

/** Distinct `left` values of the flow's placed cards. */
function flowColumns(html) {
  const lefts = new Set();
  for (const m of html.matchAll(/<article class="ov-card[^"]*" style="left:([\d.]+)rem;top:/g)) lefts.add(m[1]);
  return lefts.size;
}

for (const name of cases) {
  test(`fixture ${name}`, () => {
    const c = JSON.parse(fs.readFileSync(path.join(FIXTURES, name, "case.json"), "utf8"));
    const { fixture, root, overviewsDir } = setUp(name, c.spec);
    const machine = path.join(overviewsDir, projectKey(root));
    const args = c.args.map((a) => a.replaceAll("{fixture}", fixture).replaceAll("{root}", root).replaceAll("{machine}", machine));
    const pagesBefore = pagesIn(root, overviewsDir);
    const r = overview(args, { cwd: root, env: { PLAN2CODE_NOW: FIXTURE_NOW, PLAN2CODE_OVERVIEWS_DIR: overviewsDir, ...(c.env || {}) } });
    const e = c.expect;
    assert.equal(r.code, e.exit, `${name}: ${r.stdout} ${r.stderr}`);
    if (e.error) assert.equal(r.json.error, e.error, r.stdout);
    if (e.problems) {
      const got = (r.json.problems || []).map((p) => p.path).sort();
      assert.deepEqual(got, [...e.problems].sort(), JSON.stringify(r.json.problems));
    }
    if (e.exit !== 0) {
      // A refused draw writes no page, here or on this machine.
      if (args[0] === "draw") assert.deepEqual(pagesIn(root, overviewsDir), pagesBefore, `${name}: a failed draw wrote a page`);
      return;
    }

    assert.equal(r.json.ok, true);
    if (args[0] === "move") {
      assert.deepEqual(r.json.moved, e.moved, r.stdout);
      for (const m of e.moved) {
        assert.ok(fs.existsSync(path.join(root, m)), `${name}: ${m} arrived`);
        assert.ok(!fs.existsSync(path.join(machine, path.basename(m))), `${name}: ${path.basename(m)} left the folder on this machine`);
      }
      return;
    }
    if (e.where) assert.equal(r.json.where, e.where);
    if (e.where === "machine") assert.equal(path.dirname(r.json.path), path.join(overviewsDir, projectKey(root)));
    if (e.where === "spec") assert.equal(path.dirname(r.json.path), fs.realpathSync.native(path.join(root, c.spec, "overviews")));
    assert.ok(fs.existsSync(r.json.path), r.json.path);
    const html = fs.readFileSync(r.json.path, "utf8");
    if (e.gaps !== undefined) {
      assert.equal(r.json.check.gaps.length, e.gaps, JSON.stringify(r.json.check));
      assert.equal(r.json.check.passed, e.gaps === 0);
    }
    if (e.tags) {
      const counts = {};
      for (const t of scanTags(html)) counts[t.kind] = (counts[t.kind] || 0) + 1;
      for (const [kind, n] of Object.entries(e.tags)) assert.equal(counts[kind] || 0, n, `${name}: ${kind} tags (${JSON.stringify(counts)})`);
    }
    if (e.columns !== undefined) assert.equal(flowColumns(html), e.columns);
    for (const s of e.contains || []) assert.ok(html.includes(s), `${name}: page should hold ${JSON.stringify(s)}`);
    for (const s of e.absent || []) assert.ok(!html.includes(s), `${name}: page should not hold ${JSON.stringify(s)}`);
  });
}

/* ------------------------------------------------------------ the command */

test("overview --help names both commands and an Exit: line with every code", () => {
  const r = overview(["--help"]);
  assert.equal(r.code, 0, r.stderr);
  for (const cmd of ["draw", "move"]) assert.match(r.stdout, new RegExp(`overview\\.mjs ${cmd}\\b`));
  assert.match(r.stdout, /^Exit:/m);
  for (const exit of ["0 ok", "1 crash", "2 bad arguments", "3 not found", "4 invalid", "5 refused"]) assert.ok(r.stdout.includes(exit), exit);
});

test("draw: usage problems are exit 2, a missing data file 3, broken JSON 4 with its line, a spec outside specs/ 5", () => {
  const root = scratch("ov-errors");
  const env = { PLAN2CODE_OVERVIEWS_DIR: scratch("ov-errors-home") };
  assert.equal(overview(["draw", "--data", "x.json"], { cwd: root, env }).code, 2);
  assert.equal(overview(["draw", "--picture", "chart", "--data", "x.json"], { cwd: root, env }).code, 2);
  assert.equal(overview(["draw", "--picture", "plan"], { cwd: root, env }).code, 2);
  assert.equal(overview(["nope"], { cwd: root, env }).code, 2);
  const missing = overview(["draw", "--picture", "plan", "--data", "missing.json"], { cwd: root, env });
  assert.equal(missing.code, 3);
  assert.equal(missing.json.error, "not-found");

  fs.writeFileSync(path.join(root, "bad.json"), '{\n  "picture": "plan",\n  "title": "x",\n}\n');
  const bad = overview(["draw", "--picture", "plan", "--data", "bad.json"], { cwd: root, env });
  assert.equal(bad.code, 4, bad.stdout);
  assert.equal(bad.json.error, "invalid-data");
  assert.equal(bad.json.problems.length, 1);
  assert.match(bad.json.problems[0].message, /line 4, column 1/);

  fs.writeFileSync(path.join(root, "ok.json"), JSON.stringify({ picture: "plan", title: "Fine" }));
  assert.equal(overview(["draw", "--picture", "plan", "--data", "ok.json", "--spec", "../outside"], { cwd: root, env }).code, 5);
  assert.equal(overview(["draw", "--picture", "plan", "--data", "ok.json", "--spec", "specs/a/b"], { cwd: root, env }).code, 5);
  fs.writeFileSync(path.join(root, "map.json"), JSON.stringify({ picture: "map", title: "A map", banner: { kind: "destination", text: "t" }, gauges: ["Requirements", "Feasibility", "Integration", "Risk"].map((label) => ({ label, score: 1, of: 25, bar: 18 })), rail: [] }));
  const goneSpec = overview(["draw", "--picture", "map", "--data", "map.json", "--spec", "specs/gone"], { cwd: root, env });
  assert.equal(goneSpec.code, 3);
  assert.equal(goneSpec.json.error, "not-found");
  assert.match(goneSpec.json.message, /specs\/gone does not exist yet/);
  const noSource = overview(["draw", "--picture", "plan", "--data", "ok.json", "--source", "gone.md"], { cwd: root, env });
  assert.equal(noSource.code, 3);
});

test("draw: the same data gives the same page apart from the stamp's times", () => {
  const root = scratch("ov-same");
  fs.mkdirSync(path.join(root, "specs", "demo"), { recursive: true });
  const data = path.join(FIXTURES, "generic-ok", "data.json");
  const env = { PLAN2CODE_OVERVIEWS_DIR: scratch("ov-same-home") };
  const first = overview(["draw", "--picture", "plan", "--data", data, "--spec", "specs/demo"], { cwd: root, env: { ...env, PLAN2CODE_NOW: "2026-12-06 10:00" } });
  const a = fs.readFileSync(first.json.path, "utf8");
  const second = overview(["draw", "--picture", "plan", "--data", data, "--spec", "specs/demo"], { cwd: root, env: { ...env, PLAN2CODE_NOW: "2026-12-07 11:30" } });
  const b = fs.readFileSync(second.json.path, "utf8");
  const strip = (html) => html.replace(/<b>Drawn<\/b> [^<]*/, "");
  assert.notEqual(a, b);
  assert.equal(strip(a), strip(b));
  assert.equal(first.json.drawn, new Date(2026, 11, 6, 10, 0).toISOString());
});

test("draw: a --spec through a link out of specs/, or naming a file, is refused with exit 5", () => {
  const root = scratch("ov-spec-link");
  const outside = scratch("ov-spec-outside");
  fs.mkdirSync(path.join(root, "specs"), { recursive: true });
  fs.symlinkSync(outside, path.join(root, "specs", "evil"), "junction");
  fs.writeFileSync(path.join(root, "specs", "plain"), "a file, not a folder");
  fs.writeFileSync(path.join(root, "ok.json"), JSON.stringify({ picture: "plan", title: "Fine" }));
  const env = { PLAN2CODE_OVERVIEWS_DIR: scratch("ov-spec-link-home") };
  for (const spec of ["specs/evil", "specs/plain"]) {
    const r = overview(["draw", "--picture", "plan", "--data", "ok.json", "--spec", spec], { cwd: root, env });
    assert.equal(r.code, 5, `${spec}: ${r.stdout}`);
    assert.equal(r.json.error, "refused");
  }
  assert.deepEqual(fs.readdirSync(outside), [], "nothing was written outside specs/");
});

test("draw: a freehand the sanitizer refuses is bad data, exit 4 on freehand.svg", () => {
  const root = scratch("ov-free-bad");
  const data = { picture: "plan", title: "Bad freehand", freehand: { svg: "<div>not svg</div>", title: "x", desc: "y", tags: [] } };
  fs.writeFileSync(path.join(root, "d.json"), JSON.stringify(data));
  const r = overview(["draw", "--picture", "plan", "--data", "d.json"], { cwd: root, env: { PLAN2CODE_OVERVIEWS_DIR: scratch("ov-free-bad-home") } });
  assert.equal(r.code, 4, r.stdout);
  assert.deepEqual(r.json.problems.map((p) => p.path), ["freehand.svg"]);
});

/* ----------------------------------------------------------------- layout */

test("layoutFlow: byte-identical for the same input and for shuffled object keys", () => {
  const cards = [
    { id: "a", src: "q:01", state: "decided", title: "A" },
    { id: "b", src: "q:02", state: "open", title: "B", lane: "open" },
    { id: "c", src: "q:03", state: "open", title: "C" },
    { id: "d", src: "q:04", state: "open", title: "D", column: 3 },
  ];
  const links = [
    { from: "a", to: "c" },
    { from: "b", to: "c", kind: "calls", dashed: true },
    { from: "c", to: "d", kind: "fails-to" },
    { from: "a", to: "b", kind: "changes-with" },
  ];
  const shuffle = (o) => Object.fromEntries(Object.entries(o).reverse());
  const one = JSON.stringify(layoutFlow({ cards, links, lanes: ["open"] }));
  const two = JSON.stringify(layoutFlow({ cards, links, lanes: ["open"] }));
  const three = JSON.stringify(layoutFlow(shuffle({ cards: cards.map(shuffle), links: links.map(shuffle), lanes: ["open"] })));
  assert.equal(one, two);
  assert.equal(one, three);

  const lay = layoutFlow({ cards, links });
  assert.deepEqual(
    Object.values(lay.boxes).map((b) => [b.x, b.y]),
    [
      [0, 72],
      [0, 264],
      [248, 72],
      [496, 72],
    ]
  );
  assert.equal(lay.arrows[0].d, "M 228 158 C 288 158, 188 158, 248 158");
  assert.equal(lay.arrows[3].d, "M 114 244 C 114 284, 114 224, 114 264", "a link inside one column runs bottom to top");
});

test("layoutFlow: lanes split the first column, with a wider gutter before the next", () => {
  const cards = [
    { id: "a", src: "q:01", state: "decided", title: "A", lane: "decided" },
    { id: "b", src: "q:02", state: "open", title: "B", lane: "open" },
    { id: "c", src: "q:03", state: "open", title: "C" },
  ];
  const lay = layoutFlow({ cards, links: [{ from: "a", to: "c" }], lanes: ["decided", "open"] });
  assert.equal(lay.boxes.a.x, 0);
  assert.equal(lay.boxes.b.x, 248);
  assert.equal(lay.boxes.c.x, 248 + 248 + 72);
});

/* -------------------------------------------------------------- sanitizer */

test("sanitizeSvg strips script, foreignObject, on* handlers, outside links, url() styles and a DOCTYPE", () => {
  const dirty = [
    '<svg viewBox="0 0 10 10" onload="steal()">',
    '<!DOCTYPE svg [<!ENTITY x "y">]>',
    "<script>alert(1)</script>",
    '<foreignObject><div onclick="x()">html</div></foreignObject>',
    '<rect ONCLICK="x()" width="1" height="1"/>',
    '<a href="https://example.com/x">out</a>',
    '<a xlink:href="javascript:alert(1)">js</a>',
    '<use href="#a"/>',
    '<rect style="fill:url(https://x/y.png)" width="1" height="1"/>',
    "</svg>",
  ].join("");
  const { svg, problems } = sanitizeSvg(dirty);
  assert.deepEqual(problems, []);
  for (const bad of ["<script", "alert", "foreignObject", "onload", "ONCLICK", "onclick", "https://", "javascript:", "url(", "DOCTYPE", "ENTITY"]) {
    assert.ok(!svg.includes(bad), `${bad} survived: ${svg}`);
  }
  assert.ok(svg.includes('<use href="#a"/>'), svg);
  assert.ok(svg.startsWith("<svg"));
  assert.equal(sanitizeSvg('<!DOCTYPE svg><svg></svg>').problems.length, 1, "input must start with <svg");
});

test("sanitizeSvg drops an animation that would set a link, and HTML elements that would leave the SVG", () => {
  const { svg } = sanitizeSvg(
    [
      "<svg>",
      '<a><animate attributeName="href" values="https://evil.example/phish"/><text>Click</text></a>',
      '<a><set attributeName="xlink:href" to="https://evil.example"></set></a>',
      '<rect><animate attributeName="ONCLICK" to="x()"/><animate attributeName="width" from="1" to="9"/></rect>',
      '<p>para</p><div class="ov-gaps">fake</div><textarea>t</textarea><plaintext>rest',
      "</svg>",
    ].join("")
  );
  for (const bad of ["evil.example", "attributeName=\"href\"", "<set", "ONCLICK", "<p", "<div", "ov-gaps", "<textarea", "<plaintext"]) {
    assert.ok(!svg.includes(bad), `${bad} survived: ${svg}`);
  }
  assert.ok(svg.includes('<animate attributeName="width" from="1" to="9"/>'), "an animation of a plain attribute stays");
  for (const text of ["Click", "para", "fake", "rest"]) assert.ok(svg.includes(text), `the text ${text} stays`);
});

test("sanitizeSvg keeps entity-encoded values inert: no decoded href, handler or url()", () => {
  const { svg } = sanitizeSvg(
    [
      "<svg>",
      '<a href="#x"><set attributeName="&#104;ref" to="https://evil.example/"/></a>',
      '<rect style="fill:u&#114;l(https://evil.example/a.png)" width="1" height="1"/>',
      "<style>rect{fill:u&#114;l(https://evil.example/b.png)}</style>",
      "</svg>",
    ].join("")
  );
  // Every "&" in a kept value is escaped, so the browser reads the literal text the check saw.
  assert.ok(!/attributeName="&#104;/.test(svg), svg);
  assert.ok(svg.includes('attributeName="&amp;#104;ref"'), svg);
  assert.ok(svg.includes('style="fill:u&amp;#114;l('), svg);
  assert.ok(!svg.includes("<style>"), `a <style> with an entity is dropped: ${svg}`);
});

test("sanitizeSvg keeps the five XML entities in a value as written, not escaped twice", () => {
  const { svg } = sanitizeSvg('<svg><text aria-label="Tom &amp; Jerry" font-family="&quot;Fira&quot;" data-x="&AMP;">T</text></svg>');
  assert.ok(svg.includes('aria-label="Tom &amp; Jerry"'), svg);
  assert.ok(svg.includes('font-family="&quot;Fira&quot;"'), svg);
  assert.ok(svg.includes('data-x="&amp;AMP;"'), `any other entity stays inert: ${svg}`);
});

test("sanitizeSvg keeps only text in title and desc, and closes an unclosed root", () => {
  const cases = [
    ["<svg><desc>Note <tspan>x</desc><rect/></svg>", "<desc>Note x</desc>"],
    ["<svg><desc><title>x</desc><rect/></svg>", "<desc>x</desc>"],
    ["<svg><title>x <b", "<title>x </title>"],
  ];
  for (const [input, want] of cases) {
    const { svg } = sanitizeSvg(input);
    assert.ok(svg.includes(want), `${input} gave ${svg}`);
    assert.ok(svg.endsWith("</svg>"), `${input} left the root open: ${svg}`);
    assert.equal((svg.match(/<svg/g) || []).length, (svg.match(/<\/svg>/g) || []).length, svg);
    assert.ok(!/<(desc|title)>[^<]*<(?!\/)/.test(svg), `a tag survived inside title or desc: ${svg}`);
  }
});

test("sanitizeSvg refuses 65,537 bytes and input that is not an svg", () => {
  const big = `<svg>${"x".repeat(65537 - 11)}</svg>`;
  assert.equal(Buffer.byteLength(big), 65537);
  assert.equal(sanitizeSvg(big).svg, "");
  assert.equal(sanitizeSvg(big).problems.length, 1);
  assert.equal(sanitizeSvg(big.slice(0, 65536 - 6) + "</svg>").problems.length, 0);
  assert.equal(sanitizeSvg("<div>nope</div>").problems.length, 1);
});

/* -------------------------------------------------------------- escaping */

test("every data string with <b>&\"' comes out escaped", () => {
  const evil = `<b>&"'`;
  const data = {
    picture: "plan",
    title: evil,
    note: evil,
    banner: { kind: "summary", text: evil, detail: evil },
    progress: { phase: 1, of: 2, name: evil },
    gauges: [{ label: evil, score: 1, of: 2, bar: 1 }],
    cards: [
      { id: "a", src: "q:01", state: "decided", title: evil, gist: evil, who: evil, badge: evil, fold: { title: evil, items: [evil] } },
      { id: "b", src: "q:02", state: "open", title: evil },
    ],
    links: [{ from: "a", to: "b", label: evil, step: 1 }],
    warnings: [{ text: evil, on: "a" }],
    rail: [evil],
    sections: [{ id: "later", state: "not-reached", fillsIn: evil }],
    freehand: { svg: "<svg></svg>", title: evil, desc: evil, tags: [] },
  };
  const blocks = [...defaultBlocks(data), "grid", "timeline", "tree"];
  const html = renderPage({ data, blocks, stamp: { drawn: new Date(2026, 11, 6), sources: [{ path: evil, mtime: new Date(2026, 11, 6) }] }, gaps: [evil] });
  assert.ok(!html.includes(evil), "a raw <b>&\"' reached the page");
  const escaped = "&lt;b&gt;&amp;&quot;&#39;";
  const count = html.split(escaped).length - 1;
  assert.ok(count >= 20, `only ${count} escaped copies`);
  // A site escaping only <, > and & would leave a bare quote after &amp;.
  assert.ok(!html.includes('&amp;"') && !html.includes("&amp;'"), "a value was escaped without its quotes");
});

test("the Out of scope rail stands right of the cards, in .ov-main", () => {
  const data = { picture: "plan", title: "t", cards: [{ id: "a", src: "q:01", state: "open", title: "A" }], links: [], rail: ["Not this"] };
  assert.deepEqual(defaultBlocks(data), [{ row: ["grid", "rail"] }]);
  const withLinks = { ...data, cards: [...data.cards, { id: "b", src: "q:02", state: "open", title: "B" }], links: [{ from: "a", to: "b" }] };
  assert.deepEqual(defaultBlocks(withLinks), [{ row: ["flow", "rail"] }]);
  const html = renderBlock(defaultBlocks(withLinks)[0], withLinks);
  assert.match(html, /^<div class="ov-main"><section class="ov-block ov-flowbox">.*<aside class="ov-block ov-rail">/s);
  assert.deepEqual(defaultBlocks({ picture: "plan", title: "t", rail: ["x"] }), ["rail"]);
});

test("a flow card's hover text and fold open above it near the bottom, and a short canvas grows to fit them", () => {
  const card = (id, column) => ({ id, src: `q:${String(column).padStart(2, "0")}`, state: "open", title: id, column, gist: "g" });
  const tall = flowBlock([card("a", 0), { ...card("b", 0), src: "q:11" }, { ...card("c", 0), src: "q:12" }], []);
  const ups = [...tall.matchAll(/<article class="([^"]*)"[^>]*data-ov-id="([a-z]+)"/g)].map((m) => [m[2], m[1].includes("ov-up")]);
  assert.deepEqual(ups, [["a", false], ["b", false], ["c", true]]);
  const short = flowBlock([card("a", 0)], []);
  const height = Number(/class="ov-canvas" style="width:[\d.]+rem;height:([\d.]+)rem"/.exec(short)[1]) * 16;
  assert.ok(height >= 72 + 172 + 184, `a one-row canvas is ${height} layout px tall`);
  assert.ok(!short.includes("ov-up"), "a lone card has no room above, so it opens below");
});

test("move: paths are reported from the root as given, even when it sits behind a link", () => {
  const real = scratch("ov-move-real");
  fs.mkdirSync(path.join(real, "specs", "demo"), { recursive: true });
  const linked = path.join(scratch("ov-move-link"), "project");
  fs.symlinkSync(real, linked, "junction");
  const home = scratch("ov-move-link-home");
  const machine = path.join(home, projectKey(linked));
  aged(path.join(machine, "plan.html"), "machine", 1);
  const r = overview(["move", "--spec", "specs/demo", "--root", linked], { cwd: real, env: { PLAN2CODE_OVERVIEWS_DIR: home } });
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.json.moved, ["specs/demo/overviews/plan.html"]);
  assert.ok(fs.existsSync(path.join(real, "specs", "demo", "overviews", "plan.html")));
});

test("timeline and tree blocks tag every card", () => {
  const cards = [
    { id: "a", src: "phase-1", state: "done", title: "One", fold: { title: "Tasks", items: ["x"] } },
    { id: "b", src: "phase-2", state: "in-progress", title: "Two" },
  ];
  for (const block of [timelineBlock(cards), treeBlock(cards)]) {
    assert.deepEqual(
      scanTags(block).map((t) => `${t.kind} ${t.src}`),
      ["card phase-1", "card phase-2"]
    );
  }
});

/* ------------------------------------------------------- status and color */

const lum = (hex) => {
  const v = hex.replace("#", "").match(/../g).map((h) => parseInt(h, 16) / 255);
  const [r, g, b] = v.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test("every status color reaches 4.5:1 on --panel in light and dark", () => {
  for (const set of ["light", "dark"]) {
    for (const [name, st] of Object.entries(STATES)) {
      const ratio = contrast(TOKENS[set][st.color], TOKENS[set]["--panel"]);
      assert.ok(ratio >= 4.5, `${name} (${st.color}) is ${ratio.toFixed(2)}:1 on --panel in ${set}`);
    }
  }
});

test("statuses never lean on color alone: states of different colors never share an icon", () => {
  const byIcon = new Map();
  for (const [name, st] of Object.entries(STATES)) {
    assert.ok(st.icon, `${name} has no icon`);
    if (byIcon.has(st.icon)) assert.equal(byIcon.get(st.icon).color, st.color, `${name} shares ${st.icon} with ${byIcon.get(st.icon).name}`);
    else byIcon.set(st.icon, { name, color: st.color });
  }
  for (const [name, st] of Object.entries(STATES)) if (name !== "info") assert.ok(st.word, `${name} has no word`);
});

test("the frozen tokens match tokens.css's standard values", () => {
  const css = fs.readFileSync(path.join(ROOT, "src", "web-console", "public", "styles", "tokens.css"), "utf8");
  const block = (start) => {
    const at = css.indexOf(start);
    assert.notEqual(at, -1, `no ${start} block in tokens.css`);
    const body = css.slice(at + start.length, css.indexOf("}", at));
    const vars = {};
    for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) vars[m[1]] = m[2].trim();
    return vars;
  };
  const light = block("\n:root {");
  const dark = block(':root[data-theme="dark"] {');
  for (const [k, v] of Object.entries(TOKENS.light)) assert.equal(light[k], v, `light ${k}`);
  for (const [k, v] of Object.entries(TOKENS.dark)) assert.equal(dark[k], v, `dark ${k}`);
});

/* ------------------------------------------------------------------- move */

function moveSetup(name) {
  const root = scratch(`ov-move-${name}`);
  fs.mkdirSync(path.join(root, "specs", "demo"), { recursive: true });
  const home = scratch(`ov-move-home-${name}`);
  const machine = path.join(home, projectKey(root));
  fs.mkdirSync(machine, { recursive: true });
  const env = { PLAN2CODE_OVERVIEWS_DIR: home };
  return { root, machine, env, spec: path.join(root, "specs", "demo", "overviews") };
}
const aged = (file, text, minutesAgo) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  const t = new Date(Date.now() - minutesAgo * 60000);
  fs.utimesSync(file, t, t);
};

test("move: carries plan.html into the spec, keeping the newer copy", () => {
  const a = moveSetup("newer-machine");
  aged(path.join(a.machine, "plan.html"), "machine", 1);
  aged(path.join(a.spec, "plan.html"), "spec", 10);
  const r = overview(["move", "--spec", "specs/demo"], { cwd: a.root, env: a.env });
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.json, { ok: true, moved: ["specs/demo/overviews/plan.html"], kept: "machine" });
  assert.equal(fs.readFileSync(path.join(a.spec, "plan.html"), "utf8"), "machine");
  assert.ok(!fs.existsSync(path.join(a.machine, "plan.html")));

  const b = moveSetup("newer-spec");
  aged(path.join(b.machine, "plan.html"), "machine", 10);
  aged(path.join(b.spec, "plan.html"), "spec", 1);
  const r2 = overview(["move", "--spec", "specs/demo"], { cwd: b.root, env: b.env });
  assert.deepEqual(r2.json, { ok: true, moved: [], kept: "spec" });
  assert.equal(fs.readFileSync(path.join(b.spec, "plan.html"), "utf8"), "spec");
  assert.ok(!fs.existsSync(path.join(b.machine, "plan.html")), "one file per picture: the older copy goes");
});

test("move: an X-ray area carries its answer too; nothing to move is moved: []; no spec folder is exit 3", () => {
  const a = moveSetup("xray");
  aged(path.join(a.machine, "xray-console.html"), "page", 1);
  aged(path.join(a.machine, "xray-console.answer.md"), "answer", 1);
  const r = overview(["move", "--spec", "specs/demo", "--area", "console"], { cwd: a.root, env: a.env });
  assert.deepEqual(r.json, { ok: true, moved: ["specs/demo/overviews/xray-console.html", "specs/demo/overviews/xray-console.answer.md"], kept: "machine" });

  const empty = overview(["move", "--spec", "specs/demo"], { cwd: a.root, env: a.env });
  assert.deepEqual(empty.json, { ok: true, moved: [] });

  const gone = overview(["move", "--spec", "specs/missing"], { cwd: a.root, env: a.env });
  assert.equal(gone.code, 3, gone.stdout);
});

test("move: an overviews folder that links out of specs/ is refused with exit 5, and nothing moves", () => {
  const a = moveSetup("linked-overviews");
  const outside = scratch("ov-move-outside");
  fs.symlinkSync(outside, a.spec, "junction");
  aged(path.join(a.machine, "plan.html"), "machine", 1);
  const r = overview(["move", "--spec", "specs/demo"], { cwd: a.root, env: a.env });
  assert.equal(r.code, 5, r.stdout);
  assert.equal(r.json.error, "refused");
  assert.deepEqual(fs.readdirSync(outside), [], "nothing was moved outside specs/");
  assert.ok(fs.existsSync(path.join(a.machine, "plan.html")), "the machine copy stays");
});

test("checkPage: two cards citing one source need two tags", () => {
  const data = {
    picture: "plan",
    title: "t",
    cards: [
      { id: "a", src: "file:src/x.mjs", state: "open", title: "A" },
      { id: "b", src: "file:src/x.mjs", state: "open", title: "B" },
    ],
  };
  const one = [{ kind: "card", src: "file:src/x.mjs", free: false }];
  assert.deepEqual(checkPage(one, data), ["Card file:src/x.mjs is in the data but not on the page"]);
  assert.deepEqual(checkPage([...one, ...one], data), []);
});

test("checkPage: a fact drawn inside a freehand slot but missing from its tags is a gap", () => {
  const data = { picture: "plan", title: "t", freehand: { svg: "<svg></svg>", title: "x", desc: "y", tags: [{ kind: "card", src: "FR-1" }] } };
  const listed = { kind: "card", src: "FR-1", free: 1 };
  assert.deepEqual(checkPage([listed], data), []);
  const extra = { kind: "node", src: "FR-2", free: 1 };
  assert.deepEqual(checkPage([listed, extra, extra], data), ["The freehand drawing draws node FR-2 but does not list it"]);
});

test("checkData: a layers arrow from a node to itself is refused", () => {
  const layers = (arrows) => ({ picture: "plan", title: "t", diagrams: [{ id: "d", shape: "layers", title: "Layers", tab: "how", nodes: [{ id: "a", label: "A", layer: "Top" }, { id: "b", label: "B", layer: "Top" }], arrows }] });
  const self = (data) => checkData(data, "plan").filter((p) => p.path === "diagrams[0].arrows[0].to");
  assert.deepEqual(self(layers([{ from: "a", to: "b" }])), []);
  assert.match(self(layers([{ from: "a", to: "a" }]))[0].message, /names the same node as from/);
});

/* ------------------------------------------------------------ map picture */

const mapModel = () => ({
  map: {
    outOfScope: ["Live updates: a snapshot drawn on request.", "[Export [legal] hold](./questions/04-x.md): print instead.", "None yet."],
    scores: { Requirements: 20, Feasibility: 19, Integration: 18, Risk: 22 },
  },
  questions: [
    { nn: "01", name: "One", state: "resolved", blockedBy: [], gist: "First gist." },
    { nn: "02", name: "Two", state: "claimed", blockedBy: [], gist: null },
    { nn: "03", name: "Three", state: "open", blockedBy: ["02"], gist: null },
    { nn: "04", name: "Four", state: "open", blockedBy: ["01"], gist: null },
  ],
});
const mapData = () => ({
  picture: "map",
  title: "Map",
  banner: { kind: "destination", text: "Somewhere." },
  gauges: [
    { label: "Requirements", score: 20, of: 25, bar: 18 },
    { label: "Feasibility", score: 19, of: 25, bar: 18 },
    { label: "Integration", score: 18, of: 25, bar: 18 },
    { label: "Risk", score: 22, of: 25, bar: 18 },
  ],
  cards: [
    { id: "a", src: "q:01", state: "decided", title: "One", gist: "First  gist.", lane: "waited-on", who: "You" },
    { id: "b", src: "q:02", state: "in-progress", title: "Two", lane: "open" },
    { id: "c", src: "q:03", state: "blocked", title: "Three" },
    { id: "d", src: "q:04", state: "open", title: "Four" },
  ],
  links: [
    { from: "b", to: "c", kind: "unblocks" },
    { from: "a", to: "d", kind: "unblocks" },
  ],
  rail: ["Live updates: a snapshot drawn on request.", "Export [legal] hold: print instead."],
});
const mapGaps = (data, model = mapModel()) => {
  const entry = MAP_PICTURES.map;
  const html = renderPage({ data, blocks: entry.blocks(data, model), stamp: { drawn: new Date(0) }, gaps: [] });
  return [...checkPage(scanTags(html), data), ...entry.counts(scanTags(html), data, model)];
};

test("map counts: a page true to its map has no gaps, and blocked and in-progress follow the question files", () => {
  assert.deepEqual(checkData(mapData(), "map"), []);
  assert.deepEqual(mapGaps(mapData()), []);
});

test("map counts: a wrong state, a wrong gauge score, a rail mismatch and a missing score each show as a gap", () => {
  const data = mapData();
  data.cards[3].state = "decided";
  data.gauges[3].score = 17;
  data.rail[0] = "Live updates: never.";
  const model = mapModel();
  model.map.scores.Integration = null;
  assert.deepEqual(mapGaps(data, model), [
    `Out of scope item 1 does not match the map's bullet ("Live updates: a snapshot drawn on request.")`,
    "No score for Integration on the map",
    "The Risk gauge shows 17, the map says 22",
    "Card q:04 shows decided, the question is open",
  ]);
  data.rail.pop();
  assert.ok(mapGaps(data).includes("The out of scope rail has 1 item, the map has 2 bullets"));
  assert.deepEqual(MAP_PICTURES.map.counts([], data, { map: null }), ["The map could not be read"]);
});

test("map fields: question ids only, map states, lanes for cards that wait on nothing, four gauges against 18", () => {
  const data = mapData();
  data.cards[0].src = "FR-1";
  data.cards[1].state = "warn";
  data.cards[2].lane = "open";
  delete data.cards[3].lane;
  data.cards[1].who = "You";
  data.gauges[0].bar = 15;
  data.gauges.pop();
  data.progress = { phase: 1, of: 2, name: "x" };
  data.links[0].kind = "calls";
  const paths = checkData(data, "map").map((p) => p.path).sort();
  assert.deepEqual(paths, ["cards[0].src", "cards[1].state", "cards[1].who", "cards[2].lane", "gauges", "gauges[0].bar", "links[0].kind", "progress"].sort());
  const bare = mapData();
  delete bare.rail;
  delete bare.banner;
  assert.deepEqual(checkData(bare, "map").map((p) => p.path).sort(), ["banner", "rail"]);
});

test("map picture: undecided questions are drawn in place, hollow, dashed with a lock, or marked in progress, with lane titles and no links", () => {
  const data = mapData();
  const entry = MAP_PICTURES.map;
  const html = renderPage({ data, blocks: entry.blocks(data, mapModel()), stamp: { drawn: new Date(0) }, gaps: [] });
  const card = (id) => new RegExp(`<article class="([^"]*)"[^>]*data-ov-id="${id}"[^>]*>(.*?)</article>`).exec(html);
  assert.match(card("b")[2], /◐/);
  assert.match(card("c")[1], /ov-dash/);
  assert.match(card("c")[2], /🔒/);
  assert.match(card("d")[1], /ov-hollow/);
  assert.match(card("a")[2], /class="ov-who">You</);
  for (const title of [">Still open</div>", ">Waited on</div>", ">Waits on another decision</div>"]) assert.ok(html.includes(title), title);
  assert.ok(!html.includes(">Decided</div>"), "an empty lane gets no title");
  assert.ok(html.includes("1 decided · 2 still open · 1 blocked · 2 out of scope"));
  assert.deepEqual([...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]).filter((h) => !h.startsWith("#")), []);
});

test("map source: another spec's map, a non-map file in this spec's pathfinder folder and two sources are refused, and no page is written", () => {
  const root = scratch("ov-map-sources");
  const seed = path.join(FIXTURES, "map-ok", "spec");
  for (const spec of ["visual-overview", "other"]) fs.cpSync(seed, path.join(root, "specs", spec), { recursive: true });
  const env = { PLAN2CODE_OVERVIEWS_DIR: scratch("ov-map-sources-home") };
  const draw = (...sources) =>
    overview(["draw", "--picture", "map", "--data", path.join(FIXTURES, "map-ok", "data.json"), "--spec", "specs/visual-overview", ...sources.flatMap((s) => ["--source", s])], { cwd: root, env });
  const other = draw("specs/other/pathfinder/map.md");
  assert.equal(other.code, 5, other.stdout);
  assert.equal(other.json.error, "refused");
  const question = draw("specs/visual-overview/pathfinder/questions/01-style-kit.md");
  assert.equal(question.code, 5, question.stdout);
  assert.equal(draw("specs/visual-overview/pathfinder/map.md", "specs/other/pathfinder/map.md").code, 2);
  assert.ok(!fs.existsSync(path.join(root, "specs", "visual-overview", "overviews")), "no page was written");
  const ok = draw("specs/visual-overview/pathfinder/map.md");
  assert.equal(ok.code, 0, ok.stdout);
  assert.equal(ok.json.check.passed, true, JSON.stringify(ok.json.check));
});

/* ----------------------------------------------------------- plan picture */

/** Draw a plan fixture into a temp project and return { r, html }. */
function drawPlanFixture(name, extra = {}) {
  const c = JSON.parse(fs.readFileSync(path.join(FIXTURES, name, "case.json"), "utf8"));
  const { fixture, root, overviewsDir } = setUp(name, c.spec);
  const data = extra.data ? path.join(fixture, "data-extra.json") : path.join(fixture, "data.json");
  if (extra.data) fs.writeFileSync(data, JSON.stringify(extra.data));
  const args = c.args.map((a) => a.replaceAll("{fixture}", fixture)).map((a, i, all) => (all[i - 1] === "--data" ? data : a));
  const r = overview(args, { cwd: root, env: { PLAN2CODE_NOW: FIXTURE_NOW, PLAN2CODE_OVERVIEWS_DIR: overviewsDir } });
  return { r, html: r.code === 0 ? fs.readFileSync(r.json.path, "utf8") : "" };
}

test("plan picture: risks are drawn worst first by likelihood times impact, ties in table order", () => {
  const { r, html } = drawPlanFixture("plan-draft-ok");
  assert.equal(r.code, 0, r.stdout);
  const order = scanTags(html).filter((t) => t.kind === "card" && /^risk-/.test(t.src)).map((t) => t.src);
  assert.deepEqual(order, ["risk-2", "risk-1", "risk-3"]);
  // The unmitigated risk carries the flag right after its card.
  assert.match(html, /data-ov-src="risk-3"[\s\S]*?<\/article>\s*<div class="ov-warning"[^>]*>[\s\S]*?No mitigation/);
});

test("plan picture: a revision's changes are dashed while the brief waits and solid once applied", () => {
  const dashedSrcs = (html) => [...html.matchAll(/<article class="([^"]*)"[^>]*data-ov-src="([^"]*)"/g)].filter((m) => m[1].split(" ").includes("ov-dash")).map((m) => m[2]);
  const waiting = drawPlanFixture("plan-revised-ok");
  assert.equal(waiting.r.json.check.passed, true, JSON.stringify(waiting.r.json.check));
  assert.deepEqual(dashedSrcs(waiting.html), ["phase-2", "phase-3"]);
  const applied = drawPlanFixture("plan-revised-applied");
  assert.equal(applied.r.json.check.passed, true, JSON.stringify(applied.r.json.check));
  assert.deepEqual(dashedSrcs(applied.html), []);
  // Solid cards against a waiting brief are a gap, one per card.
  const solid = JSON.parse(fs.readFileSync(path.join(FIXTURES, "plan-revised-applied", "data.json"), "utf8"));
  const wrong = drawPlanFixture("plan-revised-ok", { data: solid });
  assert.deepEqual(wrong.r.json.check.gaps, ["Card phase-2 should be dashed while the plan change waits", "Card phase-3 should be dashed while the plan change waits"]);
});

test("plan picture: readSpec keeps only this revision's marks, its re-opened phases and the newest brief", () => {
  const root = scratch("ov-plan-spec");
  fs.cpSync(path.join(FIXTURES, "plan-revised-ok", "spec"), root, { recursive: true });
  const spec = readSpec(root);
  assert.equal(spec.revision, "2026-12-06");
  assert.deepEqual(
    spec.phases.map((p) => [p.n, p.done, p.total, p.reopened, p.marks.map((m) => `${m.task} ${m.kind}`)]),
    [
      [1, 3, 3, false, []],
      [2, 2, 3, true, ["2.3 added"]],
      [3, 1, 4, false, ["3.2 revised"]],
    ]
  );
  assert.equal(spec.brief.state, "waiting");
  assert.equal(spec.brief.date, "2026-12-05");
  assert.equal(spec.source, "PLAN-DRAFT-20261201.md");
  assert.deepEqual(spec.draft.frs.map((f) => f.id), ["FR-1", "FR-2"]);
  // A brief or a mark quoted inside a task's text is neither.
  fs.appendFileSync(path.join(root, "phase-1.md"), "- [ ] **Task 1.4:** Write `**Plan change:** x` and `🔄 REVISED` into the docs\n");
  const quoted = readSpec(root);
  assert.equal(quoted.brief.state, "waiting");
  assert.equal(quoted.brief.date, "2026-12-05");
  assert.deepEqual(quoted.phases[0].marks, []);
});

test("plan picture: readDraft reads headings by number and word and tables by header names", () => {
  const draft = readDraft(fs.readFileSync(path.join(FIXTURES, "plan-draft-ok", "spec", "PLAN-DRAFT-20261206.md"), "utf8"));
  assert.deepEqual(draft.confidence, { total: 91, scores: { Requirements: 23, Feasibility: 22, Integration: 23, Risk: 23 } });
  assert.deepEqual(draft.components, ["vote.js (route)", "Tally", "Page"]);
  assert.deepEqual(draft.phases.map((p) => [p.n, p.tasks.length]), [[1, 3], [2, 2]]);
  assert.equal(draft.risks[2].mitigation, "");
  assert.deepEqual([draft.frs.length, draft.nfrs.length, draft.criteria.length, draft.openQuestions.length, draft.assumptions.length, draft.outOfScope.length], [4, 2, 2, 1, 2, 2]);
  assert.ok(draft.reached.has("4.3") && draft.reached.has("8") && !draft.reached.has("4.4"));
  // Columns in another order, extra words in a heading.
  const moved = readDraft("## 6. Risks and Mitigations (ranked)\n\n| Mitigation | Impact | Risk | Likelihood |\n|---|---|---|---|\n| Retry | High | It fails | Low |\n");
  assert.deepEqual(moved.risks, [{ n: 1, text: "It fails", likelihood: "Low", impact: "High", mitigation: "Retry" }]);
});

test("plan picture: a --source that is neither a PLAN-DRAFT nor a spec's overview.md is exit 2, and so are two", () => {
  const root = scratch("ov-plan-source");
  fs.mkdirSync(path.join(root, "specs", "demo"), { recursive: true });
  fs.writeFileSync(path.join(root, "specs", "demo", "notes.md"), "# Notes\n");
  fs.writeFileSync(path.join(root, "specs", "demo", "overview.md"), "# Demo\n");
  fs.writeFileSync(path.join(root, "ok.json"), JSON.stringify({ picture: "plan", title: "Fine" }));
  const env = { PLAN2CODE_OVERVIEWS_DIR: scratch("ov-plan-source-home") };
  const notes = overview(["draw", "--picture", "plan", "--data", "ok.json", "--source", "specs/demo/notes.md"], { cwd: root, env });
  assert.equal(notes.code, 2, notes.stdout);
  assert.match(notes.json.message, /PLAN-DRAFT/);
  const two = overview(["draw", "--picture", "plan", "--data", "ok.json", "--source", "specs/demo/overview.md", "--source", "specs/demo/notes.md"], { cwd: root, env });
  assert.equal(two.code, 2, two.stdout);
});

test("plan fields: plan source ids only, a component on every step, step-to-step links, five gauges against Plan's bar", () => {
  const data = {
    picture: "plan",
    title: "t",
    gauges: [{ label: "Confidence", score: 80, of: 100, bar: 80 }],
    cards: [
      { id: "a", src: "q:01", state: "open", title: "A" },
      { id: "b", src: "step-1", state: "open", title: "B" },
      { id: "c", src: "FR-1", state: "open", title: "C" },
      { id: "d", src: "step-2", state: "open", title: "D", badge: "Page" },
    ],
    links: [
      { from: "b", to: "c", kind: "unblocks" },
      { from: "b", to: "d", kind: "fails-to" },
      { from: "d", to: "b", kind: "calls" },
    ],
    sections: [{ id: "later", state: "not-reached" }],
  };
  const paths = checkData(data, "plan").map((p) => p.path).sort();
  assert.deepEqual(paths, ["cards[0].src", "cards[1].badge", "gauges", "gauges[0].bar", "links", "links[0].to", "links[1].to", "links[2].kind", "sections[0].id"].sort());
  assert.ok(PLAN_PICTURES.plan.fields.allowed.gauges);
});

test("plan picture: a requirement no step or phase names is flagged in its coverage row", () => {
  const data = JSON.parse(fs.readFileSync(path.join(FIXTURES, "plan-draft-ok", "data.json"), "utf8"));
  data.cards.find((c) => c.src === "step-3").gist = "A tie goes to the earliest first vote.";
  const { r, html } = drawPlanFixture("plan-draft-ok", { data });
  assert.equal(r.code, 0, r.stdout);
  const row = /<div data-ov="coverage" data-ov-src="FR-4"[\s\S]*?(?=<div data-ov="coverage"|$)/.exec(html);
  assert.ok(row, "the FR-4 coverage row is drawn");
  assert.match(row[0], /Nothing delivers this/);
  assert.equal((html.match(/Nothing delivers this/g) || []).length, 1, "only FR-4 is undelivered");
});

test("plan picture: open questions are drawn as warnings even when the data warns on none of them", () => {
  const data = JSON.parse(fs.readFileSync(path.join(FIXTURES, "plan-draft-ok", "data.json"), "utf8"));
  data.warnings = data.warnings.filter((w) => w.on !== "q1");
  const { r, html } = drawPlanFixture("plan-draft-ok", { data });
  assert.equal(r.json.check.passed, true, JSON.stringify(r.json.check));
  const card = /<article [^>]*data-ov-src="oq-1"[\s\S]*?<\/article>/.exec(html);
  assert.match(card[0], /class="ov-flag"/);
});

test("plan picture: an overview.md outside specs/<name>/ is not a spec's overview, exit 2", () => {
  const root = scratch("ov-plan-notspec");
  fs.mkdirSync(path.join(root, "docs"), { recursive: true });
  fs.writeFileSync(path.join(root, "docs", "overview.md"), "# Docs\n");
  fs.writeFileSync(path.join(root, "ok.json"), JSON.stringify({ picture: "plan", title: "Fine" }));
  const r = overview(["draw", "--picture", "plan", "--data", "ok.json", "--source", "docs/overview.md"], { cwd: root, env: { PLAN2CODE_OVERVIEWS_DIR: scratch("ov-plan-notspec-home") } });
  assert.equal(r.code, 2, r.stdout);
});

test("plan picture: before approval, an earlier revision's marks are not this revision's, and proposed badges are no gap", () => {
  const c = JSON.parse(fs.readFileSync(path.join(FIXTURES, "plan-revised-ok", "case.json"), "utf8"));
  const { fixture, root, overviewsDir } = setUp("plan-revised-ok", c.spec);
  // The brief was written after every mark on disk: Revise plan has not applied it yet.
  const p3 = path.join(root, c.spec, "phase-3.md");
  fs.writeFileSync(p3, fs.readFileSync(p3, "utf8").replace("### Paused 2026-12-05", "### Paused 2026-12-07"));
  const spec = readSpec(path.join(root, c.spec));
  assert.equal(spec.revision, null);
  assert.equal(spec.proposed, true);
  assert.deepEqual(spec.phases.flatMap((p) => p.marks), []);
  assert.deepEqual(spec.phases.map((p) => p.reopened), [false, false, false]);
  const args = c.args.map((a) => a.replaceAll("{fixture}", fixture));
  const r = overview(args, { cwd: root, env: { PLAN2CODE_NOW: FIXTURE_NOW, PLAN2CODE_OVERVIEWS_DIR: overviewsDir } });
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.json.check.gaps, []);
});

/* ----------------------------------------------------- X-ray and Diagnose */

test("X-ray picture: kept on this machine, it must be drawn from the answer beside it, else exit 3 naming that path and no page", () => {
  const root = scratch("ov-xray-beside");
  const home = scratch("ov-xray-beside-home");
  const env = { PLAN2CODE_OVERVIEWS_DIR: home };
  fs.writeFileSync(path.join(root, "answer.md"), "## In one paragraph\nIt exports.\n");
  fs.writeFileSync(path.join(root, "data.json"), JSON.stringify({ picture: "xray-explain", title: "Exporter", banner: { kind: "summary", text: "It exports." } }));
  const elsewhere = overview(["draw", "--picture", "xray-explain", "--data", "data.json", "--area", "exporter", "--source", "answer.md"], { cwd: root, env });
  assert.equal(elsewhere.code, 3, elsewhere.stdout);
  assert.equal(elsewhere.json.error, "not-found");
  const expected = path.join(home, projectKey(root), "xray-exporter.answer.md");
  assert.ok(elsewhere.json.message.includes(expected), elsewhere.json.message);
  assert.equal(overview(["draw", "--picture", "xray-explain", "--data", "data.json", "--area", "exporter"], { cwd: root, env }).code, 3);
  assert.ok(!fs.existsSync(path.join(home, projectKey(root), "xray-exporter.html")), "no page was written");

  // With a spec folder the answer may live anywhere (the saved XRAY file), and --area is required for Explain.
  fs.mkdirSync(path.join(root, "specs", "demo"), { recursive: true });
  const saved = overview(["draw", "--picture", "xray-explain", "--data", "data.json", "--area", "exporter", "--spec", "specs/demo", "--source", "answer.md"], { cwd: root, env });
  assert.equal(saved.code, 0, saved.stdout);
  assert.equal(saved.json.where, "spec");
  assert.equal(saved.json.file, "xray-exporter.html");
  assert.equal(overview(["draw", "--picture", "xray-explain", "--data", "data.json", "--spec", "specs/demo"], { cwd: root, env }).code, 2);
  fs.writeFileSync(path.join(root, "spots.json"), JSON.stringify({ picture: "xray-spots", title: "Spots" }));
  const spots = overview(["draw", "--picture", "xray-spots", "--data", "spots.json", "--spec", "specs/demo", "--source", "answer.md"], { cwd: root, env });
  assert.equal(spots.json.file, "xray-rough-spots.html");
});

test("X-ray fields: outside is a card field of the Explain picture only; boxes are files, links calls, every trap on a box", () => {
  const card = { id: "a", src: "file:src/a.mjs", state: "info", title: "a.mjs", outside: true };
  const explain = { picture: "xray-explain", title: "t", banner: { kind: "summary", text: "x" }, cards: [card], warnings: [{ text: "trap" }] };
  assert.deepEqual(checkData(explain, "xray-explain").map((p) => p.path), ["warnings[0].on"]);
  const spots = { picture: "xray-spots", title: "t", cards: [card] };
  assert.deepEqual(checkData(spots, "xray-spots").map((p) => p.path), ["cards[0].outside"]);
  const bad = {
    picture: "xray-explain",
    title: "t",
    banner: { kind: "report", text: "x" },
    cards: [{ id: "a", src: "step-1", state: "warn", title: "A", outside: "yes" }, { id: "b", src: "file:b.mjs", state: "info", title: "B" }],
    links: [{ from: "a", to: "b", kind: "unblocks" }],
    gauges: [],
  };
  assert.deepEqual(checkData(bad, "xray-explain").map((p) => p.path).sort(), ["banner.kind", "cards[0].outside", "cards[0].src", "cards[0].state", "gauges", "links[0].kind"]);
  const untested = { picture: "xray-spots", title: "t", cards: [{ id: "a", src: "file:a.mjs", state: "warn", title: "a.mjs" }, { id: "s", src: "spot-1", state: "info", title: "S" }], links: [{ from: "a", to: "s", kind: "changes-with" }] };
  assert.deepEqual(checkData(untested, "xray-spots").map((p) => p.path).sort(), ["cards[0].gist", "links[0].to"]);
});

test("X-ray readers: bullets stand in for steps when none are numbered, paths drop line numbers, a spot needs its Files line", () => {
  const a = readAnswer("Sources: code only\n\n## How it works\n- `src/a.mjs:12` starts it\n  - and hands off to `lib/b.js#L4`\n- `c.ts` ends it\n\n## Why it is this way\nOne paragraph, `abc12345`.\n\nAnother, `DEF6789`.\n\n## Worth knowing\nWatch `https://x.dev/a.mjs` and `two words.md`.\n");
  assert.equal(a.sources, "code only");
  assert.equal(a.howItWorks.length, 2);
  assert.deepEqual(a.files, ["src/a.mjs", "lib/b.js", "c.ts"]);
  assert.deepEqual(a.why.map((w) => w.commits), [["abc12345"], ["def6789"]]);
  assert.deepEqual(a.worthKnowing, ["Watch `https://x.dev/a.mjs` and `two words.md`."]);
  const spots = readSpots("1. Not a spot\n\n2. **The real one**  [shallow wrapper]\n   Files: `a.ts`, b.ts and c/d.ts\n   Why it hurts: thin.\n   Today: touch all three.\n");
  assert.deepEqual(spots, [{ rank: 1, name: "The real one", files: ["a.ts", "b.ts", "c/d.ts"], why: "thin.", today: "touch all three." }]);
});

test("Diagnose reader and fields: the file is the <file> slot (the last path before the function) on the cause line; guesses attach by blocked-by; a fix is Small or Big", () => {
  const d = readDiagnosis("# Diagnosis: X\n\n## The Cause\n`split(',')` ignores quotes · `src/p.mjs:9` `readRow` · **Unproven**\nNo run.\n\n## Ranked Guesses\n1. Quotes split rows. To confirm: try one.\n2. Long rows.\n\n## Suggested Fix\nFix it · **Size:** big (Plan)\n");
  assert.deepEqual({ file: d.cause.file, fn: d.cause.fn, proven: d.cause.proven }, { file: "src/p.mjs", fn: "readRow", proven: false });
  assert.deepEqual(d.guesses, [{ rank: 1, text: "Quotes split rows.", confirm: "try one." }, { rank: 2, text: "Long rows.", confirm: "" }]);
  assert.deepEqual(d.fix, { text: "Fix it", size: "Big" });
  const data = {
    picture: "diagnose",
    title: "t",
    banner: { kind: "summary", text: "x" },
    cards: [
      { id: "s1", src: "step-1", state: "info", title: "S" },
      { id: "g2", src: "guess-2", state: "faulty", title: "G", rank: 1 },
      { id: "f", src: "fix:1", state: "info", title: "F", badge: "Medium" },
      { id: "q", src: "q:01", state: "info", title: "Q" },
    ],
    links: [{ from: "g2", to: "s1", kind: "calls" }],
  };
  assert.deepEqual(checkData(data, "diagnose").map((p) => p.path).sort(), ["banner.kind", "cards[0].badge", "cards[1].rank", "cards[1].state", "cards[2].badge", "cards[3].src", "links[0]"]);
});

test("X-ray and Diagnose readers: code quoted in backticks is not a file, the cause file is the <file> slot, steps nested under a bullet count", () => {
  const a = readAnswer("## How it works\n- Entry point: `src/a.mjs`\n- The flow:\n  1. `src/a.mjs` calls `JSON.parse` on `res.json`\n  2. `rows.length` is checked against `config.json`\n- Boundaries: `/open-overview` and `@scope/pkg`, `specs/<name>/x.md`\n");
  assert.equal(a.howItWorks.length, 2);
  assert.deepEqual(a.files, ["src/a.mjs", "res.json", "config.json"]);
  assert.deepEqual(readAnswer("## Worth knowing\n- `process.env` and `import.meta.env` are read once, from `.env` and `.env.local`.\n").files, [".env", ".env.local"]);
  assert.deepEqual(readAnswer("## How it works\n- one\n- two\n").howItWorks, ["one", "two"]);

  const d = readDiagnosis("## The Cause\n`rows.length` comes up short after `config.json` loads · `src/parse.mjs:9` `readRow(line)` · **Proven:** the run shows it\n\n## Suggested Fix\nQuote-aware split · **Size:** **Small** (Quick Task)\n");
  assert.deepEqual({ file: d.cause.file, fn: d.cause.fn, proven: d.cause.proven }, { file: "src/parse.mjs", fn: "readRow(line)", proven: true });
  assert.deepEqual(d.fix, { text: "Quote-aware split", size: "Small" });
  assert.equal(readDiagnosis("## Suggested Fix\nX · **Size: Big**\n").fix.size, "Big");
  assert.equal(readDiagnosis("## Suggested Fix\nX\nSize: small\n").fix.size, "Small");
  assert.equal(readDiagnosis("## Suggested Fix\nX · **Size**: Big\n").fix.size, "Big");
  assert.deepEqual(readDiagnosis("## Suggested Fix\nRaise the page size small enough · **Size:** Big (Plan)\n").fix, { text: "Raise the page size small enough", size: "Big" });
  assert.equal(readDiagnosis("## Suggested Fix\nKeep the buffer size big\n").fix.size, null);
  assert.equal(readDiagnosis("## The Cause\nIt breaks · `a.mjs` `f` · **Unproven.**\n").cause.proven, false);

  const spots = readSpots("1. Split  [kind]\n   Files: `c.ts` (12 commits), Makefile, src/d.ts · see below\n");
  assert.deepEqual(spots[0].files, ["c.ts", "Makefile", "src/d.ts"]);
});

/** A picture's gaps for data and a model, drawn the way overview.mjs draws it. */
function gapsOf(entry, data, model) {
  const html = renderPage({ data, blocks: entry.blocks(data, model), stamp: {} });
  return entry.counts(scanTags(html), data, model);
}

test("X-ray Explain counts: a missing commit tag, a box the answer does not cite, a doubled box and a missing box are gaps", () => {
  const model = readAnswer(fs.readFileSync(path.join(FIXTURES, "xray-explain-ok", "overviews", "PROJECT_KEY", "xray-exporter.answer.md"), "utf8"));
  const ok = JSON.parse(fs.readFileSync(path.join(FIXTURES, "xray-explain-ok", "data.json"), "utf8"));
  const entry = XRAY_PICTURES["xray-explain"];
  assert.deepEqual(gapsOf(entry, ok, model), []);
  const data = structuredClone(ok);
  delete data.cards[2].badge;
  data.cards[3] = { ...data.cards[3], src: "file:src/db/other.mjs" };
  data.cards.push({ id: "route-2", src: "file:src/export/route.mjs", state: "info", title: "route.mjs again" });
  assert.deepEqual(gapsOf(entry, data, model).sort(), [
    "Commit 9f8e7d6c, named under Why it is this way, is a tag on no box",
    "The box src/db/other.mjs is a file the answer does not cite",
    "src/db/reports.mjs, cited in the answer, has no box",
    "src/export/route.mjs has 2 boxes",
  ]);
  assert.deepEqual(gapsOf(entry, ok, null), ["The X-ray answer could not be read"]);
});

test("X-ray rough-spots counts: a renamed spot, a missing spot badge and a spot card the list does not hold are gaps", () => {
  const model = { spots: readSpots(fs.readFileSync(path.join(FIXTURES, "xray-spots-ok", "overviews", "PROJECT_KEY", "xray-rough-spots.answer.md"), "utf8")) };
  const ok = JSON.parse(fs.readFileSync(path.join(FIXTURES, "xray-spots-ok", "data.json"), "utf8"));
  const entry = XRAY_PICTURES["xray-spots"];
  assert.deepEqual(gapsOf(entry, ok, model), []);
  const data = structuredClone(ok);
  data.cards.find((c) => c.src === "spot-1").title = "Export in three files";
  data.cards.find((c) => c.id === "csv").badge = "Spot 1";
  data.cards.push({ id: "spot-4", src: "spot-4", state: "warn", title: "A fourth spot" });
  assert.deepEqual(gapsOf(entry, data, model).sort(), [
    'Spot 1\'s card is titled "Export in three files", the list names it "Export split across three files"',
    "The box for src/export/csv.mjs does not carry spot 3's badge (\"Spot 3\")",
    "The card spot-4 matches no ranked spot",
  ]);
  const doubled = structuredClone(ok);
  doubled.cards.push({ ...ok.cards.find((c) => c.src === "spot-2"), id: "spot-2b" });
  assert.deepEqual(gapsOf(entry, doubled, model), [`Spot 2 (${model.spots[1].name}) has 2 cards`]);
  assert.deepEqual(gapsOf(entry, ok, { spots: [] }), ["The answer has no ranked list of spots to check against", "The card spot-1 matches no ranked spot", "The card spot-2 matches no ranked spot", "The card spot-3 matches no ranked spot"]);
});

test("Diagnose counts: an unproven picture needs its banner, no faulty step and one dashed card per guess; a proven one every evidence file on a step", () => {
  const read = (name) => readDiagnosis(fs.readFileSync(path.join(FIXTURES, name, "spec", "DIAGNOSIS-20261206.md"), "utf8"));
  const entry = DIAGNOSE_PICTURES.diagnose;
  const unproven = read("diagnose-unproven-ok");
  const ok = JSON.parse(fs.readFileSync(path.join(FIXTURES, "diagnose-unproven-ok", "data.json"), "utf8"));
  assert.deepEqual(gapsOf(entry, ok, unproven), []);
  const data = structuredClone(ok);
  data.banner.kind = "report";
  data.cards.find((c) => c.src === "step-3").state = "faulty";
  data.cards.find((c) => c.src === "guess-1").state = "info";
  data.cards = data.cards.filter((c) => c.src !== "guess-2");
  data.links = data.links.filter((l) => l.from !== "guess-2");
  data.cards.push({ id: "guess-3", src: "guess-3", state: "guess", rank: 3, title: "A third guess" });
  assert.deepEqual(gapsOf(entry, data, unproven).sort(), [
    "Guess 1's card is not dashed",
    "Guess 2 has no card",
    "The card guess-3 matches no ranked guess",
    "The cause is not proven, but a step is marked faulty",
    'The cause is not proven, but the page has no "not proven" banner',
  ]);
  const doubled = structuredClone(ok);
  doubled.cards.push({ id: "guess-1b", src: "guess-1", state: "guess", rank: 1, title: "Guess 1 again" });
  assert.deepEqual(gapsOf(entry, doubled, unproven), ["Guess 1 has 2 cards"]);

  const proven = read("diagnose-proven-ok");
  const p = JSON.parse(fs.readFileSync(path.join(FIXTURES, "diagnose-proven-ok", "data.json"), "utf8"));
  p.cards.find((c) => c.src === "step-2").badge = "src/export/rows.mjs buildRows()";
  p.cards.push({ id: "fix-2", src: "fix:1", state: "info", title: "Another fix", badge: "Small" });
  assert.deepEqual(gapsOf(entry, p, proven).sort(), ["The page has 2 fix cards, not one", "src/export/build.mjs, named in the evidence, is on no step"]);
  assert.deepEqual(gapsOf(entry, p, null), ["The diagnosis could not be read"]);
});

/* ------------------------------------------------- sources for the new fields */

const fixtureData = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURES, name, "data.json"), "utf8"));
const withNode = (data, src, tab) => ({ ...structuredClone(data), diagrams: [{ id: "d", tab, shape: "flow", title: "D", nodes: [{ id: "n", src, label: "N" }] }] });

test("plan knows(): a conversation takes any plan id; a draft only what it holds, steps always; a spec's phases too", () => {
  const entry = PLAN_PICTURES.plan;
  assert.equal(entry.knows("FR-9", { mode: "conversation" }), true);
  assert.equal(entry.knows("file:src/x.mjs", { mode: "conversation" }), false);
  const draft = readDraft(fs.readFileSync(path.join(FIXTURES, "plan-draft-ok", "spec", "PLAN-DRAFT-20261206.md"), "utf8"));
  const model = { mode: "draft", draft };
  const frs = draft.frs.map((r) => r.id);
  assert.ok(frs.length > 0);
  for (const id of frs) assert.equal(entry.knows(id, model), true, id);
  assert.equal(entry.knows("FR-99", model), false);
  assert.equal(entry.knows("NFR-99", model), false);
  assert.equal(entry.knows("step-40", model), true);
  assert.equal(entry.knows("risk-1", model), draft.risks.length >= 1);
  assert.equal(entry.knows("risk-99", model), false);
  assert.equal(entry.knows("sc-99", model), false);
  assert.equal(entry.knows("oq-99", model), false);
  assert.equal(entry.knows("phase-99", model), false);
  const revised = { mode: "revised", draft: null, phases: [{ n: 2 }] };
  assert.equal(entry.knows("phase-2", revised), true);
  assert.equal(entry.knows("phase-3", revised), false);
  assert.equal(entry.knows("FR-1", revised), false);
});

test("map, X-ray and Diagnose knows(): only what each picture's files hold; an unreadable source checks nothing", () => {
  const map = MAP_PICTURES.map;
  const model = { map: {}, questions: [{ nn: "00" }, { nn: "01" }] };
  assert.equal(map.knows("q:01", model), true);
  assert.equal(map.knows("q:09", model), false);
  assert.equal(map.knows("q:09", { map: null, questions: [] }), true);

  const answer = readAnswer(fs.readFileSync(path.join(FIXTURES, "xray-explain-ok", "overviews", "PROJECT_KEY", "xray-exporter.answer.md"), "utf8"));
  const explain = XRAY_PICTURES["xray-explain"];
  assert.equal(explain.knows("file:src/export/csv.mjs", answer), true);
  assert.equal(explain.knows("file:./src/export/csv.mjs", answer), true);
  assert.equal(explain.knows("file:src/export/other.mjs", answer), false);
  assert.equal(explain.knows("step-3", answer), true);
  assert.equal(explain.knows("step-4", answer), false);
  assert.equal(explain.knows("file:anything.mjs", null), true);

  const spots = { spots: readSpots(fs.readFileSync(path.join(FIXTURES, "xray-spots-ok", "overviews", "PROJECT_KEY", "xray-rough-spots.answer.md"), "utf8")) };
  const spotsEntry = XRAY_PICTURES["xray-spots"];
  assert.equal(spotsEntry.knows("spot-3", spots), true);
  assert.equal(spotsEntry.knows("spot-4", spots), false);
  assert.equal(spotsEntry.knows(`file:${spots.spots[0].files[0]}`, spots), true);
  assert.equal(spotsEntry.knows("file:src/nowhere.mjs", spots), false);

  const diag = DIAGNOSE_PICTURES.diagnose;
  const unproven = readDiagnosis(fs.readFileSync(path.join(FIXTURES, "diagnose-unproven-ok", "spec", "DIAGNOSIS-20261206.md"), "utf8"));
  assert.equal(diag.knows("guess-1", unproven), true);
  assert.equal(diag.knows("guess-9", unproven), false);
  assert.equal(diag.knows("fix:1", unproven), true);
  assert.equal(diag.knows("step-2", unproven), true);
  assert.equal(diag.knows("fix:1", { ...unproven, fix: { text: "", size: null } }), false);
  assert.equal(diag.knows("guess-9", null), true);
});

test("unknownSources: one gap per unknown source in a node, paragraph or term; no knows() skips the walk", () => {
  const entry = PLAN_PICTURES.plan;
  const model = { mode: "draft", draft: readDraft(fs.readFileSync(path.join(FIXTURES, "plan-draft-ok", "spec", "PLAN-DRAFT-20261206.md"), "utf8")) };
  const data = {
    diagrams: [{ id: "d", nodes: [{ id: "a", src: "FR-1" }, { id: "b", src: "FR-9" }] }],
    explain: [{ src: "NFR-9", text: "x" }],
    glossary: [{ term: "Vote", means: "m", src: "risk-99" }],
  };
  assert.deepEqual(unknownSources(data, entry, model), [
    "Diagram d node b cites FR-9, which the plan does not have",
    "Explanation 1 cites NFR-9, which the plan does not have",
    "The glossary term Vote cites risk-99, which the plan does not have",
  ]);
  assert.deepEqual(unknownSources(data, { counts() {} }, model), []);
});

test("new-field sources: each picture refuses a source of the wrong kind with exit 4's problem, and accepts its own", () => {
  const cases = [
    ["plan", "generic-ok", "file:src/a.mjs", "FR-1", "how"],
    ["map", "map-ok", "FR-1", "q:00", "decided"],
    ["xray-explain", "xray-explain-ok", "spot-1", "file:src/export/csv.mjs", "how"],
    ["xray-spots", "xray-spots-ok", "step-1", "spot-1", "spots"],
    ["diagnose", "diagnose-proven-ok", "FR-1", "step-1", "cause"],
  ];
  for (const [picture, fixture, wrong, right, tab] of cases) {
    const data = fixtureData(fixture);
    const bad = withNode(data, wrong, tab);
    assert.deepEqual(checkData(bad, picture).filter((p) => p.path === "diagrams[0].nodes[0].src").length, 1, `${picture} refuses ${wrong}`);
    assert.deepEqual(checkData(withNode(data, right, tab), picture), [], `${picture} takes ${right}`);
    const para = { ...structuredClone(data), explain: [{ tab, src: wrong, text: "t" }], glossary: [{ term: "T", means: "m", src: wrong }] };
    assert.deepEqual(checkData(para, picture).map((p) => p.path).sort(), ["explain[0].src", "glossary[0].src"], `${picture} refuses ${wrong} in text`);
  }
});

test("X-ray pictures take diagrams, explain, glossary and freehand but still refuse gauges, progress, rail and sections", () => {
  const data = withNode(fixtureData("xray-explain-ok"), "file:src/export/csv.mjs", "how");
  assert.deepEqual(checkData(data, "xray-explain"), []);
  for (const field of ["gauges", "progress", "rail", "sections"]) {
    const bad = { ...structuredClone(data), [field]: field === "progress" ? { phase: 1, of: 2, name: "x" } : [] };
    assert.ok(checkData(bad, "xray-explain").some((p) => p.path === field), field);
  }
});

test("map picture takes freehand (one slot on the open tab) and its counts ignore the tags inside it", () => {
  const data = fixtureData("map-freehand-ok");
  assert.deepEqual(checkData(data, "map"), []);
  assert.equal(data.freehand.tab, "open");
});

test("plan ring shows the Confidence gauge, and a gauge that differs from the draft is one gap, not two", () => {
  const entry = PLAN_PICTURES.plan;
  const ok = fixtureData("plan-draft-ok");
  const model = { mode: "draft", draft: readDraft(fs.readFileSync(path.join(FIXTURES, "plan-draft-ok", "spec", "PLAN-DRAFT-20261206.md"), "utf8")) };
  assert.deepEqual(gapsOf(entry, ok, model), []);
  const gauge = ok.gauges.find((g) => g.label === "Confidence");
  assert.deepEqual(entry.ring(ok, model), { done: gauge.score, of: 100, label: "Confidence" });
  const off = structuredClone(ok);
  off.gauges.find((g) => g.label === "Confidence").score = gauge.score - 5;
  const gaps = gapsOf(entry, off, model);
  assert.equal(gaps.length, 1, JSON.stringify(gaps));
  assert.match(gaps[0], /Confidence gauge shows/);
  assert.equal(entry.ring(off, model).done, gauge.score - 5);
});
