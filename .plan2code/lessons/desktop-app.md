# Desktop app
Paths: plan2code-app/**, scripts/test-app-*.mjs, scripts/capture-app-shots.mjs

### A raw TcpStream GET to the console in a Rust test must send HTTP/1.0: the server answers HTTP/1.1 chunked, so the body never parses as JSON.
- Kind: how-it-works
- About: plan2code-app/src-tauri/tests/console_supervisor.rs
- Why: The first state_in_app() helper sent HTTP/1.1, got a chunked body and read None, which looked like a failing test for the wrong reason.
- Shows in: plan2code-app/src-tauri/tests/console_supervisor.rs | should match | GET /state HTTP/1.0
- Noted: 2026-12-13, quick-task, checked 2026-12-23

### A review round's critical and warning counts are what it found before fixing, not what is left open.
- Kind: how-it-works
- About: plan2code-app/src-tauri/src/round_logic.rs, plan2code-app/src-tauri/src/phase_rounds.rs
- Noted: 2026-12-18, diagnose

### An extra review round in a loop phase reaches the driver through loop_driver::note_page: a Review page goes to rec.round_wait, because rec.sid still holds the phase's own session.
- Kind: how-it-works
- About: plan2code-app/src-tauri/src/loop_driver.rs
- Noted: 2026-11-28, implement-review

### Before a page test of plan2code-app/ui/app.js, run npm ci and node scripts/vendor.mjs in plan2code-app/, serve ui/ over HTTP and stub window.__TAURI__ with platform_info answering { os }.
- Kind: command
- About: scripts/test-app-meter.mjs, plan2code-app/ui/app.js, plan2code-app/scripts/vendor.mjs
- Why: Without ui/vendor/ app.js stops at its top-level await, and from file:// the module never loads, so fitBar() never ran.
- Noted: 2026-12-03, implement-review

### Call refuse_open_merge() before a loop that commits starts, resumes or continues: its commit leaves boards out, so it would finish an open merge, rebase, cherry-pick or revert without the boards.
- Kind: how-it-works
- About: plan2code-app/src-tauri/src/loop_tools.rs
- Noted: 2026-12-31, implement-review, checked 2026-12-31

### Code that moves the app window to another console session must also update the announce server's current page, or the next agent's open joins the old one.
- Kind: correction
- About: plan2code-app/src-tauri/src/main.rs
- Why: The loop's stop card was lost again when the Ask agent's open joined the review round's session and pulled the window back.
- Noted: 2026-12-18, diagnose

### Every way the desktop app or XSI runs git commit goes through keep_boards_out in loop_tools.rs, which checks the finished commit.
- Kind: convention
- About: plan2code-app/src-tauri/src/loop_tools.rs, plan2code-app/xsi/src/run/steps.rs
- Why: Hooks stage files after the index was cleaned, so clearing boards out before the commit proves nothing about what is in it.
- Noted: 2026-12-31, implement

### Give a new LoopSetup field a skip_serializing_if check for its default, so pinned_setup_json passes and a setup with the feature off keeps its JSON shape.
- Kind: convention
- About: plan2code-app/src-tauri/src/loop_driver.rs
- Why: pinned_setup_json failed when two new keys were always serialized, and adding the keys to the test instead would change every saved setup.
- Noted: 2026-12-23, implement-review

### In a read-only XSI step, give each xsi.mjs command its own readOnlyArgs allow rule, never one for all, and prompt for each call by itself, never joined with && or a pipe.
- Kind: convention
- About: src/launcher/agents.json, plan2code-app/xsi/scripts/xsi.mjs, plan2code-app/xsi/src/agent_runner.rs
- Why: save-status writes JSON to any path, so a rule matching all commands let a read-only agent write outside the copy; the review before sign-off caught it.
- Noted: 2026-12-17, implement-review

### Keep notify-rust at 4.18.0 in plan2code-app/Cargo.lock (4.19.0's newer zbus moves zcheapstr); after a lock change run check-app-lock.mjs --before <old lock in a temp file> --after <new lock>.
- Kind: how-it-works
- About: plan2code-app/Cargo.lock, scripts/check-app-lock.mjs
- Why: The pin looks accidental, so a routine update would move versions the app is locked to, and the script run with no arguments prints only its usage.
- Noted: 2026-12-17, implement-review

### Match an agent's trust question (trust.sees in agents.json) on words that stay the same everywhere: Claude Code says 'this repository' in a git worktree such as XSI's copy and 'this folder' elsewhere.
- Kind: how-it-works
- About: src/launcher/agents.json, plan2code-app/xsi/src/agent_entry.rs
- Why: The entry once matched only the folder wording, so every agent start in XSI's copy sat at the question and exited.
- Noted: 2026-12-18, implement, checked 2026-12-23

### New Session (confirmRestart) and a change of agent (switchAgent) in app.js both offer a handoff; one is written only on the explicit yes there, from two equal plain buttons, and never unasked.
- Kind: how-it-works
- About: plan2code-app/ui/app.js, plan2code-app/src-tauri/src/restart_brief.rs
- Why: Unasked Restart handoffs piled up as dashboard chips the person had to delete by hand.
- Noted: 2026-12-08, quick-task, checked 2026-12-31

### On Windows cargo fmt can fail on loop_driver.rs with os error 1224 (user-mapped section open) and leave it unformatted: run it again, then confirm with cargo fmt --check.
- Kind: command
- About: plan2code-app/src-tauri/src/loop_driver.rs
- Noted: 2026-12-23, implement-review

### On Windows cmd.exe finds no program once PATH passes about 8,191 characters, so node_check's build_path adds from the saved PATH only folders the inherited PATH does not list (saved_not_listed).
- Kind: how-it-works
- About: plan2code-app/src-tauri/src/node_check.rs
- Why: A doubled PATH plus npm's node_modules/.bin folders crossed the limit and npm ci's install script could not find node in XSI's first real run.
- Noted: 2026-12-18, implement

### Put work that must follow a loop's start in the desktop app (main.rs), not in the page's loop-start-result handler: the start can end the agent and the page's server with it.
- Kind: how-it-works
- About: plan2code-app/src-tauri/src/main.rs, src/web-console/public/app-bridge.js
- Why: Marking a handoff picked up from the page could reach a server that is already gone, so handoff::mark_used runs in the app.
- Noted: 2026-12-28, quick-task

### Run cargo test in plan2code-app only while no other test run goes: loop_driver asking_* tests fail under load (retry --test-threads=4); LNK1104 on a target/ test program means one holds it.
- Kind: command
- About: plan2code-app
- Why: Under load, git fixtures fail (unable to write new index file) and loop_driver, review_loop and round_boundary tests fail that pass alone.
- Noted: 2026-12-19, implement-review

### The app's console_stop (Update skills, Reconnect) passes stop --keep-live so a finished session stays live; its exit stop still records ended after a real finish.
- Kind: how-it-works
- About: plan2code-app/src-tauri/src/console_supervisor.rs, src/web-console/cmd-small.mjs
- Why: A restart that wrote ended stranded a live finish's buttons until the review fix.
- Noted: 2026-12-08, implement-review, kept over the check

### The app's Implementation Loop keeps each phase's commit as a short id in PhaseRecord.commit; resolve it with git rev-parse before storing it or comparing it with full ids.
- Kind: how-it-works
- About: plan2code-app/src-tauri/src/loop_driver.rs
- Noted: 2026-12-18, implement-review

### The desktop app's CSP allows no inline script, so anything that must run before the first paint (the saved theme and accent) goes in the classic head script ui/theme-early.js, not in app.js.
- Kind: convention
- About: plan2code-app/ui/theme-early.js
- Why: tauri.conf.json's script-src 'self' refuses inline script, and app.js loads too late, so the window would flash the default theme first.
- Noted: 2026-11-17, implement-review, checked 2026-12-06
