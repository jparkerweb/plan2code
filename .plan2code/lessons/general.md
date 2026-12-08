# General

### A document-level key handler that must ignore typing has to read e.composedPath(): the Markdown editors live in a shadow root, so e.target is their .md-host element, not the contenteditable inside.
- Kind: how-it-works
- About: src/web-console/public/md-field.js, src/web-console/public/screens/core.js
- Noted: 2026-11-17, implement-review

### A keydown handler that dismisses an overlay with Escape calls preventDefault(), or the same press also closes a dialog that opens as the overlay goes.
- Kind: correction
- About: src/web-console/public/boot.js
- Why: Escape on the wake-up also closed the Welcome, so a first-time person would never see it.
- Noted: 2026-12-08, quick-task

### A new dialog wider than 440px needs max-width: none next to its width, sized like the Notebook dialog (min(1200px, 90vw)); the base .modal caps every dialog at 440px, so a width alone has no effect.
- Kind: correction
- About: src/web-console/public/styles/learning.css, src/web-console/public/styles/pieces.css
- Why: The Lessons dialog declared width: min(720px, ...) without max-width: none and rendered about 440px wide.
- Noted: 2026-11-15, quick-task

### A new Help topic needs a HELP_TABS entry, a matching hi-<id> icon and help-panel in index.html in the same order, and the topic count raised in the session test and the docs that state it.
- Kind: convention
- About: src/web-console/public/help.js
- Why: openHelpOn() stays on the default topic for an id Help lacks, so the Review Loop link shipped opening Implementation Loop.
- Noted: 2026-11-28, quick-task

### A new scripts/test-*.mjs file must be named in the test script of the root package.json as well as in scripts/test-lanes.json, or test-skill-scripts.mjs fails.
- Kind: correction
- About: package.json
- Why: Two new test files were listed in test-lanes.json only and the full npm test failed on it.
- Noted: 2026-11-28, implement-review

### A new src/web-console/ file needs a row in the AGENTS-architecture console files tables (the shape test checks); a new public/ page module also joins static.mjs's file list or the page never draws.
- Kind: convention
- About: src/web-console/static.mjs, scripts/test-web-console-shape.mjs, .agents-docs/AGENTS-architecture-console-page.md
- Why: A page module missing from static.mjs is answered 404, so every page test timed out with no page error; the shape test fails on any unlisted console file.
- Noted: 2026-11-14, implement-review

### A no-hop dashboard request goes as a __<name> send; the agent answers with a top-level patch key checked in validate() (patches.mjs), and pointersForSend() maps it to console-launches.md.
- Kind: convention
- About: src/web-console/patches.mjs, src/web-console/pointers.mjs
- Why: A patch key validate() does not know is refused with exit 3, and a send pointersForSend() does not map leaves the agent without console-launches.md.
- Noted: 2026-11-17, quick-task, checked 2026-11-28

### A page screen never imports another screen (the shape test forbids it): what two screens share, such as the loop setup field builders, goes in a module beside state.js, like public/loop-parts.js.
- Kind: convention
- About: src/web-console/public/loop-parts.js
- Noted: 2026-11-28, implement-review

### A page test that only needs to get past the dashboard wake-up uses skipWake() from page-test-helpers.mjs, since a first run has no Skip button.
- Kind: convention
- About: scripts/page-test-helpers.mjs
- Why: A first run has no Skip button, so tests that clicked it timed out.
- Noted: 2026-12-08, quick-task

### A test that sets a PLAN2CODE_*_DIR variable read by files.mjs must import web-console-test-helpers.mjs dynamically after setting it: the helpers load files.mjs, which reads each variable once at load.
- Kind: correction
- About: scripts/web-console-test-helpers.mjs, src/web-console/files.mjs
- Why: A static helpers import pointed the new overviews test at the real ~/.plan2code/overviews/ and it wrote there.
- Noted: 2026-12-07, implement-review

### Before naming a new console CSS class, grep all of src/web-console/public/styles/: CSS_ORDER joins them into one sheet, so a reused name (git-tools, git-path, stop-mark) restyles both places.
- Kind: correction
- About: src/web-console/public/styles
- Why: A reused git-tools laid a new git board fold-out side by side, and a reused stop-mark made the top bar marker overflow its slot.
- Noted: 2026-12-08, implement-review

