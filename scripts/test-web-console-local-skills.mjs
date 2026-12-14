// Web console tests, local skills (src/web-console/local-skills.mjs): the
// frontmatter reader, the dashboard scan of .claude/skills/ and
// .agents/skills/, the folder check a local-skill launch goes through, and
// the hop a dashboard session prints for that launch (cmd-post-wait.mjs), and
// the page's card data for them (public/answers.js).
// Run with: node --test scripts/test-web-console-local-skills.mjs
//
// Every project is a throwaway folder under the OS temp folder, removed by
// the test that made it, so the repository this runs in is never scanned.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { CONSOLE_CLI, ENV, ROOT, cookieFor, readState, sessionUrl } from "./web-console-test-helpers.mjs";
import {
  FRONTMATTER_BYTES,
  LOCAL_SKILL_DIRS,
  MAX_LOCAL_SKILLS,
  readFrontmatter,
  resolveLocalSkill,
  scanLocalSkills,
} from "../src/web-console/local-skills.mjs";
import { LOCAL_GROUP, cardPresentation, localLaunchReply, localSkillCards } from "../src/web-console/public/answers.js";

// A temp project holding `files` (project-relative path to text), removed
// when the test ends.
function project(t, files = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "p2c-local-skills-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

const skill = (name, description = `About ${name}.`) => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;

// A link to a folder, or null when this OS refuses to make one (Windows
// without the right to make symlinks falls back to a junction).
function linkDir(target, at) {
  try {
    fs.symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");
    return at;
  } catch {
    return null;
  }
}

function linkFile(target, at) {
  try {
    fs.symlinkSync(target, at, "file");
    return at;
  } catch {
    return null;
  }
}

/* ---------------------------------------------------------- constants */

test("the folder list and caps", () => {
  assert.deepEqual([...LOCAL_SKILL_DIRS], [".claude/skills", ".agents/skills"]);
  assert.ok(Object.isFrozen(LOCAL_SKILL_DIRS));
  assert.equal(MAX_LOCAL_SKILLS, 50);
  assert.equal(FRONTMATTER_BYTES, 8192);
});

/* -------------------------------------------------------- frontmatter */

test("readFrontmatter: plain values, and unknown keys ignored", () => {
  assert.deepEqual(readFrontmatter("---\nname: sync-repo\ndescription: Run the sync.\nmodel: opus\nallowed-tools: Bash\n---\nbody"), {
    name: "sync-repo",
    description: "Run the sync.",
  });
  assert.deepEqual(readFrontmatter("---\nargument-hint: [file or folder]\n---\n"), { "argument-hint": "[file or folder]" });
});

test("readFrontmatter: double and single quoted values", () => {
  assert.deepEqual(readFrontmatter('---\nname: "my skill"\ndescription: "Say \\"hi\\" to it"\n---\n'), {
    name: "my skill",
    description: 'Say "hi" to it',
  });
  assert.deepEqual(readFrontmatter("---\nname: 'my skill'\ndescription: 'It''s here: yes'\n---\n"), {
    name: "my skill",
    description: "It's here: yes",
  });
  // Only one matching pair comes off; a lone quote stays.
  assert.equal(readFrontmatter("---\ndescription: \"half\n---\n").description, '"half');
  assert.equal(readFrontmatter("---\ndescription: 'mixed\"\n---\n").description, "'mixed\"");
});

test("readFrontmatter: > folds and | keeps lines, ending at the next key", () => {
  const folded = readFrontmatter("---\ndescription: >\n  One line\n  and the next.\nname: x\n---\n");
  assert.deepEqual(folded, { description: "One line and the next.", name: "x" });
  assert.equal(readFrontmatter("---\ndescription: >-\n  Folded\n    deeper\n---\n").description, "Folded deeper");
  const kept = readFrontmatter("---\ndescription: |\n  First\n    indented\n\n  Last\nname: y\n---\n");
  assert.deepEqual(kept, { description: "First\n  indented\n\nLast", name: "y" });
  assert.equal(readFrontmatter("---\ndescription: |-\n  Kept\n  lines\n---\n").description, "Kept\nlines");
  // A block with nothing in it reads as empty, and the next key still reads.
  assert.deepEqual(readFrontmatter("---\ndescription: >\nname: z\n---\n"), { description: "", name: "z" });
});

test("readFrontmatter: a block running to the closing line", () => {
  assert.equal(readFrontmatter("---\nname: n\ndescription: >\n  To the end\n  of the block\n---\nbody text\n").description, "To the end of the block");
});

test("readFrontmatter: CRLF and a BOM", () => {
  assert.deepEqual(readFrontmatter("\uFEFF---\r\nname: crlf\r\ndescription: >\r\n  Folded\r\n  text\r\n---\r\nbody\r\n"), {
    name: "crlf",
    description: "Folded text",
  });
});

test("readFrontmatter: no frontmatter, or an unclosed one, is {}", () => {
  assert.deepEqual(readFrontmatter("# Just a heading\n\nname: not frontmatter\n"), {});
  assert.deepEqual(readFrontmatter(""), {});
  assert.deepEqual(readFrontmatter(" ---\nname: x\n---\n"), {});
  assert.deepEqual(readFrontmatter("---\nname: never closed\ndescription: still open\n"), {});
  assert.deepEqual(readFrontmatter(null), {});
  assert.deepEqual(readFrontmatter(undefined), {});
});

test("readFrontmatter: nested lines are not top-level keys", () => {
  assert.deepEqual(readFrontmatter("---\nmetadata:\n  name: nested\n  description: nested too\nname: top\n---\n"), { name: "top" });
});

test("readFrontmatter: user-invocable is a boolean only for true or false", () => {
  assert.equal(readFrontmatter("---\nuser-invocable: true\n---\n")["user-invocable"], true);
  assert.equal(readFrontmatter("---\nuser-invocable: false\n---\n")["user-invocable"], false);
  assert.equal("user-invocable" in readFrontmatter("---\nuser-invocable: no\n---\n"), false);
  assert.equal("user-invocable" in readFrontmatter("---\nuser-invocable: False\n---\n"), false);
});

/* --------------------------------------------------------------- scan */

test("scanLocalSkills: both folders, .claude/skills first, each sorted by name", (t) => {
  const root = project(t, {
    ".claude/skills/zeta/SKILL.md": skill("zeta"),
    ".claude/skills/alpha/SKILL.md": `---\nname: alpha\ndescription: First.\nargument-hint: "[file]"\n---\n`,
    ".agents/skills/beta/SKILL.md": skill("beta", "From agents."),
  });
  assert.deepEqual(scanLocalSkills(root), [
    { dir: ".claude/skills/alpha", name: "alpha", description: "First.", hint: "[file]" },
    { dir: ".claude/skills/zeta", name: "zeta", description: "About zeta.", hint: "" },
    { dir: ".agents/skills/beta", name: "beta", description: "From agents.", hint: "" },
  ]);
});

test("scanLocalSkills: a name in both folders lists once, from .claude/skills", (t) => {
  const root = project(t, {
    ".claude/skills/review/SKILL.md": skill("review", "Claude's copy."),
    ".agents/skills/review/SKILL.md": skill("review", "Agents' copy."),
    ".agents/skills/other-folder/SKILL.md": skill("Review", "Same name, other case."),
  });
  assert.deepEqual(scanLocalSkills(root), [{ dir: ".claude/skills/review", name: "review", description: "Claude's copy.", hint: "" }]);
});

test("scanLocalSkills: a broken or empty SKILL.md lists by its folder name", (t) => {
  const root = project(t, {
    ".claude/skills/no-frontmatter/SKILL.md": "# Just a heading\n",
    ".claude/skills/unclosed/SKILL.md": "---\nname: other\n",
    ".claude/skills/blank-name/SKILL.md": "---\nname: \"\"\ndescription: Has no name.\n---\n",
    ".claude/skills/empty/SKILL.md": "",
  });
  assert.deepEqual(scanLocalSkills(root), [
    { dir: ".claude/skills/blank-name", name: "blank-name", description: "Has no name.", hint: "" },
    { dir: ".claude/skills/empty", name: "empty", description: "", hint: "" },
    { dir: ".claude/skills/no-frontmatter", name: "no-frontmatter", description: "", hint: "" },
    { dir: ".claude/skills/unclosed", name: "unclosed", description: "", hint: "" },
  ]);
});

test("scanLocalSkills: user-invocable false, dot folders, stray files and folders without SKILL.md are left out", (t) => {
  const root = project(t, {
    ".claude/skills/kept/SKILL.md": "---\nname: kept\nuser-invocable: true\n---\n",
    ".claude/skills/hidden-from-menu/SKILL.md": "---\nname: hidden-from-menu\nuser-invocable: false\n---\n",
    ".claude/skills/.draft/SKILL.md": skill("draft"),
    ".claude/skills/no-skill-file/README.md": "nothing here",
    ".claude/skills/README.md": "a file, not a folder",
    ".claude/skills/folder-named-file/SKILL.md/inner.txt": "SKILL.md is a folder here",
  });
  assert.deepEqual(scanLocalSkills(root).map((s) => s.name), ["kept"]);
});

test("scanLocalSkills: 60 skills are capped at 50", (t) => {
  const files = {};
  for (let i = 0; i < 40; i++) files[`.claude/skills/c${String(i).padStart(2, "0")}/SKILL.md`] = skill(`c${String(i).padStart(2, "0")}`);
  for (let i = 0; i < 20; i++) files[`.agents/skills/a${String(i).padStart(2, "0")}/SKILL.md`] = skill(`a${String(i).padStart(2, "0")}`);
  const list = scanLocalSkills(project(t, files));
  assert.equal(list.length, MAX_LOCAL_SKILLS);
  assert.equal(list.filter((s) => s.dir.startsWith(".claude/")).length, 40, "the first folder fills first");
  assert.deepEqual(list.slice(40).map((s) => s.name), ["a00", "a01", "a02", "a03", "a04", "a05", "a06", "a07", "a08", "a09"]);
});

test("scanLocalSkills: a missing folder is skipped, and an empty project gives []", (t) => {
  const one = project(t, { ".agents/skills/only/SKILL.md": skill("only") });
  assert.deepEqual(scanLocalSkills(one).map((s) => s.dir), [".agents/skills/only"]);
  assert.deepEqual(scanLocalSkills(project(t)), []);
  assert.deepEqual(scanLocalSkills(path.join(os.tmpdir(), "p2c-local-skills-not-there")), []);
});

test("scanLocalSkills: a 2 MB SKILL.md is read from its first 8 KB only", (t) => {
  const big = `---\nname: big\ndescription: Read from the head.\n---\n` + "x".repeat(2 * 1024 * 1024);
  const root = project(t, { ".claude/skills/big/SKILL.md": big });
  assert.deepEqual(scanLocalSkills(root), [{ dir: ".claude/skills/big", name: "big", description: "Read from the head.", hint: "" }]);
  // Frontmatter that only closes past the first 8 KB reads as none: the
  // scan never reads further.
  const late = `---\nname: late\ndescription: ${"y".repeat(FRONTMATTER_BYTES)}\n---\n`;
  const root2 = project(t, { ".claude/skills/late-folder/SKILL.md": late });
  assert.deepEqual(scanLocalSkills(root2), [{ dir: ".claude/skills/late-folder", name: "late-folder", description: "", hint: "" }]);
});

/* ----------------------------------------------------- links and escapes */

test("scanLocalSkills: a linked skill folder or SKILL.md is not listed", (t) => {
  const outside = project(t, { "elsewhere/SKILL.md": skill("elsewhere"), "file/SKILL.md": skill("file") });
  const root = project(t, { ".claude/skills/real/SKILL.md": skill("real"), ".claude/skills/linked-file/README.md": "" });
  const dirLink = linkDir(path.join(outside, "elsewhere"), path.join(root, ".claude", "skills", "linked"));
  const fileLink = linkFile(path.join(outside, "file", "SKILL.md"), path.join(root, ".claude", "skills", "linked-file", "SKILL.md"));
  if (!dirLink && !fileLink) return t.skip("this OS refused to make a link");
  assert.deepEqual(scanLocalSkills(root).map((s) => s.name), ["real"]);
});

test("resolveLocalSkill: the real path of a listed folder's SKILL.md", (t) => {
  const root = project(t, { ".claude/skills/sync-repo/SKILL.md": skill("sync-repo"), ".agents/skills/b/SKILL.md": skill("b") });
  const list = scanLocalSkills(root);
  assert.equal(resolveLocalSkill(root, ".claude/skills/sync-repo", list), fs.realpathSync.native(path.join(root, ".claude", "skills", "sync-repo", "SKILL.md")));
  assert.equal(resolveLocalSkill(root, ".agents/skills/b", list), fs.realpathSync.native(path.join(root, ".agents", "skills", "b", "SKILL.md")));
});

test("resolveLocalSkill: refuses a folder not in the list, .., and a folder outside the two", (t) => {
  const root = project(t, { ".claude/skills/a/SKILL.md": skill("a"), "other/skills/a/SKILL.md": skill("a") });
  const list = scanLocalSkills(root);
  assert.throws(() => resolveLocalSkill(root, ".claude/skills/missing", list), /is not a local skill this dashboard found/);
  assert.throws(() => resolveLocalSkill(root, ".claude/skills/a", []), /is not a local skill this dashboard found/);
  assert.throws(() => resolveLocalSkill(root, undefined, list), /is not a local skill this dashboard found/);
  // A list that names a bad folder (a tampered state) is still refused by shape.
  const bad = [{ dir: ".claude/skills/.." }, { dir: ".claude/skills/../../other/skills/a" }, { dir: "other/skills/a" }, { dir: ".claude/skills/a\\..\\x" }, { dir: "plain" }];
  for (const { dir } of bad) assert.throws(() => resolveLocalSkill(root, dir, bad), /is not a folder in \.claude\/skills or \.agents\/skills/, dir);
});

test("resolveLocalSkill: refuses a linked folder or a linked SKILL.md", (t) => {
  const outside = project(t, { "elsewhere/SKILL.md": skill("elsewhere"), "file/SKILL.md": skill("file") });
  const root = project(t, { ".claude/skills/linked-file/README.md": "" });
  const dirLink = linkDir(path.join(outside, "elsewhere"), path.join(root, ".claude", "skills", "linked"));
  const fileLink = linkFile(path.join(outside, "file", "SKILL.md"), path.join(root, ".claude", "skills", "linked-file", "SKILL.md"));
  if (!dirLink && !fileLink) return t.skip("this OS refused to make a link");
  // The scan would never list these; a tampered list names them anyway.
  const list = [{ dir: ".claude/skills/linked" }, { dir: ".claude/skills/linked-file" }];
  if (dirLink) assert.throws(() => resolveLocalSkill(root, ".claude/skills/linked", list), /is a link/);
  if (fileLink) assert.throws(() => resolveLocalSkill(root, ".claude/skills/linked-file", list), /is a link/);
});

test("a linked .claude or .claude/skills folder that leads outside is neither listed nor resolved", (t) => {
  const outside = project(t, { "skills/evil/SKILL.md": skill("evil"), "dotclaude/skills/worse/SKILL.md": skill("worse") });
  const viaSkills = project(t, { ".agents/skills/kept/SKILL.md": skill("kept") });
  fs.mkdirSync(path.join(viaSkills, ".claude"));
  const viaDot = project(t);
  const a = linkDir(path.join(outside, "skills"), path.join(viaSkills, ".claude", "skills"));
  const b = linkDir(path.join(outside, "dotclaude"), path.join(viaDot, ".claude"));
  if (!a || !b) return t.skip("this OS refused to make a link");
  assert.deepEqual(scanLocalSkills(viaSkills).map((s) => s.dir), [".agents/skills/kept"]);
  assert.deepEqual(scanLocalSkills(viaDot), []);
  // A tampered list names them anyway: the folder's real path is not where it says.
  assert.throws(() => resolveLocalSkill(viaSkills, ".claude/skills/evil", [{ dir: ".claude/skills/evil" }]), /resolves outside its folder/);
  assert.throws(() => resolveLocalSkill(viaDot, ".claude/skills/worse", [{ dir: ".claude/skills/worse" }]), /resolves outside its folder/);
});

test("resolveLocalSkill: a listed folder whose SKILL.md is gone", (t) => {
  const root = project(t, { ".claude/skills/gone/SKILL.md": skill("gone") });
  const list = scanLocalSkills(root);
  fs.rmSync(path.join(root, ".claude", "skills", "gone", "SKILL.md"));
  assert.throws(() => resolveLocalSkill(root, ".claude/skills/gone", list), /there is no SKILL.md in/);
});

/* ------------------------------------------------------------------ hop */

// A local-skill launch driven through a real dashboard session, the way the
// page sends it: open a dashboard on the temp project (its scan lists the
// skills), submit the `__launch`, collect it with `wait`, and read the hop.
// `before` runs between the open and the send (a folder swapped for a link).
function run(cli, cwd, args, env) {
  const res = spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8", cwd });
  if (![0, 10].includes(res.status)) throw new Error(`console ${args.join(" ")} failed (${res.status}): ${res.stderr}`);
  return JSON.parse(String(res.stdout).trim().split("\n").filter(Boolean).pop());
}

async function launch(root, action, { cli = CONSOLE_CLI, env = ENV, before } = {}) {
  const opened = run(cli, root, ["open", "--workflow", "dashboard", "--no-open"], env);
  try {
    if (before) before(readState(opened.session));
    const { base } = sessionUrl(opened.url);
    const token = opened.url.match(/\/s\/([^/]+)\//)[1];
    const res = await fetch(base + "/submit", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookieFor(base, token), connection: "close" },
      body: JSON.stringify({ actions: [{ i: "__launch", type: "launch", workflow: "local-skill", ...action }], reply: "Start a local skill." }),
    });
    assert.equal(res.status, 200, "the page's send is taken");
    await res.arrayBuffer();
    return run(cli, root, ["wait", "--session", opened.sid, "--seconds", "10"], env);
  } finally {
    spawnSync(process.execPath, [cli, "stop", "--session", opened.sid, "--force"], { env, cwd: root });
  }
}

