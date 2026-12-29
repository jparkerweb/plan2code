> Pathfinder planning note - decisions, not implementation work. Archive with the spec; do not delete.

# Half-written plan picture

Type: grill · HITL
State: resolved
Blocked by: none
Claimed: 2026-12-05 21:04
Resolved: 2026-12-05
Locked: no

## Question

What does the plan picture show while Plan is still under way? Plan overview content assumes a near-finished PLAN-DRAFT (requirement coverage, risk cards, success criteria), but mid-Plan some sections do not exist yet, and before any draft is written there is only the conversation. Candidates: draw only what exists and show each missing section as a warning placeholder; draw the decisions so far as a list until a draft exists; or draw the full layout with unreached sections grayed.

Recommended answer to react to: Draw what exists in the full layout, with each missing section as a labeled warning placeholder, so the gaps are visible; before any draft exists, the button stays grayed with the reason.

## Answer

**Decision.** At any point in Plan there is one plan picture, and it fills in as Plan goes.

- **Before a draft is on disk** (for a small or medium plan, the whole session until Phase 7; for a large one, until the checkpoint after Phase 3), it is drawn from what the conversation has settled so far: signed-off requirements, system context, stack, components. A progress strip on top says where Plan is ("Plan: Phase 5 of 7, Architecture"). The how-it-works flow appears once components exist.
- **Once a PLAN-DRAFT exists**, it is drawn from the draft, as [Plan overview content](./03-plan-overview-content.md) set.
- **Unreached sections** are quiet gray placeholders naming the phase that fills them ("Risks: comes in Phase 6"). Warnings stay for real gaps only, such as a requirement nothing delivers once components exist, or a risk with no mitigation.
- **Check:** it counts what exists and skips what is marked not reached.
- **Before the spec folder exists**, the picture is kept on this machine only, then moved into `specs/<name>/` when Plan creates it at the checkpoint or Phase 7. Drawing never asks the feature name early.
- Unchanged: the plan picture's content and its strength, standard strength and high effort ([Helper strength](./07-helper-strength.md)).

**Rejected**

- **A different picture until the draft** (Plan's seven phases as a timeline with the decisions as cards): fuller in Phases 1 to 3, but two layouts, data shapes and count sets to build. The progress strip carries "where are we" instead.
- **Grayed until a draft exists** (the question's own recommendation): the cheapest, but the button would be dark for most of a small or medium plan, against the person's call to have it at any point in Plan.
- **Warning placeholders for every missing section:** early on the page would be mostly warnings, drowning the real ones.
- **Leaving unreached sections out:** the cleanest page, but the person cannot see what is still to come.
- **Asking the feature name early and creating the spec folder** (as Plan does when a UI prototype is saved mid-Plan): the picture would be in the project from the start, but the dashboard would see a spec folder holding only a picture.

**Consequences**

- [Plan overview content](./03-plan-overview-content.md): its note that a mid-Plan picture "is a different picture, not this one with gaps" is superseded; the plan picture gains a progress strip and a not-reached placeholder state per section, and its flow is optional until components exist.
- [Reference or script](./12-reference-or-script.md): the plan data shape marks each section as filled or not reached (with the phase that fills it), and the script draws the progress strip and the gray placeholder.
- [Check pass](./08-check-pass.md): the plan count set skips sections marked not reached; the coverage check runs only once components exist.
- The off-spec home decided in [X-ray picture](./13-xray-picture.md) now serves Plan too: the same folder on this machine, keyed per project, and Plan's checkpoint and Phase 7 move the picture into the new spec folder. That move is one more step in Plan's save.
- [Revised plan picture](./16-revised-plan-picture.md) can lean on the same filling-in layout, since Revise plan always works on a written plan.

**Gist:** One plan picture that fills in: drawn from the conversation until a draft exists, with a progress strip and gray "comes in Phase N" placeholders; warnings only for real gaps; kept on this machine until Plan creates the spec folder.

## Evidence

- `src/plan2code-1-plan.md`: the PLAN-DRAFT is first written at the Large checkpoint (Phase 3, step 3) or at Phase 7; the spec folder is created there too, after asking the feature name. `notes/plan.md`: "Nothing is saved before the Large checkpoint or Phase 7".
- The person, on the console (2026-12-05): picked The plan layout, filling in (after asking for suggestions), Gray, naming the phase, and This machine, then moved; the recap was confirmed.
