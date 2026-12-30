# The Final Review: open checks, a big feature, the next slice
> Read by Finalize at Step 2.5 (with tasks still marked blocked, or a scope over about 50 files) and at Step 6 (with a `Later slices` list in `overview.md`, or a `NEXT-SLICE-*.md` brief or an old `later-slices.md` in the spec's folder). Never invoked as a skill.

## Checks that need you

**When.** Any task is still marked blocked (`[!]`) when Finalize reaches Step 2.5. The list and the count come from Step 1's task audit: each phase's `blockedTasks` and `totals.blocked`. No judging of wording: every blocked task counts.

**What to say, before the offer:**

> N checks that need you are still open (list). A review reads the code; it does not replace them. Do them first, or go on and keep them listed.

The list names each task by id with its blocker in a few words.

**The choices.** Three, in this order:

1. **Do them first** (recommended): Finalize stops and keeps its place.
2. **Review now**: the review runs; the checks stay listed.
3. **Skip the review**: record `skipped (your choice)` and go to Step 3; the checks stay listed.

With nothing blocked, none of this shows and the offer is the usual yes / no.

**Do them first.** End the session as a pause, with the command `/plan2code-4-finalize specs/<feature>/overview.md`. Nothing is written before Step 3, so the stop loses nothing. On the web console, a finish whose headline starts "Paused", with that `command` and no `dashboard`.

**Every open check, whatever was chosen,** leads Step 3's Known Limitations, with the same sentence above the list.

**In the Implementation Loop** nothing waits: the review runs as it always does, and the open checks lead the end report and the summary's Known Limitations, with the same sentence.

## A big final review

### The offer

**When.** The final review covers more than about 50 files: the count the review's own scan reports for Step 2.5's scope (the same count at which it batches by risk), not `git diff`'s.

**The parts.** Before the review starts, name two or three parts of the feature in a few words each, such as "the console cards" or "the Finalize prompt and its notes". Every changed file belongs to exactly one part. Show the parts, with their file counts, in the offer.

**The cost, in one line:** "A split review costs about three times one review's helper work."

**The choices.** One question, at most one choice recommended:

| Blocked tasks? | Choices, in this order |
|---|---|
| Yes | Do them first (recommended), Review now split, Review now single, Skip the review |
| No | Review now split (recommended), Review now single, Skip the review |

On the web console this offer, with or without blocked tasks, is the one `choice` card in `web-console/building-review.md` (the `finalize` door); Checks that need you without a split uses the same card with its two Review now choices replaced by one, "Review now".

The single review stays available. Where helpers cannot start or are switched off for this run, the split is not offered: the offer is the one Checks that need you gives, or the usual yes / no.

### How it runs

- Each part goes to its own fresh helper, up to three, each given `references/reviewer-brief.md` filled for its part only. Start them together.
- Over about 50 files the final review's helpers run at the strongest strength and high effort, one to three (`references/helper-strength.md`).
- The findings come back as one report, numbered once. A fault two helpers report is listed once, with every file and line they named.
- You verify every finding as usual, whichever helper raised it.
- The **Reviewed by** line names how many helpers read how many files each, such as "3 fresh helpers, one part each (21, 18 and 14 files)".
- One round's record and one counts line, as for any round.
- Only this first full round is split, and only in Finalize. Later rounds follow `references/review-after-fixes.md` (the re-check of the fixes, or another round over the named areas), each with one helper.

## After a slice

**When.** `overview.md` has a `Later slices` list, or the spec's folder holds a `NEXT-SLICE-*.md` brief or an old `later-slices.md` (it started from an earlier slice). With none of them, none of this shows.

**What to run.** After the archive question, whatever the answer was, on the path the spec has now:

`node "<S>/specs.mjs" next-slice specs--completed/<feature>` (archived) or `specs/<feature>` (not archived)

It writes the next slice's folder, `specs/<feature>-slice-<N>/`, holding a `NEXT-SLICE-<YYYYMMDD>.md` brief with the full wording of everything left. Never write the brief by hand.

**What to do with the answer:**

| It says | Do |
|---|---|
| `written` | The folder is new: say what comes next (below) |
| `already` | The folder was made before, and nothing was written: say what comes next, with the `folder` it names |
| `missing` is not empty | Name each id in the terminal and on the page, and say it is in the brief under "Wording not found" |
| `mentionedOnly` is not empty | Name each id: the text around the list mentions it but no group holds it, so it is only in the brief's notes |
| `groups` is empty, and `startedFrom` is set or the folder holds an old `later-slices.md` | The last screen says "Everything in the original plan is built, or was dropped by you." |
| `groups` is empty, with neither | Say nothing |
| Exit 5 | The folder is taken by something else. Ask what to do: another folder name (run it again with `--name <folder>`), or leave it |
| Exit 4 | Show the reason (`message`) and the command to run again (`next`) |

**Interrupted after the archive:** run the same command on `specs--completed/<feature>`; it writes the folder.

### What comes next

With a folder `written` or `already` there, the last screen (Step 7):

- names the groups that are left;
- suggests using the slice for real first: the next slice waits on the dashboard as Next slice ready;
- gives the command for when they are ready: `/plan2code-1-plan specs/<folder>`.

Step 7's "Files Created/Modified During Finalization" and "Archived Files" parts name the new folder as well: it was created in `specs/`, and it is not part of the archive.

On the web console, put the same words in the finish `body` and set `finish.nextSlice` to the folder (`"nextSlice":"specs/canvas-slice-2"`), which draws the **Plan the next slice** button. The suggested commit stays in `command` when there is one. An `already` folder under `specs--completed/` is finished too: leave `nextSlice` and the command out, and say so.