test("hop: a launch for a scanned folder gets that SKILL.md and a local-skill resume", async (t) => {
  const root = project(t, { ".claude/skills/demo/SKILL.md": skill("demo") });
  const out = await launch(root, { skill: "demo", local: ".claude/skills/demo" });
  assert.equal(out.skillFile, fs.realpathSync.native(path.join(root, ".claude", "skills", "demo", "SKILL.md")));
  assert.match(out.resume, / open --resume \S+ --no-open --workflow local-skill$/);
  assert.equal(out.session[0].i, "__launch");
  assert.equal(out.session[0].local, ".claude/skills/demo");
});

test("hop: a local skill named like a Plan2Code skill is the project's own file", async (t) => {
  const root = project(t, { ".agents/skills/plan2code-changelog/SKILL.md": skill("plan2code-changelog") });
  const out = await launch(root, { skill: "plan2code-changelog", local: ".agents/skills/plan2code-changelog" });
  assert.equal(out.skillFile, fs.realpathSync.native(path.join(root, ".agents", "skills", "plan2code-changelog", "SKILL.md")));
});

// The installed console looks for a skill by name in the agent skills store
// (~/.agents/skills/); the built shared console under skills/_console/ is that
// console, so a home whose store holds plan2code-changelog proves the name
// never reaches it.
test("hop: the installed console hands over the project's file even when the store has a skill of that name", async (t) => {
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, "version.json"), "utf8")).version;
  const built = path.join(ROOT, "skills", "_console", version);
  if (!fs.existsSync(path.join(built, "console.mjs"))) return t.skip("skills/ is not built: run npm run build:skills");
  for (const f of ["cmd-post-wait.mjs", "local-skills.mjs"]) {
    const src = fs.readFileSync(path.join(ROOT, "src", "web-console", f), "utf8");
    if (!fs.existsSync(path.join(built, f)) || fs.readFileSync(path.join(built, f), "utf8") !== src) return t.skip("skills/ is older than src/: run npm run build:skills");
  }
  const home = project(t, { ".agents/skills/plan2code-changelog/SKILL.md": skill("plan2code-changelog", "The installed one.") });
  const root = project(t, { ".claude/skills/plan2code-changelog/SKILL.md": skill("plan2code-changelog", "The project's own.") });
  const env = { ...ENV, HOME: home, USERPROFILE: home };
  const out = await launch(root, { skill: "plan2code-changelog", local: ".claude/skills/plan2code-changelog" }, { cli: path.join(built, "console.mjs"), env });
  assert.equal(out.skillFile, fs.realpathSync.native(path.join(root, ".claude", "skills", "plan2code-changelog", "SKILL.md")));
  assert.match(fs.readFileSync(out.skillFile, "utf8"), /The project's own\./);
  // The name alone, with no folder, is never looked up in the store, though
  // the store holds a skill of that name.
  const bare = await launch(root, { skill: "plan2code-changelog" }, { cli: path.join(built, "console.mjs"), env });
  assert.equal("skillFile" in bare, false, "the store's plan2code-changelog is not handed over");
  assert.match(bare.resume, /--workflow local-skill$/);
});

