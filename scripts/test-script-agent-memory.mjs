// agent-memory.mjs: finding, moving, deleting and restoring the notes agents
// keep outside the project. Every run gets its own HOME, so no real note is
// ever read or written.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, SKILLS, copyFixture, fixtureCleanup, gitIn, gitInit, read, runScript, write } from "./skill-script-helpers.mjs";
import { parseDiff } from "../src/web-console/public/diff-parse.js";

const { blake3Hex, folderFor } = await import(pathToFileURL(path.join(SKILLS, "plan2code-init-update", "scripts", "agent-memory.mjs")).href);
const AGENTS = JSON.parse(fs.readFileSync(path.join(ROOT, "src", "launcher", "agents.json"), "utf8")).agents;
const agent = (id) => AGENTS.find((a) => a.id === id);
const WINDOWS = process.platform === "win32";
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const flat = (p) => p.replace(/[^A-Za-z0-9-]/g, "-");
const KEY = "AKIA" + "IOSFODNN7EXAMPLE";
const DAY = 24 * 60 * 60 * 1000;

after(fixtureCleanup);

/* ================================================================ blake3 */

test("blake3Hex matches the official test vectors", () => {
  // test_vectors.json in the BLAKE3 repository: unkeyed hash, first 32 bytes,
  // input the repeating bytes 0, 1, ..., 250.
  const vectors = {
    0: "af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262",
    1: "2d3adedff11b61f14c886e35afa036736dcd87a74d27b5c1510225d0f592e213",
    63: "e9bc37a594daad83be9470df7f7b3798297c3d834ce80ba85d6e207627b7db7b",
    64: "4eed7141ea4a5cd4b788606bd23f46e212af9cacebacdc7d1f4c6dc7f2511b98",
    65: "de1e5fa0be70df6d2be8fffd0e99ceaa8eb6e8c93a63f2d8d1c30ecb6b263dee",
    127: "d81293fda863f008c09e92fc382a81f5a0b4a1251cba1634016a0f86a6bd640d",
    128: "f17e570564b26578c33bb7f44643f539624b05df1a76c81f30acd548c44b45ef",
    1023: "10108970eeda3eb932baac1428c7a2163b0e924c9a9e25b35bba72b28f70bd11",
    1024: "42214739f095a406f3fc83deb889744ac00df831c10daa55189b5d121c855af7",
  };
  for (const [length, hash] of Object.entries(vectors)) {
    assert.equal(blake3Hex(Uint8Array.from({ length: +length }, (_, i) => i % 251)), hash, `${length} bytes`);
  }
  assert.throws(() => blake3Hex(new Uint8Array(1025)), RangeError);
});

/* ========================================================== naming rules */

test("claude-path: every character outside letters, digits and dashes becomes a dash", () => {
  const home = path.resolve("/h");
  const at = (repo) => path.relative(path.join(home, ".claude", "projects"), folderFor(agent("claude"), repo, { home, env: {} })).split(path.sep);
  assert.deepEqual(at("C:\\git\\plan2code"), ["C--git-plan2code", "memory"]);
  assert.deepEqual(at("/home/a/my.app"), ["-home-a-my-app", "memory"]);
  // The next three are folders as Claude Code named them on a real machine.
  assert.equal(at("G:\\My Drive\\Linked Configs\\espanso")[0], "G--My-Drive-Linked-Configs-espanso");
  assert.equal(at("C:\\_____\\Qwen-4-32B")[0], "C--------Qwen-4-32B");
  assert.equal(at("C:\\Users\\a\\.plan2code\\xsi")[0], "C--Users-a--plan2code-xsi");
});

test("gemini-projects: the folder name comes from projects.json, and only a plain one is used", () => {
  const { home, repo } = box("gemini");
  const other = path.join(path.dirname(repo), "other");
  const registry = (projects) => write(home, ".gemini/projects.json", JSON.stringify({ projects }));
  const at = () => folderFor(agent("gemini"), repo, { home, env: {} });
  assert.equal(at(), null, "no registry");
  registry({ [other]: "app" });
  assert.equal(at(), null, "no entry for this project");
  // Gemini CLI saves Windows paths in lowercase.
  registry({ [other]: "app", [WINDOWS ? repo.toLowerCase() : repo]: "app-1" });
  assert.equal(at(), path.join(home, ".gemini", "tmp", "app-1", "memory"));
  registry({ [repo]: "../../elsewhere" });
  assert.equal(at(), null, "a name that climbs out is not followed");
});

test("grok-origin: the repository's name and a hash of org/repo, whatever the remote form", () => {
  const home = path.resolve("/h");
  const at = (origin, env = {}, repo = ROOT) => folderFor(agent("cursor"), repo, { home, env, origin });
  const expected = path.join(home, ".grok", "memory-v2", "workspaces", `my-repo-${blake3Hex(Buffer.from("acme/My.Repo")).slice(0, 8)}`, "topics");
  for (const url of ["https://github.com/acme/My.Repo.git", "git@github.com:acme/My.Repo.git", "ssh://git@github.com:22/acme/My.Repo.git", "https://me@github.com/acme/My.Repo/"]) {
    assert.equal(at(url), expected, url);
  }
  const real = fs.realpathSync.native(ROOT);
  const byPath = `${flat(path.basename(real)).toLowerCase()}-${blake3Hex(Buffer.from(real)).slice(0, 8)}`;
  assert.equal(path.basename(path.dirname(at(null))), byPath, "no remote");
  assert.equal(path.basename(path.dirname(at("/srv/git/app.git"))), byPath, "a remote with no host");
  const moved = path.resolve("/grok");
  assert.equal(at("git@github.com:acme/My.Repo.git", { GROK_HOME: moved }), path.join(moved, "memory-v2", "workspaces", path.basename(path.dirname(expected)), "topics"));
  assert.equal(at("git@github.com:acme/My.Repo.git", { GROK_HOME: "" }), expected, "an empty GROK_HOME counts as unset");
});

/* =============================================================== fixtures */

const AGENTS_MD = `# AGENTS.md

## Code Style

Two spaces.

- Never use tabs

### Naming

Short names.

## Failure log

- Run the build first.

## Last

The end.
`;

