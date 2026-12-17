# Desktop app
Paths: plan2code-app/**, scripts/test-app-*.mjs, scripts/capture-app-shots.mjs

### A handoff is written only on the person's explicit yes: New Session's confirm asks with two equal plain buttons, and no other path may write one unasked.
- Kind: convention
- About: plan2code-app/src-tauri/src/restart_brief.rs, plan2code-app/ui/app.js
- Why: Unasked Restart handoffs piled up as dashboard chips the person had to delete by hand.
- Noted: 2026-12-08, quick-task

### A raw TcpStream GET to the console in a Rust test sends HTTP/1.0: the server answers HTTP/1.1 chunked, so the body never parses as JSON.
- Kind: how-it-works
- About: plan2code-app/src-tauri/tests/console_supervisor.rs
- Why: The first state_in_app() helper sent HTTP/1.1, got a chunked body and read None, which looked like a failing test for the wrong reason.
- Shows in: plan2code-app/src-tauri/tests/console_supervisor.rs | should match | GET /state HTTP/1.0
- Noted: 2026-12-13, quick-task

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

### Every New Session press (the bar, its shortcut, the meter, a finish screen, the stranded screen, Pathfinder's Start fresh) reaches confirmRestart() in plan2code-app/ui/app.js.
- Kind: how-it-works
- About: plan2code-app/ui/app.js
- Noted: 2026-12-08, quick-task

### Keep notify-rust at 4.18.0 in plan2code-app/Cargo.lock, since 4.19.0 needs a newer zbus that moves the app's locked zcheapstr, and run scripts/check-app-lock.mjs after any lock change.
- Kind: how-it-works
- About: plan2code-app/Cargo.lock
- Why: The pin looks accidental in the lock file, so a routine update would move versions the app is locked to.
- Noted: 2026-12-17, implement-review

### The app's console_stop (Update skills, Reconnect) passes stop --keep-live so a finished session stays live; its exit stop still records ended after a real finish.
- Kind: how-it-works
- About: plan2code-app/src-tauri/src/console_supervisor.rs, src/web-console/cmd-small.mjs
- Why: A restart that wrote ended stranded a live finish's buttons until the review fix.
- Noted: 2026-12-08, implement-review, kept over the check

### The desktop app's CSP allows no inline script, so anything that must run before the first paint (the saved theme and accent) goes in the classic head script ui/theme-early.js, not in app.js.
- Kind: convention
- About: plan2code-app/ui/theme-early.js
- Why: tauri.conf.json's script-src 'self' refuses inline script, and app.js loads too late, so the window would flash the default theme first.
- Noted: 2026-11-17, implement-review, checked 2026-12-06

### When the loop_driver asking_* Rust tests fail in a full run with no agent prompt seen, rerun with cargo test --workspace -- --test-threads=4.
- Kind: command
- About: plan2code-app/src-tauri/src/loop_driver.rs
- Noted: 2026-12-17, implement-review
