# General

### A console server can move to another worktree while it runs (open --resume from there), so anything it keeps per folder must follow sessionWorktree(), not read it once at start.
- Kind: how-it-works
- About: src/web-console/server.mjs
- Noted: 2026-12-31, implement-review

### A file the app or XSI keeps in ~/.plan2code/console/ for over an hour needs a keep rule in sessions.mjs (KEPT_CONSOLE_ENTRIES or a pattern like LOOP_MARK_FILE), or Cleanup offers to delete it.
- Kind: convention
- About: src/web-console/sessions.mjs
- Why: A running loop's mark files would have been offered by Cleanup after an hour, and removing a held mark lets XSI start beside the loop.
- Noted: 2026-12-19, implement-review

### A git diff the console runs passes -c diff.autoRefreshIndex=false: GIT_OPTIONAL_LOCKS=0 stops git status from rewriting .git/index, but not git diff.
- Kind: how-it-works
- About: src/web-console/git-diff.mjs
- Noted: 2026-12-28, implement-review

### A hands-on check in a spec is a task marked [!] with a BLOCKED line and a User action: Finalize's task audit and a review's Stop wording read only that form.
- Kind: how-it-works
- About: src/plan2code-2-document.md, src/shared-references/review-after-fixes.md
- Why: A check written as an Acceptance Criteria bullet is never counted or named, and the Implementation Loop refuses a phase holding a [!] task, so Document puts them after the last phase's build tasks.
- Noted: 2026-12-24, implement-review

### A new exported function in src/web-console/board-store.mjs must also be called in the every-function test of scripts/test-board-places.mjs, on a kept board.
- Kind: convention
- About: src/web-console/board-store.mjs, scripts/test-board-places.mjs
- Why: Two exports added without it left that test failing for a later phase to find.
- Noted: 2026-12-31, implement-review

### A new scripts/test-*.mjs file goes in one list of scripts/test-lanes.json and in package.json's test script (a game test in test:games), or check-test-lanes.mjs or test-skill-scripts.mjs fails.
- Kind: correction
- About: package.json
- Why: Two new test files were listed in test-lanes.json only and the full npm test failed on it.
- Noted: 2026-11-28, implement-review, checked 2026-12-23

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

### A validate() rule that allows a state key on one workflow only needs cmd-open.mjs's in-place switch to delete that key, or every post after leaving is refused.
- Kind: correction
- About: src/web-console/cmd-open.mjs, src/web-console/patches.mjs
- Why: A git commit suggestion left in state.board would have blocked all posts after switching from Git to Changelog.
- Noted: 2026-12-23, implement-review

### Fixtures cannot hold a specs/ folder (.gitignore drops it): name it in case.json's spec field and seed its files from a spec/ folder beside project/, as scripts/fixtures/overview/ does.
- Kind: how-it-works
- About: scripts/fixtures
- Why: A project/specs/ folder in a fixture is ignored by git, so the test passes locally and fails on CI.
- Noted: 2026-12-06, implement-review

### For an ad hoc browser script (a screenshot, a quick look at a page), import launchBrowser() from scripts/browser.mjs: the repo installs playwright-core only, so importing playwright fails.
- Kind: command
- About: scripts/browser.mjs
- Noted: 2026-12-14, quick-task

### git check-ignore refuses git's --literal-pathspecs option, so a call that asks which files are ignored must leave that option out.
- Kind: command
- About: src/web-console/project-files.mjs
- Noted: 2026-12-31, implement-review

### In a node:test file, start fixtures such as a test server in a root before hook, never with a top-level await after the first test(), which lets the runner run after hooks early
- Kind: correction
- About: scripts/test-script-deps.mjs
- Why: test-script-deps.mjs awaited its server mid-file and 7 tests failed on Ubuntu and macOS CI only.
- Noted: 2026-11-15, Failure log

### Never tailor anything in Plan2Code to one AI agent: a feature works for every agent, reads what differs from the agent list, and has a plain fallback when an agent lacks it.
- Kind: convention
- About: src/launcher/agents.json
- Why: Plan2Code runs on many different AI agent harnesses, so anything built around one of them breaks or misleads on the rest.
- Noted: 2026-12-17, pathfinder

### On Windows a path on a drive that is not plugged in reads as ENOENT, so agent-memory.mjs calls a path gone only through isGone(), which also checks that the drive root exists.
- Kind: how-it-works
- About: src/plan2code-init-update-scripts/agent-memory.mjs
- Noted: 2026-12-23, review

### Put --test-name-pattern before the file name, as plain words: node-test.mjs ignores it after the file, and Git Bash rewrites a /regex/ into a file path.
- Kind: command
- About: scripts/node-test.mjs, scripts/run-page-tests.mjs
- Noted: 2026-12-28, implement-review

### The US English test reads only files git tracks (git ls-files), so check a new, unadded file for spelling by hand.
- Kind: how-it-works
- About: scripts/test-us-english.mjs
- Why: A new guide such as docs/xsi.md passes the test untested until it is added to git.
- Noted: 2026-12-19, implement-review, kept over the check

### To drive several launcher prompts in scripts/test-launcher.mjs, use runAtTerminal(): each prompt opens a new readline on stdin, so piping all answers at once loses every one after the first.
- Kind: how-it-works
- About: src/launcher/plan2code.js, scripts/test-launcher.mjs
- Why: Each launcher prompt opens a new readline, so piping all answers at once loses every answer after the first.
- Noted: 2026-11-15, implement-review

### To give the git board back after a two-card question, settle the answered card and _delete the unanswered one: settle refuses a card nothing was sent for, and one left open keeps the board locked.
- Kind: how-it-works
- About: src/web-console/notes/git.md, src/web-console/patches.mjs
- Noted: 2026-12-23, implement-review

### To tell a removed and remade folder from the old one, compare its creation time (birthtimeNs) as well as dev and ino: ext4 gives a new folder the inode number of one just removed.
- Kind: how-it-works
- About: src/web-console/board-watch.mjs
- Noted: 2026-12-31, review

### To trace a console session after the fact, read events.ndjson in its ~/.plan2code/console/sessions/<sid>/ folder: each open, post, submit and consume with its time, so a resume no agent ran shows.
- Kind: how-it-works
- About: src/web-console/
- Why: Today's stranded Review press was traced only this way: the desktop app had reopened a session the agent had already stopped.
- Noted: 2026-12-08, diagnose

### When a card in src/plan2code-deps.md changes (what it lists or asks), change the same card in src/web-console/notes/deps.md in the same edit: the console builds the card from the notes.
- Kind: correction
- About: src/plan2code-deps.md, src/web-console/notes/deps.md
- Why: A review fix widened the code-changes card in the prompt only, and the re-check found the notes still listing the old rows.
- Noted: 2026-11-14, implement-review

### With encoding buffer, git() in git-repo.mjs needs its input as a Buffer too: a string input makes execFileSync throw, and git() then reports it as a failed git call.
- Kind: how-it-works
- About: src/web-console/git-repo.mjs
- Noted: 2026-12-31, implement-review
