// The Prototypes tab: which files the server lists, reads and opens from a
// spec's prototypes/ folder.
// Run with: node --test scripts/test-web-console-prototypes.mjs

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listPrototypes, readPrototype, prototypeHtmlPath } from "../src/web-console/sessions.mjs";
import { spawnSync } from "node:child_process";
import { CONSOLE_CLI, ENV, cliIn, sessionUrl } from "./web-console-test-helpers.mjs";

const SPEC = "specs/picker";

function project(files) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "p2c-prototypes-"));
  const root = path.join(base, "project");
  fs.mkdirSync(root, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  fs.writeFileSync(path.join(base, "secret.md"), "outside\n");
  fs.writeFileSync(path.join(base, "secret.html"), "<p>outside</p>\n");
  return { base, root };
}

const clean = (base) => fs.rmSync(base, { recursive: true, force: true });

test("listPrototypes lists the .md and .html files directly in prototypes/, by name", async () => {
  const { base, root } = project({
    [`${SPEC}/prototypes/picker.md`]: "# Picker\n",
    [`${SPEC}/prototypes/picker.html`]: "<p>picker</p>\n",
    [`${SPEC}/prototypes/Another One.htm`]: "<p>two</p>\n",
    [`${SPEC}/prototypes/notes.txt`]: "not shown\n",
    [`${SPEC}/prototypes/shots/deep.md`]: "not shown\n",
    [`${SPEC}/overview.md`]: "not shown\n",
  });
  try {
    assert.deepEqual(await listPrototypes(root, SPEC), [
      { name: "Another One.htm", kind: "html" },
      { name: "picker.html", kind: "html" },
      { name: "picker.md", kind: "md" },
    ]);
  } finally {
    clean(base);
  }
});

test("listPrototypes is empty with no prototypes folder, and for a spec outside the root", async () => {
  const { base, root } = project({ [`${SPEC}/overview.md`]: "# O\n" });
  try {
    assert.deepEqual(await listPrototypes(root, SPEC), []);
    assert.deepEqual(await listPrototypes(root, "../"), []);
    assert.deepEqual(await listPrototypes(root, base), []);
    assert.deepEqual(await listPrototypes(root, ""), []);
    assert.deepEqual(await listPrototypes("", SPEC), []);
  } finally {
    clean(base);
  }
});

test("readPrototype reads one .md in prototypes/ and refuses everything else", async () => {
  const { base, root } = project({
    [`${SPEC}/prototypes/picker.md`]: "# Picker\n",
    [`${SPEC}/prototypes/picker.html`]: "<p>picker</p>\n",
    [`${SPEC}/overview.md`]: "# O\n",
  });
  try {
    assert.deepEqual(await readPrototype(root, SPEC, "picker.md"), { file: "picker.md", text: "# Picker\n" });
    const refused = ["picker.html", "../overview.md", "..\\overview.md", "../../../secret.md", "missing.md", path.join(base, "secret.md"), "", null];
    for (const name of refused) assert.equal(await readPrototype(root, SPEC, name), null, String(name));
    assert.equal(await readPrototype(root, "../", "secret.md"), null);
  } finally {
    clean(base);
  }
});

test("prototypeHtmlPath names one .html in prototypes/ and refuses everything else", async () => {
  const { base, root } = project({
    [`${SPEC}/prototypes/picker.md`]: "# Picker\n",
    [`${SPEC}/prototypes/picker.html`]: "<p>picker</p>\n",
  });
  try {
    const found = await prototypeHtmlPath(root, SPEC, "picker.html");
    // fs.promises.realpath is the native one, which spells out an 8.3 short temp path.
    assert.equal(found, fs.realpathSync.native(path.join(root, SPEC, "prototypes", "picker.html")));
    const refused = ["picker.md", "../../../secret.html", "missing.html", path.join(base, "secret.html"), "picker.html.exe", "", undefined];
    for (const name of refused) assert.equal(await prototypeHtmlPath(root, SPEC, name), null, String(name));
  } finally {
    clean(base);
  }
});