/** A temp HOME beside a git project named \`app\`, with nothing in the HOME. */
function box(name) {
  const dir = copyFixture(name, "project", (d) => {
    fs.mkdirSync(path.join(d, "home"));
    fs.mkdirSync(path.join(d, "bin"));
    fs.mkdirSync(path.join(d, "out"));
    fs.mkdirSync(path.join(d, "app"));
    const g = gitInit(path.join(d, "app"));
    write(d, "app/AGENTS.md", AGENTS_MD);
    write(d, "app/.agents-docs/AGENTS-style.md", "# Style\n\n## Rules\n\n- One.\n");
    write(d, "app/.gitignore", "dist/\n");
    g("add", ".");
    g("commit", "-qm", "one");
    g("commit", "-qm", "two", "--allow-empty", "--author", "Second <second@example.com>");
  });
  const [home, repo, bin, outDir] = ["home", "app", "bin", "out"].map((n) => path.join(dir, n));
  // PATH holds only git's folder and bin/, so an agent on the test machine is never found.
  const gitDirs = process.env.PATH.split(path.delimiter).filter((p) => p && fs.existsSync(path.join(p, WINDOWS ? "git.exe" : "git")));
  const env = { HOME: home, USERPROFILE: home, GROK_HOME: "", PLAN2CODE_NO_SAVED_PATH: "1", npm_config_prefix: bin, LOCALAPPDATA: home, APPDATA: home, PATH: [bin, ...gitDirs].join(path.delimiter), Path: undefined };
  const claude = (p) => path.join(home, ".claude", "projects", flat(p), "memory");
  const run = (...args) => runScript("plan2code-init-update", "agent-memory.mjs", args, { cwd: repo, env });
  // Fills in each note's hash as find gives it now, unless the test names one.
  const hashed = (decisions, more) => {
    if (!decisions.notes?.some((n) => !("hash" in n))) return decisions;
    const hashes = Object.fromEntries(find(...more).agents.flatMap((a) => a.folders || []).flatMap((f) => (f.notes || []).map((n) => [n.id, n.hash])));
    return { ...decisions, notes: decisions.notes.map((n) => ({ hash: hashes[n.note], ...n })) };
  };
  const plan = (decisions, ...more) => {
    write(outDir, "decisions.json", JSON.stringify(hashed(decisions, more)));
    return run("plan", "--file", path.join(outDir, "decisions.json"), "--out", outDir, ...more);
  };
  const notes = claude(repo);
  const find = (...more) => {
    const r = run("find", ...more);
    assert.equal(r.code, 0, r.stderr);
    return r.json;
  };
  const folders = (id, ...more) => find(...more).agents.find((a) => a.id === id).folders;
  const ids = () => Object.fromEntries(folders("claude").flatMap((f) => (f.notes || []).map((n) => [n.file, n.id])));
  return { dir, home, repo, bin, out: outDir, claude, notes, run, plan, find, folders, ids, git: gitIn(repo) };
}

/** Claude Code notes for the project: two notes with an index line each. */
function withNotes(b) {
  write(b.notes, "MEMORY.md", "# Memory\n\n- [Build](build.md): how to build\n- [Tabs](tabs.md): no tabs\n- [Keep](keep.md): stays\n");
  write(b.notes, "build.md", "Run the build before the tests.\n");
  write(b.notes, "tabs.md", "Never use tabs.\n");
  write(b.notes, "keep.md", "Stays here.\n");
  return b;
}

/** Everything under a folder as { path: content }, to prove nothing changed. */
function contents(dir) {
  const all = {};
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    const p = path.join(e.parentPath || e.path, e.name);
    if (e.isFile() && !p.includes(`${path.sep}.git${path.sep}`)) all[path.relative(dir, p)] = fs.readFileSync(p, "utf8");
  }
  return all;
}

/** A link where the test machine allows one: a junction for a folder, a skip for a file. */
function linkFile(t, target, at) {
  try {
    fs.symlinkSync(target, at);
    return true;
  } catch (err) {
    if (err.code !== "EPERM") throw err;
    t.skip("this machine does not allow file links");
    return false;
  }
}

/* ================================================================== find */

test("find lists notes with ids and hashes, the index apart, for each local agent", () => {
  const b = withNotes(box("find"));
  b.git("remote", "add", "origin", "https://github.com/acme/app.git");
  write(b.home, ".gemini/projects.json", JSON.stringify({ projects: { [b.repo]: "app" } }));
  write(b.home, ".gemini/tmp/app/memory/gem.md", "A Gemini note.\n");
  const grok = folderFor(agent("cursor"), b.repo, { home: b.home, env: {}, origin: "https://github.com/acme/app.git" });
  write(grok, "testing.md", "# Testing\n");
  write(b.notes, "image.png", "x");
  write(b.notes, "sub/deep.md", "not read");

  const r = b.find();
  const [folder] = r.agents.find((a) => a.id === "claude").folders;
  assert.equal(folder.label, "current");
  assert.equal(folder.belongsTo, b.repo);
  assert.equal(folder.pathGone, false);
  assert.deepEqual(folder.notes.map((n) => n.file), ["build.md", "keep.md", "tabs.md"]);
  assert.equal(folder.index.file, "MEMORY.md");
  assert.equal(folder.notes[0].text, "Run the build before the tests.\n");
  assert.equal(folder.notes[0].hash, sha256("Run the build before the tests.\n"));
  assert.deepEqual(b.find().agents, r.agents, "the same ids every run");
  assert.deepEqual(r.agents.find((a) => a.id === "gemini").folders[0].notes.map((n) => n.file), ["gem.md"]);
  assert.deepEqual(r.agents.find((a) => a.id === "cursor").folders[0].notes.map((n) => n.file), ["testing.md"]);
  assert.equal(r.authors, 2);
  assert.deepEqual(b.run("find", "--root", path.join(b.repo, ".agents-docs")).json.agents, r.agents, "a subfolder means the same project");
});

test("find gives an agent its status, and a cloud agent its page only when it is installed", () => {
  const b = box("status");
  write(b.bin, WINDOWS ? "copilot.cmd" : "copilot", "");
  write(b.home, ".plan2code/agents.json", JSON.stringify({ schema: 1, agents: [
    { id: "mine", name: "My Agent", command: "mine" },
    { id: "cursor-cli", name: "Cursor again", command: "agent" },
  ] }));
  const agents = b.find().agents;
  const by = (id) => agents.find((a) => a.id === id);
  assert.equal(by("claude").status, "local");
  assert.equal(by("codex").status, "none");
  assert.deepEqual([by("copilot").status, by("copilot").reviewUrl], ["cloud", agent("copilot").memory.reviewUrl]);
  assert.deepEqual([by("devin").status, by("devin").reviewUrl, by("devin").unconfirmed], ["cloud", undefined, undefined]);
  assert.equal(by("mine").status, "unknown");
  assert.equal(by("cursor-cli"), undefined, "a known agent under another name is not a new one");

  // An entry with no memory field, in a copy of the scripts.
  const copy = path.join(b.dir, "scripts");
  fs.cpSync(path.join(SKILLS, "plan2code-init-update", "scripts"), copy, { recursive: true });
  const list = JSON.parse(read(copy, "agents.json"));
  delete list.agents.find((a) => a.id === "codex").memory;
  write(copy, "agents.json", JSON.stringify(list));
  const r = runScript("plan2code-init-update", path.relative(path.join(SKILLS, "plan2code-init-update", "scripts"), path.join(copy, "agent-memory.mjs")), ["find"], { cwd: b.repo, env: { HOME: b.home, USERPROFILE: b.home } });
  assert.equal(r.json.agents.find((a) => a.id === "codex").status, "unknown");
});

