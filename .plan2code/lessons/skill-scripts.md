# Skill scripts
Paths: src/skill-scripts/**, scripts/test-skill-scripts.mjs, scripts/skill-script-helpers.mjs

### A module lessons.mjs imports must join the copy list of the p2c-lessons-alone test in scripts/test-script-lessons.mjs
- Kind: convention
- About: scripts/test-script-lessons.mjs, src/skill-scripts/lessons.mjs
- Why: That test copies a fixed list of files, so a new import fails it with a module not found error
- Noted: 2026-12-23, implement-review

### A new flag name in FLAG_PATTERNS (secrets.mjs) needs its words in FLAG_WORDS in src/web-console/public/screens/cards.js
- Kind: convention
- About: src/skill-scripts/secrets.mjs, src/web-console/public/screens/cards.js
- Why: Without them the lessons card says only that a lesson holds "something personal", not what.
- Noted: 2026-12-23, implement-review

### A skill script's --help text must contain an Exit: line listing its exit codes; test-skill-scripts.mjs fails on any script a SKILL.md runs whose help lacks it.
- Kind: convention
- About: scripts/test-skill-scripts.mjs
- Why: The Themes script's help said Exit codes: and test-skill-scripts.mjs failed once the prompt named the script.
- Noted: 2026-12-06, implement-review

### A Visual overview picture that needs a card field beyond the envelope lists it in its fields.cardFields (read by checkData in overview-data.mjs) and type-checks it in its own cards rule.
- Kind: convention
- About: src/skill-scripts/overview-data.mjs, src/skill-scripts/overview-xray.mjs
- Why: checkData refuses any card field not in the envelope list as unknown, so a picture's own field (the Explain picture's outside) is refused before its rule runs.
- Noted: 2026-12-07, implement-review

### Never import overview-data.mjs from overview-page.mjs, since it loads the picture modules, which need GLOSSARY_TAB from the page first; put helpers both need in overview-page.mjs.
- Kind: how-it-works
- About: src/skill-scripts/overview-page.mjs, src/skill-scripts/overview-data.mjs
- Why: The import loop fails as the modules load, and the only comment about it sits in overview-data.mjs.
- Noted: 2026-12-24, implement-review

### On Windows fs.mkdirSync with recursive: true returns a \\?\-prefixed path, so never compare its result with a path you built; note which folders are missing before the call.
- Kind: how-it-works
- About: src/skill-scripts/specs.mjs
- Noted: 2026-12-28, implement-review

### Overview cards are laid out in px and drawn in rem (CARD_H 172 px is 10.75rem), so check a card layout change at a 125% root font; text spilling into padding does not raise scrollHeight.
- Kind: how-it-works
- About: src/skill-scripts/overview-page.mjs
- Noted: 2026-12-06, implement-review
