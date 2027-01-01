# XSI
Paths: plan2code-app/xsi/**

### A .gitignore pattern ending in / matches only real folders: git sees a folder symlink as a file, so on macOS and Linux it is untracked and git clean deletes it; a Windows junction counts as a folder.
- Kind: correction
- About: plan2code-app/xsi/tests/copy_and_guard.rs
- Why: A copy-and-guard test ignored conf/ and passed on Windows with a junction, but would fail on macOS and Linux where the link is cleaned away.
- Noted: 2026-12-18, implement-review

### A real plan2code-xsi ignores PLAN2CODE_XSI_HOME (main() scrubs PLAN2CODE_* first; only --remove-copies reads it before), so never run the binary in a check expecting a throwaway home.
- Kind: correction
- About: plan2code-app/xsi/src/main.rs
- Why: A hand check of --remove-copies with a scratch home removed the real XSI copy of a person's project.
- Noted: 2026-12-19, implement-review

### A test that plants a marker in a file XSI stores must keep it valid JSON: write_json (src/store.rs) moves an unparseable file aside as .broken and refuses to write.
- Kind: how-it-works
- About: plan2code-app/xsi/src/store.rs
- Why: A test that wrote plain text into a stored file saw the next save refused and the file moved aside.
- Noted: 2026-12-25, implement-review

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

### Tests under xsi/tests/ cannot reach agent_runner's crate-private fake_agent_tests: build fake-agent with env!("CARGO") and drive it through agent_runner::start_with.
- Kind: how-it-works
- About: plan2code-app/xsi/tests
- Noted: 2026-12-18, implement-review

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
