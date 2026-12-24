# PLAN-DRAFT: Explanatory Visual Overview

**Created:** 20261224
**Status:** Complete
**Source:** Quick Task escalation, then Plan Phases 1 to 3 (web console session 20261224-002013-c07e50) and Phases 4 to 7 (session 20261224-010311-ab6b0e)
**Confidence:** 91% (Requirements-clarity 24/25, Feasibility-score 23/25, Integration-score 22/25, Risk-score 22/25)
**Conversation:** [PLAN-CONVERSATION-20261224.md](./PLAN-CONVERSATION-20261224.md)

## 1. Executive Summary

Turn the Visual overview from a checked card picture into an explanatory artifact: a page with several diagrams and short explanations, interactive through CSS only, that a teammate can read in about five minutes to get up to speed on a spec, and that an engineer can share with a team. Every picture gets one shared briefing frame (sticky header with an optional progress ring, its own tabs, folds), diagrams are laid out by the script from checked data, and a new `build` picture shows what a spec mid-build or built has completed.

**Prototypes:** [`prototypes/explanatory-overview.md`](./prototypes/explanatory-overview.md), variant C "Briefing tabs" (dark theme, diagram detail always shown, animated arrows on, glossary on; the header and tabs stay sticky on a long scroll), a reference to build the page from. Not chosen: A "Diagram first", B "Guided walkthrough". The examples were drawn from `specs--completed/xsi-scheduler`.

## 2. Requirements

### 2.1 Functional

- [ ] **FR-1:** Rewrite the drawing instructions (`src/shared-references/visual-overview.md`) so the drawer's job is to explain the work to a newcomer in about five minutes, not only to list its parts. Agent-neutral.
- [ ] **FR-2:** Extend the renderer (`overview.mjs` and its modules) so a page can hold several diagrams and explanatory sections, laid out as the prototype's variant C: a header with an optional progress ring, tabs, folds, and diagram detail always shown.
- [ ] **FR-3:** The page header and the tab strip stay sticky on a long vertical scroll; the header collapses to one line once scrolled (CSS only).
- [ ] **FR-4:** Interactivity through CSS and SVG only: radio-input tabs, `<details>` folds, always-shown diagram detail, animated arrows that stop under `prefers-reduced-motion`.
- [ ] **FR-5:** Diagrams are laid out by the script from data (`diagrams[]`: shapes `flow`, `layers`, `timeline`; nodes and arrows each with a source). The `freehand` SVG slot becomes a list of up to three, documented in the brief, still sanitized by `sanitizeSvg()` and checked by its `tags`.
- [ ] **FR-6:** Apply the explanatory treatment to all existing pictures: plan (Plan, Revise plan), X-ray answer and rough spots, Diagnosis, and the Pathfinder map (which stops refusing `freehand`).
- [ ] **FR-7:** A new `build` picture for a spec mid-build or built (Implement, Implement + Review, Finalize), saved as `specs/<spec>/overviews/build.html`, showing what has been completed and what is left, with the console's Visual overview button offered in those skills.
- [ ] **FR-8:** The glossary is optional: the drawer adds terms when useful, at most 12, each cited to a source, and each term must appear elsewhere on the page. No terms: no Glossary tab.
- [ ] **FR-9:** Each picture names its own tabs (table in 4.5); Glossary is always last; a tab with nothing in it is not drawn.

### 2.2 Non-Functional

- [ ] **NFR-1:** Every fact on the page is still copied from the sources and counted by the check (`overview-check.mjs`); nothing invented. Diagram nodes and arrows, explanation paragraphs and glossary terms are counted like cards, and each `src` must be a source the picture's `read()` knows.
- [ ] **NFR-2:** The page loads nothing from the network and runs no script (CSP unchanged: `default-src 'none'; style-src 'unsafe-inline'; img-src data:`).
- [ ] **NFR-3:** Light and dark both work; tabs are keyboard-reachable labeled radios; every SVG has `<title>` and `<desc>`.
- [ ] **NFR-4:** Never tailored to one agent (AGENTS.md); the drawing brief stays agent-neutral.

