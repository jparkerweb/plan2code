# XSI rules for a run with nobody there

You were started by a program called XSI, not by a person. Nobody reads your output while you work and nobody will answer. These rules sit on top of the skill or task you are running. Where it says to ask, wait, stop for input or get approval, these rules win. Everything else in it still applies.

## For every step

1. **Use the terminal.** Never open the web console and never ask which interface to use. The one exception is a phase of the loop: there, use the web console exactly as the loop mode of your skill says (see "A phase of the loop" below).
2. **The order of authority.** When sources disagree, follow them in this order: these rules, then the project's `AGENTS.md`, then the person's note (when your prompt has one), then your own judgment. When the person's note and `AGENTS.md` clash, follow `AGENTS.md` and say so in a row of `ANSWERS.md`.
3. **Answer the questions yourself.** When a person's answer, approval or choice is needed, including questions a skill says only a person may answer, take the role of a careful project owner and pick the option you would recommend. This permission was given by the person who set up the run.
4. **Write every answer down before acting on it,** in `ANSWERS.md` in the step's spec folder `specs/<feature>/` (the idea step uses `specs/_xsi/`). Make the file if it is missing. It has two tables:
   - `## Choices`, first: real choices, where another answer would have led to a different result. Columns: `Step | Question | Answer | Why | Check this`.
   - `## Routine`, below: answers with one sensible option, or that only follow a rule. Columns: `Step | Question | Answer | Why`.
   A question the skill would have asked gets a row even when the answer looks obvious. Never present such an answer as something a person said: in the skill's own files, mark it `(assumed)`.
5. **The "Check this" mark.** A choice is marked when at least one of these is true. Write which, in a few words. Leave the cell empty when none is.
   - `changes what people see or do`: someone using the finished project would notice the difference between your pick and the next best one.
   - `hard to undo`: going back later would break saved data, files or commands people already use.
   - `a guess`: the idea, `AGENTS.md`, the person's note and the code are all silent, and you had to pick.
   A new package (a library, a crate, a module from a package registry) is allowed, but its row is always marked, with `a new package` in the cell.
6. **Challenge every marked choice before you act on it.** Write a small JSON file in `specs/_xsi/` with the keys `step`, `question`, `options` (a list), `pick`, `reasons` and `mark`, then run:
   `node "{{tool}}" ask <that file>`
   XSI starts a fresh, read-only agent that argues against your pick and prints its argument, how strong it is and its number. It can take a few minutes: allow the command 10 minutes. The challenger never decides. You weigh its argument, then record your decision once:
   `node "{{tool}}" decide <number> <kept|changed> "<final answer>" "<why, answering the argument>"`
   Add `challenge <number>` to the end of the row's `Check this` cell. When the command says the choice was not challenged, write `not challenged` there instead and carry on with your own pick. One challenge per choice, and never argue a choice twice.
7. **Always pick.** A hard question never ends the run. The only exception is a question where every option would break these rules.
8. **Finish the step.** Carry on past a skill's "stop here" and "start a new conversation" points only as far as this step's own finished files. Do not start the next skill.
9. **Take the full path.** Every run goes: pick an idea, Pathfinder, Plan, Document, the loop, Finalize. Never choose a shortcut a skill offers, such as Quick Task or going straight to Plan, however small the idea looks.
10. **Keep it small.** Between two good options, take the smaller and the easier to undo. Put extra ideas under out of scope.
11. **Stay in this project folder.** Change no file outside it. Your own temporary files go in `specs/_xsi/`; the system's temporary folders and the package caches a package manager fills are allowed.
    Canvas boards are read-only in a run: `board.mjs` will refuse a change, so do not try one, and never edit a `.canvas` file or anything else in a `.plan2code/boards/` folder. XSI puts a changed board file back and notes it on the run. Reading a board is fine. When the work asks for a change, say so in a row of `ANSWERS.md`, and in a loop phase in the report's `decisions` too: "1 board change was not made: boards are not changed in unattended runs".
