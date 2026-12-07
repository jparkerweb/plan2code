// Tests for plan2code-themes's scripts/themes.mjs: list, check, tidy, template,
// save, restore, export and import. See skill-script-helpers.mjs for how these
// run. Each test gets its own PLAN2CODE_THEMES_DIR and runs from a temp folder
// outside the repository; exports go to a temp folder passed with --to.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runScript, tmp, write, fixtureCleanup } from "./skill-script-helpers.mjs";

after(fixtureCleanup);

let work;
let downloads;

before(() => {
  work = tmp("themes-cwd");
  downloads = tmp("themes-downloads");
});

function themes(args, { dir, cwd } = {}) {
  return runScript("plan2code-themes", "themes.mjs", args, { cwd: cwd || work, env: { PLAN2CODE_THEMES_DIR: dir } });
}

const freshDir = () => path.join(tmp("themes-yours"), "themes");
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const listing = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).sort() : []);

// A theme file in the work folder, started from Default's shape.
function themeFile(name, mutate = (t) => t) {
  const t = themes(["template"], { dir: freshDir() });
  assert.equal(t.code, 0, t.stderr);
  const theme = mutate({ ...t.json.theme, name });
  return write(work, `${name.replace(/\W+/g, "-")}-${Math.random().toString(36).slice(2)}.json`, JSON.stringify(theme));
}

const SVG = (inner) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">${inner}</svg>`;

test("--help lists every command", () => {
  const r = runScript("plan2code-themes", "themes.mjs", ["--help"], { cwd: work });
  assert.equal(r.code, 0);
  for (const c of ["list", "check", "tidy", "template", "save", "restore", "export", "import"]) assert.match(r.stdout, new RegExp(`themes\\.mjs ${c}`));
  assert.equal(themes(["nope"], { dir: freshDir() }).code, 2);
});

test("list shows the built-ins and Yours", () => {
  const dir = freshDir();
  const file = themeFile("Mine");
  assert.equal(themes(["save", file], { dir }).code, 0);
  const r = themes(["list"], { dir });
  assert.equal(r.code, 0);
  assert.ok(r.json.themes.some((t) => t.id === "builtin/default" && t.group === "builtin" && t.broken === null));
  assert.ok(r.json.themes.some((t) => t.id === "yours/mine.json" && t.name === "Mine" && t.group === "yours"));
  assert.deepEqual(r.json.previous, []);
});

test("check exits 4 on a broken theme and 0 on a good one", () => {
  const dir = freshDir();
  const good = themes(["check", themeFile("Good")], { dir });
  assert.equal(good.code, 0);
  assert.equal(good.json.ok, true);
  const bad = themes(["check", themeFile("Bad", (t) => ({ ...t, corners: "pointy" }))], { dir });
  assert.equal(bad.code, 4);
  assert.equal(bad.json.ok, false);
  assert.match(bad.json.broken, /corners/i);
  assert.equal(themes(["check", path.join(work, "missing.json")], { dir }).code, 3);
});

test("export a built-in and import it back gives exactly the exported JSON", () => {
  const dir = freshDir();
  const exp = themes(["export", "builtin/campfire", "--to", downloads], { dir });
  assert.equal(exp.code, 0, exp.stderr);
  assert.ok(exp.json.file.endsWith(".plan2code-theme.json"));
  const exported = readJson(exp.json.file);
  const imp = themes(["import", exp.json.file], { dir });
  assert.equal(imp.code, 0, imp.stderr);
  assert.equal(imp.json.id, "yours/campfire.json");
  assert.deepEqual(readJson(imp.json.file), exported);
});

test("import of a <foreignObject> names the art place and part, and writes nothing", () => {
  const dir = freshDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = themeFile("Sneaky", (t) => ({ ...t, art: { corner: { svg: SVG("<foreignObject><div>hi</div></foreignObject>") } } }));
  const before = listing(dir);
  const r = themes(["import", file], { dir });
  assert.equal(r.code, 4);
  assert.match(r.json.message, /Corner figure/);
  assert.match(r.json.message, /<foreignObject>/);
  assert.deepEqual(listing(dir), before);
});