test("prototype files do not follow a link out of the project", async (t) => {
  const { base, root } = project({ [`${SPEC}/prototypes/picker.md`]: "# Picker\n" });
  try {
    try {
      fs.symlinkSync(path.join(base, "secret.md"), path.join(root, SPEC, "prototypes", "leak.md"));
      fs.symlinkSync(path.join(base, "secret.html"), path.join(root, SPEC, "prototypes", "leak.html"));
    } catch {
      return t.skip("symlinks are not allowed here");
    }
    assert.equal(await readPrototype(root, SPEC, "leak.md"), null);
    assert.equal(await prototypeHtmlPath(root, SPEC, "leak.html"), null);
    assert.deepEqual(
      (await listPrototypes(root, SPEC)).map((f) => f.name),
      ["picker.md"]
    );
  } finally {
    clean(base);
  }
});

// The helpers set PLAN2CODE_NO_BROWSER for every server they start, so the
// route opens nothing and says so: a 200 with the reason and the full path,
// for the page to show, never a false ok.
test("/open-prototype under NO_BROWSER answers not opened, with the reason and the full path", async () => {
  const { base, root } = project({ [`${SPEC}/prototypes/picker.html`]: "<p>picker</p>\n", [`${SPEC}/overview.md`]: "# O\n" });
  let sid;
  try {
    const open = cliIn(root, ["open", "--workflow", "plan", "--spec", SPEC, "--no-open"]);
    sid = open.json.sid;
    const s = sessionUrl(open.json.url);
    const res = await fetch(`${s.base}/open-prototype`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: s.cookie, origin: s.base, connection: "close" },
      body: JSON.stringify({ name: "picker.html" }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.match(body.reason, /NO_BROWSER/);
    assert.equal(body.path, fs.realpathSync.native(path.join(root, SPEC, "prototypes", "picker.html")));
  } finally {
    if (sid) cliIn(root, ["stop", "--session", sid, "--force"]);
    clean(base);
  }
});

// The Delete dialog's Folder link: the dashboard names a spec dir, and the
// server opens only one its own scan found. Under the helpers'
// PLAN2CODE_NO_BROWSER nothing launches, so the answer is the honest "could
// not open" with the reason and the folder's full path.
test("/open-spec-folder opens only a spec the dashboard's scan found, and says why when nothing opened", async () => {
  const { base, root } = project({ [`${SPEC}/overview.md`]: "# O\n", "specs/gone/PLAN-DRAFT-20261215.md": "# D\n" });
  let sid;
  try {
    const open = cliIn(root, ["open", "--workflow", "dashboard", "--no-open"]);
    sid = open.json.sid;
    const s = sessionUrl(open.json.url);
    const send = (spec) =>
      fetch(`${s.base}/open-spec-folder`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: s.cookie, origin: s.base, connection: "close" },
        body: JSON.stringify({ spec }),
      });

    const res = await send(SPEC);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.match(body.reason, /NO_BROWSER/);
    assert.equal(fs.realpathSync.native(body.path), fs.realpathSync.native(path.join(root, SPEC)));

    for (const spec of ["specs/nope", "specs/../secret.md", `${SPEC}/prototypes`, "specs/.hidden", "..", "", 7, null]) {
      const refused = await send(spec);
      assert.equal(refused.status, 404, `refused: ${JSON.stringify(spec)}`);
      assert.deepEqual(await refused.json(), { reason: "unknown" });
    }

    fs.rmSync(path.join(root, "specs", "gone"), { recursive: true, force: true });
    const missing = await send("specs/gone");
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { reason: "missing" }, "a scanned spec deleted since is not opened");
  } finally {
    if (sid) cliIn(root, ["stop", "--session", sid, "--force"]);
    clean(base);
  }
});

// A console that looks remote (here an SSH session) has no screen of the
// person's to show a folder on: the route refuses before it looks on disk.
test("/open-spec-folder refuses in a session that looks remote", async () => {
  const { base, root } = project({ [`${SPEC}/overview.md`]: "# O\n" });
  let sid;
  try {
    const run = spawnSync(process.execPath, [CONSOLE_CLI, "open", "--workflow", "dashboard", "--no-open"], {
      cwd: root,
      env: { ...ENV, SSH_CONNECTION: "1 2 3 4" },
      encoding: "utf8",
    });
    const open = JSON.parse(run.stdout);
    sid = open.sid;
    const s = sessionUrl(open.url);
    const res = await fetch(`${s.base}/open-spec-folder`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: s.cookie, origin: s.base, connection: "close" },
      body: JSON.stringify({ spec: SPEC }),
    });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { reason: "no-opener" });
  } finally {
    if (sid) cliIn(root, ["stop", "--session", sid, "--force"]);
    clean(base);
  }
});
