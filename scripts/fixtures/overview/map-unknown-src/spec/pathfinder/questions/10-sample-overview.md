> Pathfinder planning note - decisions, not implementation work. Archive with the spec; do not delete.

# Sample overview

Type: sketch · HITL
State: resolved
Blocked by: 01, 02
Claimed: 2026-12-05 20:29
Resolved: 2026-12-05
Locked: no

## Question

Hand-draw a sample overview of this very map once its pictures are decided, open it in the browser, and get the person's approval (or redraw notes) so it becomes the target look Plan builds against.

## Evidence
- Drawn by hand as `pathfinder/sketch-01/map-overview.html` (generator `sketch-01/draw.mjs`), opened in the default browser on 2026-12-05. Checked in light and dark before it was shown.
- Round 1 reaction: all three picks as recommended (Flow columns, Card detail, Page order), after asking for suggestions on each; recap confirmed.

## Answer

**Decision.** The hand-drawn sample, `pathfinder/sketch-01/map-overview.html`, is approved as drawn: it is the target look Plan builds the map picture against.

- **Flow columns:** the first tier (questions that wait on nothing) splits into three sub-columns by status: Decided, Still open, and the questions others wait on, placed beside what they unblock so arrows stay short. Later tiers stay in strict take order.
- **Card detail:** equal-height cards showing state (icon and word), who settled it (You decided, Looked up, Codebase read), the name and the gist cut to about four lines; the full gist on hover; the rejected options in a fold that opens over the page. Print shows the whole gist.
- **Page order:** the gap banner (only when the check leaves gaps), the destination, a row of counts, confidence gauges beside "Worth a look" warnings, then the flow with the out of scope rail on its right. Verdict first, detail second.
- **Carried on the page:** the check pass's hidden tags (`data-ov` on every question, arrow, out of scope card, gauge, warning and the stamp), the footer stamp (drawn time, sources with saved times, check result), a light or dark toggle that starts from the system, light print.

**Rejected**

- **Strict take order for the first tier:** a 14-card tower on a wide, flat map, with arrows starting mid-column.
- **The tier wrapped as a grid:** open and decided questions mix, and arrows cross cards.
- **Full gist on every card:** uneven cards, about double the height, arrows bending round tall cards.
- **Name and state only:** a fold per card just to learn what was decided.
- **Flow first:** the warnings sink below a tall flow, against the ground rule that the picture makes problems visible.
- **Gauges and warnings beside the flow:** squeezes the flow and still stacks on a laptop.

**Consequences**

- [Reference or script](./12-reference-or-script.md) now has a concrete page to weigh: the sample's frame (header, banners, counts, gauges, warnings, flow canvas, rail, stamp, theme toggle) is fixed and repeats on every map picture, while only the cards, arrows and warnings change, which favors a shell that writes the frame.
- The flow's layout rule (status sub-columns in the first tier, fixed card size, absolute positions with arrows drawn between card edges) is a layout the drawer computes, not freehand: Plan should treat it as part of the drawing contract.
- [Check pass](./08-check-pass.md) gets its tag names from the sample (`data-ov="question|edge|out|gauge|warning|stamp|gap-banner|destination|flow|fog-empty"`).
- The plan, X-ray, Diagnose, half-written plan and revised plan pictures have no sample yet; each borrows this page's frame, gauges and warnings.

**Gist:** The hand-drawn sample in `sketch-01/map-overview.html` is the approved target look: status sub-columns in the first tier, equal four-line cards with folds, verdict sections above the flow, out of scope rail on the right.
