# Web console server
Paths: src/web-console/*.mjs, src/web-console/notes/**

### A console server can move to another worktree while it runs (open --resume from there), so anything it keeps per folder must follow sessionWorktree(), not read it once at start.
- Kind: how-it-works
- About: src/web-console/server.mjs
- Noted: 2026-12-31, implement-review

### A git diff the console runs passes -c diff.autoRefreshIndex=false: GIT_OPTIONAL_LOCKS=0 stops git status from rewriting .git/index, but not git diff.
- Kind: how-it-works
- About: src/web-console/git-diff.mjs
- Noted: 2026-12-28, implement-review

### A new exported function in src/web-console/board-store.mjs must also be called in the every-function test of scripts/test-board-places.mjs, on a kept board.
- Kind: convention
- About: src/web-console/board-store.mjs, scripts/test-board-places.mjs
- Why: Two exports added without it left that test failing for a later phase to find.
- Noted: 2026-12-31, implement-review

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

### git check-ignore refuses git's --literal-pathspecs option, so a call that asks which files are ignored must leave that option out.
- Kind: command
- About: src/web-console/project-files.mjs
- Noted: 2026-12-31, implement-review

### To give the git board back after a two-card question, settle the answered card and _delete the unanswered one: settle refuses a card nothing was sent for, and one left open keeps the board locked.
- Kind: how-it-works
- About: src/web-console/notes/git.md, src/web-console/patches.mjs
- Noted: 2026-12-23, implement-review

### To tell a removed and remade folder from the old one, compare its creation time (birthtimeNs) as well as dev and ino: ext4 gives a new folder the inode number of one just removed.
- Kind: how-it-works
- About: src/web-console/board-watch.mjs
- Noted: 2026-12-31, review

### With encoding buffer, git() in git-repo.mjs needs its input as a Buffer too: a string input makes execFileSync throw, and git() then reports it as a failed git call.
- Kind: how-it-works
- About: src/web-console/git-repo.mjs
- Noted: 2026-12-31, implement-review
