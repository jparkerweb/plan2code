> Pathfinder planning note - decisions, not implementation work. Archive with the spec; do not delete.

# Reference or script

Type: grill · HITL
State: resolved
Blocked by: 01
Claimed: 2026-12-05 20:42
Resolved: 2026-12-05
Locked: yes

## Question

Do the drawing instructions and style kit ship as one shared reference file the agent reads and follows, writing the whole page itself, or as a shared skill script plus a page shell (like ui-prototype.mjs) that writes the page frame, styles and theme toggle while the agent supplies only the content? A shared reference is cheaper to build and test; a script keeps every overview looking the same and makes the check pass easier.

Recommended answer to react to: A shared script plus page shell, so every overview shares one look and the agent writes only content blocks.

## Evidence
- Inputs weighed: [Where the drawing instructions live](./06-where-the-drawing-instructions-live.md) (any choice costs one pointer line per prompt; X-ray and Diagnose carry no UI Prototype scripts), [Style kit](./01-style-kit.md) (six blocks, two themes, light print), [Check pass](./08-check-pass.md) (hidden tags), and the approved [Sample overview](./10-sample-overview.md), whose frame repeats on every picture and whose flow layout is computed.
- The person, on the console (2026-12-05): picked "Script draws from data"; recap confirmed; asked for the reasoning to be recorded (Locked: yes).

## Answer

**Decision.** A shared skill script draws every Visual Overview from data. The drawer (the helper, or the main agent with Subagents off) writes a short data file: the cards with their state and gist, the links between them, the gauges, the warnings, the destination or summary, the out of scope items and the folded detail. The script lays it out (the approved sample's status sub-columns, equal cards, arrows between card edges), writes the whole self-contained page in the style kit with the hidden tags and the footer stamp, then runs the check. A freehand SVG slot takes any diagram the blocks cannot express, so the plan, X-ray and Diagnose pictures can still be rich; whatever goes in the slot carries its own tags for the check.

Why: the shortest Drawing state (a data file instead of a page of SVG), every picture looking the same whoever drew it, and a check that is nearly automatic because the script writes the tags it counts. The person accepted the cost: the biggest build of the three options.

**Rejected**

- **A script that writes only the frame** (the UI Prototype pattern, the drawer writing the diagram's HTML and SVG into a slot): a consistent frame, but every draw is still minutes of hand-written SVG, and the check depends on the drawer placing the tags.
- **A shared reference only:** the cheapest build, but the slowest draws, looks that drift between drawings, and a check that leans entirely on the drawer.

**Consequences**

- The build gains a shared skill script (data in, page out, plus the check) shipped into Pathfinder, Plan, Revise plan, X-ray and Diagnose, with its own `scripts/test-script-<name>.mjs` named in `test-lanes.json` and the root `package.json`, and a row in the shared-script table. The drawing rules (what each picture shows) still need a short shared reference beside it, one pointer line per prompt.
- [Check pass](./08-check-pass.md) simplifies: counts against the source files still run, but tag placement is the script's job; only the freehand slot relies on the drawer.
- Each picture needs a data shape: the map picture's follows from the sample; [X-ray picture](./13-xray-picture.md), [Diagnose picture](./14-diagnose-picture.md), [Half-written plan picture](./15-half-written-plan-picture.md) and [Revised plan picture](./16-revised-plan-picture.md) now decide content that must fit blocks or the freehand slot.
- [Helper strength](./07-helper-strength.md) still holds; writing data is lighter than writing SVG, which may let the map picture's effort come down later (not decided here).
- The sample's throwaway generator, `pathfinder/sketch-01/draw.mjs`, shows one way the flow layout is computed; Plan may read it, never lift it.

**Gist:** A shared script draws the whole page from a data file the drawer writes (layout, style kit, tags, stamp, check), with a freehand SVG slot for diagrams the blocks cannot express; the biggest build, accepted for fast, uniform draws.
