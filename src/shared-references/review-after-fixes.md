# After the Fixes
> Read by Review, Implement, Implement + Review, Quick Task, Finalize and Dead Code once a review's fixes were made. Never invoked as a skill. Otherwise never read before fixes exist, with one exception: when a spec is in scope, every review reads Round records (below) as its findings are shown, fixes or not.

## The re-check

**When it runs.** After a round of fixes, one fresh helper re-checks only the fixes, without being asked, when the fixes changed more than two files or any fix answered a Critical or Warning. Below that no helper starts. The threshold is the same wherever fixes follow a review: standalone Review, Implement and Implement + Review before a phase is signed off, Quick Task, Finalize and Dead Code. Call it "the re-check" every time a person will read the word: in the report, on the card, in the sign-off.

**The brief.** Hand the helper the changed lines, their callers and each finding the fixes answer (its full finding line). Never hand it the session's reasoning, the fix plan or the work notes. It answers three questions for every fix:

1. Is the finding closed?
2. Is the same fault closed everywhere else it occurs?
3. Did the fix break a caller or a nearby state?

It may read but not write, as the reviewer brief's "What you must not do" says. It returns one line per fix (closed, or what is still open) and any new finding in the finding format, with `From: a fix in round N`. Verify each new finding yourself, as for any helper's finding. Strength: `references/helper-strength.md` (the re-check row).

**Limits.** What the re-check confirms is fixed. A fix made after a re-check gets a second re-check only when it answered a Critical or Warning. At most two re-checks start by themselves per round of fixes; after that, say plainly which fixes nobody re-checked. A re-check the person asks for (**check fixes**) always runs.

**Without a helper.** Where a helper cannot start or helpers are switched off, re-read the fixes yourself with the same three questions, and the card or the sign-off says nobody fresh re-read them.

The loops' re-check (Implementation Loop, Review Loop) asks two questions, fixed and nothing new; it differs from these three on purpose and is not changed here.

## The recommendation

Before another round, say what the last round showed and recommend one of three things. The person always decides.

- **Stop:** the round found no Critical at all and no Warning marked `common` in `older code`, and its fixes passed the re-check. Uncommon and rare Warnings, and faults other than a Critical that a fix made, do not ask for a round. Never say the code is clean: say a quiet round is not proof, and name what reading did not cover: the hands-on checks still open (the spec's phase files' tasks marked `[!]`) and, for a feature whose plan has an Interruptions table, a real run with a stop or restart on purpose. With no spec in scope, or a feature with neither, one short sentence.
- **Check only the fixes:** only when some fixes were left unread: a round below the re-check threshold, or the last fix after the two re-check limit.
- **Another round:** after any Critical, whatever its origin (a fix made it or not), in every round; and in full rounds one and two after a `common` Warning in `older code`.

Which findings came from a fix, and which full rounds came before, are known across conversations from the round records (Round records, below).

**Areas.** Another round runs over the areas of those findings, not the whole scope. An area is the files the Critical or common Warning findings cite plus the code that calls them, named by you in a few words. The person can still ask for the whole scope.

**The third round.** A full round reads older code, over the whole scope or narrowed to areas; a fix-only re-check does not count as a round. From the third full round on, the recommendation always adds that reading is now finding less than use would. Only a Critical still gets Another round recommended. After a common Warning in older code, recommend the open hands-on checks and a real run first (`Recommended: the open hands-on checks and a real run`), and name Another round over its area as the second choice in the reason.

## Sign off the fixes

After the fixes and the re-check, print:

- What was fixed, and what was left open.
- What the re-check confirmed, or that nobody fresh re-read the fixes, and which fixes nobody re-checked.
- One line `Recommended: <Stop | Check only the fixes | Another round over <areas> | the open hands-on checks and a real run>` (the last only from the third full round, as above), with its reason in a sentence or two.

Then the replies:

> Reply **approved** if the fixes look right, **review** to review again, **check fixes** to check only the fixes, or request changes.

- **review** reviews again: narrowed to the named areas when Another round was recommended. Say in one line that a note, or the words "whole scope", asks for everything instead.
- **check fixes** is offered only when some fixes were left unread; leave it out of the line otherwise.
- Add "(recommended)" after the reply that matches the recommendation (Stop: **approved**; Check only the fixes: **check fixes**; Another round: **review**). The hands-on checks and a real run match no reply, so none is marked. Never auto-approve.

**Inside a build** (`references/review-in-build.md`): Implement's and Implement + Review's sign-off states what the re-check confirmed and what nobody re-read, with no recommendation and no way to review again on it. Approving stays the only decision there. Quick Task, Finalize and Dead Code carry the recommendation as above.

On the web console the same card is described in `building-review.md`.

## Round records

Every review of a spec keeps a record: Review run by hand, the review after a phase in Implement + Review, the final review in Finalize, and the reviews the two loops run (Implementation Loop, Review Loop). A review with no spec in scope keeps nothing.

**What is written.** Each round writes `reviews/round-NN.md` inside the spec folder, `NN` two digits (`round-01.md`), numbered across the life of the spec, and adds one counts line to `reviews/rounds.md`; the same line opens that round's file. The file holds the report in full when the findings are shown, then a short ending after the fixes: what was fixed, what was left, and what the re-check said. A fix-only re-check adds to its own round's file and takes no number. Create `reviews/` when it is missing. Never stage or commit it: `specs/` is ignored by git.

**The counts line.** One line, in this shape:

```
Round 3 · 2026-12-24 · Finalize: 9 found (1 Critical, 4 Warning, 4 Suggestion), 3 common, 4 from fixes. Recommended: Stop. Chosen: Another round.
```

The word after the date is where the review ran: `Review`, `Implement + Review`, `Finalize`, `Implementation Loop` or `Review Loop`. A round with no findings still gets its line (`0 found`). It is written in two steps, in `rounds.md` and at the top of the round's file alike:

1. When the findings are shown, write found, common, from fixes and Recommended, and end the line `Chosen: ...`. Where the recommendation is known only after the fixes (Stop and Check only the fixes wait on the re-check), write `Recommended: ...` too and fill it in after the fixes.
2. Once the person, or the loop, picks, replace the dots with the choice. In a loop round Chosen names the loop (`Chosen: Review Loop`) and Recommended reads `Recommended: none (a loop round)` from step 1 on: a loop stops by its own rule, not by The recommendation. Inside a build, where the sign-off carries no recommendation, Recommended names what this file would have recommended and Chosen what the person replied.

**What a new round reads.** Before it reviews, a new round of the same spec reads `reviews/rounds.md` and the last round's file; older round files only to check where a finding came from (`From: a fix in round N`). Its number is one more than the highest in `rounds.md` (`01` when there is none).
