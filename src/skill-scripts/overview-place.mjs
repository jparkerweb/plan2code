// overview-place.mjs: where a Visual overview is saved. With a spec folder,
// in <spec>/overviews/; without one, a plan or X-ray picture waits in the
// folder on this machine, ~/.plan2code/overviews/<project key>/, and a map or
// diagnosis picture needs its spec. Writes go through a temp file and a rename.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EXIT, fail } from "./common.mjs";
import { projectKey, isInside } from "./ui-prototype-drafts.mjs";

export const AREA_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const SPEC_RE = /^specs\/([a-z0-9]+(?:-[a-z0-9]+)*)$/;
const NEEDS_SPEC = new Set(["map", "diagnose", "build"]);

/** PLAN2CODE_OVERVIEWS_DIR, or ~/.plan2code/overviews. */
export function overviewsHome() {
  return process.env.PLAN2CODE_OVERVIEWS_DIR || path.join(os.homedir(), ".plan2code", "overviews");
}

/** <overviewsHome()>/<project key> */
export function machineDir(root) {
  return path.join(overviewsHome(), projectKey(root));
}

/** The file name a picture is saved under. */
export function fileFor(picture, area) {
  if (picture === "map") return "map.html";
  if (picture === "plan") return "plan.html";
  if (picture === "build") return "build.html";
  if (picture === "diagnose") return "diagnosis.html";
  if (picture === "xray-explain" || picture === "xray-spots") {
    const a = area === undefined || area === null || area === "" ? (picture === "xray-spots" ? "rough-spots" : undefined) : area;
    if (!a || !AREA_RE.test(a)) {
      fail(EXIT.USAGE, "bad-area", `--area must be lowercase letters, digits and hyphens (got ${a === undefined ? "nothing" : `"${a}"`}).`, "Name the code area as a short slug, such as --area console-server.");
    }
    return `xray-${a}.html`;
  }
  fail(EXIT.USAGE, "unknown-picture", `Unknown picture "${picture}".`, "Pictures: map, plan, build, xray-explain, xray-spots, diagnose.");
}

/**
 * The spec folder named by --spec: { name, dir } when it exists, null when it
 * does not. A malformed --spec, or one that is not a plain folder inside
 * <root>/specs, is exit 5.
 */
export function specFolder(root, spec) {
  const clean = String(spec).replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  const m = SPEC_RE.exec(clean);
  if (!m) fail(EXIT.REFUSED, "refused", `--spec must be specs/<name> with one kebab-case folder name (got ${spec}).`, "Pass the spec folder as specs/<name>.");
  const specsDir = path.join(root, "specs");
  const dir = path.join(specsDir, m[1]);
  let st;
  try {
    st = fs.statSync(dir);
  } catch {
    return null;
  }
  if (!st.isDirectory()) fail(EXIT.REFUSED, "refused", `specs/${m[1]} is not a folder.`, "Pass a spec folder under specs/.");
  const real = fs.realpathSync.native(dir);
  const realSpecs = fs.realpathSync.native(specsDir);
  if (!isInside(realSpecs, real) || real.toLowerCase() === realSpecs.toLowerCase()) {
    fail(EXIT.REFUSED, "refused", `specs/${m[1]} leads outside specs/.`, "Pass a plain spec folder under specs/, not a link.");
  }
  return { name: m[1], dir: real };
}

/**
 * A spec folder's overviews/ (from specFolder()). Refused (exit 5) when it is
 * there but not a plain folder, such as a link leading outside specs/. Every
 * write or move into it goes through here.
 */
export function overviewsDirOf(folder) {
  const dir = path.join(folder.dir, "overviews");
  let st = null;
  try {
    st = fs.lstatSync(dir);
  } catch {}
  if (st && !st.isDirectory()) fail(EXIT.REFUSED, "refused", `specs/${folder.name}/overviews is not a plain folder.`, "Remove it or make it a folder.");
  return dir;
}

/**
 * Where a picture goes: { dir, file, path, where }. `where` is "spec" or
 * "machine". The spec folder is never created here; its overviews/ is, when
 * the file is written.
 */
export function placeFor({ root, spec, picture, area }) {
  const file = fileFor(picture, area);
  const folder = spec ? specFolder(root, spec) : null;
  if (folder) {
    const dir = overviewsDirOf(folder);
    return { dir, file, path: path.join(dir, file), where: "spec" };
  }
  if (NEEDS_SPEC.has(picture)) {
    if (spec) {
      fail(EXIT.NOT_FOUND, "not-found", `The spec folder ${spec} does not exist yet.`, "Draw the picture once the spec folder has been created.");
    }
    fail(EXIT.NOT_FOUND, "needs-spec", "This picture is saved with its spec; pass --spec specs/<name>", "Pass the spec folder the picture belongs to, as --spec specs/<name>.");
  }
  const dir = machineDir(root);
  return { dir, file, path: path.join(dir, file), where: "machine" };
}

/** Write through a temp file in the same folder, then rename over the target. */
export function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(temp, content);
  try {
    fs.renameSync(temp, file);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
}