### 2.3 Out of Scope

- Pages that run scripts, or agent-written HTML outside the checked data.
- Loading fonts, images or anything else from the network.
- Re-drawing pages already saved: they are static files and stay as they are.

### 2.4 Testing Strategy

| Item | Choice |
|------|--------|
| Types | Unit (skill scripts) and page tests (console, rendered overview pages) |
| Phase Testing | Targeted per phase |
| Full Suite | Offered at Finalize |
| Coverage | Critical paths |

Existing suites to extend: `test-script-overview.mjs`, `test-overview-page.mjs`, `test-web-console-page-overview.mjs`, `test-web-console-overviews.mjs` (test map rows "Visual overview script" and "Visual overview on the console"). A new `scripts/test-*.mjs` file joins `scripts/test-lanes.json` and `package.json`'s test script.

## 3. Tech Stack

| Category | Technology | Version | Justification |
|----------|------------|---------|---------------|
| Runtime | Node.js ES modules, no packages | 18+ (as today) | Skill scripts ship with no dependencies |
| Tabs | Hidden radio inputs + CSS `:has()` | n/a | Same technique as the existing `#ov-flip` light/dark switch; works under the no-script CSP; `:target` rejected (URL jump fights the sticky header) |
| Folds | `<details>` / `<summary>` | n/a | Native, keyboard-friendly, no script |
| Sticky frame | CSS `position: sticky` | n/a | FR-3 without script |
| Diagrams and ring | Inline SVG laid out by the script; ring as a `stroke-dasharray` circle | n/a | Mermaid, Graphviz and D3 need a script or the network (NFR-2) |
| Arrow motion | CSS keyframes on `stroke-dashoffset`, off under `prefers-reduced-motion` | n/a | Allowed by `style-src 'unsafe-inline'`; SVG `<animate>` rejected (would widen `sanitizeSvg()`) |
| Tests | `node:test` via `scripts/node-test.mjs`; playwright-core via `scripts/browser.mjs` | as installed | Existing suites and helpers |

## 4. Architecture

### 4.1 Pattern

**Shared briefing shell.** `overview-page.mjs` owns one page frame for every picture (sticky header, optional ring, tab strip, folds, diagram rendering); picture modules declare their tabs and put blocks on them. One layout, one stylesheet, one checker, so every picture becomes explanatory at once.

Rejected: a wrapper picture embedding the existing ones (FR-6 wants each picture to explain; pages would repeat each other); bespoke layouts per picture (five copies of tab CSS and logic drift apart); drawer-written tab HTML (breaks the source check, NFR-1).

### 4.2 System Context Diagram

```
  __overview send (console button: Pathfinder, Plan, Revise plan, X-ray,
          |        Diagnose, and now Implement, Implement + Review, Finalize)
  drawer writes overview-<p>.json (session folder)
          |
  overview.mjs draw --picture <p>
    checkData()        overview-data.mjs: envelope + diagrams/explain/glossary/
                       freehand[] + picture FIELDS + picture tabs + src rules
    entry.read()       picture module reads its sources
    entry.blocks()     blocks, each with a tab
    renderPage()       overview-page.mjs: briefing frame, tabs, ring,
                       overview-diagram.mjs SVG layouts, freehand slots
    checkPage()        overview-check.mjs: counts cards, links, nodes, arrows,
                       paragraphs, terms; + entry.counts()
          |
  specs/<spec>/overviews/<file>.html  or  ~/.plan2code/overviews/<key>/
          |
  console: overview state -> page opens it, Prototypes tab lists it
```

### 4.3 Components

