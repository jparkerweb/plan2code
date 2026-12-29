> Pathfinder planning note - decisions, not implementation work. Archive with the spec; do not delete.

# First-build screens

Type: grill · HITL
State: resolved
Blocked by: none
Claimed: 2026-12-05 20:17
Resolved: 2026-12-05
Locked: no

## Question

Which candidate screens join the two sign-offs in the first build, and which wait for a later effort: mid-Pathfinder, mid-Plan, Revise plan, X-ray, Diagnose?

Recommended answer to react to: Mid-Pathfinder joins the first build (it is the sign-off picture with open questions shown); Revise plan, X-ray, Diagnose and mid-Plan wait for a later effort.

## Evidence

## Answer

**Decision.** Every candidate screen joins the first build. Visualizing is always useful, and making it available everywhere is the whole point of the feature. The Visual Overview button is lit:

- **Pathfinder:** at any point, not only when the map clears, so the person can see where the map stands and then pause the session.
- **Plan:** at any point, for the same reason, not only at the draft sign-off.
- **Revise plan:** at any point and at the end, to see the revised plan.
- **X-ray:** at the end, alongside the explanation.
- **Diagnose:** once a diagnosis exists.

Everywhere else (Document, Implement, Finalize and the rest) the button stays grayed with a reason, as Button and flow set.

**Rejected**

- **The two sign-offs plus mid-Pathfinder only** (the recommendation put to the person): it saved build work, but left no picture exactly when the person pauses mid-way, finishes an X-ray answer or reads a diagnosis.
- **The two sign-offs only:** same problem, worse.

**Consequences**

- The destination was redrawn with the person present: the picture is drawn at any point in Pathfinder, Plan and Revise plan, at the end of an X-ray answer and once Diagnose has written a diagnosis, and it is saved with the work rather than always with a spec.
- The last fog line (what the pictures for the other screens show) graduates into four new questions: what the X-ray picture shows and where it is saved when there is no spec, what the Diagnose picture shows, what a plan picture shows while the draft is half written, and what the Revise plan picture is drawn from.
- [Button and flow](./04-button-and-flow.md) holds: the hint line stays on the map-cleared and draft sign-off cards only; the button's lit screens are now these five workflows. Its "one file per picture per spec" rule now needs a home for X-ray pictures, picked up by the X-ray question.
- [Check pass](./08-check-pass.md) and [Helper strength](./07-helper-strength.md) were written for the map and plan pictures; the new pictures need their own check counts and strength, carried by their content questions.
- [Sample overview](./10-sample-overview.md) is unchanged: the map picture stays the target look.

**Gist:** All five screens get the button in the first build: any point in Pathfinder, Plan and Revise plan, X-ray at the end of an answer, Diagnose once a diagnosis exists.

## Evidence

- The person, on the console (2026-12-05): "the button is needed: any point during Pathfinder (users could want to see a current picture of the map and then stop pause the session); any point during Plan (for the same reason as Pathfinder); any point and at the end of revise (to view the revised plan); x-ray at the end, it goes along with the explanation; once there is a diagnosis we should have the option to visualize it as well. Visualizing is always useful and we should make it available (that is the whole point of this feature)."
- Recap confirmed; destination redraw approved ("Update it").