### Every heading and .md-h gets text-wrap: balance from tokens.css, so a long heading such as a lesson title splits into two even halves; set text-wrap: wrap where a heading runs longer than a line.
- Kind: how-it-works
- About: src/web-console/public/styles/tokens.css, src/web-console/public/styles/learning.css
- Noted: 2026-11-19, quick-task

### Every question card already has an attach row in its notes area, so a page test for the row under a text box must select .attach-row.is-under, not .attach-row.
- Kind: how-it-works
- About: src/web-console/public/screens/cards.js
- Noted: 2026-12-06, quick-task

### Fixtures cannot hold a specs/ folder (.gitignore drops it): name it in case.json's spec field and seed its files from a spec/ folder beside project/, as scripts/fixtures/overview/ does.
- Kind: how-it-works
- About: scripts/fixtures
- Why: A project/specs/ folder in a fixture is ignored by git, so the test passes locally and fails on CI.
- Noted: 2026-12-06, implement-review

### In a Markdown field (md-field.js), CodeMirror's scroller and content are only as tall as the text, not the bordered host: code that hit-tests the scroller must not assume it fills the box.
- Kind: how-it-works
- About: src/web-console/public/md-field.js
- Noted: 2026-11-17, quick-task

### In a node:test file, start fixtures such as a test server in a root before hook, never with a top-level await after the first test(), which lets the runner run after hooks early
- Kind: correction
- About: scripts/test-script-deps.mjs
- Why: test-script-deps.mjs awaited its server mid-file and 7 tests failed on Ubuntu and macOS CI only.
- Noted: 2026-11-15, Failure log

### In a page test, stub a console route with a regex such as /\/overviews\?/, never a glob like **/overviews*: the glob also catches the page module overviews.js and the page stops loading.
- Kind: correction
- About: scripts/page-test-helpers.mjs
- Why: A **/overviews* stub answered overviews.js with JSON, so the page failed to load after a reload and three tests timed out.
- Noted: 2026-12-07, implement-review

### Keep the sticky Clear answer row (.options-clear) last on a one-answer card: a control added after it goes inside that row.
- Kind: convention
- About: src/web-console/public/screens/cards.js
- Why: Its negative bottom margin and panel background covered the top of Skip this one when Skip sat below it.
- Noted: 2026-12-07, quick-task

### Playwright counts aria-disabled as disabled: a page test pressing an aria-disabled button (Stop, Back, Dashboard) uses click({ force: true }) and reads .disabled via evaluate().
- Kind: command
- About: scripts/test-web-console-page-session.mjs
- Noted: 2026-11-17, implement-review, checked 2026-12-08

### The Agents & models tab shows a model in two places, the cards (agents/agents-summary.js) and the strengths panel (agents/agents-strengths.js); check a models.json label change in both.
- Kind: how-it-works
- About: src/web-console/public/screens/agents
- Noted: 2026-11-17, implement-review

### The tab strip nav#views also holds the persistent Visual Overview slot: renderViews() removes only .view-tab buttons and inserts tabs around the slot, so never call replaceChildren() on #views.
- Kind: how-it-works
- About: src/web-console/public/screens/core.js
- Noted: 2026-12-08, implement-review

### To drive several launcher prompts in scripts/test-launcher.mjs, use runAtTerminal(): each prompt opens a new readline on stdin, so piping all answers at once loses every one after the first.
- Kind: how-it-works
- About: src/launcher/plan2code.js, scripts/test-launcher.mjs
- Why: Each launcher prompt opens a new readline, so piping all answers at once loses every answer after the first.
- Noted: 2026-11-15, implement-review

### When a card in src/plan2code-deps.md changes (what it lists or asks), change the same card in src/web-console/notes/deps.md in the same edit: the console builds the card from the notes.
- Kind: correction
- About: src/plan2code-deps.md, src/web-console/notes/deps.md
- Why: A review fix widened the code-changes card in the prompt only, and the re-check found the notes still listing the old rows.
- Noted: 2026-11-14, implement-review
