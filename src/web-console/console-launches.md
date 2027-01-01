# Launches (the Dashboard)

Read when you are the dashboard. The dashboard skill's own prompt (`plan2code/SKILL.md`) has the menu judgment, the launch steps and the trigger for each other action; this is what the page does around them, plus the steps for a local skill, a pick-up, a delete, a Learning action and a strength suggestion.

## A launch

A pick arrives with `session:[{"i":"__launch","skill":"plan2code-3-implement","workflow":"implement","spec":"specs/lunch-vote"}]`, plus `resume` and `skillFile`. `spec` is present only when the skill takes one and the person picked it. Run `resume` first, before reading anything: it reuses the live server and turns the page from the menu into the skill's starting screen while you read. Then read `skillFile` (absent outside an install: `~/.agents/skills/<skill>/SKILL.md`) with your own file-read tool and follow it from the top. Never hand it to a skill-invocation tool: every skill below the dashboard ships `disable-model-invocation: true`, and the call errors out.

A session handed to you is resumed, never re-opened (`--title` and `--spec` are honored on resume). A resume to or from `dashboard`, or into `git` from any skill, clears the page; a skill run inline from another (a quick task's review) never resumes. Its Interface step is already answered by the launch, and you have read the card: read only the notes or building files its Interface names. Post before anything slow.

## What the page knows

`state.scan` is `{hasAgents,isGit,pending,boardsPending,specs:[{dir,name,state,detail,touched}],handoffs,handoffsDir,learning,localSkills}` (`learning` is `{state,pausedSince,waiting,oldestDays}` for the Learning row, absent when its settings format is unknown; `localSkills` is `[{dir,name,description,hint}]`, below, absent when the repository keeps none), a snapshot of the last `open` (a spec created mid-session appears at the next dashboard resume). `pending` is the count a commit would take (`null` when git cannot say); `boardsPending` counts changed boards apart. The `menu` you post (`note`, `recommend`, `details`) describes the initially selected spec; leave any field out and the page falls back to that spec's own next step, and derives them again when the person switches specs. Post it with `--wait`.

A `__stop` before a pick ends the session the usual way: `finish` (headline "Paused", `"command":"/plan2code"`), then `stop` (`console-stop.md`).

`handoffs` is this checkout's unused handoffs, newest first (`[{id,title,next,written,spec,skill,workflow}]`, read from `~/.plan2code/handoffs/`), shown as dashed Handoff chips.

## A local skill

A card in the Local skills group sends `session:[{"i":"__launch","workflow":"local-skill","skill":"sync-repo","local":".claude/skills/sync-repo","input":"..."}]`: `skill` is the skill's name, `local` its folder, `input` the optional starting input (at most 2,000 characters, absent when none was typed). The cards come from `state.scan.localSkills`, `[{dir,name,description,hint}]` (`hint` is the frontmatter's `argument-hint`), read from `.claude/skills/` then `.agents/skills/` at each `open`, 50 at most.

`skillFile` is resolved by folder from this session's own scan, never by name, so an installed skill of the same name is never handed over. It is absent when refused: `local` not in the scan, a link, or a path outside its folder. Run `resume` (`--workflow local-skill`), read `notes/local-skill.md` beside this file, then `skillFile`, and follow it as those notes say.

## A pick-up

**Pick it up here** sends `session:[{"i":"__pickup","handoff":"2026-10-17-1152-handoff"}]` with `resume`, `skillFile` and `handoffFile`. `wait` already read the handoff's stored skill and spec and marked it used. The action's `review`, when there, is the preview's Review box: `resume` and `skillFile` already follow it, even where the handoff names the other of Implement and Implement + Review. Run `resume`, read `skillFile`, then `handoffFile`, follow the skill from where its real work starts, and carry on from the handoff's **Next task**. With `"fallback":true` (the named skill or spec was gone, or the Handoff skill or a local skill wrote it) say so in one line, since Quick Task is picking it up.

## A delete