test("hop: a folder not in the scan, a .. path, or a folder swapped for a link gets no skillFile", async (t) => {
  const outside = project(t, { "elsewhere/SKILL.md": skill("elsewhere") });
  const root = project(t, { ".claude/skills/demo/SKILL.md": skill("demo"), ".claude/skills/swap/SKILL.md": skill("swap"), "other/SKILL.md": skill("other") });
  for (const local of [".claude/skills/missing", ".claude/skills/../../other", "other", ".claude/skills/demo/", 42]) {
    const out = await launch(root, { skill: "demo", local });
    assert.equal("skillFile" in out, false, `no skillFile for ${local}`);
    assert.match(out.resume, /--workflow local-skill$/);
  }
  // Listed by the scan, then replaced by a link before the launch.
  let linked = null;
  const out = await launch(root, { skill: "swap", local: ".claude/skills/swap" }, {
    before: (state) => {
      assert.ok(state.scan.localSkills.some((s) => s.dir === ".claude/skills/swap"), "the scan listed the folder");
      const at = path.join(root, ".claude", "skills", "swap");
      fs.rmSync(at, { recursive: true, force: true });
      linked = linkDir(path.join(outside, "elsewhere"), at);
    },
  });
  if (!linked) return t.skip("this OS refused to make a link");
  assert.equal("skillFile" in out, false, "a linked folder is not handed over");
});

