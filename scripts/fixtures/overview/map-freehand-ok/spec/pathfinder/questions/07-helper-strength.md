> Pathfinder planning note - decisions, not implementation work. Archive with the spec; do not delete.

# Helper strength

Type: grill · HITL
State: resolved
Blocked by: none
Claimed: 2026-12-05 15:58
Resolved: 2026-12-05
Locked: no

## Question

What strength does the helper that draws an overview run at, and how does it fit the person's Helper strength setting (Balanced, Thrifty, Best, Match my session)? And when no helper can start, does the agent draw it itself or say it cannot?

Recommended answer to react to: Standard strength at medium effort under Balanced (one step up under Best, never below standard under Thrifty); without a helper the agent draws it itself after saying it will take a few minutes.

## Evidence
- Rules checked in `src/shared-references/helper-strength.md`: strengths light, standard, strongest, inherit; efforts low, medium, high; Pathfinder sketches and research run at standard, medium; reviews and Plan's PLAN-DRAFT cross-check never drop below standard; the person's setting is Balanced (as written), Thrifty (one step lighter), Best (strongest and high, lookups stay light) or Match my session (nothing set).
- Probes and replies, 2026-12-05 (web console): Who draws it A (helper, else the agent), Helper strength A (standard, plan at high effort). The person's note on strength: "NEVER use Thrify for drawing". Recap confirmed.
- The person asked for suggestions on the first probe; the agent gave reasoning for both in the cards' threads before the picks.

## Answer

**Decision.**

- **Who draws it:** a background helper when Subagents is on for the skill, so the person can keep answering questions and the main conversation never fills with SVG. With Subagents off, or no helper able to start, the main agent draws it itself and says the questions wait a few minutes.
- **Strength:** the map picture at standard strength and medium effort; the plan picture at standard strength and high effort.
- **The person's Helper strength setting:** Thrifty never applies to drawing (the person, in their words: "NEVER use Thrifty for drawing"). Under Thrifty the drawing helper runs exactly as under Balanced, strength and effort both. Best and Match my session apply as usual.

**Rejected**

- **Always the main agent:** the session freezes while it draws, and its one advantage (knowing what was said but never saved) does not apply to a page drawn from the saved files.
- **Helper only:** a person who turned helpers off would lose the feature behind a grayed button.
- **Standard, medium effort for both pictures:** the plan picture's flow is the one real judgment and deserves more thinking.
- **Strongest for the plan picture:** costs the most; worth revisiting only if sampled plan flows come out thin.
- **Letting Thrifty lighten it:** a light model writing a page of SVG is likely to come out broken.

**Consequences**

- Adds two rows to the Helper strength table (map overview: standard, medium; plan overview: standard, high) and a Thrifty exception beside the review floor; the plan sets their wording.
- [Button and flow](./04-button-and-flow.md)'s Drawing state lasts as long as the helper runs; with Subagents off the main agent should post an activity line saying the questions wait.
- The helper reports on the Subagents tab like any other, with its strength and effort.
- [Check pass](./08-check-pass.md) must say who checks a helper's page: the helper itself, or the main agent before the page opens.
- The helper's brief needs the source files, the popover's note and the drawing instructions, which [Reference or script](./12-reference-or-script.md) shapes.

**Gist:** A background helper draws it when Subagents is on, else the main agent; map picture standard and medium effort, plan picture standard and high effort; Thrifty never applies to drawing.
