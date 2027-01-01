# Themes
Paths: src/web-console/themes/**, src/plan2code-themes-scripts/**, src/web-console/public/screens/theme-picker.js, src/web-console/cmd-theme.mjs

### A console command that writes a state patch outside an agent turn (theme default) checks only its own key, such as themeProblems(), never validate() on the whole state.
- Kind: convention
- About: src/web-console/cmd-theme.mjs
- Why: validate() refuses any state with an unanswered note on a card, so the way back to Default silently failed to reach the page.
- Noted: 2026-12-06, implement-review

### A new built-in theme also needs the theme count and names updated by hand in Help (index.html), README.md, src/plan2code-themes.md, AGENTS.md and AGENTS-architecture-console.md; no test checks them.
- Kind: convention
- About: src/web-console/themes/store.mjs, src/web-console/public/index.html, README.md
- Why: The tests pin the list and order in store.mjs only, so a stale count in Help or the docs ships unnoticed.
- Noted: 2026-12-23, quick-task

### A theme half's ink-3 override never reaches lvl-0: resolveHalf() copies the DERIVED rows before applying overrides, so override lvl-0 with the same value whenever ink-3 is overridden.
- Kind: how-it-works
- About: src/web-console/themes/build.mjs
- Noted: 2026-12-06, implement-review

### meter.js accepts only #rrggbb or rgba(r, g, b, a) for scrim while the theme checker allows looser forms; appValues() in build.mjs must pass every see-through value through shellColor().
- Kind: how-it-works
- About: src/web-console/themes/build.mjs, plan2code-app/ui/meter.js
- Why: A see-through value that skips shellColor() is silently dropped by the app shell.
- Noted: 2026-12-06, implement-review

### themeCard() in themes/store.mjs reads a checked theme, so a test hands it checkTheme(...).theme, never a raw theme object that leaves fonts out.
- Kind: correction
- About: src/web-console/themes/store.mjs, scripts/test-web-console-themes.mjs
- Why: A raw one-half theme passed to themeCard() threw on theme.fonts.headings and failed the themes suite.
- Noted: 2026-12-13, quick-task
