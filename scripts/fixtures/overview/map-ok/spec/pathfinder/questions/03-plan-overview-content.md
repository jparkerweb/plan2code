> Pathfinder planning note - decisions, not implementation work. Archive with the spec; do not delete.

# Plan overview content

Type: grill · HITL
State: resolved
Blocked by: none
Claimed: 2026-12-05 14:35
Resolved: 2026-12-05
Locked: no

## Question

What does the overview of Plan's draft show? Candidates from the PLAN-DRAFT sections: executive summary, requirements, tech stack, architecture, phases, risks, success criteria, open questions, assumptions, plus the confidence scores.

Recommended answer to react to: A one-line summary banner, an architecture diagram, the phases as a timeline with what each delivers, risks as a heat strip, success criteria as a checklist, and any open questions flagged as warnings.

## Evidence
- Plan's draft format checked in `src/plan2code-1-plan.md` (Templates, PLAN-DRAFT Format): Executive Summary; Requirements (FR-N, NFR-N, Out of Scope, Testing Strategy); Tech Stack table; Architecture (pattern, system context diagram, components table, data model, API design); Implementation Phases (goal, dependencies, tasks); Risks table (likelihood, impact, mitigation); Success Criteria; Open Questions; Assumptions; four confidence scores, 90% overall needed for the draft.
- Probes and replies, 2026-12-05 (web console): Plan main picture first offered as phase timeline, architecture flow, coverage grid, then a tagged phase timeline. The person's note: "most of the time I see myself wanting a function flow overview and not really the phase build order (agents will build it anyways, so I dont care)". Reworded to three readings of a function flow; picked A (how it works, step by step). Around the picture A, B, D, E, F, G, H, J, K. How risks look A (card grid, worst first). Recap confirmed.
- The person asked for suggestions on all three probes; the reasoning was given in each card's thread before the picks.
- No lock offered: the picture's content is easy to change later.

## Answer

**Decision.**

- **Main picture: how it works, step by step.** One flow from what sets the feature off to what comes out. Each box is a step, tagged with the component that does it, with branches for failure paths. It shows what the feature does, not the build order: the agents own the order, so the person signing off does not need it up front. It uses the flow block.
- **Where the flow comes from:** the draft has no ready-made flow, so the agent builds it from the requirements, the components table and the API section.
- **Around it:** the executive summary word for word as a banner; the four confidence gauges against the 90% Plan needs; requirement coverage, with any requirement nothing delivers shown as a warning; risks; success criteria as written; open questions as warning callouts; an out of scope side rail; assumptions folded shut; phases as one compact line each (name, goal, task count), tasks folded.
- **Risks:** a card grid, worst first by likelihood times impact, both named in words with an icon, each with its mitigation; a risk with no mitigation becomes a warning.
- The six style kit blocks cover the whole page; no seventh block.

**Rejected**

- **Phase timeline (plain or tagged with requirements) as the main picture:** the agents decide and follow the build order, so it is not what the person wants to see first. Phases survive only as compact lines.
- **Component flow as the main picture:** shows structure, not what happens in what order.
- **Person's journey:** clear for a UI feature, nearly empty for a backend one.
- **Requirement coverage grid as the main picture:** strong at gaps but grows to 20 by 5 cells and says nothing about behavior; kept as a supporting section.
- **A separate architecture flow around the picture:** each step already names its component.
- **Tech stack cards:** in a plan2code draft it is mostly what the project already uses.
- **Likelihood by impact grid for risks:** familiar, but a seventh block to build, print, theme and check, worth it only for plans with many risks.
- **Plain risks table, folded:** hides risk from the person signing off.

**Consequences**

- Unblocks [Check pass](./08-check-pass.md). The plan picture's flow is a judgment, so it cannot be counted line for line against the draft; the check can still verify every step names a component in the draft's components table, every requirement lands on a step or the coverage list, and every risk, open question, success criterion and out of scope line appears.
- Gives [Sample overview](./10-sample-overview.md) nothing new to draw: it samples this map, which has no plan draft yet. The plan picture's look comes from the same kit and the map sample's banner, gauges, warnings and rail.
- Puts more weight on the drawing instructions decided in [Reference or script](./12-reference-or-script.md): turning a draft into a step-by-step flow is the hardest part of the plan picture to teach.
- A mid-Plan picture (still fog) would have no flow until the architecture phase, so it is a different picture, not this one with gaps.

**Gist:** A how-it-works flow (steps tagged with their component, failure branches) with summary banner, confidence gauges, requirement coverage, risk cards worst first, success criteria, open-question warnings, out of scope rail, folded assumptions and compact phases; no build-order timeline.
