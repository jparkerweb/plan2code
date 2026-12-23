// Prints the theme picked in Plan2Code as one line of JSON: { mode, halves,
// accent, values }. Arguments: the installed console's folder and its looks.json.
// The theme's colors come from the console's own theme files, so XSI never
// keeps a second copy of the rules.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [consoleDir, looksFile] = process.argv.slice(2);
const load = (name) => import(pathToFileURL(join(consoleDir, name)).href);

let looks = {};
try {
  looks = JSON.parse(readFileSync(looksFile, 'utf8')).looks || {};
} catch {
  // Nothing saved yet: Default, following the system, the default highlight.
}
const { themeBoot } = await load('themes/store.mjs');
const { ACCENTS, DEFAULT_ACCENT, accentId } = await load('public/palette.js');

const mode = ['light', 'dark'].includes(looks.theme) ? looks.theme : 'system';
const accent = ACCENTS[accentId(looks.accent)] || ACCENTS[DEFAULT_ACCENT];
const boot = themeBoot(looks);
process.stdout.write(JSON.stringify({ mode, halves: boot?.halves ?? ['light', 'dark'], accent: { light: accent.light, dark: accent.dark }, values: boot?.values ?? null }));