test("find cuts a secret in a note to four characters, a whole private key included", () => {
  const b = box("masked");
  const pem = ["-----BEGIN PRIVATE KEY-----", "MIIEvQIBADANBgkq", "-----END PRIVATE KEY-----"].join("\n");
  write(b.notes, "keys.md", `Deploy with ${KEY}\n`);
  write(b.notes, "pem.md", `The key:\n${pem}\nEnd\n`);
  write(b.notes, "who.md", "Ask jane@example.com\n");
  const r = b.run("find");
  assert.ok(!r.stdout.includes(KEY) && !r.stdout.includes("MIIEvQ"));
  const notes = r.json.agents.find((a) => a.id === "claude").folders[0].notes;
  assert.deepEqual(notes[0].secret, { kind: "aws-access-key", part: "AKIA…" });
  assert.equal(notes[0].text, "Deploy with AKIA…\n");
  assert.match(notes[1].text, /^The key:\n----…\n+End\n$/);
  assert.deepEqual(notes[2].flags, [{ kind: "email" }]);
});

test("find labels a gone worktree, a live one and a moved folder", () => {
  const b = box("leftover");
  const [live, gone] = [path.join(b.dir, "live"), path.join(b.dir, "gone")];
  b.git("worktree", "add", "-q", live);
  b.git("worktree", "add", "-q", gone);
  fs.rmSync(gone, { recursive: true, force: true });
  write(b.claude(live), "a.md", "a");
  write(b.claude(gone), "b.md", "b");
  // Where the project used to be, and another project of the same name that is still there.
  const old = path.join(b.dir, "old", "app");
  const twin = path.join(b.dir, "twin", "app");
  fs.mkdirSync(twin, { recursive: true });
  write(b.claude(old), "c.md", "c");
  write(b.claude(twin), "d.md", "d");
  write(b.claude(path.join(b.dir, "empty", "app")), "readme.txt", "no notes");

  const folders = b.folders("claude");
  const by = (label) => folders.filter((f) => f.label === label);
  assert.equal(folders.length, 3);
  assert.deepEqual([by("worktree")[0].belongsTo, by("worktree")[0].pathGone, by("worktree")[0].notes.length], [gone, true, 1]);
  assert.deepEqual([by("live-worktree")[0].noteCount, by("live-worktree")[0].pathGone, by("live-worktree")[0].notes], [1, false, undefined]);
  assert.equal(by("guess")[0].path, b.claude(old));
  assert.equal(by("guess")[0].pathGone, true);
  assert.equal(by("guess")[0].noteCount, 1);
  assert.equal(by("guess")[0].notes, undefined, "not read before the person says yes");
  const [said] = b.folders("claude", "--guess", b.claude(old)).filter((f) => f.label === "guess");
  assert.equal(said.notes.length, 1);
  const unsaid = b.plan({ notes: [{ note: said.notes[0].id, hash: said.notes[0].hash, choice: "delete" }] });
  assert.equal(unsaid.code, 4, "a folder nobody said yes to is not planned");
  const yes = b.plan({ notes: [{ note: said.notes[0].id, choice: "delete" }] }, "--guess", b.claude(old));
  assert.equal(yes.code, 0, yes.stderr);
  assert.equal(b.run("apply", "--plan", yes.json.planFile, "--confirm").code, 0);
  assert.deepEqual(b.folders("claude").filter((f) => f.label === "guess"), []);

  // Gemini CLI: by worktree and by name, from its registry.
  write(b.home, ".gemini/projects.json", JSON.stringify({ projects: { [gone]: "gone", [old]: "app-1", [twin]: "app-2" } }));
  for (const slug of ["gone", "app-1", "app-2"]) write(b.home, `.gemini/tmp/${slug}/memory/n.md`, slug);
  assert.deepEqual(b.folders("gemini").map((f) => [f.label, f.belongsTo]), [["worktree", gone], ["guess", old]]);
});

