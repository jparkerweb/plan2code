> Pathfinder planning note - decisions, not implementation work. Archive with the spec; do not delete.

# Map: visual-overview

*Decisions live in `questions/`, one file each. This file is just the index.*

**Status:** Cleared
**Plan:** ../PLAN-DRAFT-20261205.md
**Updated:** 2026-12-05
**Confidence:** Requirements-clarity 21/25 · Feasibility-technical 19/25 · Integration-points 19/25 · Risk-assessment 19/25
**Next NN:** 17

<!-- Status: Charting while the map is being built (Chart Steps 1-6) -> Working once the
     checklist is indexed (Chart Step 7) -> Cleared only when the Clearing Gate passes.
     A fresh session routes on this line, so it must be correct before the session ends. -->

<!-- Next NN: the number the next new question file takes. Kept by the script (reconcile
     adds it at Chart Step 7 and every write command raises it); it never goes down, so a
     deleted question's number is never reused. Never edit it by hand. -->

<!-- Confidence: four dimensions, each scored out of 25, re-scored at every resolution.
     The Clearing Gate requires all four at 18/25 or better. Score against evidence. -->

## Destination

A plan, handed to Plan, for a Visual Overview button in the web console and desktop app. At any point in Pathfinder, Plan and Revise plan, at the end of an X-ray answer and once Diagnose has written a diagnosis, the agent draws one rich, self-contained HTML and SVG infographic of the map, plan, code area or bug; it opens in a new tab and is saved with the work, so the person and a teammate shown it later can both read it. The map ends at the plan plus a sample overview you have approved as the target look. Editing from the picture, live updates, PNG or PDF export and hosted share links are not on the route.

_Redrawn 2026-12-05 with the person present, by [First-build screens](./questions/09-first-build-screens.md): it said "when Pathfinder's map clears and at Plan's draft sign-off"._

<!-- Settled at Chart Step 2 and quoted as agreed. Every question is measured against it:
     in scope or past the edge, still needed or now moot. Change it only with the human
     present: a silent redraw invalidates every scope call already made. -->

## Ground rules

<!-- Standing constraints for every session on this map. Read before choosing a question,
     obeyed while resolving it. Nothing here is re-asked. The Backend line comes first, then
     AGENTS.md: "- `AGENTS.md` exists and governs." or, when it is missing, exactly
     "- `AGENTS.md` is absent." (the handoff then routes to /plan2code-init first). -->

- **Backend:** local
- `AGENTS.md` exists and governs. Its conventions are not re-litigated by any question here.
- One question _file_ at a time; the fork-menu between decisions; a fresh session recommended after ~3. `research` questions may run as parallel subagents.
- Every user-facing question uses the structured question tool when available; probes batch at most three. Prose Q blocks are fallback only when the tool is unavailable.
- Questions are put to the human in plain English. Technical terms only where the term is the decision.
- HITL questions are answered by the human in their own words. Never self-answered.
- No new runtime dependency is assumed without a `research` question backing it.
- Sketches are throwaway and live only under `pathfinder/sketch-NN/`.
- Every overview aims to make problems visible (open items, gaps, odd shapes), not only to look good.

## Glossary

<!-- Terms this effort uses precisely, as a table: | Term | Meaning here | Avoid |.
     Prevents two sessions meaning different things by the same word. -->

## Question Checklist

<!-- Rebuilt from questions/ every session: the files are ground truth, this is an index.
     [ ] open (the frontier) · [/] claimed · [x] resolved · [!] open but blocked
     [-] out of scope. Resolved rows carry the one-line gist from the question's Answer,
     then the Resolved: date in italics; briefs filter on these dates. -->