| Component | Responsibility | Change |
|-----------|----------------|--------|
| `src/skill-scripts/overview-page.mjs` | Briefing frame: sticky header with optional ring, tab strip from the picture's tabs, panels grouped by `tab`, folds, CSS arrow motion, light/dark | Extended; `renderBlock()` learns `{ tab }` and the new block kinds |
| `src/skill-scripts/overview-diagram.mjs` | Lays out data diagrams as SVG: `flow` (reuses `layoutFlow()`), `layers`, `timeline`; tags every node and arrow | New, pure functions |
| `src/skill-scripts/overview-data.mjs` | Envelope gains `diagrams`, `explain`, `glossary`; `freehand` becomes a list of up to 3 (one object still read as one); `tab` and `src` checked against the picture | Extended |
| `src/skill-scripts/overview-check.mjs` | Counts nodes, arrows, paragraphs and terms; a term must appear elsewhere on the page; one freehand end marker per slot | Extended |
| `overview-plan.mjs`, `overview-map.mjs`, `overview-xray.mjs`, `overview-diagnose.mjs` | Declare `tabs` and a `ring`, put blocks on tabs, source rules for the new fields (`knows(src, model)`); map accepts freehand | Edited |
| `src/skill-scripts/overview-build.mjs` | `build` picture: reads `overview.md` and phase files through `readSpec()`; ring and phase done/total from files | New |
| `src/skill-scripts/overview-place.mjs` | `fileFor("build")` is `build.html`; `build` needs a spec | Edited |
| Console (`public/screens/overview.js`, `public/overviews.js`, `patches.mjs`, `sessions.mjs`) | Offer for implement, implement-review, finalize; `build` in `OVERVIEW_PICTURES`, `OVERVIEW_NAME_RE`, labels and `PHRASE` | Edited |
| `install.js` `SOURCE_PROMPTS` | Ships the overview scripts (with the two new ones) and `visual-overview.md` to the five current skills and Implement, Implement + Review, Finalize | Edited |
| `src/shared-references/visual-overview.md` | Drawing brief around explaining to a newcomer | Rewritten |
| Skill prompts (Implement, Implement + Review, Finalize), `console-overview.md`, `helper-strength.md` | The Visual overview rule and the on-your-turn note | Edited |

### 4.4 Data Model

New envelope fields (all optional; each string plain text, as today):

```
diagrams: [{ id, tab, shape: "flow" | "layers" | "timeline", title, desc,
             nodes:  [{ id, src, label, detail?, layer? }],   // at most about 30
             arrows: [{ from, to, label? }] }]
explain:  [{ tab, src, text }]                                 // text at most about 400 chars
glossary: [{ term, means, src }]                               // at most 12
freehand: [{ svg, title, desc, tags, tab? }]                   // at most 3; one object read as a list of one
```

Page tags (counted by `checkPage()`): `data-ov="node" data-ov-src="<diagram>:<node>"`, `arrow` (`<diagram>:<from>><to>`), `para` (`explain:<n>`), `term` (`term:<n>`), alongside today's `card`, `link`, `warning`, `rail`, `gauge`.

### 4.5 API Design

Picture module shape grows three members:

```
PICTURES = { <name>: { fields, read, blocks, counts, fileName,
                       tabs: [{ id, label }],          // Glossary last
                       ring: (data, model) => { done, of, label } | null,
                       knows: (src, model) => boolean } }
```

| Picture | Tabs | Ring |
|---------|------|------|
| Plan | Overview, How it works, Requirements and risks, Phases, Glossary | Confidence % |
| Build | Overview, Done so far, Still to do, How it works, Glossary | Tasks done of total, from the phase files |
| Pathfinder map | Overview, Decided, Still open, Glossary | Decisions made of total |
| X-ray answer | Answer, How it works, Files, Glossary | none |
| X-ray rough spots | Overview, Rough spots, Glossary | none |
| Diagnosis | Symptom, Cause, Fix, Glossary | none |

CLI unchanged except `--picture build` (needs `--spec` and `--source specs/<name>/overview.md`). Console `overview` patch: `picture` may be `build`, `file` may be `build.html`.

## 5. Implementation Phases

