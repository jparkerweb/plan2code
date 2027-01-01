# Helper Strength
> Shared by the skills that start helpers (subagents): the dashboard (lesson check only), Init, Init Update, Pathfinder, Plan, Revise Plan, Document, Quick Task, Implement, Implement + Review, Review, Finalize, X-ray, Diagnose, PR Prep, Test, Dead Code and Update Dependencies. Read it when you first start a helper in a session. Never invoked as a skill.

## The words

- **Strength:** `light`, `standard`, `strongest` or `inherit`.
  - `light`: your tool's fastest, cheapest model class.
  - `strongest`: its most capable model class.
  - `standard`: the one between them, often your tool's default.
  - `inherit`: the helper runs with the session's own model.
- **Effort:** `low`, `medium` or `high`, where your tool lets you set how hard a model thinks.

Never write a model or vendor name in a brief, a report or a file, and never invent a model id: map the word to whatever your tool offers.

## Picking a strength

| Helper's job | Strength | Effort |
|---|---|---|
| Lookups, reading code, checking docs, recon | light | low |
| Update Dependencies assess batch: release notes and caller search | light | medium |
| Revise Plan edit to one phase file, spelled out in the approved plan | light | medium |
| Build task in 1 or 2 files, with the change spelled out in the task | light | medium |
| Build task across several files, integration work, debugging | standard | medium |
| Build task needing a design decision the spec leaves open | strongest (or keep it yourself) | high |
| Pathfinder research question, sketch | standard | medium |
| Plan's PLAN-DRAFT cross-check against the conversation | standard | medium |
| Lesson check (`lesson-check.md`) | standard | medium |
| Visual overview: map, X-ray or Diagnose picture | standard | medium |
| Visual overview: plan or revised plan picture | standard | high |
| Visual overview: build picture | standard | medium |
| Review analysis, focused scope | standard | high |
| The re-check of a review's fixes (review-after-fixes.md) | standard | high |
| Review analysis, branch or full scope, or touching security, auth or data | strongest | high |
| Final review of more than about 50 files, one helper or split | strongest | high |

Decide from these signals: how many files the job touches, whether the task spells out the change, whether a design decision is still open, and the review's scope and risk. Never decide from how hard the task feels.

## Floor and escalation

- A review helper, or Plan's PLAN-DRAFT cross-check, never runs below `standard`.
- A retry, after a helper fails or after its work fails the phase's tests, goes one strength up and at least `medium` effort. Never retry at the same strength.
- When a `strongest` helper fails, its task comes back to you.

## Setting it

In this order:

1. Your tool accepts a model or effort setting when it starts a helper: set the closest match.
2. It lets you choose a helper profile or agent type instead: pick the one that matches.
3. Neither: start the helper without one, and it inherits.

Set it explicitly wherever you can. A helper left unset usually inherits the session's most capable and most expensive model.

## The person's choice (web console)

On the web console the person picks a profile in User Preferences, on the Subagents tab. A `Helper strength:` line in a `Subagents:` block replaces the Balanced default:

| Choice | Effect |
|---|---|
| Balanced (default) | The table as written |
| Thrifty | One step lighter in strength and effort; reviews never below standard |
| Best | Strongest and high effort for everything except lookups, which stay light |
| Match my session | No model or effort set on any helper, whatever the skill files say |

Thrifty never lightens a visual overview helper: it runs as under Balanced. Best and Match my session apply as usual.

## Reporting

On the web console, report each helper's `strength` and `effort` as it actually ran (`console-subagents.md`, Reporting helpers). Report `inherit` when you could not set it. When `console-subagents.md` does not list those two fields yet, your console is older than this file: leave them out, since it ignores them.
