# Architecture: XSI
> Part of [AGENTS.md](../AGENTS.md) and the [layout, prompts and install](./AGENTS-architecture-install.md) file: project guidance for AI coding agents.

XSI (experimental) is a second Tauri program that runs a person's own agent on their projects on a schedule, with nobody watching. A run goes: pick an idea, Pathfinder, Plan, Document, the Implementation Loop, Finalize, and lands on the project's `XSI` branch, where the person approves or rejects it. Crate `plan2code-xsi` in `plan2code-app/xsi/`, a workspace member that uses the app's library (`plan2code_app_lib`) where it stands. User guide: [docs/xsi.md](../docs/xsi.md).

## Never tailor to one agent

XSI works with any agent in the list. Nothing in `src/` or `rules/` may branch on an agent's id or name, call a model "the strongest", or depend on a system prompt option or a skill only one agent has. A difference between agents goes in the optional `unattended` part of the agent's entry (`src/launcher/agents.json`, or the person's `~/.plan2code/agents.json`), read by `agent_entry.rs`, and every field of it needs a plain fallback for an agent that lacks it. Its fields cover starting without connected services, starting read-only, the trust question, usage-limit messages, usage figures, "folder not trusted" messages and `triedOnWholeRuns` (set only after a whole run finished with that agent). One list of names exists in code: `KEPT_PERSON_SETTINGS` in `agent_runner.rs`, the person's own sign-in and shell variables that survive the scrub of inherited `PLAN2CODE_*` and `CLAUDE*` variables.

## Modules (`plan2code-app/xsi/`)

Each `.rs` file opens with a `//!` comment that says what it does; read it before changing the file.

| Area | Files in `src/` |
|------|-----------------|
| Entry and window | `main.rs` (tray, single instance, start at sign-in, notifications, `--hidden`, `--remove-copies`, and `--add-project` / `--run` for trials and tests), `lib.rs`, `commands.rs` (what the window calls), `actions.rs` (what a press does), `views.rs` (read-only data for the pages), `lifecycle.rs`, `quitting.rs` (closing hides; only Quit ends), `notify.rs` |
| Settings and state | `store.rs` (safe JSON writes, `schema` numbers, a broken file moved aside), `settings.rs`, `schedule.rs`, `line.rs` + `line/tests.rs` (which run may start; `decide` is pure), `scheduler.rs` (ticks once a minute and after each event, one thread per run), `clock.rs` |
| Projects and git | `git.rs` (the only place XSI calls git: time limit, never prompts), `project_check.rs`, `project_copy.rs` (the lasting worktree), `try_copy.rs` (the throwaway copy a person tries before judging a run), `main_branch.rs`, `rebuild.rs` (makes `XSI` again before each run), `repair.rs`, `approve.rs`, `reject.rs`, `send.rs` (push and pull request, on a press), `remove.rs`, `outside.rs` (what changed in the person's own folder) |
| Agents and safety | `agent_entry.rs`, `agent_runner.rs` (one agent per step in a hidden terminal), `agent_test.rs`, `screen.rs`, `usage.rs`, `safe_env.rs` (every push address rewritten to one that goes nowhere), `guard.rs`, `checks.rs`, `door.rs` |
| Release | `update.rs` (no run starts while XSI and the skills differ in version) |
| `src/run/` | `mod.rs`, `prompts.rs` (the rules file and first prompts), `steps.rs` (the step driver; a step is done only when the agent said done and Plan2Code's own script check passes), `idea.rs`, `infographic.rs` (the picture of the idea, see below), `answers.rs` (challenger and answers), `loop_host.rs`, `retry.rs`, `ending.rs` (the only way a run ends, seven `EndKind`s), `record.rs` (`run.json`); `../run_log.rs` is the log |

Outside `src/`:

- `ui/`: the window, plain ES modules with no build step (`app.js`, `api.js`, `dom.js`, `screens/`). `scripts/vendor.mjs` fills the gitignored `ui/vendor/` with xterm, the console's `tokens.css`, fonts and difference view (`diff-parse.js`, `diff-view.js`, `diff.css`); `ui/diff-stubs/` stands in for what that view imports, so a new import in `diff-view.js` needs a stub and a line in `vendor.mjs`.
- `scripts/xsi.mjs`: the agent's command (`done`, `failed`, `ask`, `decide`, `check`, `save-status`), built into the program and written to `tools/` at run time. `scripts/theme.mjs` (also built in) reads the console's picked theme.
- `rules/rules.md`: the rules for a run with nobody there, built into the program; each run gets a filled-in copy (models by step, path of `xsi.mjs`), and every first prompt names it.
- `tests/`: integration tests with a pretend agent and throwaway git folders (`common/git_fixture.rs`); they build the `fake-agent` crate themselves. The window pages have browser tests in `scripts/test-xsi-window-setup.mjs` and `scripts/test-xsi-window-runs.mjs`.

## Rules that keep work safe

- **A repository inside the copy** (`guard.rs` `NestedRepo`, `project_copy.rs` `open_nested_repos`): git would commit only its commit's id. The guard refuses it; a save turns it into ordinary files first. Every `add -A` of XSI's goes through `add_all_but` or runs after the guard.
- **Canvas boards** are not changed in a run: `guard::put_back_boards` restores them from the copy's HEAD before a commit and the run notes it; `commit_changes` adds with `board_files::EXCLUDE` and unstages any board.
- **Deleting a copy**: its work is saved first and `.git` goes last, so a delete that stops halfway can be tried again. A copy without `.git` is repaired (`has_git_file`) before any git call in it, since git would look for a repository above. One git no longer lists is never deleted while it holds files, and a `git worktree list` that fails is an error, not an empty list (`listed_worktrees`).
- **The saved spec** (`save_spec_copy`) is taken only while the copy is on `XSI`, before a run's work leaves the branch, and never loses a folder the copy no longer has. A phase whose commit is not on `XSI` is not built; one committed as the loop ends is noted from the loop's report (`reported_commits`), and one marked done but never noted is opened again (`all_built`). A phase that starts over gets its ticks and summary taken back (`started_over`), since its code was put aside. For history questions a decision hangs on, use `git::is_ancestor`: `git::yes` reads any failure as a no.
- **A usage limit or a stop is no verdict**: not on the agent's short test (`NotReady::AtLimit`), a repair (`StopsAtLimit`) or a challenge (`NotAsked`). The run waits and does that part again.
- **A run whose end cannot be written** is ended by `end_again` or, before any rebuild, by `take_left_work_off`: Finished when its last commit is there, unless something got out (`got_out` in `run.json`, saved first). A late end never moves the branch once a later run was built on it (`later_run_built`) and never undoes what the person decided (`join_stack` joins once).
- **Commits no run knows** (a project removed and added again) are kept under `refs/xsi/<project>/branch/` before `XSI` moves (`keep_unknown`); mains it was built on (`mains.json`) are the person's own and do not count.
- **A damaged file** stays an error until it is dealt with (`check_not_lost`): only its first reader would hear of it otherwise.
- **The infographic** (`infographic.rs`) is drawn in `scheduler.rs` after the last commit and before the run ends, once: `infographic` in `run.json` says it was tried, so a run that carries on after Stop, Quit or a kill draws only when that is not there. It never fails a run, and it does not wait out a usage limit. The agent works in the run's `drawing/` (its own git repository), and its time is a `StepTry` of Finalize pushed directly, not through `begin`, which would count another try. `problems()` refuses a page that would show with parts missing; what makes it safe is the frame (`sandbox="allow-same-origin"` with no scripts, under the window's CSP). Same origin only lets the page hear Esc inside the frame: never add `allow-scripts` beside it.
- **Main's checks** (`checks.rs` `MainChecks`): `checks.json` holds what they were made with (`made_with`). A failure counts for an hour, and a main that did not build is not saved. A run keeps its own result (`on_main` in `run.json`) and does not look again when it carries on: a setup that fails for a passing reason would end it partway.
- **"Is it there?" before a delete** is asked with `ls-tree`, never `cat-file -e`: `git::yes` reads a failed call as "no", and a file nobody could look up would be removed.
- **Slow git calls**: one that fills a whole folder goes through `git::fill` (`FILL_LIMIT`, 30 minutes); the rest keep the normal limit.
- **A try copy** (`try_copy.rs`) is a detached worktree at the run's `stack.head`, never XSI's lasting copy and never a branch, and nothing done in it is read back. It is removed at the command layer when the run is approved or rejected, on Remove copy, and by the sweep on start; a folder in use is reported, not forced.
- **The running step is announced when it changes** (`LineBook::set_step`, written only on a change; `watch_runs` in `main.rs` sends `xsi-changed` right then), so the Run going tab never shows a step that is over; the record keeps `bar_high` so the bar never drops.
- **Work pressed in the window** counts like a run for Quit and for an update: wrap a slow press in `Scheduler::working` (a `Hold` has it built in).

## Files on disk (`~/.plan2code/xsi/`)

`PLAN2CODE_XSI_HOME` moves the folder, for tests. The running program drops it with the other `PLAN2CODE_*` variables before it starts anything; only `--remove-copies` and the installer honor it.

| Path | What it holds |
|------|---------------|
| `app.json`, `line.json` | app-wide settings; turns waiting, runs going and carrying on, limits, pauses |
| `door.json` | the door's port and key, only while XSI runs |
| `agent-tests.json`, `update.json`, `update.log` | short agent test results per version; the daily release check; Update's output |
| `bin/` | the program (the only folder install, update and removal of the program touch) |
| `tools/` | `xsi.mjs`, `theme.mjs` |
| `copies/<project>/` | the lasting worktree (the copies folder can be moved); short-lived `.approve/`, `.approve-repair/`, `.repair/`, `.checks/` worktrees sit beside it, and `.try/<project>-run-<n>/` is a try copy that lives until its run is judged |
| `checks/`, `probes/` | the guard's per-run check files; throwaway folders for the agent test, suggestions, approval and the usage-limit probe |
| `projects/<name>/project.json` | the project's settings |
| `projects/<name>/log.json`, `leftovers.json`, `checks.json` | the log; ideas kept and ideas that ended; the last checks on plain main |
| `projects/<name>/runs/numbers.json` | run numbering |
| `projects/<name>/runs/<number>/try.json` | where the run's try copy stands (`path`, `head`, `state`, `setupCommand`, `includes`, `started`), while one exists |
| `projects/<name>/runs/<number>/` | `run.json`, `rules.md`, `prompts/<step>.md` (a first prompt over `PROMPT_LIMIT`, too long for a command line; a read-only agent's goes in `specs/_xsi/` of the folder it works in, while it runs), `answers.md` and `answers.json`, `challenges/<n>.json`, `specs/` (copy after each step), `infographic.html`, `drawing/` (while it is drawn), `screens/<step>.raw`, `usage/`, check outputs |

Outside that folder: the `XSI` branch and `xsi-*` approval branches in the project, `refs/xsi/` (commits of rejected, set-aside and failed runs, unfinished work, `server-main`), and the system's start-at-sign-in entry. Cleanup in the console keeps `xsi` (`KEPT_PLAN2CODE_ENTRIES` in `sessions.mjs`).

## The local door (`door.rs`)

A `TcpListener` on 127.0.0.1, random port, no web library. Every call is a JSON `POST` with the `x-xsi-key` header; a request with an `Origin` header is refused.

| Key | Given to | Calls |
|-----|----------|-------|
| agent key, per run (`XSI_DOOR`, `XSI_KEY` in its environment) | the run's agents, through `xsi.mjs` | `ask`, `decide`, `done`, `failed` |
| check key, per run (read from a file, never the environment) | the loop's quick check, `xsi.mjs check` | `check` |
| the door's key, in `door.json` | the installer (`src/installer/xsi.js`), the app (`xsi_busy.rs`) | `status`, `finish-then-quit`, `quit-now`, `keep-running`, `busy` (`folder` and `commonDir`) |

The installer and the app wait two seconds at most; no answer means "XSI is not running" and they carry on as without XSI.

## How the loop is hosted (`run/loop_host.rs`)

XSI runs the app's own Implementation Loop from the library, with no window: per run one `AnnounceServer` (so the loop learns which console session is its phase) and one `AgentManager` for the copy, whose `Screen` answers the Windows cursor query and the agent's trust question. The `LoopSetup` is made in memory (`loop_setup()`: review with 2 extra rounds, Smart pick, commit, guess on questions, 20 silent minutes, no retry of the loop's own, the guard as quick check) and never read from or written to `loop-setup.json`. What XSI adds goes through `loop_driver::HostOptions`, off by default and never saved: one `prompt_line` naming the rules file, `warnings_go_on` (a phase refused only for leftover Warnings goes on, marked "Check this"), and `library_host` (the loop is driven from the library, so a stopped agent is never offered again for New Session). The end reason comes back as `LoopStateEvent::ended` (`LoopEnded`). The loop builds, reviews and commits each phase; XSI follows from outside, saving the spec copy and `run.json` after each, and does the retries itself (`retry.rs`). A pretend agent in tests plugs in through `BuildOptions::on_agent`.

## Existing code changed for XSI

A change here must leave Plan2Code behaving the same with XSI absent. The pinned tests in `loop_driver.rs` hold the loop's prompts, decisions, commits and saved setup.

| Where | Change |
|-------|--------|
| `src-tauri/src/loop_driver.rs`, `phase_rounds.rs`, `loop_report.rs` | `HostOptions`, `judge_for_host`, the end detail; the loop reports file locked while written, each save through a temporary file of its own (`temp_beside`) |
| `src-tauri/src/agents.rs`, `agent_manager.rs` | `effort_args` public; line breaks in an argument become one space on the `cmd` route; `process_id()` |
| `src-tauri/src/loop_mark.rs`, `xsi_busy.rs`, `versions.rs`, `main.rs`, `ui/app.js`, `ui/meter.js` | the loop mark, the busy notice, the update question ([desktop app](./AGENTS-architecture-desktop-app.md)) |
| `src-tauri/src/node_check.rs` | a folder already on PATH is not added again from the saved PATH (Windows) |
| `fake-agent/` | `SIGNAL`, `QUIET`, `LIMIT`, `TRUST` commands and `FAKE_AGENT_EXIT_AT_START` |
| `src/launcher/agents.json` | the optional `unattended` part |
| `install.js`, `src/installer/xsi.js`, `src/launcher/plan2code.js` | install, update, removal, `plan2code update --xsi after\|now` ([install](./AGENTS-architecture-install.md)) |
| `src/web-console/sessions.mjs` | Cleanup keeps `xsi` and the loop mark files |
| `scripts/check-versions.mjs`, `set-version.mjs`, `.github/workflows/app.yml`, `release-app.yml` | XSI carries the same version; CI builds it; release jobs `build-xsi` and `publish-xsi`, which `publish` does not wait for |

Checks: `cd plan2code-app && cargo test -p plan2code-xsi` (rows in the [Test map](./AGENTS-test-map.md)). A change to the app's library also needs `cargo test`, and CI's `cargo fmt --check` and `cargo clippy --workspace --all-targets -- -D warnings`.
