# Test map
> Part of [AGENTS.md](../AGENTS.md) — project guidance for AI coding agents.

Which checks cover which files, read by PR Prep and Test (`test-map.mjs read` checks every path and command). Per-area web console suites and the new-skill checklist do not fit one row: see "Targeted tests first" in [Development Commands](./AGENTS-development-commands.md).

| Area | Paths | Run | Shared |
|---|---|---|---|
| Activities games | `src/web-console/public/activities/**`, `src/web-console/public/tones.js`, `src/web-console/public/music.js` | `node --test scripts/test-web-console-tones.mjs scripts/test-web-console-activities.mjs (every game test: npm run test:games, never part of npm test)` | no |
| Launcher | `src/launcher/**` | `node --test scripts/test-launcher.mjs` | no |
| Installer update | `install.js`, `src/installer/**`, `scripts/test-install-update.mjs` | `node --test scripts/test-install-update.mjs` | yes |
| Installer refs and end-to-end install | `src/web-console/update-check.mjs`, `src/launcher/plan2code.js`, `scripts/install-ref-fixtures.mjs`, `scripts/install-e2e-fixture.mjs`, `scripts/test-install-refs.mjs`, `scripts/test-install-e2e.mjs` | `node --test scripts/test-install-refs.mjs scripts/test-install-e2e.mjs scripts/test-launcher.mjs` | yes |
| Installer benchmark | `scripts/bench-install-update.mjs`, `src/installer/timing.js` | `node --test scripts/test-install-bench.mjs` | yes |
| Install-ref publisher | `scripts/publish-install-refs.mjs`, `.github/workflows/release-app.yml` | `node --test scripts/test-publish-install-refs.mjs` | yes |
| Dead Code script | `src/plan2code-dead-code-scripts/**`, `scripts/fixtures/dead-code/**` | `npm run build:skills && node scripts/node-test.mjs scripts/test-script-dead-code.mjs` | no |
| Update Dependencies script | `src/plan2code-deps-scripts/**`, `scripts/fixtures/deps/**` | `npm run build:skills && node scripts/node-test.mjs scripts/test-script-deps.mjs` | no |
| UI Prototype script and shell | `src/skill-scripts/ui-prototype*.mjs`, `src/plan2code-ui-prototype-references/**`, `scripts/fixtures/ui-prototype/**` | `npm run build:skills && node scripts/node-test.mjs scripts/test-script-ui-prototype.mjs scripts/test-ui-prototype-page.mjs` | no |
| Visual overview script | `src/skill-scripts/overview*.mjs`, `src/skill-scripts/map-read.mjs`, `scripts/fixtures/overview/**` | `npm run build:skills && node scripts/node-test.mjs scripts/test-script-overview.mjs scripts/test-overview-diagram.mjs scripts/test-overview-page.mjs scripts/test-script-pathfinder.mjs` | no |
| Visual overview on the console | `src/web-console/open-link.mjs`, `src/web-console/console-overview.md`, `src/web-console/patches.mjs`, `src/web-console/sessions.mjs`, `src/web-console/public/overviews.js`, `src/web-console/public/screens/overview.js` | `node scripts/node-test.mjs scripts/test-web-console-overviews.mjs scripts/test-web-console-prototypes.mjs && npm run test:page -- scripts/test-web-console-page-overview.mjs` | no |
| Themes | `src/web-console/themes/**`, `src/plan2code-themes-scripts/**`, `src/web-console/public/screens/theme-picker.js` | `node scripts/node-test.mjs scripts/test-web-console-themes.mjs && npm run build:skills && node scripts/node-test.mjs scripts/test-script-themes.mjs` | no |
| Lessons script | `src/skill-scripts/lessons.mjs`, `src/skill-scripts/secrets.mjs`, `src/web-console/learning.mjs` | `npm run build:skills && node scripts/node-test.mjs scripts/test-script-lessons.mjs` | no |
| Agent memory script | `src/plan2code-init-update-scripts/**`, `src/skill-scripts/secrets.mjs`, `src/launcher/agents.json`, `src/web-console/agent-lookup.mjs` | `npm run build:skills && node scripts/node-test.mjs scripts/test-script-agent-memory.mjs scripts/test-script-secrets.mjs scripts/test-agent-lookup.mjs` | no |
| Sorting card | `src/web-console/public/screens/cards/sort-card.js`, `src/web-console/public/styles/sort.css` | `npm run test:page -- scripts/test-web-console-page-sort.mjs` | no |
| Changes tab and script | `src/skill-scripts/changes.mjs`, `src/web-console/public/diff-parse.js`, `src/web-console/public/diff-view.js`, `src/web-console/public/styles/diff.css` | `npm run build:skills && node scripts/node-test.mjs scripts/test-script-changes.mjs scripts/test-web-console-diff-parse.mjs scripts/test-web-console-page-changes.mjs` | no |
| Learning on the console | `src/web-console/learning.mjs`, `src/web-console/public/screens/learning-row.js`, `src/web-console/public/styles/learning.css` | `node scripts/node-test.mjs scripts/test-web-console-learning.mjs scripts/test-web-console-page-learning.mjs` | no |
| Review Loop on the console | `src/web-console/review-loop-setup.mjs`, `src/web-console/notes/review-loop.md`, `src/web-console/public/screens/review-loop-setup.js`, `src/web-console/public/loop-parts.js`, `src/web-console/public/review-loop-end.js` | `node scripts/node-test.mjs scripts/test-web-console-review-loop.mjs scripts/test-web-console-loop.mjs && npm run test:page -- scripts/test-web-console-page-review-loop.mjs` | no |
| New Session spec carry | `src/web-console/spec-carry.mjs`, `plan2code-app/src-tauri/src/restart_brief.rs` | `node scripts/node-test.mjs scripts/test-spec-carry.mjs scripts/test-spec-carry-page.mjs` | no |
| Workflow prompts | `src/plan2code-*.md` | `node scripts/validate-char-count.js && node scripts/check-skill-table.mjs` | no |
| App smoke scripts | `plan2code-app/scripts/smoke-*.mjs` | `node scripts/node-test.mjs scripts/test-app-smoke-agent.mjs scripts/test-app-smoke-frame.mjs` | no |
| XSI installer | `src/installer/xsi.js`, `scripts/test-install-xsi.mjs` | `node --test scripts/test-install-xsi.mjs` | no |
| XSI window | `plan2code-app/xsi/ui/**`, `plan2code-app/xsi/scripts/theme.mjs`, `plan2code-app/xsi/scripts/vendor.mjs`, `src/web-console/public/diff-parse.js`, `src/web-console/public/diff-view.js`, `scripts/test-xsi-window-*.mjs` | `node scripts/node-test.mjs scripts/test-xsi-window-setup.mjs scripts/test-xsi-window-runs.mjs` | no |
| Loop push and wait | `plan2code-app/src-tauri/src/hosts.rs`, `plan2code-app/src-tauri/src/loop_line.rs`, `plan2code-app/src-tauri/src/loop_checks.rs`, `plan2code-app/fake-host/**`, `src/launcher/hosts.json` | `cd plan2code-app && cargo test -p plan2code-app --lib -- hosts loop_checks loop_line push_and_wait start_check` | no |
| XSI | `plan2code-app/xsi/**` | `cd plan2code-app && cargo test -p plan2code-xsi` | no |
| Desktop app | `plan2code-app/**` | `cd plan2code-app && cargo test` | no |
| Metrics | `plan2code-metrics/**` | `cd plan2code-metrics && npm test` | no |
| Bot | `plan2code-bot/**` | `cd plan2code-bot && npm test` | no |
| Git board | `src/web-console/public/git-*.js`, `src/web-console/public/screens/git-host.js`, `src/web-console/public/styles/git.css`, `src/web-console/git-repo.mjs`, `src/plan2code-git.md`, `src/web-console/notes/git.md` | `npm run build:skills && node scripts/node-test.mjs scripts/test-git-repo.mjs scripts/test-script-git.mjs scripts/test-web-console-git.mjs scripts/test-web-console-git-board.mjs scripts/test-console-wire-budgets.mjs && npm run test:page -- scripts/test-web-console-page-git.mjs` | no |
| Web console page shell and styles | `src/web-console/public/styles/**`, `src/web-console/public/index.html` | `npm run test:page -- scripts/test-web-console-page-layout.mjs` | no |
| Shared code | `install.js`, `src/web-console/public/skills.js`, `src/web-console/console.mjs`, `src/web-console/routes.mjs`, `src/web-console/static.mjs`, `scripts/*-helpers.mjs` | `npm test` | yes |
| Docs only | `**/*.md` | `node --test scripts/test-us-english.mjs scripts/test-line-endings.mjs` | no |
