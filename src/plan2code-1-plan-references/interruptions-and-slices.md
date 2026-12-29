# Interruptions and slices
> Read by Plan at Phase 1 (2.5 Interruptions), at Phase 3 (a first slice), and before Phase 1 when it picks up a draft or starts from what an earlier slice left (Check for Existing Progress). Never invoked as a skill.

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

The recommendation says three things:

- The slice in a sentence: the smallest part a person can use for real.
- What it leaves out, by requirement number (for example "leaves out FR-12 to FR-31 and NFR-4").
- What happens to the rest: "The rest is saved. When this slice is finalized it comes back on the dashboard as Next slice ready, and you start Plan on it."

It is a recommendation, never a rule, and the person answers once:

- **No:** write one line in the PLAN-DRAFT, "First slice offered and declined", and carry on with the whole plan.
- **Yes:** carry on with the slice only, and write the rest down as below. Do not plan it in detail.

The Large rule and its context checkpoint stay as they are. Ask the slice question before the checkpoint saves the draft, so the saved draft already holds the answer.

On the web console the recommendation is one `confirm` card (all three things in `body`); no new card kind.

### Writing down the rest

Under a `Later slices` heading in the PLAN-DRAFT, after section 5 (Implementation Phases), write a numbered list of named groups, in the order you would build them. Each has its name in bold, its requirement numbers and a short description:

```markdown
### Later slices

1. **Keeping.** FR-2 to FR-9, NFR-4: a board can be saved with the repository
2. **Finding boards.** FR-25, FR-41: search, and a section for finished work
```

When only part of a requirement is left, keep its number in the group and say which part ("the Keep line of FR-37"), and keep those words when the group carries over.

The left-out requirements stay in section 2 with their full wording and numbers. When the slice is finalized a script copies them from there; a requirement removed from section 2 comes back as "not found".

### A draft Plan picks up

Before going on with a draft from Pathfinder, Quick Task or Test, count its requirements and phases. Over the same limit, ask the slice question once, before the phase it resumes at, and write the answer into the draft as above (a draft with no section 5 yet gets the `Later slices` heading at its end).

Never ask when the draft holds a `Later slices` list or the "First slice offered and declined" line.

## Starting from a next slice

A folder holding a `NEXT-SLICE-*.md` is what an earlier slice of a large plan left for later. Read the newest one as the Phase 1 brief. The folder's name is the feature name; never ask for one. A PLAN-DRAFT beside the brief is further along: resume the draft, and use the brief for wording and for groups the draft does not mention.

### Before the questions

1. Read the finished slice's plan, conversation log and Pathfinder map (the brief names those that exist) from `specs/<From>/`, else `specs--completed/<From>/`, where `<From>` is the brief's `**From:**` line. Treat their decisions as settled and do not ask them again.
2. That folder may itself have started from an earlier slice: it then holds a `NEXT-SLICE-*.md` of its own (its `**From:**` line names the one before) or an old `later-slices.md` (its first line does). Follow it back the same way to the first slice, and read those plans, logs and maps too. A later decision wins over an earlier one.
3. The finished slice in neither place: say "The earlier decisions could not be found, so I am working from the brief alone." and carry on.
4. Older advice under "Notes from the plan" on how to build a later slice gives way to these steps.

### What to ask

1. Ask first what changed now that the person has used the slice: what they would do differently, and what matters more or less than it did.
2. Then show the groups that are left, each with its requirement numbers and what it is for, and recommend the next one or two with a reason. When everything fits under the limit (about 10 phases or 40 requirements), recommend all of it. The person picks. On the web console this is one `multi` card, a group per option, with the recommended ones as a preset.
3. Name every item under "Wording not found" and ask what it should say, or whether it is still wanted.

The pick answers the slice question, so Phase 3 does not ask it again. When the person takes everything and that is over the limit, write the "First slice offered and declined" line.

Then carry on with Phase 1 as usual for the picked groups: read the code the earlier slice produced, ask only what is still open, and get the requirements signed off.

### What the new PLAN-DRAFT holds

- **Section 2:** the picked groups' requirements with their original numbers and wording, changed only where the person changed them. A new requirement takes the next free number of the whole plan (every earlier slice's, the brief's and this draft's), never one that is in use.
- **`Later slices`:** the groups not picked, in the form Writing down the rest shows, numbers unchanged. Their wording stays in the brief, which the script reads next time, so section 2 does not repeat it. The exception is a requirement the person gave or changed the wording of now: write that one in full in section 2 as well, or the new words are lost.
- **An item under "Wording not found"** that is still wanted goes with its group: section 2 when the group is picked, `Later slices` when it is not.
- **2.3 Out of Scope:** a group or requirement the person drops, written as dropped by them. Never leave one out silently: every requirement in the brief ends up in section 2, under `Later slices` or in 2.3.

### An older way back

- **A folder with only `later-slices.md`** (an earlier Plan2Code wrote it). Its first line names the finished feature. Run `node "<S>/specs.mjs" next-slice specs/<that feature> --dry-run --name <this folder's name>`, or with `specs--completed/<that feature>` when it is archived, and use the returned `text` as the brief. This folder has no brief on disk for the script to read next time, so the groups not picked keep their full wording in section 2, as in a first slice. The finished spec is gone from both places: work from the list and ask for the wording of what is needed.
- **No spec picked, and the person points at a finished slice** in `specs--completed/<name>/` (or `specs/<name>/`) that has a `Later slices` list. Run `node "<S>/specs.mjs" next-slice <that path>` and carry on in the `folder` it names. An `already` under `specs--completed/` means that slice is finished too: run it on that folder instead. Exit 5: the folder is taken by something else, so ask for another name and run it again with `--name <folder>`. Any other failure: show its `message` and do what `next` says.

Never write a `NEXT-SLICE-*.md` by hand: the script copies the wording exactly.