- [x] [Codebase context](./questions/00-codebase-context.md): A Write-a-brief-style no-hop `__` action and the Prototypes tab's open-in-default-browser path already exist; the console page cannot show inline-styled HTML (strict CSP, no HTML or SVG doc block), the app opens no windows, and the Pathfinder and Plan notes have almost no byte headroom. *(2026-12-05)*
- [x] [Style kit](./questions/01-style-kit.md): Console tokens with the standard accent, system light or dark plus a toggle, prints light; six blocks (timeline, tree, flow, card grid, gauges, warning callouts); fully self-contained; an accessibility baseline. *(2026-12-05)*
- [x] [Map overview content](./questions/02-map-overview-content.md): A dependency flow (columns in take order, arrows to what each unblocks) with destination banner, out of scope rail, confidence gauges, warnings and folded rejected alternatives; undecided questions drawn in place; no file links. *(2026-12-05)*
- [x] [Plan overview content](./questions/03-plan-overview-content.md): A how-it-works flow (steps tagged with their component, failure branches) with summary banner, confidence gauges, requirement coverage, risk cards worst first, success criteria, open-question warnings, out of scope rail, folded assumptions and compact phases; no build-order timeline. *(2026-12-05)*
- [x] [Button and flow](./questions/04-button-and-flow.md): Top-bar button beside Write a brief; a popover with an optional note, Draw, and Open for an existing one; Drawing state, then the page opens by itself; reopened from an Overviews group in the Prototypes tab; one file per picture, replaced on redraw; no off switch; a hint line on the sign-off cards. *(2026-12-05)*
- [x] [Opening the page](./questions/05-opening-the-page.md): Both surfaces open the page through the local console server; widen `prototypesDir`, `/open-prototype` and its caller for `overviews/`; the route fails silently on remote or no-browser machines and cannot reach archived specs. *(2026-12-05)*
- [x] [Where the drawing instructions live](./questions/06-where-the-drawing-instructions-live.md): Notes are out (23 to 205 bytes of headroom); a shared reference or a shared script plus shell both cost only a pointer line per prompt; the pick waits on the style kit's size. *(2026-12-05)*
- [x] [Helper strength](./questions/07-helper-strength.md): A background helper draws it when Subagents is on, else the main agent; map picture standard and medium effort, plan picture standard and high effort; Thrifty never applies to drawing. *(2026-12-05)*
- [x] [Check pass](./questions/08-check-pass.md): The drawer runs a count script on hidden tags (questions, arrows, rail, gauges; plan steps against components, every requirement and risk), fixes, re-reads for invented wording; one fix round, then opens with a gap banner; a footer stamps drawn time, sources and result. *(2026-12-05)*
- [x] [First-build screens](./questions/09-first-build-screens.md): All five screens get the button in the first build: any point in Pathfinder, Plan and Revise plan, X-ray at the end of an answer, Diagnose once a diagnosis exists. *(2026-12-05)*
- [x] [Sample overview](./questions/10-sample-overview.md): The hand-drawn sample in `sketch-01/map-overview.html` is the approved target look: status sub-columns in the first tier, equal four-line cards with folds, verdict sections above the flow, out of scope rail on the right. *(2026-12-05)*
- [x] [When the page cannot open](./questions/11-when-the-page-cannot-open.md): No browser (SSH, container, `NO_BROWSER`): a notice saying why, with the file's full path and a Copy button, the console route learning the UI Prototype script's checks; archived specs get nothing. *(2026-12-05)*
- [x] [Reference or script](./questions/12-reference-or-script.md): A shared script draws the whole page from a data file the drawer writes (layout, style kit, tags, stamp, check), with a freehand SVG slot for diagrams the blocks cannot express; the biggest build, accepted for fast, uniform draws. *(2026-12-05)*
- [x] [X-ray picture](./questions/13-xray-picture.md): Both X-ray answers get a picture: Explain a module map with the traced path, traps and commit tags; rough spots the change-together files with ranked spots outlined; saved beside a kept answer, else on this machine; standard strength, medium effort. *(2026-12-05)*
- [x] [Diagnose picture](./questions/14-diagnose-picture.md): Diagnose draws the code path from entry point to the faulty step (red, with evidence) and a sized fix card; unproven guesses dashed and ranked under a not-proven banner; standard strength, medium effort. *(2026-12-05)*
- [x] [Half-written plan picture](./questions/15-half-written-plan-picture.md): One plan picture that fills in: drawn from the conversation until a draft exists, with a progress strip and gray "comes in Phase N" placeholders; warnings only for real gaps; kept on this machine until Plan creates the spec folder. *(2026-12-05)*
- [x] [Revised plan picture](./questions/16-revised-plan-picture.md): The plan picture redrawn from overview.md and the phase files, with tasks done per phase, this revision's changes marked in place (dashed until approved) and a change banner; it replaces the plan picture; standard strength, high effort. *(2026-12-05)*

## Not yet specified

<!-- The fog: in-scope areas you can see but cannot yet phrase as a question. Graduates into
     question files as answers land, and the graduated bullet is deleted from here.
     Do NOT pre-slice these into question-sized pieces: one bullet may become three
     questions, or none. Nothing already decided, already a question, or out of scope. -->


## Out of scope

<!-- Work consciously ruled past the destination. Never graduates; returns only if the
     destination is redrawn, and then as a fresh effort. One line each: gist plus why. -->

- Editing the plan from the picture: the overview is read-only; changes go through the normal questions.
- Live updates: an overview is a snapshot drawn on request.
- PNG or PDF export: print or screenshot from the browser.
- A hosted share link: the saved HTML file is shared by hand.
- Overviews on Document, Implement and Finalize screens: left for a later effort.
- A spec-journey picture on the dashboard: overlaps the spec picker's state and detail.
- Overviews in terminal-only sessions: the feature is for the web console and desktop app.