test("find reads a named folder for this run, and names one that is a link or no folder", () => {
  const b = withNotes(box("named"));
  const mine = path.join(b.dir, "my notes");
  write(mine, "one.md", "one");
  const [named] = b.folders("named", "--folder", mine);
  assert.deepEqual([named.label, named.path, named.notes.map((n) => n.file)], ["named", mine, ["one.md"]]);
  assert.ok(!b.find().agents.some((a) => a.id === "named"), "nothing is remembered");
  assert.match(b.folders("named", "--folder", path.join(b.dir, "nowhere"))[0].unreadable.reason, /no folder/);
  assert.equal(b.run("find", "--folder", path.join(b.repo, ".agents-docs")).code, 5, "a project folder is refused");

  // A folder that is a link, and one that cannot be read as a folder: named, and the run goes on.
  const linked = path.join(b.dir, "linked");
  fs.symlinkSync(mine, linked, "junction");
  write(b.dir, "plain", "x");
  const [l, p] = b.folders("named", "--folder", linked, "--folder", path.join(b.dir, "plain"));
  assert.match(l.unreadable.reason, /is a link/);
  assert.equal(l.notes.length, 0);
  assert.match(p.unreadable.reason, /not a folder/);
  assert.match(p.unreadable.command, /agent-memory\.mjs" find --root .* --folder /);
});

test("find skips a note that is a link", (t) => {
  const b = withNotes(box("findlink"));
  const real = write(b.dir, "one.md", "one");
  if (linkFile(t, real, path.join(b.notes, "link.md"))) assert.ok(!b.ids()["link.md"]);
});

test("find deletes backups over 30 days old by name and age, and nothing else", () => {
  const b = box("sweep");
  const store = path.join(b.home, ".plan2code", "memory-backups");
  // The helpers pin the clock to 2026-08-03.
  const old = new Date(new Date("2026-08-03T14:05").getTime() - 40 * DAY);
  const make = (name, aged) => {
    write(store, `${name}/x.md`, "x");
    if (aged) fs.utimesSync(path.join(store, name), old, old);
  };
  make("2026-06-01-app", true);
  make("2026-06-01-touched", false);
  make("2026-08-01-app", true);
  make("other", true);
  const outside = path.join(b.dir, "outside");
  write(outside, "x.md", "x");
  fs.symlinkSync(outside, path.join(store, "2026-06-02-link"), "junction");
  assert.deepEqual(b.find().swept, [path.join(store, "2026-06-01-app")]);
  assert.deepEqual(fs.readdirSync(store).sort(), ["2026-06-01-touched", "2026-06-02-link", "2026-08-01-app", "other"]);
  assert.ok(fs.existsSync(path.join(outside, "x.md")));
});

test("a file that cannot be read is named, and the rest of its folder still works", (t) => {
  const b = withNotes(box("denied"));
  const denied = path.join(b.notes, "keep.md");
  if (WINDOWS) execFileSync("icacls", [denied, "/deny", `${process.env.USERNAME}:(RD)`], { stdio: "ignore" });
  else fs.chmodSync(denied, 0);
  try {
    fs.readFileSync(denied);
    return t.skip("this user can read every file");
  } catch {}
  const [folder] = b.folders("claude");
  assert.deepEqual(folder.notes.map((n) => n.file), ["build.md", "tabs.md"]);
  assert.deepEqual([folder.unreadable, folder.skipped.map((s) => s.file)], [undefined, ["keep.md"]]);
  const plan = b.plan({ notes: [{ note: folder.notes[1].id, choice: "delete" }] }).json;
  assert.equal(b.run("apply", "--plan", plan.planFile, "--confirm").code, 0);
  assert.ok(!fs.existsSync(path.join(b.notes, "tabs.md")) && fs.existsSync(denied));

  // The unreadable note stays, so a line it shares with a deleted one stays too.
  write(b.notes, "MEMORY.md", "- [Build](build.md), see [Keep](keep.md)\n");
  const [o] = b.plan({ notes: [{ note: folder.notes[0].id, choice: "delete" }] }).json.outside;
  assert.deepEqual(o.indexLines, []);
  assert.match(o.indexKept[0].reason, /note that stays/);

  // A live worktree is named even when none of its notes can be read.
  const live = path.join(b.dir, "live");
  b.git("worktree", "add", "-q", live);
  fs.mkdirSync(b.claude(live), { recursive: true });
  fs.renameSync(denied, path.join(b.claude(live), "keep.md"));
  const named = b.folders("claude").find((f) => f.label === "live-worktree");
  assert.deepEqual([named?.noteCount, named?.skipped.map((s) => s.file)], [0, ["keep.md"]]);
});

test("a project on a drive that is not plugged in is not gone", (t) => {
  const letter = WINDOWS && [..."QRSTUVWXYZ"].find((l) => !fs.existsSync(`${l}:\\`));
  if (WINDOWS && !letter) return t.skip("needs a free drive letter");
  const b = box("unplugged");
  // Off Windows the root is always there; the drive's mount point is what goes.
  const drive = WINDOWS ? `${letter}:\\` : "/mnt/plan2code-no-such-drive";
  const away = path.join(drive, "work", "app");
  write(b.claude(away), "a.md", "a");
  write(b.home, ".gemini/projects.json", JSON.stringify({ projects: { [away]: "app-1" } }));
  write(b.home, ".gemini/tmp/app-1/memory/n.md", "n");
  assert.deepEqual([b.folders("claude"), b.folders("gemini")], [[], []]);

  // A worktree there is only counted, as a live one is.
  const moved = path.join(b.dir, "wt");
  b.git("worktree", "add", "-q", moved);
  write(b.repo, ".git/worktrees/wt/gitdir", `${path.join(drive, "work", "wt", ".git").replace(/\\/g, "/")}\n`);
  write(b.claude(path.join(drive, "work", "wt")), "b.md", "b");
  assert.deepEqual(b.folders("claude").map((f) => [f.label, f.pathGone, f.noteCount]), [["live-worktree", false, 1]]);
});

test("a link that leads into the project does not make its files notes", () => {
  const b = box("through");
  const link = path.join(b.dir, "lnk");
  fs.symlinkSync(b.repo, link, "junction");
  assert.equal(b.run("find", "--folder", path.join(link, ".agents-docs")).code, 5);
});

test("a secret that opens with a shorter one is cut whole", () => {
  const b = box("nested");
  write(b.notes, "a.md", "New password=Summer2025xTail99\nOld password=Summer2025x\nNew password=Summer2025xTail99\n");
  assert.ok(!/Summer|Tail/.test(b.run("find").stdout));
});

/* ================================================================== plan */

const insert = (text, heading = "## Failure log", file = "AGENTS.md") => ({ file, heading, text });

test("plan refuses a secret headed for a checked-in file, showing only its cut", () => {
  const b = withNotes(box("secret"));
  const before = contents(b.repo);
  const id = b.ids()["build.md"];
  const r = b.plan({ notes: [{ note: id, choice: "repo", insert: insert(`- Use ${KEY}`) }] });
  assert.equal(r.code, 5);
  assert.deepEqual(r.json.refused, [{ note: id, kind: "aws-access-key", part: "AKIA…" }]);
  assert.ok(!(r.stdout + r.stderr).includes(KEY));
  assert.deepEqual(fs.readdirSync(b.out), ["decisions.json"], "no plan is written");
  assert.deepEqual(contents(b.repo), before);
  // A replacement is checked too, and so is a personal file that git tracks.
  const hard = b.plan({ hardLines: [{ line: "h1", choice: "soften", replace: { file: "AGENTS.md", before: "- Never use tabs", after: `- ${KEY}` } }] });
  assert.deepEqual([hard.code, hard.json.refused[0].line], [5, "h1"]);
  write(b.repo, "notes/tracked.md", "# Mine\n\n## Rules\n");
  b.git("add", "notes/tracked.md");
  const personal = { path: "notes/tracked.md", gitignore: true };
  assert.equal(b.plan({ notes: [{ note: id, choice: "personal", insert: insert(`- ${KEY}`, "## Rules", personal.path) }], personal }).code, 5);
});

test("plan lets a gitignored personal file hold what a checked-in one may not, cut in the diff", () => {
  const b = withNotes(box("personal"));
  const personal = { path: ".agents-docs/AGENTS-personal.md", create: true, gitignore: true };
  const r = b.plan({ notes: [{ note: b.ids()["build.md"], choice: "personal", insert: insert(`- Key ${KEY}`, "## Mine", personal.path) }], personal });
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!read(b.out, "memory.diff").includes(KEY));
  assert.match(read(b.out, "memory.diff"), /^\+- Key AKIA…$/m);
  assert.equal(b.run("apply", "--plan", r.json.planFile, "--confirm").code, 0);
  const made = read(b.repo, personal.path);
  assert.match(made, /^# Personal notes\n> Part of \[AGENTS\.md\]\(\.\.\/AGENTS\.md\)/);
  assert.ok(made.endsWith(`\n## Mine\n\n- Key ${KEY}\n`), made);
  assert.equal(read(b.repo, ".gitignore"), "dist/\n.agents-docs/AGENTS-personal.md\n");
  assert.ok(!b.git("status", "--porcelain").includes("AGENTS-personal"));
});

test("a personal file git would still see is held to the secret check, its heading too", () => {
  const file = ".agents-docs/AGENTS-personal.md";
  const personal = { path: file, create: true, gitignore: true };
  for (const [at, text] of [[".gitignore", `${file}\n!.agents-docs/*.md\n`], [".agents-docs/.gitignore", "!*.md\n"]]) {
    const b = withNotes(box("negated"));
    write(b.repo, at, text);
    assert.equal(b.plan({ notes: [{ note: b.ids()["build.md"], choice: "personal", insert: insert(`- ${KEY}`, "## Mine", file) }], personal }).code, 5, at);
  }
  const b = withNotes(box("heading"));
  const r = b.plan({ notes: [{ note: b.ids()["build.md"], choice: "personal", insert: insert("- x", `## ${KEY}`, file) }], personal: { path: file, create: true } });
  assert.equal(r.code, 5);
  assert.ok(!(r.stdout + r.stderr).includes(KEY));
});

test("the plan file never copies a secret that was already in a file or the index", () => {
  const b = withNotes(box("nocopy"));
  const file = ".agents-docs/AGENTS-personal.md";
  write(b.repo, ".gitignore", `${file}\n`);
  write(b.repo, file, `# Mine\n\n- ${KEY}\n`);
  write(b.notes, "MEMORY.md", `- [Build](build.md) ${KEY}\n`);
  const r = b.plan({ notes: [{ note: b.ids()["build.md"], choice: "personal", insert: insert("- x", "# Mine", file) }], personal: { path: file } });
  assert.equal(r.code, 0, r.stderr);
  for (const f of ["memory-plan.json", "memory.diff"]) assert.ok(!read(b.out, f).includes(KEY), f);
  assert.ok(!r.stdout.includes(KEY));
  assert.equal(b.run("apply", "--plan", r.json.planFile, "--confirm").code, 0);
  assert.equal(read(b.repo, file), `# Mine\n\n- ${KEY}\n- x\n`);
  assert.equal(read(b.notes, "MEMORY.md"), "");
});

test("plan refuses a note rewritten since find showed it", () => {
  const b = withNotes(box("stale"));
  const note = b.folders("claude")[0].notes.find((n) => n.file === "tabs.md");
  const decide = () => b.plan({ notes: [{ note: note.id, hash: note.hash, choice: "delete" }] });
  assert.equal(decide().code, 0);
  write(b.notes, "tabs.md", "Something new.\n");
  const r = decide();
  assert.equal(r.code, 4);
  assert.match(r.json.problems[0], /changed since find/);
  const bare = b.plan({ notes: [{ note: note.id, hash: undefined, choice: "delete" }] });
  assert.equal(bare.code, 4);
  assert.match(bare.json.problems[0], /needs the hash/);
});

test("a named folder's note is planned, deleted and restored, and a link put in its place is left", () => {
  const b = withNotes(box("namedapply"));
  const mine = path.join(b.dir, "my notes");
  const note = write(mine, "one.md", "one\n");
  const [{ notes: [one] }] = b.folders("named", "--folder", mine);
  const planned = b.plan({ notes: [{ note: one.id, choice: "delete" }] }, "--folder", mine);
  assert.equal(planned.code, 0, planned.stderr);

  const r = b.run("apply", "--plan", planned.json.planFile, "--confirm");
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!fs.existsSync(note));
  assert.equal(b.run("restore", "--backup", r.json.backup).code, 0);
  assert.equal(read(mine, "one.md"), "one\n");

  const real = path.join(b.dir, "moved");
  fs.renameSync(mine, real);
  fs.symlinkSync(real, mine, "junction");
  const refused = b.run("apply", "--plan", planned.json.planFile, "--confirm");
  assert.equal(refused.code, 5);
  assert.ok(fs.existsSync(path.join(real, "one.md")));
});