test("save: a clash exits 5, --replace keeps the old one in .previous/", () => {
  const dir = freshDir();
  assert.equal(themes(["save", themeFile("Twin")], { dir }).code, 0);
  const second = themeFile("twin", (t) => ({ ...t, corners: "sharp" }));
  const clash = themes(["save", second], { dir });
  assert.equal(clash.code, 5);
  assert.deepEqual(clash.json.clash, { id: "yours/twin.json", name: "Twin" });
  assert.equal(listing(dir).length, 1);
  const rep = themes(["save", second, "--replace", "yours/twin.json"], { dir });
  assert.equal(rep.code, 0, rep.stderr);
  assert.equal(rep.json.id, "yours/twin.json");
  assert.equal(readJson(rep.json.file).corners, "sharp");
  const kept = fs.readdirSync(path.join(dir, ".previous"));
  assert.equal(kept.length, 1);
  assert.match(kept[0], /^twin-\d{8}-\d{6}\.json$/);
  const asNew = themes(["save", second, "--as-new", "Twin Two"], { dir });
  assert.equal(asNew.code, 0);
  assert.equal(readJson(asNew.json.file).name, "Twin Two");
  // restore puts the old one back, numbered because twin.json exists
  const back = themes(["restore", kept[0]], { dir });
  assert.equal(back.code, 0, back.stderr);
  assert.equal(back.json.id, "yours/twin-2.json");
  assert.equal(readJson(back.json.file).corners, "soft");
});

test("save refuses a broken theme and a built-in as the replace target", () => {
  const dir = freshDir();
  const bad = themes(["save", themeFile("Broke", (t) => ({ ...t, density: "huge" }))], { dir });
  assert.equal(bad.code, 4);
  assert.deepEqual(listing(dir), []);
  assert.equal(themes(["save", themeFile("Okay"), "--replace", "builtin/default"], { dir }).code, 5);
  // a built-in's name is never a clash
  assert.equal(themes(["save", themeFile("Default")], { dir }).code, 0);
});

test("import keep-both names the copy (2), then (3); replace and cancel", () => {
  const dir = freshDir();
  const file = themeFile("Pair");
  assert.equal(themes(["import", file], { dir }).code, 0);
  assert.equal(themes(["import", file], { dir }).code, 5);
  const two = themes(["import", file, "--on-clash", "keep-both"], { dir });
  assert.equal(two.code, 0);
  assert.equal(readJson(two.json.file).name, "Pair (2)");
  const three = themes(["import", file, "--on-clash", "keep-both"], { dir });
  assert.equal(readJson(three.json.file).name, "Pair (3)");
  const cancel = themes(["import", file, "--on-clash", "cancel"], { dir });
  assert.deepEqual(cancel.json, { ok: true, canceled: true });
  const rep = themes(["import", file, "--on-clash", "replace"], { dir });
  assert.equal(rep.code, 0);
  assert.equal(rep.json.id, "yours/pair.json");
  assert.equal(fs.readdirSync(path.join(dir, ".previous")).length, 1);
});

test("a newer format is refused with the checker's reason", () => {
  const dir = freshDir();
  const r = themes(["import", themeFile("Future", (t) => ({ ...t, format: 99 }))], { dir });
  assert.equal(r.code, 4);
  assert.match(r.json.message, /Made for a newer Plan2Code/);
  assert.deepEqual(listing(dir), []);
});

