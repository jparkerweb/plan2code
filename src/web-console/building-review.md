# The Review, Mid-Session

The console points here on `__review`, or on a `review` card answered with a verdict. Part of the build contract (`building.md`). The same focused review runs from five doors:

- **`implement`:** the `review` verdict on the sign-off card, before anything is approved. A note sent with it is focus for the review. Settle the card in the post that goes back to work: `{"settle":true,"headline":{"stage":"Reviewing Phase 3","cleared":0,"total":0},"run":{"event":"review","id":"review"},"agent":{"status":"working","activity":"Reviewing the 7 files this phase changed","quietMinutes":15}}`
- **`quick-task`:** the **Review it now** button on the finished screen (`finish.review`), arriving as `__review`. Take it up with the same post minus `settle`, plus `"finish":null`.
- **`implement-review`:** Stage 2 (`notes/implement.md`).
- **`finalize`:** a yes on Step 2.5's "Run a final review" card (`notes/finalize.md`). Settle the card in the post that takes the review up, as for `implement`, with `"stage":"Final review"`. Scope is the whole feature's change set (Step 2.5), not one phase. With tasks marked blocked or over about 50 files (`references/final-review.md`), the card is one `choice` instead, with `allowOther:false`, the open checks and the named parts in `body`, at most one `recommended`; Do them first ends as a pause, Review now split or single, or Skip it: `{"id":"finalreview","kind":"choice","title":"Run a final review","allowOther":false,"body":"2 checks that need you are still open (6.4, 7.2). A review reads the code; it does not replace them. Do them first, or go on and keep them listed.\n\n63 files in three parts: the console cards (21), the Finalize prompt and notes (18), the tests (24). A split review costs about three times one review's helper work.","options":[{"text":"Do them first","recommended":true},{"text":"Review now, split in three"},{"text":"Review now, one helper"},{"text":"Skip the review"}]}`
- **`dead-code`:** a yes on Step 7.5's "Run a final review" card (`notes/dead-code.md`). Settle it as for `finalize`, with `"stage":"Final review"`. Scope is the removals and the files that named a removed item (Step 7.5).

Either way the post that takes the review up carries `"run":{"event":"review","id":"review"}`: the review runs inside this session, so no launch scores it. Never also resume under `--workflow review`, or it counts twice.

A quick-task finish carries `review` and `dashboard:true` and waits for whichever comes first:

| Arrives | Do |
| --- | --- |
| `__review` | Take the review up (below) |
| `__dashboard` | Take the session back as the dashboard (`console-finish.md`) |
| `__done` | `stop` the server: the session is over |
| `wait` exit 20 | `open --resume <sid> --workflow <yours>`, give the new link, keep waiting |