test("plan flags an email and a phone number without blocking", () => {
  const b = withNotes(box("flags"));
  const id = b.ids()["build.md"];
  const r = b.plan({ notes: [{ note: id, choice: "repo", insert: insert("- Ask jane@example.com or 555-123-4567, Jane Doe") }] });
  assert.equal(r.code, 0);
  assert.deepEqual(r.json.flagged, [{ note: id, kind: "email" }, { note: id, kind: "phone" }]);
});

test("plan shows an insert and a replacement in a diff the page can draw, and writes nothing else", () => {
  const b = withNotes(box("diff"));
  const before = [contents(b.repo), contents(b.home)];
  const ids = b.ids();
  const r = b.plan({
    notes: [
      { note: ids["build.md"], choice: "repo", insert: insert("- Build before testing, since tests read dist.") },
      { note: ids["tabs.md"], choice: "repo", insert: insert("Tabs break the parser.", "## Code Style") },
      { note: ids["keep.md"], choice: "leave" },
    ],
    hardLines: [{ line: "h1", choice: "soften", replace: { file: "AGENTS.md", before: "- Never use tabs", after: "- Prefer spaces" } }, { line: "h2", choice: "leave" }],
  });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual([contents(b.repo), contents(b.home)], before);
  const parsed = parseDiff(read(b.out, "memory.diff"));
  assert.deepEqual(parsed.files.map((f) => [f.path, f.added, f.removed]), [["AGENTS.md", 4, 1]]);
  const [o] = r.json.outside;
  assert.deepEqual([o.folder, o.belongsTo, o.pathGone, o.files], [b.notes, b.repo, false, ["build.md", "tabs.md"]]);
  assert.deepEqual(o.indexLines, ["- [Build](build.md): how to build", "- [Tabs](tabs.md): no tabs"]);
  assert.equal(r.json.backup, path.join(b.home, ".plan2code", "memory-backups", "2026-08-03-app"));

  // git reads the same diff, and applying it gives exactly what apply writes.
  b.git("apply", path.join(b.out, "memory.diff"));
  const byGit = read(b.repo, "AGENTS.md");
  b.git("checkout", "-q", "--", ".");
  assert.equal(b.run("apply", "--plan", r.json.planFile, "--confirm").code, 0);
  assert.equal(read(b.repo, "AGENTS.md"), byGit);
  assert.equal(byGit, AGENTS_MD.replace("- Never use tabs", "- Prefer spaces").replace("Short names.\n", "Short names.\n\nTabs break the parser.\n").replace("build first.\n", "build first.\n- Build before testing, since tests read dist.\n"));
});

