# Screenshots and CSS snapshots
Paths: scripts/capture-screenshots.mjs, scripts/css-snapshot.mjs

### A state class the page sets on <html> (art-turn, art-still) must stay out of snapshotNow()'s element key in scripts/capture-screenshots.mjs, or every css-snapshot key changes.
- Kind: convention
- About: scripts/capture-screenshots.mjs
- Why: Phase 6's art-turn class made css-snapshot --compare report 215,375 element-gone differences with no style changed.
- Noted: 2026-12-06, implement-review

### css-snapshot.mjs --compare prints only the first 200 differences; to check one property across all of them, take a fresh snapshot with --out and compare the two files.
- Kind: command
- About: scripts/css-snapshot.mjs
- Noted: 2026-12-06, implement-review

### In css-snapshot.mjs --compare, ignore a new <head> element, nudge animation offsets, Notebook tab ids and the 390px grow box behind an open dialog; judge a run by the body's styles.
- Kind: how-it-works
- About: scripts/css-snapshot.mjs, src/web-console/public/screens/cards.js
- Why: Those vary between runs, and the grow box sits about 1,000px off the baseline with the old style files too, so none is a style slip.
- Noted: 2026-12-06, implement-review