test("hop: the launch's input reaches the agent cut to 2,000 characters, and a non-string is dropped", async (t) => {
  const root = project(t, { ".claude/skills/demo/SKILL.md": skill("demo") });
  const long = await launch(root, { skill: "demo", local: ".claude/skills/demo", input: "x".repeat(3000) });
  assert.equal(long.session[0].input, "x".repeat(2000));
  const odd = await launch(root, { skill: "demo", local: ".claude/skills/demo", input: { text: "no" } });
  assert.equal("input" in odd.session[0], false);
  assert.ok(odd.skillFile, "the rest of the launch stands");
});

/* ------------------------------------------------ the page's card data */

test("cards: no scan, no list, or an empty list draws no local cards", () => {
  assert.deepEqual(localSkillCards(null), []);
  assert.deepEqual(localSkillCards({}), []);
  assert.deepEqual(localSkillCards({ localSkills: "demo" }), []);
  assert.deepEqual(localSkillCards({ localSkills: [] }), []);
});

test("cards: one per scanned skill, in the scan's order, launching local-skill on its folder", () => {
  const scan = {
    localSkills: [
      { dir: ".claude/skills/demo", name: "demo", description: "Does the demo.", hint: "[a file]" },
      { dir: ".agents/skills/other", name: "other", description: "", hint: "" },
    ],
  };
  const cards = localSkillCards(scan);
  assert.deepEqual(cards[0], {
    local: true,
    workflow: "local-skill",
    skill: "demo",
    dir: ".claude/skills/demo",
    title: "demo",
    blurb: "Does the demo.",
    fullBlurb: "Does the demo.",
    hint: "[a file]",
    icon: "local",
    group: LOCAL_GROUP.id,
  });
  assert.deepEqual(cards.map((c) => c.dir), [".claude/skills/demo", ".agents/skills/other"]);
  assert.equal(cards[1].blurb, "");
  assert.equal(LOCAL_GROUP.title, "Local skills");
});