test("plan keeps Windows line endings and a missing last line ending", () => {
  const b = withNotes(box("eol"));
  write(b.repo, "AGENTS.md", "# A\r\n\r\n## Failure log\r\n\r\n- One.\r\n## Next\r\nlast");
  const ids = b.ids();
  const r = b.plan({ notes: [{ note: ids["build.md"], choice: "repo", insert: insert("- Two.") }, { note: ids["tabs.md"], choice: "repo", insert: insert("- Three.", "## Next") }] });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(b.run("apply", "--plan", r.json.planFile, "--confirm").code, 0);
  assert.equal(read(b.repo, "AGENTS.md"), "# A\r\n\r\n## Failure log\r\n\r\n- One.\r\n- Two.\r\n\r\n## Next\r\nlast\r\n\r\n- Three.\r\n");
});

test("a replacement of several lines keeps them apart at the end of a file with no last line ending", () => {
  const b = withNotes(box("lastline"));
  write(b.repo, "AGENTS.md", "# A\n\n- Never do x");
  const r = b.plan({ hardLines: [{ line: "h1", choice: "soften", replace: { file: "AGENTS.md", before: "- Never do x", after: "- Prefer y\n- Because z" } }] });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(b.run("apply", "--plan", r.json.planFile, "--confirm").code, 0);
  assert.equal(read(b.repo, "AGENTS.md"), "# A\n\n- Prefer y\n- Because z");
});

test("plan names every bad entry and stops", () => {
  const b = withNotes(box("invalid"));
  const id = b.ids()["build.md"];
  const problems = (d) => {
    const r = b.plan(d);
    assert.equal(r.code, 4, r.stdout);
    return r.json.problems.join("\n");
  };
  const repo = (i) => ({ notes: [{ note: id, choice: "repo", insert: i }] });
  assert.match(problems(repo(insert("- x", "## Nowhere"))), /"## Nowhere" is in AGENTS\.md 0 times/);
  assert.match(problems(repo(insert("- x", "## A", ".agents-docs/none.md"))), /does not exist/);
  assert.match(problems(repo(insert("- x", "## A", "../out.md"))), /is not AGENTS\.md or a file/);
  assert.match(problems(repo(insert("- x", "## A", "src/x.md"))), /is not AGENTS\.md or a file/);
  assert.match(problems({ notes: [{ note: "feedfacecafe", choice: "delete" }, { note: id, choice: "burn" }, { note: id, choice: "repo" }] }), /find lists no note[^]*choice must be[^]*needs either insert or replace/);
  assert.match(problems({ hardLines: [{ line: "h", choice: "keep", replace: { file: "AGENTS.md", before: "- Not there", after: "x" } }] }), /0 times, not once/);
  assert.match(problems({ notes: [{ note: id, choice: "personal", insert: insert("- x", "## A", ".agents-docs/AGENTS-personal.md") }] }), /personal\.path/);
  write(b.repo, "AGENTS.md", AGENTS_MD.replace("## Last", "## Failure log"));
  assert.match(problems(repo(insert("- x"))), /2 times, not once/);
});

test("plan refuses a personal.path outside the rules, and makes one in a folder of its own", () => {
  const b = withNotes(box("personalpath"));
  const id = b.ids()["build.md"];
  const decide = (file) => b.plan({ notes: [{ note: id, choice: "personal", insert: insert("- Mine.", "## Mine", file) }], personal: { path: file, create: true, gitignore: true } });
  for (const bad of ["../x.md", "/abs.md", ".git/x.md", ".GIT/x.md", "sub/.Git/x.md", "notes.txt"]) {
    const r = decide(bad);
    assert.equal(r.code, 4, bad);
    assert.match(r.json.problems.join(), /personal\.path must name/, bad);
  }
  assert.match(decide(".agents-docs/AGENTS-mine.md").json.problems.join(), /must be AGENTS-personal\.md/);

  const plan = decide("notes/mine.md");
  assert.equal(plan.code, 0, plan.stderr);
  assert.equal(b.run("apply", "--plan", plan.json.planFile, "--confirm").code, 0);
  assert.match(read(b.repo, "notes/mine.md"), /- Mine\./);
  assert.match(read(b.repo, ".gitignore"), /^notes\/mine\.md$/m);
});

test("plan refuses an --out inside the project and a live worktree's note", () => {
  const b = withNotes(box("out"));
  write(b.out, "d.json", "{}");
  const r = b.run("plan", "--file", path.join(b.out, "d.json"), "--out", path.join(b.repo, "tmp"));
  assert.equal(r.code, 5);
  assert.ok(!fs.existsSync(path.join(b.repo, "tmp")));
  assert.equal(b.run("plan", "--file", path.join(b.out, "d.json"), "--out", path.join(b.notes, "tmp")).code, 5);
  const live = path.join(b.dir, "live");
  b.git("worktree", "add", "-q", live);
  write(b.claude(live), "a.md", "a");
  const id = sha256(`${b.claude(live)}\0a.md`).slice(0, 12);
  assert.equal(b.plan({ notes: [{ note: id, choice: "delete" }] }).code, 4);
});

/* ================================================================= apply */

/** A plan that moves build.md and deletes tabs.md. */
function planned(b) {
  const ids = b.ids();
  const r = b.plan({ notes: [{ note: ids["build.md"], choice: "repo", insert: insert("- Build first.") }, { note: ids["tabs.md"], choice: "delete" }] });
  assert.equal(r.code, 0, r.stderr);
  return r.json;
}