**Read `references/review.md`** and run the review as `references/review-in-build.md` says (on Finalize, Step 2.5 adds the whole feature's scope). Only what the page does differently is here:

- Scope is decided and not asked: the change set of this session. On Finalize it is the whole feature's (Step 2.5), not one phase.
- No commit instructions and no next-conversation routing mid-review; the way back out carries both.
- The page takes the whole report: the "top 10 of 15+" rule does not apply, and tables go in the doc.

## The findings

In loop mode the pick comes from `--fix`: post the findings and the pick as settled `handledBy:"loop"` items and ask nothing (`notes/loop.md`).

Post the full report as a doc, and the fix choice as one `multi` item, with `--wait`:

`{"docs":[{"id":"review","title":"Review findings","blocks":[{"id":"report","md":"## Overview\n\n...\n\n## Findings\n\n| # | Severity | Issue | File | Likely | From |\n...\n\n9 findings, 3 common, 4 from fixes"}]}],"items":[{"id":"fixes","kind":"multi","title":"Which to fix","required":false,"doc":"review","body":"Tick what should be fixed now. Anything unticked is written up as still open. Nothing changes until you send.","options":[{"k":"1","text":"Critical: token is logged in plain text","detail":"src/auth.ts:42. Fix: redact before logging. Likely: common. From: older code."},{"k":"2","text":"Warning: missing null check on the user lookup","detail":"src/users.ts:88. Fix: ... Likely: uncommon. From: older code."},{"k":"3","text":"Warning: cache file left half written","detail":"src/cache.ts:31. Fix: ... Likely: rare. From: older code."}],"presets":[{"label":"Critical and warnings (not rare)","ks":["1","2"]},{"label":"All of them","ks":["1","2","3"]}]}]}`

Findings keep numeric `k` (they are not lettered). Each `detail` ends with the finding's `Likely:` and `From:`; options rated rare are sent last, and the doc's findings table carries the Likely and From columns and the counts line. "Critical and warnings (not rare)" lists every Critical and only the Warnings that are not rare. `"doc":"review"` puts a "Read in full" button on the card: always carry it. Read the reply as Review Mode's fix choice: `Which to fix: 1, 2` is `S 1,2`, all ticked is `A`, `skip` or nothing ticked is "fix none, keep them as unresolved". Leave out a `preset` a set would not change. With zero findings there is no item: say so in the doc and go to the way back out.

## Fixing

Settle `fixes` (`"settle":true`) in the same post that goes back to work. A send with nothing ticked settles as `{"ks":[]}`. Then follow Review Mode's Post-Fix Flow, posting `activity` per fix ("Fix 2 of 3: the null check") and `quietMinutes` as in a build. In loop mode: one fix round, then a fresh re-check of only the fixes; with `--fix smart` a triage helper picks the findings first (`notes/loop.md`).

## The way back out

In loop mode the way out is the `loopOutcome` post, not a sign-off.

**`implement` and `implement-review`: back to the sign-off.** Fold the review results and still-open findings into the report doc, then reopen the sign-off without the review verdict and post the build's `headline` back. Its `body` and thread say what the re-check confirmed and which fixes nobody re-read (`references/review-after-fixes.md`); no `Recommended:` line, no `again` verdict, no recommended mark:

`{"headline":{"cleared":9,"total":9},"items":[{"id":"signoff","status":"reopened","body":"Reviewed and ready for sign-off. The review found 3 issues: 2 fixed, 1 still open in the Review findings tab. The re-check confirmed both fixes.","verdicts":[{"id":"approve","label":"Approve this phase"},{"id":"show","label":"Show me it working"},{"id":"changes","label":"I want changes"}],"token":{"approve":"approved","changes":"needs changes","show":"show me"},"thread":[{"who":"agent","text":"Review done: 2 of 3 findings fixed; the rest is in the findings tab."}]}]}`

`show` runs as `notes/implement.md` says and reopens this card without it. Approving now covers the fixes: there is no separate "Sign off the fixes" step. On approval continue at `notes/implement.md` (the finish).

**`finalize`: the closing gate, then Step 3.** With fixes made, post the same "Sign off the fixes" `review` item as Quick Task (below), recommendation and all. When it clears (or with nothing fixed), settle it in the post that starts Step 3, which carries the review outcome into the summary and every open finding into Known Limitations. No finish here; the `review` doc stays as a tab.

**`dead-code`: the same closing gate, then Step 8.** As `finalize`, but the post that settles it starts Step 8's report, which carries the review outcome and every open finding.

**`quick-task`: the closing gate, then the finish.** Post a `review` item "Sign off the fixes": `id:"checkfixes"`, `doc:"review"`, `"nothingYet":false`. Its `body`, in this order: what was fixed and what was left open; what the re-check confirmed, or that nobody fresh re-read the fixes; one line `Recommended: ...` with its reason in a sentence or two (`references/review-after-fixes.md`). Verdicts in this order: `approve` ("The fixes look right"), `again` ("Review again"), `changes` ("I want changes"), then `fixesonly` ("Check only the fixes") only when some fixes were left unread (a round below the re-check threshold, or the last fix after the two re-check limit); token `approved` / `review again` / `needs changes` / `check fixes`. The verdict that matches the recommendation carries `"recommended":true` (Stop: `approve`; Another round: `again`; Check only the fixes: `fixesonly`; the hands-on checks and a real run: none), at most one per card. `again` runs Review again (below). `fixesonly`: settle the card, run the re-check (`references/review-after-fixes.md`) over the unread fixes, add its result to the `review` doc, and post the card again under the same id with `"status":"reopened"`, without `fixesonly` and with a new recommendation. It is no new round and takes no new card number. When it clears, settle it in the same post as the new finish, posted without `review` and with `dashboard:true`; keep waiting for its buttons, `stop` only on `__done`. The finish:

- `headline`: "The review is done"
- `body`: findings by severity, what was fixed, what is still open, and the commit command for the fixes
- `command`: one commit for the whole quick task (changes and fixes together) in the project's commit format, with `commit:true` and `changelog:true`
- `doc`: `"review"`. The `headline` object goes back to the quick task's own (`{"cleared":4,"total":4}`).

**Review again (`again`, on every "Sign off the fixes").** The person wants another round. Round 1's cards are `fixes` and `checkfixes`; round 2's are `fixes-2` and `checkfixes-2`, then 3, and so on. Settle the card in the post that goes back to work, with `"stage":"Review round 2"` (and so on) and no new `run`: the review already scored. Run the review again as above, over the named areas when Another round was recommended (one line on the card says a note asks for the whole scope instead; no extra button), else over the same scope as round one, with this round's fixes in it (a fresh helper when one can start, as before), naming last round's still-open findings so they are not reported as new. Replace the `report` block with the new round's: one line per earlier round at its top, and a **Still open from earlier rounds** list (number, severity, file) at its end. Findings: the new `fixes-<n>` card, the fixes, then the new `checkfixes-<n>` card, the same verdicts. A round with no findings: say so in the report and take the way back out, whose totals, fixes and open findings cover every round, not only the last. It loops for as long as the person presses Review again.