test("tidy drops the <?xml?> line, comments and inkscape: parts", () => {
  const dirty =
    '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" [ <!ENTITY a "b>"> ]>\n<!-- made in an editor -->\n' +
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" xmlns:sodipodi="x" inkscape:version="1.2" viewBox="0 0 10 10">' +
    '<sodipodi:namedview id="nv" inkscape:zoom="2"/><metadata><rdf:RDF><cc:Work><dc:title>t</dc:title></cc:Work></rdf:RDF></metadata>' +
    '<g inkscape:label="Layer" id="g1"><circle cx="5" cy="5" r="3" fill="{{highlight}}"/></g></svg>';
  const dir = freshDir();
  const file = themeFile("Dirty", (t) => ({ ...t, art: { corner: { svg: dirty } } }));
  assert.equal(themes(["check", file], { dir }).code, 4);
  const tidy = themes(["tidy", file], { dir });
  assert.equal(tidy.code, 0, tidy.stderr);
  const svg = tidy.json.theme.art.corner.svg;
  assert.equal(svg, SVG('<g id="g1"><circle cx="5" cy="5" r="3" fill="{{highlight}}"/></g>'));
  assert.equal(tidy.json.removed.declarations, 1);
  assert.equal(tidy.json.removed.doctypes, 1);
  assert.equal(tidy.json.removed.comments, 1);
  const outFile = path.join(work, "tidied.json");
  assert.equal(themes(["tidy", file, "--out", outFile], { dir }).code, 0);
  assert.equal(themes(["check", outFile], { dir }).code, 0);
  // save and import tidy first, so the dirty file goes in
  assert.equal(themes(["save", file], { dir }).code, 0);
  const notJson = write(work, "plain.txt", "this is not json");
  assert.equal(themes(["tidy", notJson], { dir }).code, 4);
});

test("export --to inside the project is refused", () => {
  const dir = freshDir();
  const project = tmp("themes-project");
  fs.mkdirSync(path.join(project, ".git"));
  const inside = path.join(project, "out");
  const r = themes(["export", "builtin/default", "--to", inside], { dir, cwd: project });
  assert.equal(r.code, 4);
  assert.match(r.json.error, /inside-repo/);
  assert.equal(fs.existsSync(inside), false);
  // with no git root, a folder inside the working directory is refused too
  const plain = tmp("themes-plain");
  assert.equal(themes(["export", "builtin/default", "--to", path.join(plain, "sub")], { dir, cwd: plain }).code, 4);
  // outside is fine
  assert.equal(themes(["export", "builtin/default", "--to", path.join(downloads, "ok")], { dir, cwd: project }).code, 0);
});

test("template copies a built-in with a cut name", () => {
  const dir = freshDir();
  const r = themes(["template", "--from", "builtin/campfire"], { dir });
  assert.equal(r.code, 0);
  assert.equal(r.json.theme.name, "Campfire (copy)");
  assert.equal(themes(["template", "--from", "yours/nope.json"], { dir }).code, 3);
});

test("a plain export run from a folder with no repository lands in Downloads", () => {
  const dir = freshDir();
  const home = tmp("themes-home");
  const r = runScript("plan2code-themes", "themes.mjs", ["export", "builtin/campfire"], {
    cwd: home,
    env: { PLAN2CODE_THEMES_DIR: dir, USERPROFILE: home, HOME: home },
  });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(path.dirname(r.json.file), path.join(home, "Downloads"));
  assert.equal(path.basename(r.json.file), "campfire.plan2code-theme.json");
});

test("the size cap is checked on the file as written, not on compact JSON", () => {
  const dir = freshDir();
  const CAP = 300 * 1024;
  const pad = (n) => SVG(`<desc>${"x".repeat(n)}</desc><rect width="10" height="10" fill="{{panel}}"/>`);
  const build = (n) => ({ background: { svg: pad(n) }, column: { svg: pad(n) }, waiting: { svg: pad(n) } });
  // Three pieces just under the per-piece cap, sized so the compact JSON fits
  // in 300 KB while the two-space file the store reads does not.
  const base = themeFile("Near the cap");
  const theme = readJson(base);
  const compact = (n) => Buffer.byteLength(JSON.stringify({ ...theme, art: build(n) }));
  const n = Math.floor((CAP - 40 - compact(0)) / 3);
  theme.art = build(n);
  assert.ok(compact(n) <= CAP, `compact ${compact(n)}`);
  assert.ok(Buffer.byteLength(JSON.stringify(theme, null, 2)) > CAP, "the written file is over the cap");
  const file = write(work, `near-cap-${Math.random().toString(36).slice(2)}.json`, JSON.stringify(theme));
  const r = themes(["save", file], { dir });
  assert.equal(r.code, 4, r.stdout);
  assert.match(r.json.message, /Larger than 300 KB/);
  assert.deepEqual(listing(dir), [], "nothing written");
});
