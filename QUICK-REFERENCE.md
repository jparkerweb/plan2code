# Plan2Code Quick Reference

## Before you start

- **Node.js 18 or newer** (22 or newer if you install Claude Code with npm). Check with `node --version`. No Node? Get it from [nodejs.org](https://nodejs.org/) (the LTS download), or run `winget install OpenJS.NodeJS.LTS` on Windows, `brew install node` on macOS, or use `nvm` on Linux. Then open a new terminal.
- **Git.** Check with `git --version`. The installer is fetched from GitHub with Git, and without it npm stops with `spawn git ENOENT`. No Git? Get it from [git-scm.com](https://git-scm.com/downloads), or run `winget install Git.Git` on Windows, `brew install git` on macOS, or use your package manager on Linux. Then open a new terminal.
- **Start from your project.** Open your terminal in the project you want to work on (`cd` into it) before you run anything. Plan2Code works on the folder you start it in.
- **Ways in.** `plan2code` (Claude Code, Devin or Codex), or type `/plan2code` in your agent (`$plan2code` in Codex).
- **No agent yet?** Install Claude Code, Codex or Devin first, or let the `plan2code` command's setup page walk you through it.

## Launch

The web console is the main way in: a local page where questions, documents, build progress and sign-offs live.

| How                       | Command                              | What happens                                                                           |
| ------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------- |
| From your project (shell) | `plan2code`                          | Opens Claude Code, Devin or Codex on the dashboard (`--cli claude` / `devin` / `codex` to choose) |
| Inside any agent          | `/plan2code` (`$plan2code` in Codex) | Opens the dashboard: a card for every skill, launched on the same page                 |
| Install                   | `npx --allow-git=all git+https://github.com/jparkerweb/plan2code.git#release` | Installs the skills and the `plan2code` command (to update, run `plan2code update`; re-running the install command also works, and removes nothing) |
| Update                    | `plan2code update`                   | Updates the skills, command, app and status line from the newest slim install ref, with no menu (metrics and the bot only from a git checkout: `node install.js`); never uninstalls anything. Roll back with `plan2code update --tag vX.Y.Z`; use `--main` only for full-source development |
| Uninstall                 | `plan2code uninstall`                | Removes the skills, command, app and dev tools after a Y/N; then asks whether `~/.plan2code/` (your canvas boards, notebooks, handoffs, settings) goes too. `--yes` skips the questions and keeps your data, `--purge` deletes it |
| Straight into a skill     | `/plan2code-1-plan --web` (any step) | Opens the page for this session, whatever your saved default                           |

The install command always opens a menu. Back at your prompt with no output at all? npm could not reach the repository and hid the reason: run `git ls-remote https://github.com/jparkerweb/plan2code.git` to see it (usually the network, a proxy or the VPN).

Pick a skill on the dashboard and the same page becomes that session. Details: [.readme/web-console.md](.readme/web-console.md) · worked example: [.readme/walkthrough.md](.readme/walkthrough.md).

The **Notebook** icon in the top bar opens a private scratch pad for the folder you are in (Markdown and pictures, kept in `~/.plan2code/notepads/`); the agent reads a tab only when you send it by starting a skill from that tab, or by using **Send to board**, which copies it to a canvas board the agent can read.

**Desktop app:** the installer also offers a window with the dashboard and your agent's terminal side by side; once installed, `plan2code` opens it.
`plan2code --classic` keeps the agent in your terminal instead.
The **Implementation Loop** (app only) builds every remaining phase of a spec unattended, one fresh agent per phase: [docs/desktop-app.md](docs/desktop-app.md).

## Commands

Every command below is what a dashboard card runs. Typed on its own, each one starts in your saved default (terminal or web console); with none saved, it asks each time.

| Step       | Command                       | Input           | Output                                                                                                        |
| ---------- | ----------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------- |
| —          | /plan2code                    | None            | Web console dashboard — a menu of every skill below, launched on the page                                     |
| Init       | /plan2code-init               | None            | AGENTS.md file                                                                                                |
| Update     | /plan2code-init-update        | AGENTS.md       | Updated AGENTS.md                                                                                             |
| 0          | /plan2code-0-pathfinder       | A foggy idea    | pathfinder/map.md *or* GitHub Issues + PLAN-DRAFT-<date>.md                                                   |
| quick      | /plan2code-quick-task         | Requirements    | A short plan, then the change built (standalone, not a pipeline step)                                         |
| review     | /plan2code-review             | Scope guidance  | Review findings + fixes                                                                                       |
| 1          | /plan2code-1-plan             | Requirements    | PLAN-CONVERSATION-<date>.md + PLAN-DRAFT-<date>.md                                                            |
| 1b         | /plan2code-1b-revise-plan     | Specs + changes | Updated specs                                                                                                 |
| 2          | /plan2code-2-document         | PLAN-DRAFT.md   | overview.md + Phase files                                                                                     |
| 3          | /plan2code-3-implement        | overview.md     | Implemented code                                                                                              |
| 3+review   | /plan2code-3-implement-review | overview.md     | Reviewed implementation ready for approval (alternative to `/plan2code-3-implement`)                          |
| 4          | /plan2code-4-finalize         | overview.md     | Archived specs                                                                                                |
| handoff    | /plan2code-handoff            | Conversation    | Self-contained handoff doc, saved in `~/.plan2code/handoffs/` and listed on the dashboard to pick up         |
| xray       | /plan2code-xray               | An area, or none | An explanation citing files and commits, or `ARCHITECTURE-BRIEF-<date>.md` with the rough spots you picked |
| diagnose   | /plan2code-diagnose           | A bug, or none  | `DIAGNOSIS-<date>.md` with the cause and its evidence, then Quick task (or Plan for a big fix) to fix it |
| pr-prep    | /plan2code-pr-prep            | Your branch     | A readiness verdict (Ready, Ready with notes, Not ready) and a PR description to copy; no commits, no push |
| test       | /plan2code-test               | An area, or none | New unit and integration tests in the project's style, run; a bug handed to Diagnose; no source changes |
| dead-code  | /plan2code-dead-code          | A folder, or none | Findings labeled Safe, Check first or Warning, then only the removals you pick, checked by the tests and build; no commits, no installs |
| ui-prototype | /plan2code-ui-prototype     | A screen or flow, or none | One page of several versions with live dials, your pick pasted back; `prototypes/<name>.html` and `.md` in a spec on a yes; no code changes |
| deps       | /plan2code-deps               | Your manifests  | Each update labeled Safe, Check first or Warning, then only the ones you pick applied in batches with your checks after each; a ticked Warning writes `UPGRADE-<date>.md`; no commits |
| changelog  | /plan2code-changelog          | Your branch     | `CHANGELOG.md` entries and the `package.json` version, from the default branch's latest version |
| git        | /plan2code-git                | Your repo       | Commits (`<subject>` / `AI Assisted`), branches, pull with conflict help, push, publish                       |
| themes     | /plan2code-themes             | Words or a picture, or a theme file | A theme saved in `~/.plan2code/themes/` (checked, previewed live first), or a `<name>.plan2code-theme.json` exported to Downloads or imported back |

**Terminal or console, remembered:** until you save a default, each skill asks whether you want the web console or the terminal; say "make the terminal (or web console) my default" and every skill in every project starts there. Add `--web` or `--terminal` to override it for one session, or say "web console" or "terminal" to switch mid-session. Nothing is lost either way: same questions, same gates, same files under `specs/`.

## File Structure

```
specs/
└── <feature-name>/
    ├── pathfinder/                   # From Step 0 (optional, if charted locally)
    │   ├── map.md                    #   the map: destination, decisions, fog
    │   ├── questions/NN-<slug>.md    #   one decision question per file
    │   └── briefs/brief-<date>.md    #   on-demand plain-English decision briefs
    │                                 #   (GitHub Issues backend: map issue + sub-issues instead)
    ├── prototypes/                   # From Prototype a screen (saved on a yes)
    │   └── <name>.html + <name>.md   #   the page, and the choice it made
    ├── PLAN-DRAFT-<date>.md          # From Step 1 (verified plan)
    ├── PLAN-CONVERSATION-<date>.md   # From Step 1 (conversation log)
    ├── DIAGNOSIS-<date>.md           # From Diagnose a bug
    ├── UPGRADE-<date>.md             # From Update dependencies (a ticked Warning)
    ├── overview.md                   # From Step 2
    ├── phase-X.md                    # From Step 2
    └── LOOP-SUMMARY-<date>.md        # From the Implementation Loop (desktop app)

specs--completed/                     # After Step 4
└── <feature-name>/                   # Archived specs

.plan2code/                           # Saved with the repository: the project's lessons and the Learning switch
```

Note: `<date>` uses YYYYMMDD format (e.g., `20250204`)

## Key Rules

- Keep sessions short: fresh console session when the meter turns red, and before a big plan or build step
- ONE phase per conversation (but parallel phases can run in separate instances)
- Approve phases on the sign-off card (or reply "approved" in the terminal)
- 90% confidence required before planning completes
- Never look in `specs--completed/` (it's archived specs)

## Phase Status

| Checkbox | Status | Meaning |
|----------|--------|---------|
| `[ ]` | Pending | Not started |
| `[/]` | In Progress | Agent working (or paused) |
| `[x]` | Complete | Approved |
| `[!]` | Blocked | Couldn't be done; the line says why and what you need to do |
| `[?]` | Assumed | Couldn't be verified, assumed complete; check it |

## Parallel Execution

When phases have no file conflicts or dependencies, they can run simultaneously:

1. Documentation Mode auto-detects parallel-eligible phases
2. Implementation Mode asks which phase to take (a card on the web console), with the status of each
3. Run multiple `/plan2code-3-implement` instances on different phases
4. `[/]` status shows which phases are actively being worked on

## Quick Troubleshooting

| Issue                  | Solution                                         |
| ---------------------- | ------------------------------------------------ |
| Lost context mid-phase | Attach spec files, say "resume from Task X.Y"    |
| Wrong phase started    | Say "abort", start correct phase                 |
| Need to change plan    | Use `/plan2code-1b-revise-plan`                |
| Multiple spec folders  | Specify which: "Continue with specs/user-auth/"  |
| Need AGENTS.md file    | Use `/plan2code-init` to generate one          |
| Update AGENTS.md       | Use `/plan2code-init-update` after sessions    |
| Run phases in parallel | Check Parallel Execution Groups in overview.md   |

## Workflow Decision

```
New to a project?
└── /plan2code-init → Generate AGENTS.md for project-specific guidance

Learned something during a session?
└── /plan2code-init-update → Add learnings to AGENTS.md

Too foggy to plan? (big idea, don't yet know what the questions are)
└── /plan2code-0-pathfinder → chart it, clear one decision at a time
    ├── continue-or-stop menu between decisions; fresh session recommended after ~3
    └── then → /plan2code-1-plan (resumes at Phase 4)

Is it a quick, small task?
├── Yes → /plan2code-quick-task (standalone)
└── No → /plan2code-1-plan (full workflow)
         ├── /plan2code-2-document
         ├── /plan2code-3-implement (repeat per phase)
         │   └── OR: /plan2code-3-implement-review (review gate before approval)
         └── /plan2code-4-finalize

Need to revise mid-implementation?
└── /plan2code-1b-revise-plan
```
