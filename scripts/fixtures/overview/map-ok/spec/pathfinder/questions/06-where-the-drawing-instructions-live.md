> Pathfinder planning note - decisions, not implementation work. Archive with the spec; do not delete.

# Where the drawing instructions live

Type: research · AFK
State: resolved
Blocked by: none
Claimed: none
Resolved: 2026-12-05
Locked: no

## Question

Where should the agent's drawing instructions and the style kit ship so every skill that offers an overview can use them within the prompt and console-notes byte budgets? Compare a shared reference in src/shared-references/ (like helper-strength.md), a shared skill script that writes the page shell (like ui-prototype.mjs), and a notes file; report what each costs against validate-char-count.js and test-console-wire-budgets.mjs.

## Evidence

**How shared references ship**
- A skill lists each reference in its `SOURCE_PROMPTS` entry's `additionalReferences` as `{ source: 'shared-references/<f>.md', target: '<f>.md' }` (install.js:179-531, e.g. Pathfinder 233-238, xray 408-423, diagnose 425-441). The build copies it to `skills/<skill>/references/<target>` (install.js:~935-944, `computeExpectedSkills`). A directory source is copied recursively (same block).
- src/shared-references/ holds six files: helper-strength.md 3,660 B, lesson-check.md 4,897, lessons.md 14,593, building-habits.md 2,001, review-in-build.md 2,848, test-runs.md 1,877 (`wc -c`).
- The prompt points at one in a single sentence: plan `src/plan2code-1-plan.md:58` ("Pick each helper's strength and effort from references/helper-strength.md"), xray `src/plan2code-xray.md:62`. Each skill must list the reference itself, so a new one means an entry line per skill that offers it.
- Pathfinder (`src/plan2code-0-pathfinder.md`) and Plan have no per-skill helper-strength sentence beyond that; their ui-prototype offer is one line each (`pathfinder.md:51`, `plan.md:111`).

**How assets and page shells ship today**
- Yes, a non-markdown asset ships. `src/plan2code-ui-prototype-references/ui-prototype-shell/` holds base.css 6,553 B, shell.css 11,173, shell.html 2,558, shell.js 47,435. Pathfinder, Plan, Revise Plan and Quick Task each list `{ source: 'plan2code-ui-prototype.md', target: 'ui-prototype.md' }` plus `{ source: 'plan2code-ui-prototype-references' }` (install.js:236-237, 262-263, 281-282, 299-300), so they carry the whole directory. Files are read as Buffers, so binary is safe (install.js:~903-905).
- The same four also list five scripts `ui-prototype*.mjs` (install.js:232, 253, 277, 295). Diagnose, xray and the other skills carry none of it.
- `ui-prototype.mjs` finds the shell at `../references/ui-prototype-shell` (src/skill-scripts/ui-prototype.mjs:20) and reads shell.html/css/js and base.css (:75-85). Its commands: sweep, new-round, assemble, check, open, read-block, save (:570-572). `assemble --round <folder>` builds the page around the shell, `check --file` validates, `open` starts the browser only for a page in the prototype drafts or under the project's `specs/` (:429-432). `ui-prototype-contract.md` (19,132 B) holds the writing rules.
- Own-skill scripts also ship from `src/<source>-scripts/` (Pathfinder has `pathfinder.mjs`); all scripts land flat in `skills/<skill>/scripts/` with common.mjs always added (install.js:155-158, ~960-975).

**Budgets and headroom**
- `scripts/validate-char-count.js:5-14`: limit 20,000 characters (`content.length`, not bytes) on files matching `src/plan2code(-*)?.md` at the top level only. Subdirectories (`-references/`) and shared-references are not measured ("Reference files have no char limit", :8-10). Current sizes (bytes, wc): pathfinder 15,907 (about 4.1k headroom), plan 16,404 (about 3.6k), revise-plan 12,491 (about 7.5k), xray 9,445 (about 10.5k), diagnose 9,036 (about 11k). Multibyte characters make bytes a slight overcount of characters.
- `scripts/test-console-wire-budgets.mjs:34-64`: card `console.md` 9,800 (now 9,768, headroom 32). Notes (budget vs now): pathfinder 2,622 vs 2,498 (124); plan 1,023 vs 973 (50); revise-plan 1,422 vs 1,295 (127); xray 2,500 vs 2,409 (91); diagnose 2,840 vs 2,817 (23); ui-prototype 4,600 vs 4,395 (205). Each is the after-run size plus 10 percent, and a raise must be made on purpose in the same change (:10-13, :58-62).
- `references/` files are not budgeted: the suite stats only `console.md` and `notes/*.md` (:76-93). A new `notes/<x>.md` fails "has no budget" until a line is added to `BUDGETS.notes` (:80-87); a budgeted file that goes missing fails too (:90-95).
- `src/web-console/console.md:13` has the agent read `notes/<workflow>.md` right after `open`; the ui-prototype lines in notes/pathfinder.md:29 and notes/plan.md:8 are what raised those budgets earlier (comments :44, :46).

