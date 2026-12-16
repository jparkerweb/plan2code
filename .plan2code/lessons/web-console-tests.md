# Web console tests
Paths: scripts/test-web-console-*.mjs, scripts/page-test-helpers.mjs, scripts/web-console-test-helpers.mjs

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

### In a page test, stub a console route with a regex such as /\/overviews\?/, never a glob like **/overviews*: the glob also catches the page module overviews.js and the page stops loading.
- Kind: correction
- About: scripts/page-test-helpers.mjs
- Why: A **/overviews* stub answered overviews.js with JSON, so the page failed to load after a reload and three tests timed out.
- Noted: 2026-12-07, implement-review

### Playwright counts aria-disabled as disabled: a page test pressing an aria-disabled button (Stop, Back, Dashboard) uses click({ force: true }) and reads .disabled via evaluate().
- Kind: command
- About: scripts/test-web-console-page-session.mjs
- Noted: 2026-11-17, implement-review, checked 2026-12-08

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