test("apply without --confirm changes nothing; with it, edits, backs up and deletes, and restore undoes it", () => {
  const b = withNotes(box("apply"));
  const home = contents(b.home);
  const repo = contents(b.repo);
  const plan = planned(b);
  const dry = b.run("apply", "--plan", plan.planFile);
  assert.deepEqual([dry.code, dry.json.dryRun, dry.json.outside], [0, true, plan.outside]);
  assert.deepEqual([contents(b.home), contents(b.repo)], [home, repo]);

  const r = b.run("apply", "--plan", plan.planFile, "--confirm");
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json.landed.map((l) => l.did), ["edited", "deleted", "deleted", "removed 2 line(s)"]);
  assert.deepEqual(r.json.left, []);
  assert.match(read(b.repo, "AGENTS.md"), /- Run the build first\.\n- Build first\.\n/);
  assert.deepEqual(fs.readdirSync(b.notes).sort(), ["MEMORY.md", "keep.md"]);
  assert.equal(read(b.notes, "MEMORY.md"), "# Memory\n\n- [Keep](keep.md): stays\n");

  const manifest = JSON.parse(read(r.json.backup, "manifest.json"));
  assert.deepEqual(manifest.files.map((f) => path.basename(f.original)), ["build.md", "tabs.md", "MEMORY.md"]);
  for (const f of manifest.files) assert.equal(sha256(fs.readFileSync(path.join(r.json.backup, f.copy))), f.sha256);
  assert.deepEqual(manifest.files[2].removed.map((l) => l.line), [3, 4]);

  assert.ok(r.json.restore.endsWith(`restore --backup "${r.json.backup}"`));
  const back = b.run("restore", "--backup", r.json.backup);
  assert.equal(back.code, 0, back.stderr);
  assert.equal(back.json.restored.length, 3);
  for (const [file, text] of Object.entries(home)) assert.equal(read(b.home, file), text, file);
  assert.deepEqual(b.run("restore", "--backup", r.json.backup).json.restored, [], "a second restore has nothing to do");
});

test("a backup is private, and restore gives a note its own permissions back", (t) => {
  if (WINDOWS) return t.skip("Windows has no such permissions");
  const b = withNotes(box("private"));
  const mode = (p) => fs.statSync(p).mode & 0o777;
  fs.chmodSync(path.join(b.notes, "tabs.md"), 0o600);
  const { backup } = b.run("apply", "--plan", planned(b).planFile, "--confirm").json;
  assert.equal(mode(backup), 0o700);
  const manifest = JSON.parse(read(backup, "manifest.json"));
  for (const f of ["manifest.json", ...manifest.files.map((x) => x.copy)]) assert.equal(mode(path.join(backup, f)), 0o600, f);
  assert.equal(b.run("restore", "--backup", backup).code, 0);
  assert.equal(mode(path.join(b.notes, "tabs.md")), 0o600);
});

test("apply never edits a generated index", () => {
  const b = box("generated");
  b.git("remote", "add", "origin", "https://github.com/acme/app.git");
  const grok = folderFor(agent("cursor"), b.repo, { home: b.home, env: {}, origin: "https://github.com/acme/app.git" });
  write(grok, "a.md", "a");
  write(grok, "MEMORY.md", "- [A](a.md)\n");
  const note = b.folders("cursor")[0].notes[0].id;
  const plan = b.plan({ notes: [{ note, choice: "delete" }] }).json;
  assert.deepEqual(plan.outside[0].indexLines, []);
  assert.equal(b.run("apply", "--plan", plan.planFile, "--confirm").code, 0);
  assert.deepEqual(contents(grok), { "MEMORY.md": "- [A](a.md)\n" });
});

test("an index line that is unclear stays, and the plan says why", () => {
  const b = withNotes(box("index"));
  write(b.notes, "MEMORY.md", "- [Build](build.md)\n- See build.md again\n- tabs.md and keep.md\n");
  const [o] = planned(b).outside;
  assert.deepEqual(o.indexLines, []);
  assert.deepEqual(o.indexKept.map((k) => k.file), ["build.md", "tabs.md"]);
  assert.match(o.indexKept[0].reason, /2 lines/);
  assert.match(o.indexKept[1].reason, /note that stays/);
  // The same file name in another folder is another file.
  write(b.notes, "MEMORY.md", "- Freeze on Fridays, see docs/build.md\n- [Tabs](./tabs.md)\n");
  assert.deepEqual(planned(b).outside[0].indexLines, ["- [Tabs](./tabs.md)"]);
});

test("apply refuses the whole run when any file changed since the plan", () => {
  for (const change of [(b) => write(b.repo, "AGENTS.md", AGENTS_MD + "more\n"), (b) => write(b.notes, "tabs.md", "changed"), (b) => fs.appendFileSync(path.join(b.notes, "MEMORY.md"), "- new\n"), (b) => fs.rmSync(path.join(b.notes, "build.md"))]) {
    const b = withNotes(box("changed"));
    const plan = planned(b);
    change(b);
    const before = [contents(b.repo), contents(b.home)];
    const r = b.run("apply", "--plan", plan.planFile, "--confirm");
    assert.deepEqual([r.code, r.json.error, r.json.changed.length], [5, "changed-since-plan", 1]);
    assert.deepEqual([contents(b.repo), contents(b.home)], before);
  }
});

test("apply refuses a plan file changed by hand", () => {
  const b = withNotes(box("tampered"));
  const plan = planned(b);
  const data = JSON.parse(read(b.out, "memory-plan.json"));
  data.outside[0].folder = b.dir;
  write(b.out, "memory-plan.json", JSON.stringify(data));
  assert.equal(b.run("apply", "--plan", plan.planFile, "--confirm").code, 4);
});

test("apply leaves a folder that became a link or a live worktree, keeps what landed, and picks it up later", () => {
  const b = box("linked");
  const gone = path.join(b.dir, "gone");
  b.git("worktree", "add", "-q", gone);
  fs.rmSync(gone, { recursive: true, force: true });
  write(b.notes, "a.md", "a");
  write(b.claude(gone), "b.md", "b");
  const id = b.ids();
  const plan = b.plan({ notes: [{ note: id["a.md"], choice: "repo", insert: insert("- A.") }, { note: id["b.md"], choice: "delete" }] }).json;
  // The same bytes behind a link: the hash agrees, so only the path check can stop it.
  const real = path.join(b.dir, "real");
  fs.renameSync(b.notes, real);
  fs.symlinkSync(real, b.notes, "junction");
  fs.mkdirSync(gone);

  const r = b.run("apply", "--plan", plan.planFile, "--confirm");
  assert.equal(r.code, 5);
  assert.deepEqual(r.json.landed, [{ path: "AGENTS.md", did: "edited" }]);
  assert.deepEqual(r.json.left.map((l) => path.basename(l.path)), ["a.md", "b.md"]);
  assert.ok(r.json.left.every((l) => l.reason && l.command.endsWith("--confirm")));
  assert.ok(fs.existsSync(path.join(real, "a.md")) && fs.existsSync(path.join(b.claude(gone), "b.md")));

  fs.unlinkSync(b.notes);
  fs.renameSync(real, b.notes);
  fs.rmdirSync(gone);
  const again = b.run("apply", "--plan", plan.planFile, "--confirm");
  assert.equal(again.code, 0, again.stderr);
  assert.deepEqual(again.json.landed.map((l) => l.did), ["deleted", "deleted"]);
  assert.equal(read(b.repo, "AGENTS.md").match(/- A\./g).length, 1, "the project edit is not made twice");
});