### Phase 1: Page frame and tabs

**Goal:** Every existing picture renders in the briefing frame with its own tabs, with no new data fields. Covers FR-2, FR-3, FR-4, FR-9, NFR-2, NFR-3.
**Dependencies:** none

- [ ] **Task 1.1:** Add the sticky header (collapsing to one line on scroll) and the optional ring to `renderPage()`.
- [ ] **Task 1.2:** Add the tab strip (radio inputs, `:has()`), panel grouping by `tab`, and the no-`:has()` fallback (panels stacked).
- [ ] **Task 1.3:** Add CSS arrow motion with `prefers-reduced-motion`; keep light/dark tokens working in every panel.
- [ ] **Task 1.4:** Give each picture module `tabs` and `ring` and put its current blocks on tabs.
- [ ] **Task 1.5:** Extend `test-overview-page.mjs` and `test-script-overview.mjs` (tabs drawn, empty tabs hidden, ring values, CSP unchanged); run them.

### Phase 2: Data diagrams and checked text

**Goal:** Diagrams, explanations, glossary and several freehand slots exist in the data, are rendered, and are counted. Covers FR-5, FR-8, NFR-1.
**Dependencies:** Phase 1

- [ ] **Task 2.1:** Write `overview-diagram.mjs` with `flow` (via `layoutFlow()`), `layers` and `timeline`, tagging nodes and arrows.
- [ ] **Task 2.2:** Extend `checkData()` for `diagrams`, `explain`, `glossary`, `freehand[]` (caps, ids, `tab` in the picture's tabs, `src` shape).
- [ ] **Task 2.3:** Extend `checkPage()` and `scanTags()` for the new tags, several freehand slots, and the term-used-on-page rule.
- [ ] **Task 2.4:** Unit and page tests for each new field, an unknown tab, a node cap, an unused term; run the overview suites.

### Phase 3: The four pictures explain

**Goal:** Plan, map, X-ray and Diagnosis pictures use the new fields with source rules checked against what they read. Covers FR-6, NFR-1.
**Dependencies:** Phase 2

- [ ] **Task 3.1:** Plan: `knows()` against the draft or spec (FR-N, NFR-N, risk-N, phase-N, step-N, sc-N); diagrams and paragraphs on its tabs.
- [ ] **Task 3.2:** Pathfinder map: accept freehand; `knows()` for q:NN; tabs and decisions ring.
- [ ] **Task 3.3:** X-ray answer and rough spots: `knows()` for file: and spot-N; tabs.
- [ ] **Task 3.4:** Diagnosis: `knows()` for step-N, guess-N, fix:1; tabs.
- [ ] **Task 3.5:** A fixture per picture with an unknown src producing a gap; run the overview suites.

### Phase 4: The build picture

**Goal:** A `build` picture for a spec mid-build or built, offered by the console in the build skills. Covers FR-7.
**Dependencies:** Phase 2

- [ ] **Task 4.1:** Write `overview-build.mjs` on `readSpec()`: ring and phase done/total from the files; `fileFor("build")` and needs-spec in `overview-place.mjs`.
- [ ] **Task 4.2:** Console: `overviewOffer()` for implement, implement-review, finalize; `build` in `OVERVIEW_PICTURES`, `OVERVIEW_NAME_RE`, `overviews.js` labels and `PHRASE`.
- [ ] **Task 4.3:** Tests: a build fixture (counts match the phase files), the console offer and label; run the overview and console overview suites.

### Phase 5: Drawing brief, skills and install

**Goal:** Drawers know how to explain, and every skill that offers the button ships what it needs. Covers FR-1, FR-7, NFR-4.
**Dependencies:** Phases 3 and 4

- [ ] **Task 5.1:** Rewrite `src/shared-references/visual-overview.md` (explain to a newcomer, tabs per picture, diagrams, freehand, glossary rules), agent-neutral.
- [ ] **Task 5.2:** Add the Visual overview rule to the Implement, Implement + Review and Finalize prompts (the send arrives on the person's turn).
- [ ] **Task 5.3:** Update `install.js` `SOURCE_PROMPTS` for the eight skills; update `console-overview.md` and `helper-strength.md`.
- [ ] **Task 5.4:** Run the skill build and the install and skill-script tests.

### Phase 6: Docs, test map and page tests

**Goal:** Docs and the test map describe the new overview, and console page tests cover it.
**Dependencies:** Phase 5

- [ ] **Task 6.1:** Update README, `.readme/web-console.md`, `.readme/web-console-internals.md`.
- [ ] **Task 6.2:** Update `.agents-docs/AGENTS-architecture-console*.md`, `AGENTS-architecture-install.md`, `AGENTS-architecture-skill-scripts.md`, `AGENTS-development-commands.md`, `AGENTS-test-map.md` (new files get their rows in the architecture tables).
- [ ] **Task 6.3:** Console page tests for the button in the build skills and the `build.html` listing; any new test file joins `test-lanes.json` and `package.json`; run them.

## 6. Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
|------|------------|--------|------------|
| Shared scripts ship in five skills (eight after this); a break hits all of them | Medium | High | Phases 1 and 2 keep every current fixture passing before any picture changes; full suite at Finalize |
| Free text (paragraphs, terms) drifts from sources | Medium | High | Every paragraph and term carries a src the picture's `knows()` must accept; tests for an unknown src and an unused term |
| Sticky header plus tabs eat the screen on a laptop | Medium | Medium | Header collapses to one line once scrolled; page test at 1280x720 |
| CSS `:has()` tabs fail in an old browser | Low | Medium | Without `:has()` every panel shows stacked, nothing hidden |
| Diagram layouts unreadable with many nodes | Medium | Medium | About 30 nodes per diagram, refused above that with a plain message |
| A build-skill button press waits until the person's turn | High | Low | Said on the button's popover and in `console-overview.md` |
| Page size grows | Low | Low | Size test on the xsi-scheduler example; one stylesheet for every tab |

## 7. Success Criteria

- [ ] A Plan picture of `specs--completed/xsi-scheduler` opens on the Overview tab, has at least three diagrams, and its check passes with every node, paragraph and term counted.
- [ ] A Build picture drawn mid-build shows the same done/total as the phase files.
- [ ] No page loads anything from the network or runs a script (CSP unchanged, a test asserts it).
- [ ] Every picture works in light and dark and with reduced motion (page tests).
- [ ] The Visual overview button appears in Implement, Implement + Review and Finalize, and nowhere it cannot draw.
- [ ] Targeted suites pass each phase; the full `npm test` passes at Finalize.

## 9. Assumptions

- The drawer writes a fresh data file for every draw, so older data files need no migration (a single `freehand` object is still accepted).
- The console's Prototypes tab lists any file `OVERVIEW_NAME_RE` accepts, so adding `build.html` there is enough for it to show.
- Browsers used to open the pages support `position: sticky` and `:has()` (current Chrome, Edge, Firefox, Safari); older ones get the stacked fallback.
- Implement, Implement + Review and Finalize sessions reach the person's turn often enough (questions, sign-offs, finish) for the button to be useful there.
<!-- VERIFICATION: FR-9 (tabs per picture) added from the Phase 5 choice; the checkpoint draft had no requirement for it. -->
<!-- VERIFICATION: the Prototypes tab assumption added and confirmed: sessions.mjs lists overviews by OVERVIEW_NAME_RE. -->

## Planning Metrics
<!-- METRICS_JSON {"confidence": 91, "clarification_rounds": 1, "functional_requirements_count": 9, "non_functional_requirements_count": 4, "risk_count": 7, "phase_count": 6, "verification_gaps_found": 2, "confidence_breakdown": {"requirements": 24, "feasibility": 23, "integration": 22, "risk": 22}} -->
confidence: 91
phase_count: 6
risk_count: 7
verification_gaps_found: 2
