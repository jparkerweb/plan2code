# Web console tests
Paths: scripts/test-web-console-*.mjs, scripts/page-test-helpers.mjs, scripts/web-console-test-helpers.mjs

### A canvas page test that waits with until() on a board listing asserts the listing it waited for, never a second one.
- Kind: correction
- About: scripts/test-web-console-page-canvas.mjs
- Why: A second listing can miss a board while its file is being renamed, and the test failed 2 runs in 4.
- Noted: 2026-12-31, implement-review

### A new route in src/web-console/routes.mjs's ROUTES list also joins ROUTE_ORDER in scripts/test-web-console-shape.mjs, at the same position.
- Kind: convention
- About: src/web-console/routes.mjs, scripts/test-web-console-shape.mjs
- Why: The shape test compares the ROUTES list to ROUTE_ORDER in order, so POST /workspace/open failed it until the list was updated.
- Noted: 2026-12-13, quick-task

### A page test that needs a console server to die like a crash runs stop --all in the session's project: a named stop after a real finish now marks the session ended and the page goes read-only.
- Kind: how-it-works
- About: scripts/test-web-console-page-session.mjs, src/web-console/cmd-small.mjs
- Noted: 2026-12-08, implement-review

### A page test that only needs to get past the dashboard wake-up uses skipWake() from page-test-helpers.mjs, since a first run has no Skip button.
- Kind: convention
- About: scripts/page-test-helpers.mjs
- Why: A first run has no Skip button, so tests that clicked it timed out.
- Noted: 2026-12-08, quick-task

### A page test's s.post() is held to the agent's rules: a fourth open required question, or a new question while a card the person just noted has no stands, reword or _delete, is refused with exit 3.
- Kind: how-it-works
- About: scripts/page-test-helpers.mjs
- Why: The auto-suggest page test failed three times on refused posts before the test, not the page, was found at fault.
- Noted: 2026-12-14, quick-task

### A test that needs a linked folder on Windows makes it with fs.symlinkSync(target, at, 'junction'), which needs no admin rights; a file symlink fails with EPERM there, so its case must t.skip.
- Kind: how-it-works
- About: scripts/test-web-console-local-skills.mjs
- Noted: 2026-12-13, implement-review

### A test that sets a PLAN2CODE_*_DIR variable read by files.mjs must import web-console-test-helpers.mjs dynamically after setting it: the helpers load files.mjs, which reads each variable once at load.
- Kind: correction
- About: scripts/web-console-test-helpers.mjs, src/web-console/files.mjs
- Why: A static helpers import pointed the new overviews test at the real ~/.plan2code/overviews/ and it wrote there.
- Noted: 2026-12-07, implement-review

### Before sending a key to an iframe in Playwright, click inside the frame: locator('body').press() alone leaves the keyboard in the outer page.
- Kind: how-it-works
- About: scripts/capture-app-shots.mjs
- Why: The app screenshot script's Escape never reached the dashboard frame until a click went first.
- Noted: 2026-12-08, quick-task

### Every question card already has an attach row in its notes area, so a page test for the row under a text box must select .attach-row.is-under, not .attach-row.
- Kind: how-it-works
- About: src/web-console/public/screens/cards.js
- Noted: 2026-12-06, quick-task

### In a page test, reach "Take this back and answer again" by collecting the send, posting agent working, then fast-forwarding the page clock (open the session with clock: true).
- Kind: how-it-works
- About: scripts/page-test-helpers.mjs
- Noted: 2026-12-23, implement-review

### In a page test, stub a console route with a regex such as /\/overviews\?/, never a glob like **/overviews*: the glob also catches the page module overviews.js and the page stops loading.
- Kind: correction
- About: scripts/page-test-helpers.mjs
- Why: A **/overviews* stub answered overviews.js with JSON, so the page failed to load after a reload and three tests timed out.
- Noted: 2026-12-07, implement-review

### In a page test, wait for a dialog's animations to finish (getAnimations) before measuring boxes inside it, or a click at the measured point can land off the target.
- Kind: correction
- About: scripts/test-web-console-page-ask.mjs
- Why: A click aimed at the picture preview's image right after it opened landed off it, closing the preview and failing the test.
- Noted: 2026-12-23, quick-task

### Page tests in one file share one looks.json, so a test that changes a remembered setting clears it before the next session opens, as forgetSwitches() does in the diff window tests.
- Kind: how-it-works
- About: scripts/page-test-helpers.mjs
- Noted: 2026-12-28, implement-review

### Playwright counts aria-disabled as disabled: a page test pressing an aria-disabled button (Stop, Back, Dashboard) uses click({ force: true }) and reads .disabled via evaluate().
- Kind: command
- About: scripts/test-web-console-page-session.mjs
- Noted: 2026-11-17, implement-review, checked 2026-12-08

### skillPath() reads ~/.agents/skills/ only in an installed console, so a test that a name never reaches the store runs skills/_console/<version>/console.mjs with HOME and USERPROFILE at a temp home.
- Kind: how-it-works
- About: src/web-console/cmd-post-wait.mjs
- Noted: 2026-12-13, implement-review

### textOf() in page-test-helpers.mjs reads innerText, so a heading styled text-transform: uppercase (such as .dash-group-title) reads in capitals; compare its textContent() for the words as written.
- Kind: how-it-works
- About: scripts/page-test-helpers.mjs
- Noted: 2026-12-13, implement-review

### themeCard() in themes/store.mjs reads a checked theme, so a test hands it checkTheme(...).theme, never a raw theme object that leaves fonts out.
- Kind: correction
- About: src/web-console/themes/store.mjs, scripts/test-web-console-themes.mjs
- Why: A raw one-half theme passed to themeCard() threw on theme.fonts.headings and failed the themes suite.
- Noted: 2026-12-13, quick-task

### With no looks.json saved, the page's first saveLooks() posts its whole looks as { looks }, not { set }, so a page test using noSavedLooks reads both shapes.
- Kind: how-it-works
- About: src/web-console/public/looks.js, scripts/test-web-console-page-prefs.mjs
- Noted: 2026-12-15, quick-task
