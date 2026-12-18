#!/usr/bin/env node
// Checks that a change to plan2code-app/Cargo.lock only added packages: every
// package the app was locked to must still be there, unchanged.
//
//   node scripts/check-app-lock.mjs --before <file> --after <file>
//
// Exit: 0 only additions, 1 a locked package changed or left (names printed),
// 2 wrong arguments or a file that is not a Cargo lock file.
import fs from 'node:fs';

const USAGE = 'Usage: node scripts/check-app-lock.mjs --before <file> --after <file>';

function fail(message) {
  console.error(message);
  process.exit(2);
}

function option(name) {
  const at = process.argv.indexOf(name);
  const value = at === -1 ? undefined : process.argv[at + 1];
  if (value === undefined) fail(USAGE);
  return value;
}

// Each [[package]] as "name version source checksum". The dependency lists are
// left out: Cargo rewrites them when a second version of a name is added.
function locked(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    fail(`Cannot read ${file}: ${error.message}`);
  }
  const packages = text
    .split(/^\[\[package\]\]\r?$/m)
    .slice(1)
    .map((block) => {
      const field = (key) => block.match(new RegExp(`^${key} = "(.*)"\\r?$`, 'm'))?.[1] ?? '';
      const name = field('name');
      const version = field('version');
      return { name, version, key: [name, version, field('source'), field('checksum')].join(' ') };
    });
  if (packages.length === 0) fail(`${file} holds no [[package]] entries`);
  return packages;
}

const before = locked(option('--before'));
const after = new Set(locked(option('--after')).map((entry) => entry.key));
const changed = before.filter((entry) => !after.has(entry.key));

if (changed.length > 0) {
  console.error(`${changed.length} locked package(s) changed or left the lock file:`);
  for (const entry of changed) console.error(`  ${entry.name} ${entry.version}`);
  process.exit(1);
}
console.log(`Only additions: all ${before.length} locked packages are unchanged.`);
