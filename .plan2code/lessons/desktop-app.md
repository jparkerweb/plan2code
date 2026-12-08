# Desktop app
Paths: plan2code-app/**, scripts/test-app-*.mjs, scripts/capture-app-shots.mjs

### An extra review round in a loop phase reaches the driver through loop_driver::note_page: a Review page goes to rec.round_wait, because rec.sid still holds the phase's own session.
- Kind: how-it-works
- About: plan2code-app/src-tauri/src/loop_driver.rs
- Noted: 2026-11-28, implement-review

### Before a page test of plan2code-app/ui/app.js, run npm ci and node scripts/vendor.mjs in plan2code-app/, serve ui/ over HTTP and stub window.__TAURI__ with platform_info answering { os }.
- Kind: command
- About: scripts/test-app-meter.mjs, plan2code-app/ui/app.js, plan2code-app/scripts/vendor.mjs
- Why: Without ui/vendor/ app.js stops at its top-level await, and from file:// the module never loads, so fitBar() never ran.
- Noted: 2026-12-03, implement-review

### Before sending a key to an iframe in Playwright, click inside the frame: locator('body').press() alone leaves the keyboard in the outer page.
- Kind: how-it-works
- About: scripts/capture-app-shots.mjs
- Why: The app screenshot script's Escape never reached the dashboard frame until a click went first.
- Noted: 2026-12-08, quick-task

### The desktop app's CSP allows no inline script, so anything that must run before the first paint (the saved theme and accent) goes in the classic head script ui/theme-early.js, not in app.js.
- Kind: convention
- About: plan2code-app/ui/theme-early.js
- Why: tauri.conf.json's script-src 'self' refuses inline script, and app.js loads too late, so the window would flash the default theme first.
- Noted: 2026-11-17, implement-review, checked 2026-12-06
