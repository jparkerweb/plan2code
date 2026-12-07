# Skill scripts
Paths: src/skill-scripts/**, scripts/test-skill-scripts.mjs, scripts/skill-script-helpers.mjs

### A skill script's --help text must contain an Exit: line listing its exit codes; test-skill-scripts.mjs fails on any script a SKILL.md runs whose help lacks it.
- Kind: convention
- About: scripts/test-skill-scripts.mjs
- Why: The Themes script's help said Exit codes: and test-skill-scripts.mjs failed once the prompt named the script.
- Noted: 2026-12-06, implement-review
