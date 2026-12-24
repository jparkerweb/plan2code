> Pathfinder planning note - decisions, not implementation work. Archive with the spec; do not delete.

# Style kit

Type: grill · HITL
State: resolved
Blocked by: none
Claimed: 2026-12-05 14:11
Resolved: 2026-12-05
Locked: no

## Question

What does the shipped style kit for overview pages hold, and how does it look? Sub-decisions: the colors, type and spacing (the console's own look, its accent and light or dark theme, or a look of its own); which optional building blocks ship (timeline, tree, flow, swimlane, card grid); and whether pages must be fully self-contained (no fonts, scripts or images fetched from outside the file).

Recommended answer to react to: The console's look and tokens, following the system's light or dark theme with a toggle on the page; a timeline, a tree and a flow block; fully self-contained, no network requests.

## Evidence

- Probes and replies, 2026-12-05 (web console): Overview look A (console look, light or dark), Building blocks A, B, C, E, F, G (timeline, tree, flow, card grid, gauges, warning callouts), Outside files A (fully self-contained), Accessibility A (baseline in the kit). Recap confirmed as written in the Answer.
- The person asked for suggestions on all three style probes; the agent's reasoning (standard accent over personal accent, print light, warning callouts from the ground rule, self-contained for the check pass and offline) was given in each card's thread before the picks.

## Answer

**Decision.**

- **Look:** the console's own tokens (`public/styles/tokens.css`) with the standard Plan2Code accent, never the drawer's personal accent, so every overview of a project looks the same whoever drew it.
- **Theme:** follows the viewer's system light or dark setting, with a toggle on the page; always prints in the light theme.
- **Building blocks shipped:** timeline, tree, flow, card grid, gauges and warning callouts.
- **Self-contained:** inline CSS and SVG, system fonts, no network requests of any kind.
- **Accessibility baseline (folded in from the map's open list):** status is never shown by color alone (an icon or label too), status colors are color-blind safe, every diagram carries a title and description for screen readers, the page stays readable at 200% zoom and legible in print.

**Rejected**

- **Console look, light only:** cheapest and print-friendly, but drops dark mode for people who live in it; the print-light rule covers the print case anyway.
- **A look of its own:** would make overviews feel apart from Plan2Code and means designing a second visual system.
- **The drawer's personal accent:** two people drawing the same project would produce differently colored overviews.
- **Swimlane block:** neither the map nor the plan picture needs it, and it is the hardest block to lay out.
- **Web fonts:** nicer type, but breaks offline viewing and adds an outside request.
- **A diagram library from a CDN (such as Mermaid):** cheaper for the agent to write, but breaks offline, adds a dependency, and the check pass could not count boxes without running it in a browser.
- **Accessibility as its own later question, or left out:** the pictures lean on color for status, so a rule was needed before any picture is designed.

**Consequences**

- Unblocks [Reference or script](./12-reference-or-script.md): the kit is six blocks, two themes and a print rule, which is enough CSS that a shipped shell is a real option.
- Moves [Sample overview](./10-sample-overview.md) one step closer (it still waits on Map overview content).
- Constrains [Map overview content](./02-map-overview-content.md) and [Plan overview content](./03-plan-overview-content.md) to these six blocks; anything else would be drawn freehand or need a new block.
- Gives [Check pass](./08-check-pass.md) inline SVG to count, and an accessibility item to check (title and description on each diagram, status not by color alone).
- Removed the accessibility bullet from the map's list of things not yet decided.

**Gist:** Console tokens with the standard accent, system light or dark plus a toggle, prints light; six blocks (timeline, tree, flow, card grid, gauges, warning callouts); fully self-contained; an accessibility baseline.
