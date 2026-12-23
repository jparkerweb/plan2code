import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'check-app-lock.mjs');

const entry = (name, version, checksum = 'aa', extra = '') =>
  `[[package]]\nname = "${name}"\nversion = "${version}"\nsource = "registry+x"\nchecksum = "${checksum}"\n${extra}\n`;
const lock = (...entries) => `version = 4\n\n${entries.join('')}`;

function check(beforeText, afterText) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2c-app-lock-'));
  try {
    const before = path.join(dir, 'before.lock');
    const after = path.join(dir, 'after.lock');
    fs.writeFileSync(before, beforeText);
    fs.writeFileSync(after, afterText);
    return spawnSync(process.execPath, [SCRIPT, '--before', before, '--after', after], { encoding: 'utf8' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('added packages and a second version of a name are fine', () => {
  const run = check(lock(entry('tauri', '2.12.4')), lock(entry('croner', '5.0.2'), entry('tauri', '2.12.4'), entry('tauri', '3.0.0', 'bb')));
  assert.equal(run.status, 0, run.stderr);
});

test('a rewritten dependency list is fine', () => {
  const run = check(
    lock(entry('tauri', '2.12.4', 'aa', 'dependencies = [\n "serde",\n]\n')),
    lock(entry('tauri', '2.12.4', 'aa', 'dependencies = [\n "serde 1.0.0",\n]\n')),
  );
  assert.equal(run.status, 0, run.stderr);
});

test('CRLF line endings read the same', () => {
  const text = lock(entry('tauri', '2.12.4'));
  const run = check(text, text.replaceAll('\n', '\r\n'));
  assert.equal(run.status, 0, run.stderr);
});

for (const [what, after] of [
  ['a new version', lock(entry('tauri', '2.13.0'))],
  ['a new checksum', lock(entry('tauri', '2.12.4', 'bb'))],
  ['a removed package', lock(entry('other', '1.0.0'))],
]) {
  test(`${what} is refused with the name`, () => {
    const run = check(lock(entry('tauri', '2.12.4')), after);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /tauri 2\.12\.4/);
  });
}

test('a file with no packages, or a missing argument, exits 2', () => {
  assert.equal(check('', lock(entry('tauri', '2.12.4'))).status, 2);
  assert.equal(spawnSync(process.execPath, [SCRIPT]).status, 2);
});
