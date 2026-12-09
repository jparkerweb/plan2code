> Pathfinder planning note - decisions, not implementation work. Archive with the spec; do not delete.

# Revised plan picture

Type: grill · HITL
State: resolved
Blocked by: none
Claimed: 2026-12-05 21:36
Resolved: 2026-12-05
Locked: no

## Question

What is the Revise plan picture drawn from, and does it show what changed? Revise plan works on overview.md and the phase files, not the PLAN-DRAFT that Plan overview content was designed around. Candidates: the same plan picture drawn from overview.md and the phase files; that picture with the parts this revision changed marked; or a before-and-after pair.

Recommended answer to react to: The plan picture drawn from overview.md and the phase files, with the parts this revision changed marked and the waiting or applied plan change named in a banner.

## Answer

**Decision.** The Revise plan picture is the plan picture, drawn from the spec files, with build progress and this revision's changes marked in place.

- **Drawn from:** `overview.md` and the phase files. The same how-it-works flow, risks, success criteria and gauges as [Plan overview content](./03-plan-overview-content.md), plus progress: each compact phase line shows tasks done of total, and re-opened phases are flagged. Requirement coverage comes from the PLAN-DRAFT named in the overview's Source line when it is still there; otherwise the section is a gray "no requirements list in this spec" placeholder, the same quiet state [Half-written plan picture](./15-half-written-plan-picture.md) uses.
- **What changed, marked in place:** steps, phases and risks this revision touches are outlined with Revised or Added badges; re-opened phases are flagged; completed work at risk shows as warnings; a banner names the plan change (the waiting brief from Implement, or what the person asked for). Before the person approves, proposed changes show dashed; once applied, solid. Earlier revisions' marks are not highlighted.
- **Its file:** it replaces the plan picture. There is one plan picture per spec, always the latest; the sign-off picture is gone after the first revision.
- **Strength:** standard strength and high effort, the same as the plan picture.
- Unchanged: the button works at any point in Revise plan and at the end ([First-build screens](./09-first-build-screens.md)).

**Rejected**

- **A build view instead** (phases as columns with task cards): shows the build well, but is a new layout and loses what the plan does.
- **Before and after, side by side:** very clear, but twice the page and twice the drawing time.
- **No change marks:** the cheapest, but the change is the reason the person is in Revise plan.
- **Its own file beside the plan picture** (the recommendation put to the person): it would have kept the sign-off picture as a record and given a before-and-after for free; the person chose one plan picture per spec instead, gave no further reason, and kept [Button and flow](./04-button-and-flow.md)'s one-file-per-picture rule as it was.
- **Standard strength, medium effort:** faster, but the flow is still a judgment and the change marks add work.

**Consequences**

- [Button and flow](./04-button-and-flow.md) holds unchanged: still one plan picture per spec, now redrawn by Plan or Revise plan, whichever ran last. The popover's Open and the Overviews group read one file.
- [Reference or script](./12-reference-or-script.md): the plan data shape gains per-phase done and total counts, a re-opened flag, a changed mark per step, phase and risk (Revised or Added, proposed or applied), a change banner, and the not-reached placeholder reused for a missing requirements list.
- [Check pass](./08-check-pass.md): in a revision, the plan count set also checks that every task marked `🔄 REVISED` or `🆕 ADDED` in this revision lands on a marked step or phase, every re-opened phase is flagged, and the done counts match the phase files' `[x]` tasks.
- [Helper strength](./07-helper-strength.md) gains a row: revised plan picture at standard strength, high effort.
- A plan picture drawn after a revision no longer reflects the PLAN-DRAFT the person signed off; anyone wanting that record reads the PLAN-DRAFT itself.

**Gist:** The plan picture redrawn from overview.md and the phase files, with tasks done per phase, this revision's changes marked in place (dashed until approved) and a change banner; it replaces the plan picture; standard strength, high effort.

## Evidence

- `src/plan2code-1b-revise-plan.md`: Required Context is `overview.md` and every `phase-X.md`; Step 3 marks changed tasks `🔄 REVISED` and new ones `🆕 ADDED`, re-opens phases with `specs.mjs mark`, and marks a waiting `**Plan change:**` brief applied or dropped.
- `src/plan2code-2-document.md` (Templates, overview.md): Summary, Phase Checklist, Parallel Execution Groups, Tech Stack, Architecture, Risks and Mitigations, Success Criteria, Quick Reference, Completion Summary; no requirements section. The header carries a Source line naming the PLAN-DRAFT.
- The person, on the console (2026-12-05): picked The plan picture, plus progress; Marked in place; Replaces the plan picture (over the recommended Its own file, no reason given when asked); Standard, high effort. The recap was confirmed.
