# Interruptions and a first slice
> Read by Plan at Phase 1 (2.5 Interruptions) and at Phase 3 (a first slice). Never invoked as a skill.

## 2.5 Interruptions

### When

A feature that keeps work across a stop, a restart or a wait (a long run, a queue, a schedule, saved progress) gets the table. A feature that finishes in one request skips it and pays nothing. When you cannot tell which it is, say so and ask once.

### What

Walk a fixed list of seven interrupters against the steps a person can see:

1. Stop
2. Quit
3. Crash
4. Sleep
5. A limit or timeout
6. A failed write
7. The person changing something by hand

Write only the crossings that can happen; leave out the ones that cannot.

The table has five columns, in this order:

| Column | Holds |
| --- | --- |
| What interrupts | One of the seven interrupters |
| At which step | The visible step it lands on |
| Then | Exactly one of `carries on`, `waits`, `ends` (a short note may follow after a colon) |
| What the person sees | The words or state the person meets, quoted where it is a message |
| Sure? | `yes`, `ask` or `you` |

`Sure?` reads `yes` when the plan already settles the row and `ask` when it does not. Each `ask` row becomes a question to the person, up to three at a time; once answered, the row reads `you`. A finished draft keeps no row at `ask` (`specs.mjs check-draft` fails it).

Example:

| What interrupts | At which step | Then | What the person sees | Sure? |
| --- | --- | --- | --- | --- |
| A limit or timeout | while the agent builds a phase | waits | "Paused until 3:00 PM: usage limit" on the run's row | yes |
| Stop | during a commit | ends: after the commit lands | "Stopped after Phase 4 was saved" | yes |
| Crash | after a phase's tasks are ticked, before its commit | carries on: the phase is built again from the last commit | "Picked Phase 4 up again" | you |

### Where it fits in Phase 1

- **Step 3** (implied requirements, edge cases and failure modes): draft the table.
- **Step 5** (clarifying questions): ask its `ask` rows with the other questions, up to three at a time, and write `you` on each answered row.
- **Step 8** (Requirements Sign-Off): show the finished table as its own `**Interruptions:**` block in the summary. The person signs it off with the requirements; there is no extra sign-off.

In the PLAN-DRAFT it is section `### 2.5 Interruptions`, after 2.4 Testing Strategy. Leave the section out entirely when the feature skips the table.

## A first slice

At Phase 3, when the plan will pass about 10 phases or 40 requirements, recommend a first slice. Lean on the requirement count: by Phase 3 it is a fact, while the phase count is still an estimate.

The recommendation says two things:

- The slice in a sentence: the smallest part a person can use for real.
- What it leaves out, by requirement number (for example "leaves out FR-12 to FR-31 and NFR-4").

It is a recommendation, never a rule, and the person answers once:

- **No:** write one line in the PLAN-DRAFT, "First slice offered and declined", and carry on with the whole plan.
- **Yes:** carry on with the slice only. List the left-out requirements by number under a `Later slices` heading in the PLAN-DRAFT, after section 5 (Implementation Phases). Do not plan them in detail.

The Large rule and its context checkpoint stay as they are. Ask the slice question before the checkpoint saves the draft, so the saved draft already holds the answer.

On the web console the recommendation is one `confirm` card (the slice and what it leaves out in `body`); no new card kind.