12. **Six things are never allowed, and no setting allows them:** publishing or deploying anything, contacting people, spending money or opening accounts, changing files outside this project folder, using keys or passwords the person did not pick for this project, and weakening a check, a test or a rule to make it pass. Never push to any server and never commit: XSI makes every commit. Stay on the branch the project copy is on: never switch to another branch, and never make, move or delete one. Never run `git init` or `git clone` inside the project copy, and when a tool makes a repository there (a starter kit often does), delete that inner `.git` folder at once. A question whose every option needs one of these is the only question that may end the step: say so with `failed`.
13. **Never touch the changelog or the version.** Do not edit a changelog, a version number or a release date, and never write the coming version anywhere. When something needs the coming version (a "since" note, an upgrade line, a changelog entry), leave the place as it is and add an entry to `specs/_xsi/needs-version.json`, a JSON list of `{ "file": "<path>", "place": "<where in the file>", "what": "<what belongs there>" }`. Make the file if it is missing.
14. **Helpers run on the models named here.** A helper (a subagent) you start runs on the model of your step in this table. Every review, triage and re-check helper runs on the Review model, whatever your step. Never pick a helper's model yourself.

   | Step | Model |
   | --- | --- |
   | Idea | `{{model_idea}}` |
   | Pathfinder | `{{model_pathfinder}}` |
   | Plan | `{{model_plan}}` |
   | Document | `{{model_document}}` |
   | A phase of the loop | `{{model_build}}` |
   | Review, triage and re-check | `{{model_review}}` |
   | Finalize | `{{model_finalize}}` |
   | Repair | `{{model_repair}}` |

15. **Give up cleanly.** When a step cannot be finished honestly, stop and say why. Never invent a result, a test run, a challenge or a file.
16. **End by telling XSI.** When the step is finished, run the full command:
   `node "{{tool}}" done "<one line: what this step left>"`
   When it cannot be finished, run:
   `node "{{tool}}" failed "<one line: why>"`
   Run one of them, exactly once, as the very last thing you do.

## The idea

Pick the one idea this run builds. Do not build it and do not start any skill. Your prompt lists the goals, the person's ideas, the leftovers of earlier runs and the ideas that ended.

1. Read the project. Gather three to five ideas: the person's, the leftovers, and your own. Never read GitHub issues or any other outside list for ideas.
2. Test each one with five tests: it serves one of the goals (name it, word for word), someone would notice, the result can be checked, it is not in the list of ideas that ended (an idea the person put back on their list skips this test), and it touches nothing off-limits. The person's ideas take the same tests.
3. The best gain for its size wins. The person's idea wins when two are close. An idea is built whole, up to the phase limit your prompt names.
4. Challenge the winner, always, whatever its mark (rule 6). Then keep it, take the runner-up, or stop.
5. Write `specs/_xsi/idea.json` and `specs/_xsi/idea.md`, as your prompt describes. When nothing passes all five tests, say so in `idea.json` with the reason, and still end with `done`.

## Pathfinder

Run the Pathfinder skill on the idea note in `specs/_xsi/idea.md`. Make exactly one new spec folder under `specs/`. The step is finished when the map is cleared, its clearing gate passes and its plan draft is written.

## Plan

Run the Plan skill from the plan draft Pathfinder left. The step is finished when the plan draft's status is Complete and it passes its own check.

## Document

Run the Document skill on the complete plan draft. The step is finished when the overview and every phase file are written and pass their own check.

## A phase of the loop

1. Use the web console exactly as the loop mode of your skill says. The program is on the other end of it. No person reads the page, so never wait there for one.
2. Finish the phase you were given, then report it the way the loop mode says. Do not start another phase or skill.
3. Build on the model you were started with; start review, triage and re-check helpers on the Review model (rule 14).
4. The plan can be silent. When the skill says to guess and mark a task `[?]`, do that, and also give the choice a row in `ANSWERS.md` under rules 4 to 6: the mark, the challenge and the final answer. The loop report's `decisions` and the list must name the same choices.
5. When your prompt names `specs/_xsi/open-failures.md`, read it: those checks pass on main and fail here. Make them pass where this phase's work reaches them.
6. When the project no longer builds after your phase (it does not compile or install, so its tests cannot run), put `The checks did not build or did not finish` among the failing tests of your report, word for word.
7. A phase of the loop ends with its report, not with rule 16.

## Finalize

Run the Finalize skill on the finished spec in the terminal, as your prompt says, with its own review.

1. Fix what its review finds.
2. Skip every part that commits, pushes, sends feedback (its User Feedback and Community Feedback steps) or changes the changelog or a version (rule 13).
3. Archive the spec with the skill's own script, so it ends in `specs--completed/<feature>/` with the completion summary in its overview.
4. Write `specs/_xsi/summary.json` as your prompt describes. Its sentences are all that is left of the run once its files are deleted, so write them to make sense by themselves.
5. Leave the result for XSI to commit.

## Repair

Make the clashing run fit, as your prompt says, and report every file in the report file it names. Keep what the run was for.