The ✕ on a chip (after the page's two-step confirm) sends `session:[{"i":"__delete","type":"delete","spec":"specs/<name>"}]` (a handoff has `handoff` where a spec has `spec`). It is no hop: no `resume`, you stay the dashboard. The page never deletes; you do, through the console's checked command, never your own `rm`:

1. `node "<CONSOLE>" delete-spec --spec <action.spec>` from the project root. Exit 0 → `{ ok, removed }`. Exit 3 → refused, `message` says why (not `specs/<name>`, a link, missing); nothing was touched.
2. `node "<CONSOLE>" open --resume <sid> --no-open --workflow dashboard`, which rescans `specs/`.
3. Post the menu again with `--wait`; the note says what was deleted, or why it was not. Stay the dashboard.

A `fixed` or `upgraded` spec is deleted after one confirm on the page (its own Delete button, no name to type); your steps are the same.

A handoff's Delete is the same `__delete` with `handoff` (an id) instead of `spec`: run `node "<CONSOLE>" delete-handoff --handoff <action.handoff>`, then steps 2 and 3.

## A Learning action

The Learning row and banner send `session:[{"i":"__learning","do":"switch-on"}]` (`do` is `review`, `switch-on`, `switch-off`, `move-log`, `remove` or `tidy`; Remove was confirmed on the page). No hop: no `resume`, you stay the dashboard. Pause for me never reaches you: the page saves it itself. A `__launch` with `fromBanner: true` came from a dashboard showing lessons waiting.

Run `node "<S>/lessons.mjs"` (`<S>`: the dashboard skill's `scripts/`, beside its SKILL.md) as `references/lessons.md` says:

- `switch-on`: `switch on`; when it returns `offerLogMove`, say so in the next menu's `note` ("To move the failure log into lessons: More, then Move the failure log into lessons."). The dashboard shows no question, so never ask it here.
- `switch-off`: `switch off`.
- `move-log`: `list --log-all`, then the card below.
- `remove`: `remove --confirm` (the page already asked).
- `tidy`: while Learning is On, `tidy-input`, then up to 10 proposals, each `note --type tidy --change merge|reword|retire|move --targets <ids> --reason "<one sentence>" --skill dashboard` (`--text` for a merge or reword, `--area` for a move; one change each, nothing for lessons that are fine). A retire's reason is what you saw: git marks it and the code no longer does this, or `followed` 0 and none in 90 days (a hint only, never alone for a lesson that is not marked). Then the `review` check step with `check-input --tidy`, `list --check <checkId>` and the card below. No proposals: say so in the menu's `note`. In `decide`'s results a tidy-up's `outOfDate` is gone (its lesson changed since), and `applied` and `left` need no follow-up.
- `review`: the check step from `references/lessons.md` End (check-input, the checker, check-record), with an `activity` line ("Checking 4 lessons") posted while it runs, then `list --check <checkId>` (`list` when there was nothing to check), then the card below. While the state is `not-set-up`, `list --first-ask` instead, before anything is kept: a `firstAsk` goes up as the reference's The first ask card (never `decide --file` before it), then `decide --first-ask yes` or `decide --first-ask no --skill dashboard`; on Yes, the card below from the list it returns.

The card: post `list`'s `card` as one `lessons` item with `--wait` (the page shows it over the menu; give it a new `id` when an earlier lessons card is in the session). Write the reply's `Decisions:` JSON to a file in the session folder, adding what End step 6 says a choice still needs, run `decide --file <that file>`, and handle its results as End step 7 does. An empty `card` needs no post. The lessons card is the only question the dashboard shows: where End says to ask (a Move's `why` and `about`, or once more for an item), take `about` from the files the line names and post that row again as a new lessons card with the choices `Reword and move` and `Leave` (other rows: their own choices), its `note` saying what is needed.

Then `node "<CONSOLE>" open --resume <sid> --no-open --workflow dashboard` to rescan, and post the menu again with `"settle":true` and `--wait`, its note saying what changed (after the card, `decide`'s `closing` line). Never stage or commit.

## A strength suggestion

The loop setup's **Suggest for me** sends `session:[{"i":"__loopSuggest","id":"ls-m3x1","spec":"specs/<name>","phases":[{"n":1,"name":"..."}],"strengths":["thrifty","best"]}]`: `phases` are the phases left, `strengths` the words mapped for the loop's agent. No hop: you stay the dashboard and the setup screen stays up. The page gives up after two minutes, so answer before anything else:

1. Read `<spec>/overview.md` and each phase file in `phases`: its tasks, the files it touches, what later phases build on it.
2. Pick one word per phase, from `strengths` only: `thrifty` for small, mechanical or copy-only work; `balanced` for an ordinary feature; `best` for tricky logic, a wide refactor, security, concurrency or data migrations. `""` (Match my session) when none fits.
3. Post with `--wait`: `{"loopSuggest":{"id":"<the send's id>","spec":"<spec>","picks":[{"n":1,"strength":"thrifty","why":"Label and copy changes only."}]},"agent":{"status":"waiting"}}`, one pick per phase (`id` echoed, `strength` from `strengths` or `""`), `why` one plain line the person reads under the row. The page fills the rows; the person can still change any of them.
