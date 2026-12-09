> Pathfinder planning note - decisions, not implementation work. Archive with the spec; do not delete.

# Diagnose picture

Type: grill · HITL
State: resolved
Blocked by: none
Claimed: 2026-12-05 20:56
Resolved: 2026-12-05
Locked: no

## Question

What does the Diagnose Visual Overview show, and what does its check pass count? A DIAGNOSIS-<date>.md holds the symptom, how to reproduce it, the cause, the evidence and a sized fix, and lives in specs/<bug>/, so the picture can be saved beside it. Candidates: a cause chain from the symptom back to the root cause; the code path with the faulty step marked; or a card set (symptom, cause, fix, risk).

Recommended answer to react to: A cause chain from symptom to root cause, each link citing its evidence, ending in a fix card with its size; the check counts links against the diagnosis's evidence items.

## Answer

**Decision.** The Diagnose picture draws the code path with the faulty step marked.

- **Shape:** a banner with expected vs actual and the reproduction command; the path from the entry point the reproduction hits to the line where right turns into wrong, as boxes per file and function; the faulty step outlined in red with its evidence (the failing run, the bisected commit); a fix card at that step with what changes and its size, Small or Big. It is the same boxes-and-path shape as the [X-ray picture](./13-xray-picture.md).
- **Unproven diagnoses:** every ranked guess is drawn on the step it suspects, in dashed outline, numbered by rank, with what would confirm it, under a warning banner saying the cause is not proven.
- **Check:** steps against the cause's evidence, one fix card with its size shown; when unproven, one dashed mark per ranked guess and the banner present.
- **Strength:** the drawer works at standard strength and medium effort, like the map and X-ray pictures.
- Unchanged from earlier answers: the button lights once the diagnosis is written ([First-build screens](./09-first-build-screens.md)), and the picture is saved beside it in `specs/<bug>/`.

**Rejected**

- **A cause chain** (symptom back to root cause, each link citing evidence; the question's own recommendation): reads like an argument, but says why rather than where in the code. Better only for bugs spread across time or systems, with no single path to draw.
- **A set of cards** (symptom, reproduction, cause, fix, risk): the quickest to draw, but mostly repeats the file's headings in boxes.
- **The top guess only, the rest in a fold:** cleaner, but hides the other guesses and where they land relative to each other.
- **No picture until proven:** the cheapest, but goes against the person's call that visualizing is always useful, and an unproven diagnosis is when a picture best shows what to check next.
- **Standard strength, high effort:** slower, for little gain on a diagnosis that is already cited.

**Consequences**

- [Reference or script](./12-reference-or-script.md): the Diagnose and X-ray pictures share one block (boxes per file or function with a numbered path drawn over them); the script also needs a red faulty-step mark, dashed guess marks with rank numbers, and a fix card anchored to a step.
- [Check pass](./08-check-pass.md) gains the Diagnose count set above.
- [Helper strength](./07-helper-strength.md) gains a row: Diagnose picture at standard strength, medium effort.
- A diagnosed bug's folder moves to `specs--completed/` once Quick Task fixes and archives it; the picture goes with it, and, like any archived spec, gets no open route ([When the page cannot open](./11-when-the-page-cannot-open.md)).

**Gist:** Diagnose draws the code path from entry point to the faulty step (red, with evidence) and a sized fix card; unproven guesses dashed and ranked under a not-proven banner; standard strength, medium effort.

## Evidence

- `src/plan2code-diagnose.md`: Step 3 reads the code path from the entry point the reproduction hits to where the wrong value first appears; Step 4 names the cause (Proven or Unproven, ranked guesses when unproven) and sizes the fix Small or Big; Step 5 writes `specs/<bug-name>/DIAGNOSIS-<YYYYMMDD>.md`.
- The person, on the console (2026-12-05): picked The code path, faulty step marked and Every guess, ranked and dashed (each after asking for suggestions), and Standard, medium effort; the recap was confirmed.
