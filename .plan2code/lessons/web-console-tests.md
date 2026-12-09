# Web console tests
Paths: scripts/test-web-console-*.mjs, scripts/page-test-helpers.mjs, scripts/web-console-test-helpers.mjs

### A page test that needs a console server to die like a crash runs stop --all in the session's project: a named stop after a real finish now marks the session ended and the page goes read-only.
- Kind: how-it-works
- About: scripts/test-web-console-page-session.mjs, src/web-console/cmd-small.mjs
- Noted: 2026-12-08, implement-review

### A page test that only needs to get past the dashboard wake-up uses skipWake() from page-test-helpers.mjs, since a first run has no Skip button.
- Kind: convention
- About: scripts/page-test-helpers.mjs
- Why: A first run has no Skip button, so tests that clicked it timed out.
- Noted: 2026-12-08, quick-task

### In a page test, stub a console route with a regex such as /\/overviews\?/, never a glob like **/overviews*: the glob also catches the page module overviews.js and the page stops loading.
- Kind: correction
- About: scripts/page-test-helpers.mjs
- Why: A **/overviews* stub answered overviews.js with JSON, so the page failed to load after a reload and three tests timed out.
- Noted: 2026-12-07, implement-review

### Playwright counts aria-disabled as disabled: a page test pressing an aria-disabled button (Stop, Back, Dashboard) uses click({ force: true }) and reads .disabled via evaluate().
- Kind: command
- About: scripts/test-web-console-page-session.mjs
- Noted: 2026-11-17, implement-review, checked 2026-12-08