test("apply refuses a note that became a link", (t) => {
  const b = withNotes(box("notelink"));
  const plan = planned(b);
  const real = path.join(b.dir, "tabs.md");
  fs.renameSync(path.join(b.notes, "tabs.md"), real);
  if (!linkFile(t, real, path.join(b.notes, "tabs.md"))) return;
  const r = b.run("apply", "--plan", plan.planFile, "--confirm");
  assert.equal(r.code, 5);
  assert.deepEqual(r.json.left.map((l) => l.reason), ["it is a link"]);
  assert.ok(fs.existsSync(real));
  assert.match(read(b.notes, "MEMORY.md"), /tabs\.md/, "a note that stays keeps its line");
});

test("a backup that cannot be written means nothing is deleted", () => {
  const b = withNotes(box("nobackup"));
  const plan = planned(b);
  const before = contents(b.notes);
  write(b.home, ".plan2code/memory-backups", "in the way");
  const r = b.run("apply", "--plan", plan.planFile, "--confirm");
  assert.equal(r.code, 5);
  assert.deepEqual(r.json.landed.map((l) => l.did), ["edited"]);
  assert.ok(r.json.left.length >= 2);
  assert.deepEqual(contents(b.notes), before);
});

test("an index that cannot be written is left, then finished by the same command", (t) => {
  if (process.getuid?.() === 0) return t.skip("root writes read-only files");
  const b = withNotes(box("readonly"));
  const original = read(b.notes, "MEMORY.md");
  const plan = planned(b);
  fs.chmodSync(path.join(b.notes, "MEMORY.md"), 0o444);
  const r = b.run("apply", "--plan", plan.planFile, "--confirm");
  assert.equal(r.code, 5);
  assert.deepEqual(r.json.left.map((l) => path.basename(l.path)), ["MEMORY.md"]);
  assert.doesNotMatch(r.json.left[0].reason, /^(\w+): \1/, "the code is said once");
  assert.equal(read(b.notes, "MEMORY.md"), original);
  fs.chmodSync(path.join(b.notes, "MEMORY.md"), 0o644);
  const again = b.run("apply", "--plan", plan.planFile, "--confirm");
  assert.equal(again.code, 0, again.stderr);
  assert.equal(read(b.notes, "MEMORY.md"), "# Memory\n\n- [Keep](keep.md): stays\n");
  assert.equal(b.run("restore", "--backup", again.json.backup).code, 0);
  assert.equal(read(b.notes, "MEMORY.md"), original);
  assert.equal(read(b.notes, "tabs.md"), "Never use tabs.\n");
});

/* =============================================================== restore */

test("a second run on one day gets its own backup folder", () => {
  const b = withNotes(box("twice"));
  const first = b.run("apply", "--plan", planned(b).planFile, "--confirm").json;
  const second = b.plan({ notes: [{ note: b.ids()["keep.md"], choice: "delete" }] }).json;
  assert.equal(second.backup, `${first.backup}-2`);
  assert.equal(b.run("apply", "--plan", second.planFile, "--confirm").json.backup, second.backup);
  assert.ok(fs.existsSync(path.join(first.backup, "manifest.json")));
});

test("restore refuses a file written since, unless forced, and keeps new index lines", () => {
  const b = withNotes(box("restore"));
  const original = read(b.notes, "MEMORY.md");
  const { backup } = b.run("apply", "--plan", planned(b).planFile, "--confirm").json;
  write(b.notes, "tabs.md", "written since\n");
  fs.appendFileSync(path.join(b.notes, "MEMORY.md"), "- [New](new.md)\n");
  const r = b.run("restore", "--backup", backup);
  assert.equal(r.code, 5);
  assert.deepEqual(r.json.restored.map((p) => path.basename(p)), ["build.md"]);
  assert.deepEqual(r.json.refused.map((x) => path.basename(x.path)), ["tabs.md", "MEMORY.md"]);
  assert.equal(read(b.notes, "tabs.md"), "written since\n");
  assert.equal(b.run("restore", "--backup", backup, "--force").code, 0);
  assert.equal(read(b.notes, "tabs.md"), "Never use tabs.\n");
  assert.equal(read(b.notes, "MEMORY.md"), original + "- [New](new.md)\n");
});

test("restore reads only the backup store and writes only into notes folders", () => {
  const b = withNotes(box("restorepath"));
  const { backup } = b.run("apply", "--plan", planned(b).planFile, "--confirm").json;
  const copy = path.join(b.dir, "2026-08-03-app");
  fs.cpSync(backup, copy, { recursive: true });
  assert.equal(b.run("restore", "--backup", copy).code, 5);
  assert.equal(b.run("restore", "--backup", path.join(path.dirname(backup), "2026-01-01-none")).code, 3);
  const manifest = JSON.parse(read(backup, "manifest.json"));
  manifest.files = [{ ...manifest.files[0], folder: b.repo, original: path.join(b.repo, "evil.md") }];
  write(backup, "manifest.json", JSON.stringify(manifest));
  const r = b.run("restore", "--backup", backup);
  assert.equal(r.code, 5);
  assert.match(r.json.refused[0].reason, /outside the agent's notes folders/);
  assert.ok(!fs.existsSync(path.join(b.repo, "evil.md")));
});

test("--help documents the exit codes, and a wrong command or flag is a usage error", () => {
  const b = box("usage");
  assert.match(b.run("--help").stdout, /^Exit: 0 ok/m);
  for (const args of [[], ["burn"], ["constructor"], ["find", "--confirm"], ["find", "extra"], ["plan"], ["apply"], ["restore"]]) assert.equal(b.run(...args).code, 2, args.join(" "));
});
