> Pathfinder planning note - decisions, not implementation work. Archive with the spec; do not delete.

# Codebase context

Type: legwork · AFK
State: resolved
Blocked by: none
Claimed: none
Resolved: 2026-12-05
Locked: no

## Question

What does this codebase already provide, constrain and forbid for a Visual Overview button that has the agent draw a self-contained HTML and SVG infographic of a cleared Pathfinder map or a Plan draft and open it in a new tab? Establish the sign-off screens, how a page button reaches the agent, how an HTML page opens, where it could be kept, and the size budgets the prompts and notes live under.

## Evidence

## Answer

### Directory structure

- `src/plan2code-0-pathfinder.md`, `src/plan2code-1-plan.md` (+ their `-references/` folders): the skill prompts that own the two sign-off moments.
- `src/web-console/`: the console server (`routes.mjs`, `sessions.mjs`, `patches.mjs`, `pointers.mjs`, `open-link.mjs`, `cmd-post-wait.mjs`), the agent-facing docs (`console.md`, `console-*.md`, `notes/<workflow>.md`) and the page (`public/index.html`, `public/screens/*.js`, `public/styles/*.css`).
- `src/skill-scripts/`: shared Node scripts shipped into skills (`ui-prototype.mjs` already writes and opens standalone HTML pages).
- `plan2code-app/`: the Tauri desktop app; its webview hosts the console page.

Untouched by this destination: `plan2code-loop/`, `plan2code-metrics/`, the Activities games, the status line.

### Key components

| Component | Path | What it does today |
|---|---|---|
| Write a brief button | `public/index.html` `#btn-brief`; `public/screens/docs.js` `renderBriefButton()` (~line 112), `sendBrief()` (~line 62) | Pathfinder-only top-bar button; posts `/submit` with `actions:[{i:"__brief",...}]`. The model for a page-to-agent button with no hop. |
| `__` action passthrough | `cmd-post-wait.mjs` `sessionActions()`, `HOP_ACTIONS` | Every `__name` action reaches the agent as a `session` entry; only hopping ones are listed in `HOP_ACTIONS`. |
| Pointers | `pointers.mjs` `pointersForSend()` | Adds a topic file to `read` for some actions; `__brief` adds none. |
| Prototypes tab | `public/screens/docs.js` ~335-377; `routes.mjs` `/open-prototype`; `sessions.mjs` `prototypesDir()`, `PROTOTYPE_NAME_RE` (line 625) | Lists `specs/<spec>/prototypes/`; an `.md` reads in place, an `.html` opens in the default browser via `open-link.mjs` `openFile()`. Path is checked to be a bare file directly in that folder. |
| `ui-prototype.mjs open` | `src/skill-scripts/ui-prototype.mjs` `cmdOpen()` ~line 432 | Opens an `.html` in the drafts folder or under `specs/` in the default browser with no shell; reports why not on SSH, containers or `NO_BROWSER`. |
| Off-page links in the app | `public/screens/core.js` ~2544-2560, `/open-link` | The app's webview opens no windows; links go through `/open-link`, http and https only. |
| Doc blocks | `console-docs.md` | Kinds: `md`, `file`, `image` (PNG, JPEG, WebP only; SVG refused), `diff`. No HTML or SVG block. |
| Themes | `public/styles/tokens.css` | Light and dark themes as CSS variables; the console has an accent and layout looks (`looks.json`). |

### Patterns and conventions

- Page buttons that ask the agent for work are no-hop `__name` actions with a plain-language `reply`; the agent answers by posting a patch (Write a brief posts a `file` block in doc `brief`).
- Deterministic steps are skill scripts (JSON on stdout, exit codes, tests against the built `skills/` tree); judgment stays in prose.
- The server never writes into a project; skills and their scripts do the writing.
- Standalone HTML pages already exist as a pattern: UI Prototype drafts in `~/.plan2code/prototypes/<project key>/<name>/` (30-day expiry) and saved pages in `specs/<spec>/prototypes/`.
- Agent-facing docs are a card plus pointers, held to byte budgets in `npm test`.

### Integration points

- The console server on `127.0.0.1` (CSP on the page: `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:`), so an infographic cannot be shown inside the console page with inline styles; a separate page opened in a browser has no such limit.
- The OS default browser through `rundll32` / `open` / `xdg-open` (no shell).
- The desktop app: no new windows from the webview; only http(s) links leave it.

### Technical debt in the blast radius

- No HTML or SVG doc kind, so the console cannot show an infographic inline today.
- `/open-prototype` accepts only files directly in `specs/<spec>/prototypes/`, so an overview kept elsewhere needs a new route or a new allowed folder.
- No diagram or SVG generation exists anywhere in the skills (only prose "diagram if beneficial" lines in Plan and Pathfinder's handoff).

### System boundaries

Owned: a button (or buttons) on console screens, the agent's drawing step in the Pathfinder and Plan skills, where the page is written and how it opens. Not owned: Pathfinder's map format, Plan's PLAN-DRAFT format, the console's CSP for its own page.

### Size budgets

- Skill prompts under 20,000 chars (`scripts/validate-char-count.js`): Pathfinder 15,907, Plan 16,404.
- Console notes budgets (`scripts/test-console-wire-budgets.mjs`): `notes/pathfinder.md` 2,622 (about 124 left), `notes/plan.md` 1,023 (about 50 left); `console.md` 9,800 (about 32 left). Any new agent instructions likely live in a new reference or notes file with its own budget line.

### Gaps

- Whether the markdown renderer sanitizes HTML in `md` blocks was not checked.
- How long a large SVG infographic takes an agent to write, and how reliably, is unknown.

**Gist:** A Write-a-brief-style no-hop `__` action and the Prototypes tab's open-in-default-browser path already exist; the console page cannot show inline-styled HTML (strict CSP, no HTML or SVG doc block), the app opens no windows, and the Pathfinder and Plan notes have almost no byte headroom.

## Evidence

- `src/web-console/public/screens/docs.js` (brief button, Prototypes tab), `src/web-console/routes.mjs` (CSP line ~300, `/open-prototype`), `src/web-console/sessions.mjs` (line 625), `src/web-console/open-link.mjs`
- `src/skill-scripts/ui-prototype.mjs` (`launch`, `openable`, `cmdOpen`)
- `src/web-console/console-docs.md`, `scripts/test-console-wire-budgets.mjs`, `scripts/validate-char-count.js`
