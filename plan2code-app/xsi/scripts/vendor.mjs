// Copies the files the window loads from outside ui/ into ui/vendor/, the way
// the app's own vendor script does: xterm and its fit addon from node_modules
// (run `npm ci` in plan2code-app/ first), the web console's tokens.css and its
// bundled theme fonts, plus its difference view. Run before `tauri dev` and `tauri build`.
import { copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'ui', 'vendor');
mkdirSync(join(out, 'fonts'), { recursive: true });
mkdirSync(join(out, 'diff'), { recursive: true });

const PUBLIC = '../../src/web-console/public';
const fonts = readdirSync(join(root, PUBLIC, 'fonts'))
  .filter((name) => name.endsWith('.woff2') || name.endsWith('-OFL.txt'))
  .map((name) => [`${PUBLIC}/fonts/${name}`, `fonts/${name}`]);

const files = [
  ['../node_modules/@xterm/xterm/lib/xterm.js', 'xterm.js'],
  ['../node_modules/@xterm/xterm/css/xterm.css', 'xterm.css'],
  ['../node_modules/@xterm/addon-fit/lib/addon-fit.js', 'addon-fit.js'],
  [`${PUBLIC}/styles/tokens.css`, 'tokens.css'],
  // The console's difference view, with small stand-ins for what it imports.
  [`${PUBLIC}/styles/diff.css`, 'diff.css'],
  [`${PUBLIC}/diff-parse.js`, 'diff/diff-parse.js'],
  [`${PUBLIC}/diff-view.js`, 'diff/diff-view.js'],
  ...['render.js', 'selectors.js', 'state.js', 'send-state.js'].map((name) => [`ui/diff-stubs/${name}`, `diff/${name}`]),
  ...fonts,
];
for (const [from, to] of files) copyFileSync(join(root, from), join(out, to));
console.log(`vendored ${files.length} files into ui/vendor/`);
