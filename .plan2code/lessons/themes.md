# Themes
Paths: src/web-console/themes/**, src/plan2code-themes-scripts/**, src/web-console/public/screens/theme-picker.js, src/web-console/cmd-theme.mjs

### A console command that writes a state patch outside an agent turn (theme default) checks only its own key, such as themeProblems(), never validate() on the whole state.
- Kind: convention
- About: src/web-console/cmd-theme.mjs
- Why: validate() refuses any state with an unanswered note on a card, so the way back to Default silently failed to reach the page.
- Noted: 2026-12-06, implement-review

### A theme half's ink-3 override never reaches lvl-0: resolveHalf() copies the DERIVED rows before applying overrides, so override lvl-0 with the same value whenever ink-3 is overridden.
- Kind: how-it-works
- About: src/web-console/themes/build.mjs
- Noted: 2026-12-06, implement-review

### meter.js accepts only #rrggbb or rgba(r, g, b, a) for scrim while the theme checker allows looser forms; appValues() in build.mjs must pass every see-through value through shellColor().
- Kind: how-it-works
- About: src/web-console/themes/build.mjs, plan2code-app/ui/meter.js
- Why: A see-through value that skips shellColor() is silently dropped by the app shell.
- Noted: 2026-12-06, implement-review

### The corner art place sits under the bottom action bar on build and question pages, hiding about its lower 70px: keep a corner figure's subject in the top half of its 160px box.
- Kind: how-it-works
- About: src/web-console/themes/build.mjs
- Noted: 2026-12-06, implement-review