**Option A: shared reference in src/shared-references/**
- Cost per skill: one `additionalReferences` line in each offering skill's entry (5 skills = 5 lines) and one pointer sentence in each prompt (about 150-250 chars each, if the style of plan.md:58 is kept).
- Size: no limit on the file (not measured by either check). Prompt headroom used is only the pointer sentence; pathfinder (4.1k) and plan (3.6k) are the tight ones.
- Text only: it cannot ship CSS as a file the agent can copy, unless the kit is inlined in the markdown. No new script or test; the build and `check-skill-table`/wording checks run as before (package.json:21).
- Nothing in it writes or opens the page, so the agent writes the whole HTML itself (UNVERIFIED how a plain file would be opened; ui-prototype.mjs `open` only allows prototype drafts or specs/ pages, :429-432).

**Option B: shared skill script plus shell**
- Needs: `src/skill-scripts/<name>.mjs` (the ui-prototype set is 4-27 KB per script); the shell/CSS as a file directory under a references folder, which the script reads relative to itself as ui-prototype.mjs:20 does; a `scripts: [...]` entry plus `additionalReferences` entry in each skill (install.js:155-158, 232); a missing name is a build error (install.js:~963-967).
- Tests: a `scripts/test-script-<name>.mjs` (pattern: test-script-ui-prototype.mjs), added in both `scripts/test-lanes.json` (fast list, :33) and the package.json `test` list (:21); `check-test-lanes.mjs` fails otherwise (:28). Tests run the built `skills/` tree via `scripts/skill-script-helpers.mjs`, and a skill must be registered before its test (AGENTS.md:114). A test also fails if a SKILL.md names a `<S>/<name>.mjs` the skill does not ship (AGENTS-architecture-skill-scripts.md:44).
- Prompt cost: a pointer line plus the command sentence per skill; the heavy text lives in the shipped files (unmeasured). Each skill's copy duplicates the script and shell (skills install independently, skill-scripts.md:10). Also add a row to the shared-script table in `.agents-docs/AGENTS-architecture-skill-scripts.md` (rows at :18-28).

**Option C: notes file**
- `notes/<workflow>.md` is read once after `open` (console.md:13) and is held to the tight budgets above: 23-205 bytes headroom for the candidates, so a style kit of any size would need budget raises (a raise is a decision "on purpose", :10-13).
- A new notes file also needs a `BUDGETS.notes` line and an entry in the notes table in console.md (:105; console.md has 32 bytes of headroom). Notes only load in console sessions, not in terminal use (UNVERIFIED for terminal sessions; console.md:13 ties the read to `open`).
- Notes are meant for console wiring (card kinds, events), per the file's header (test-console-wire-budgets.mjs:1-8); the drawing instructions are not wiring.

**Gaps**
- The size of the style kit and instruction text is unknown, so which option fits cannot be computed. UNVERIFIED: whether the console button path loads notes or only references for a skill that did not run `open`.
- UNVERIFIED: whether xray and diagnose would need the ui-prototype set (they carry none today, install.js:408-441).

**Research complete:** 2026-12-05

## Answer

**Facts found**

1. A shared reference in `src/shared-references/` costs one `additionalReferences` line per offering skill plus one pointer sentence (about 150 to 250 characters) in each prompt. The reference file itself is measured by neither size check. It is text only: any CSS would be inlined in the markdown, and the agent writes and opens the whole page itself.
2. A shared skill script plus a shell folder (the `ui-prototype.mjs` pattern) puts the heavy text and CSS in shipped files no check measures. It costs a script in `src/skill-scripts/`, a shell directory under a references folder, a `scripts` and `additionalReferences` entry per skill, a `scripts/test-script-<name>.mjs` named in both `test-lanes.json` and the root `package.json`, and a row in the shared-script table. Each skill carries its own copy.
3. A notes file is held to tight byte budgets: 23 to 205 bytes of headroom across the candidate workflows, with `console.md` at 32 bytes. Any kit of real size would need deliberate budget raises, and notes load only in console sessions. Notes are meant for console wiring, not drawing rules.
4. Prompt headroom: Pathfinder about 4.1k characters, Plan about 3.6k, Revise plan about 7.5k, X-ray about 10.5k, Diagnose about 11k.
5. Pathfinder, Plan, Revise plan and Quick Task already ship the whole UI Prototype shell and its five scripts; X-ray and Diagnose carry none of it.

**What this implies**

- A notes file is not a practical home for drawing instructions or a style kit.
- Either a shared reference or a shared script fits the prompt budgets, since only a pointer line lands in each prompt.
- Which one fits depends on how big the style kit is and whether a script should write the page shell, which the style kit decision settles first.

**Decision this enables (not made here)**

- Shared reference or shared script with a page shell: spun off as [Reference or script](./12-reference-or-script.md), after [Style kit](./01-style-kit.md).

**Gist:** Notes are out (23 to 205 bytes of headroom); a shared reference or a shared script plus shell both cost only a pointer line per prompt; the pick waits on the style kit's size.
