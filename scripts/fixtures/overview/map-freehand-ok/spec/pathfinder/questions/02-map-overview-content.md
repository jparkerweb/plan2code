> Pathfinder planning note - decisions, not implementation work. Archive with the spec; do not delete.

# Map overview content

Type: grill · HITL
State: resolved
Blocked by: none
Claimed: 2026-12-05 14:20
Resolved: 2026-12-05
Locked: no

## Question

What does the overview of a Pathfinder map show? Candidates: the destination, every decision with its gist, what each decision unblocked, rejected alternatives, out of scope, what is still not yet specified, the confidence scores, the glossary. And mid-Pathfinder, how open, blocked and claimed questions look next to decided ones.

Recommended answer to react to: A destination banner, a decision tree (decided, open and blocked by color, each box with its gist and a link), out of scope as a side rail, the four confidence scores as gauges, and remaining unknowns flagged as warnings.

## Evidence

- Probes and replies, 2026-12-05 (web console): Main picture A (dependency flow), Around the picture A, B, C, D, E (destination banner, out of scope rail, confidence gauges, not-yet-decided warnings, rejected alternatives folded), Undecided questions A (all shown, marked), Box links A (no links, detail folded in). Recap confirmed.
- Fact checked during the grill: on this map Check pass waits on two questions (Map overview content and Plan overview content), so the map's questions form a web where one question can have two parents, not a strict tree.
- The person asked for suggestions on all three first probes; the reasoning was given in each card's thread before the picks.

## Answer

**Decision.**

- **Main picture:** a dependency flow. Questions sit in columns in the order they can be taken, with arrows from each question to what it unblocks, so a question with two blockers shows both. It uses the flow block from the style kit.
- **Around it:** the destination word for word as a banner across the top; out of scope as a side rail of cards (ruled-out questions live there, not in the flow); the four confidence scores as gauges against the 18 the Clearing Gate needs; each not-yet-decided item as a warning callout; rejected alternatives under each decision, folded shut until clicked (no script needed).
- **Before the map clears:** every question is drawn in place. Decided is solid with its gist, open is hollow, blocked is dashed with a lock icon and a line to what it waits on, in progress carries a marker. Never color alone.
- **Box links:** none. Each box shows its gist; its decision and rejected alternatives fold open inside the page, so nothing breaks when the file is shared by hand.

**Rejected**

- **Tree:** tidier, but bends a question with two blockers into one parent, hiding a link the ground rules want visible.
- **Grouped cards:** easiest to read, but hides what waits on what.
- **Timeline of decisions:** shows pace, hides structure.
- **Glossary on the page:** often empty, and reads as reference material, not an overview.
- **Decided questions only, plus counts:** hides which chains are stuck.
- **Undecided questions grouped apart:** loses the arrows from decided to undecided questions.
- **Links to the question files:** a browser shows `.md` as raw text, and the links break once the page is shared by hand.

**Consequences**

- Unblocks [Sample overview](./10-sample-overview.md) (both its blockers are now decided).
- Gives [Plan overview content](./03-plan-overview-content.md) a layout to borrow: banner, gauges and warning callouts.
- Narrows [Check pass](./08-check-pass.md): no file links to resolve; instead count boxes against questions, arrows against `Blocked by:` lines, and side-rail cards against out of scope.
- Makes a mid-Pathfinder overview cheap for [First-build screens](./09-first-build-screens.md): it is this picture with some boxes still hollow.
- Big maps (25 questions) risk a crowded flow; the plan should keep decided boxes to the gist with detail folded.

**Gist:** A dependency flow (columns in take order, arrows to what each unblocks) with destination banner, out of scope rail, confidence gauges, warnings and folded rejected alternatives; undecided questions drawn in place; no file links.
