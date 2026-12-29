# Installer
Paths: install.js, src/installer/**, scripts/bench-install-update.mjs, scripts/publish-install-refs.mjs, scripts/test-install-*.mjs, scripts/install-*.mjs

### A new src/installer/ module that install.js requires must join the file list npxCopy() copies in scripts/test-install-update.mjs, or every release redirect test fails.
- Kind: convention
- About: scripts/test-install-update.mjs, install.js
- Why: Adding skills-cli.js and canonical-skills.js failed five release redirect tests until npxCopy() copied them too.
- Noted: 2026-12-03, implement-review

### A script in src/<skill>-scripts/ ships by itself: never list it in that skill's scripts in SOURCE_PROMPTS (install.js), which names only shared scripts from src/skill-scripts/.
- Kind: convention
- About: install.js, src/plan2code-init-update-scripts/agent-memory.mjs
- Why: The build looks for every listed name in src/skill-scripts/ and fails when the skill's own script is not there.
- Noted: 2026-12-23, implement-review

### An install-ref fixture test checks each fixture's own root for cleanup, never a count of p2c-install-refs-* in the temp dir: other test files build fixtures in parallel.
- Kind: correction
- About: scripts/test-install-refs.mjs, scripts/install-ref-fixtures.mjs
- Why: The cleanup test counted the temp dir and failed once other test files built fixtures alongside it.
- Noted: 2026-12-03, implement-review

### An installer test points npm_config_prefix, APPDATA and LOCALAPPDATA at the temp HOME, or it writes real npm shims and sweeps the real VS Code and Crush folders.
- Kind: correction
- About: install.js, scripts/test-install-update.mjs
- Why: A piped --update test run repointed the real plan2code shims at a temp folder until they were fixed by hand.
- Noted: 2026-11-17, implement-review

### Give bench-install-update.mjs no --workdir whose path holds a UUID, since npm 12 redacts UUIDs in paths to *** and every isolated path breaks; the default temp workdir is safe.
- Kind: how-it-works
- About: scripts/bench-install-update.mjs
- Noted: 2026-12-03, implement-review

### release-app.yml rehearses only through a manual run with dry_run on; any other run, a GitHub pre-release included, ships the vX.Y.Z tag, the release branch and install-vX.Y.Z for good.
- Kind: how-it-works
- About: .github/workflows/release-app.yml, scripts/publish-install-refs.mjs
- Why: A pre-release for hand checks would have shipped 3.5.0 to everyone; the trial run gives the same files as artifacts.
- Noted: 2026-12-19, implement-review, checked 2026-12-20

### skills@1.5.x skips every agent link when skills add gets the canonical store as its source, so agentLinkSource() gives that pin the built skills/ folder.
- Kind: how-it-works
- About: src/installer/skills-cli.js, install.js
- Noted: 2026-12-03, implement-review

### The app's webview data sits outside ~/.plan2code, in Tauri's app_local_data_dir() on Windows and Linux (%LOCALAPPDATA%/com.plan2code.desktop); appWebviewDirs() in install.js lists it per OS.
- Kind: how-it-works
- About: install.js
- Noted: 2026-11-17, implement-review

### update() says Already on only when record, command, skills, console, app and XSI match; the app and XSI have their own versions in install.json, as any new piece that can stay old needs.
- Kind: how-it-works
- About: install.js
- Noted: 2026-12-04, quick-task, checked 2026-12-26

### While plan2code update runs, recordVersionHold in install.js keeps the old version in install.json; only a finished update stamps the new one, so a failed one retries instead of saying Already on.
- Kind: how-it-works
- About: install.js
- Noted: 2026-11-17, implement-review, checked 2026-12-26