test("cards: a description over 300 characters is cut at the last space before 300, with an ellipsis", () => {
  const long = ("word ".repeat(80)).trim(); // 399 characters
  const [card] = localSkillCards({ localSkills: [{ dir: ".claude/skills/a", name: "a", description: long, hint: "" }] });
  assert.ok(card.blurb.endsWith("…"));
  const kept = card.blurb.slice(0, -1);
  assert.ok(kept.length < 300, "under 300 before the ellipsis");
  assert.ok(long.startsWith(kept), "a prefix of the description");
  assert.ok(!kept.endsWith(" ") && long[kept.length] === " ", "cut at a space");
  assert.equal(card.fullBlurb, long, "the whole description is kept for the hover");
  const exact = "x".repeat(300);
  assert.equal(localSkillCards({ localSkills: [{ dir: "d", name: "n", description: exact }] })[0].blurb, exact, "300 fits whole");
});

test("reply: the start line, plus a With line only when the input holds more than spaces", () => {
  const entry = { title: "demo", dir: ".claude/skills/demo" };
  const line = "Start the local skill demo (.claude/skills/demo), right here in this session.";
  assert.equal(localLaunchReply(entry, ""), line);
  assert.equal(localLaunchReply(entry, "   \n "), line);
  assert.equal(localLaunchReply(entry), line);
  assert.equal(localLaunchReply(entry, "  the README  "), line + "\nWith: the README");
});

test("cards: a local skill named like a built-in is always on, never recommended, and no built-in rule fires", () => {
  // plan2code-init grays out once AGENTS.md exists; plan2code-2-document is
  // the recommended next step for a drafted plan. Neither rule may reach a local card.
  const scan = {
    hasAgents: true,
    localSkills: [
      { dir: ".claude/skills/plan2code-init", name: "plan2code-init", description: "", hint: "" },
      { dir: ".claude/skills/plan2code-2-document", name: "plan2code-2-document", description: "", hint: "" },
    ],
  };
  const sel = { dir: "specs/demo", state: "planned" };
  const menu = { recommend: "plan2code-2-document", details: { "plan2code-2-document": "Plan drafted" } };
  for (const card of localSkillCards(scan)) {
    assert.deepEqual(cardPresentation(card, scan, sel, menu), { on: true, recommended: false, detail: "" }, card.skill);
    assert.deepEqual(cardPresentation(card, scan, null), { on: true, recommended: false, detail: "" }, card.skill);
  }
});
