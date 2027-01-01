# Desktop app
Paths: plan2code-app/**, scripts/test-app-*.mjs, scripts/capture-app-shots.mjs

### A .gitignore pattern ending in / matches only real folders: git sees a folder symlink as a file, so on macOS and Linux it is untracked and git clean deletes it; a Windows junction counts as a folder.
- Kind: correction
- About: plan2code-app/xsi/tests/copy_and_guard.rs
- Why: A copy-and-guard test ignored conf/ and passed on Windows with a junction, but would fail on macOS and Linux where the link is cleaned away.
- Noted: 2026-12-18, implement-review

### A raw TcpStream GET to the console in a Rust test must send HTTP/1.0: the server answers HTTP/1.1 chunked, so the body never parses as JSON.
- Kind: how-it-works
- About: plan2code-app/src-tauri/tests/console_supervisor.rs
- Why: The first state_in_app() helper sent HTTP/1.1, got a chunked body and read None, which looked like a failing test for the wrong reason.
- Shows in: plan2code-app/src-tauri/tests/console_supervisor.rs | should match | GET /state HTTP/1.0
- Noted: 2026-12-13, quick-task, checked 2026-12-23

### A real plan2code-xsi ignores PLAN2CODE_XSI_HOME (main() scrubs PLAN2CODE_* first; only --remove-copies reads it before), so never run the binary in a check expecting a throwaway home.
- Kind: correction
- About: plan2code-app/xsi/src/main.rs
- Why: A hand check of --remove-copies with a scratch home removed the real XSI copy of a person's project.
- Noted: 2026-12-19, implement-review

### A review round's critical and warning counts are what it found before fixing, not what is left open.
- Kind: how-it-works
- About: plan2code-app/src-tauri/src/round_logic.rs, plan2code-app/src-tauri/src/phase_rounds.rs
- Noted: 2026-12-18, diagnose

### A test that plants a marker in a file XSI stores must keep it valid JSON: write_json (src/store.rs) moves an unparseable file aside as .broken and refuses to write.
- Kind: how-it-works
- About: plan2code-app/xsi/src/store.rs
- Why: A test that wrote plain text into a stored file saw the next save refused and the file moved aside.
- Noted: 2026-12-25, implement-review

### An extra review round in a loop phase reaches the driver through loop_driver::note_page: a Review page goes to rec.round_wait, because rec.sid still holds the phase's own session.
- Kind: how-it-works
- About: plan2code-app/src-tauri/src/loop_driver.rs
- Noted: 2026-11-28, implement-review

### Before a page test of plan2code-app/ui/app.js, run npm ci and node scripts/vendor.mjs in plan2code-app/, serve ui/ over HTTP and stub window.__TAURI__ with platform_info answering { os }.
- Kind: command
- About: scripts/test-app-meter.mjs, plan2code-app/ui/app.js, plan2code-app/scripts/vendor.mjs
- Why: Without ui/vendor/ app.js stops at its top-level await, and from file:// the module never loads, so fitBar() never ran.
- Noted: 2026-12-03, implement-review

### Before deleting a folder under a name the caller sends, also refuse names ending in a dot or a space: Windows strips them, so "..." names the parent.
- Kind: correction
- About: plan2code-app/xsi/src/actions.rs
- Why: A single-component check still let "..." through to remove_dir_all on the whole projects folder.
- Noted: 2026-12-19, implement-review

### Before git restore puts back a file in XSI's copy, remove a folder standing at its name with remove_dir_all: git on Windows deletes through a junction inside it.
- Kind: correction
- About: plan2code-app/xsi/src/guard.rs
- Why: A review showed a restore deleting files outside the copy through such a junction.
- Noted: 2026-12-31, implement-review

### Code that moves the app window to another console session must also update the announce server's current page, or the next agent's open joins the old one.
- Kind: correction
- About: plan2code-app/src-tauri/src/main.rs
- Why: The loop's stop card was lost again when the Ask agent's open joined the review round's session and pulled the window back.
- Noted: 2026-12-18, diagnose

### Every New Session press reaches confirmRestart() in app.js; a handoff is written only on the explicit yes there (two equal plain buttons), and no other path writes one unasked.
- Kind: how-it-works
- About: plan2code-app/ui/app.js, plan2code-app/src-tauri/src/restart_brief.rs
- Why: Unasked Restart handoffs piled up as dashboard chips the person had to delete by hand.
- Noted: 2026-12-08, quick-task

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

### In XSI, never pass git add an :(exclude) pathspec for a path the project may ignore without asking git check-ignore first: git add exits 1 when an exclude names an ignored path.
- Kind: correction
- About: plan2code-app/xsi/src/run/steps.rs
- Why: A project that ignores specs/ made XSI's last commit fail after every agent step of a real run had finished.
- Noted: 2026-12-18, implement

### In XSI's copy never follow a link (ignored ones survive git clean): write only through place_for_file(); the guard compares and restores links with read_link and git restore.
- Kind: convention
- About: plan2code-app/xsi/src/guard.rs, plan2code-app/xsi/src/project_copy.rs
- Why: Putting back a linked CHANGELOG.md wrote through the link and overwrote its target, even one outside the copy.
- Noted: 2026-12-18, implement-review

### In XSI's project copy, save unfinished work with save_unfinished() before a checkout -f that switches its branch: make_copy() leaves a copy on another branch alone so that clean() can save it first.
- Kind: correction
- About: plan2code-app/xsi/src/project_copy.rs
- Why: make_copy ran checkout -f before clean saved the work, and the saved commit held the old file; the cleaning test caught it.
- Noted: 2026-12-18, implement-review, checked 2026-12-26

### In XSI's rebuild, any new commit that run.json will name must be reachable from a ref first: finish() holds the planned branch under refs/xsi/<project>/planned until settle() has moved XSI.
- Kind: convention
- About: plan2code-app/xsi/src/rebuild.rs
- Why: commit-tree commits nothing points at can be pruned by git, and a failed settle once left run.json naming them.
- Noted: 2026-12-18, implement-review

### Keep notify-rust at 4.18.0 in plan2code-app/Cargo.lock (4.19.0's newer zbus moves zcheapstr); after a lock change run check-app-lock.mjs --before <old lock in a temp file> --after <new lock>.
- Kind: how-it-works
- About: plan2code-app/Cargo.lock, scripts/check-app-lock.mjs
- Why: The pin looks accidental, so a routine update would move versions the app is locked to, and the script run with no arguments prints only its usage.
- Noted: 2026-12-17, implement-review

### LNK1104 on a test program under plan2code-app/target means another cargo test run, often another session's, still has it open: wait for that run to end, then build again.
- Kind: command
- About: plan2code-app/xsi/tests
- Noted: 2026-12-26, quick-task

### Match an agent's trust question (trust.sees in agents.json) on words that stay the same everywhere: Claude Code says 'this repository' in a git worktree such as XSI's copy and 'this folder' elsewhere.
- Kind: how-it-works
- About: src/launcher/agents.json, plan2code-app/xsi/src/agent_entry.rs
- Why: The entry once matched only the folder wording, so every agent start in XSI's copy sat at the question and exited.
- Noted: 2026-12-18, implement, checked 2026-12-23

### On Windows cargo fmt can fail on loop_driver.rs with os error 1224 (user-mapped section open) and leave it unformatted: run it again, then confirm with cargo fmt --check.
- Kind: command
- About: plan2code-app/src-tauri/src/loop_driver.rs
- Noted: 2026-12-23, implement-review

### On Windows cmd.exe finds no program once PATH passes about 8,191 characters, so node_check's build_path adds from the saved PATH only folders the inherited PATH does not list (saved_not_listed).
- Kind: how-it-works
- About: plan2code-app/src-tauri/src/node_check.rs
- Why: A doubled PATH plus npm's node_modules/.bin folders crossed the limit and npm ci's install script could not find node in XSI's first real run.
- Noted: 2026-12-18, implement

### Run cargo test --workspace in plan2code-app only while npm test is not running; if loop_driver asking_* tests still fail with no agent prompt seen, rerun it with -- --test-threads=4.
- Kind: command
- About: plan2code-app/src-tauri/src/round_boundary.rs, plan2code-app/src-tauri/src/loop_driver.rs
- Why: Under load, git fixtures fail (unable to write new index file) and loop_driver, review_loop and round_boundary tests fail that pass alone.
- Noted: 2026-12-19, implement-review

### Taking a staged file out of the index before a loop's commit loses the other side's change while a merge is open, since that commit ends the merge: call refuse_open_merge() before a loop starts.
- Kind: how-it-works
- About: plan2code-app/src-tauri/src/loop_tools.rs
- Noted: 2026-12-31, implement-review

### Tests under xsi/tests/ cannot reach agent_runner's crate-private fake_agent_tests: build fake-agent with env!("CARGO") and drive it through agent_runner::start_with.
- Kind: how-it-works
- About: plan2code-app/xsi/tests
- Noted: 2026-12-18, implement-review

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

### When XSI reads the person's own folder, run git status with --no-optional-locks (and GIT_OPTIONAL_LOCKS=0): a plain git status refreshes and rewrites their index.
- Kind: how-it-works
- About: plan2code-app/xsi/src/outside.rs
- Noted: 2026-12-18, implement-review

### XSI keeps a branch named XSI in each project, so git on Windows and macOS cannot create branches under xsi/ there (ref names ignore case); XSI names its approved branches xsi-... instead.
- Kind: how-it-works
- About: plan2code-app/xsi/src/approve.rs
- Why: A branch folder xsi/ beside the XSI branch fails where file names ignore case.
- Noted: 2026-12-19, implement-review

### XSI never runs a bare git worktree prune in the person's repository; it removes its own short-lived worktree with git worktree remove --force --force, which works when the folder is gone.
- Kind: convention
- About: plan2code-app/xsi/src/checks.rs
- Why: A bare prune also deletes the records of the person's own worktrees whose folders are away, such as on an unplugged drive.
- Shows in: plan2code-app/xsi/src/**/*.rs | never matches | "worktree", "prune"
- Noted: 2026-12-18, implement-review

### XSI takes a built-in agent's unattended part from the installed ~/.plan2code/bin/agents.json when its entry has the key, else from the list built into XSI.
- Kind: how-it-works
- About: plan2code-app/xsi/src/agent_entry.rs
- Noted: 2026-12-17, implement-review

### XSI's Rust git fixtures set GIT_CONFIG_GLOBAL to a made-up file and GIT_CONFIG_NOSYSTEM=1 once per test process (xsi/tests/common/git_fixture.rs).
- Kind: convention
- About: plan2code-app/xsi/tests/common/git_fixture.rs
- Why: Git for Windows' system config turns on core.autocrlf, so fixtures would read as changed on Windows.
- Noted: 2026-12-18, implement-review
