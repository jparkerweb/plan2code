# Skill scripts
Paths: src/skill-scripts/**, scripts/test-skill-scripts.mjs, scripts/skill-script-helpers.mjs

### A skill script's --help text must contain an Exit: line listing its exit codes; test-skill-scripts.mjs fails on any script a SKILL.md runs whose help lacks it.
- Kind: convention
- About: scripts/test-skill-scripts.mjs
- Why: The Themes script's help said Exit codes: and test-skill-scripts.mjs failed once the prompt named the script.
- Noted: 2026-12-06, implement-review

### A Visual Overview picture that needs a card field beyond the envelope lists it in its fields.cardFields (read by checkData in overview-data.mjs) and type-checks it in its own cards rule.
- Kind: convention
- About: src/skill-scripts/overview-data.mjs, src/skill-scripts/overview-xray.mjs
- Why: checkData refuses any card field not in the envelope list as unknown, so a picture's own field (the Explain picture's outside) is refused before its rule runs.
- Noted: 2026-12-07, implement-review

### Overview cards are laid out in px and drawn in rem (CARD_H 172 px is 10.75rem), so check a card layout change at a 125% root font; text spilling into padding does not raise scrollHeight.
- Kind: how-it-works
- About: src/skill-scripts/overview-page.mjs
- Noted: 2026-12-06, implement-review
