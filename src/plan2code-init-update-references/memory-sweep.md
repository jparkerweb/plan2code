# Step 8: Agent Memory Sweep

Agents keep their own notes about a project outside the repository, where the next
agent never sees them. Find those notes, sort each with the person, and move the
ones worth sharing into the repository. The script decides which folders belong to
this project and makes every change outside it; you judge what each note is worth.

`<S>` is the skill's `scripts/` folder. Nothing is written, moved or deleted
without the person's yes. Never stage or commit. Only remembered notes count (the
files an agent writes to recall facts next session), never chat history, plans or
settings: a file in a named folder that is not a note gets no row.

## 1. Find

```
node "<S>/agent-memory.mjs" find
node "<S>/agents-md.mjs" hard-lines
```

Judge the hard lines (section 2) before deciding there is nothing to do. **No
notes, no cloud line, no unknown agent, no unreadable folder or file and no hard
line needing a look: say nothing and end the workflow.**

From `find`'s `agents`, say or ask each of these first (console: the plain lines
in one `notice` item):

- `status: unknown`: "I don't know where <name> keeps notes. Point me at the
  folder, or skip." Console: a `text` item with `"required":false`. A named folder:
  run `find --folder <path>` (saved nowhere, this run only) and pass the same
  `--folder` to `plan`.
- A cloud agent with a `reviewUrl`: one line naming the agent, that its notes are
  kept on its vendor's servers, and the URL. With `unconfirmed`, word it "may keep
  notes". These are never sorted or deleted.
- A folder labeled `guess` (`find` gives only its count): one yes or no per
  folder before its notes join the card: "<belongsTo> is gone. Its notes folder holds <noteCount> notes. Sort them
  too?" Console: a `confirm` item each, at most three open at once. Yes: run
  `find --guess <its path>` for its notes, and pass the same `--guess` to `plan`.
  No: leave it out this run (no rows, no decisions).
- A folder labeled `live-worktree`: "<belongsTo> holds <noteCount> notes: run
  Update AGENTS.md there to sort them." No rows.
- `unreadable` or `skipped`: name the folder or file, the reason and the `command`
  for the person to run. Carry on with the rest.

A folder's `index` is its `MEMORY.md`, not a note: it gets no row. When its text
holds facts that are not pointers to a note file, say which file, and that those
lines are not sorted. That counts as something found.

A note that opens with a frontmatter block (between `---` lines): leave the block
out of what you show, on a row or in the terminal.

## 2. Judge

**Delete is suggested only with a citation**, one of:

- **Covered:** AGENTS.md or `.agents-docs/` states the same rule. Evidence: the
  quoted line with its file and line number.
- **Out of date:** a concrete claim in the note (a path, a name, a command, a
  setting) was checked against the code and found false. Evidence: what was checked
  and what was found. A habit or preference has nothing to check.

A topic merely mentioned is not covered, the project's lessons never count, and age
is never a reason. A partly covered note starts on a move, with the covered part as
a hint in its evidence.

Every other note starts on a move:

- **A project fact:** one existing section. `inspect` gives the files and sections.
  In a progressive AGENTS.md, suggest AGENTS.md itself only for its always-inline
  sections. Nothing fits: the closest file, with `noCloseFit`. Never a new section
  file.
- **A mistake and its fix:** the Failure log, one line with its reason. Merge it
  into an entry on the same topic when there is one (a `replace`). If the log would
  pass 17 entries, add a row per entry you propose to prune.
- **A personal preference:** `.agents-docs/AGENTS-personal.md` (or a path inside
  the project the person names, outside `.agents-docs/`). It stays out of git, and every agent on this
  machine can read it.

Reword each moved note to the wording step in Keeping this file current: one line,
the correct behavior and why.

A line with `also` is in that file more than once (those line numbers), so no
one edit can name it: its row's only choice is `leave-for-now`, and its evidence
says where the copies are.

**Hard lines:** from `hard-lines`, drop each line that only quotes a hard word
(such as the wording step itself), each line that already gives its reason,
and each one guarding something that loses data or work, leaks a secret or breaks
the build or a shipped contract and says so. For each one left, propose the softer
wording (the whole line, list marker included) or the reason that makes it worth
keeping hard.

## 3. Sort on the console

One `sort` card, after the questions above are answered. Groups, leaving out empty
ones: `covered` "Already in AGENTS.md", `stale` "Out of date", `repo` "Move into
the repo", `personal` "Personal", `hard` "Rules worded hard", `prune` "Make room in
the Failure log". `spots` are `AGENTS.md`, each `.agents-docs/` file `inspect`
lists (the personal file aside) and `Failure log`.

```json
{"items":[{"id":"memory","kind":"sort","title":"Sort agent notes","body":"Notes kept outside this repository. Nothing changes until you approve the whole change.",
"groups":[{"id":"repo","title":"Move into the repo","bulk":"Use the suggestions here"},{"id":"hard","title":"Rules worded hard","bulk":"Use the suggestions here"}],
"spots":["AGENTS.md",".agents-docs/AGENTS-testing.md","Failure log"],
"rows":[{"id":"3f2a9c01b7de","group":"repo","agent":"Claude Code","file":"feedback_tests.md","text":"Run one page test alone first.","more":"The full run is flaky when the machine is busy.","evidence":"Not in AGENTS.md.","suggested":"repo","spot":".agents-docs/AGENTS-testing.md","choices":["repo","personal","leave","delete"]},
{"id":"9b1c44e0a2f3","group":"hard","agent":"AGENTS.md","file":"AGENTS.md: Testing","text":"- Never run the full suite.","evidence":"No reason given.","suggested":"soften","proposal":"- Run the targeted suite first; the full run takes minutes.","reason":"A full run takes over 20 minutes.","choices":["soften","keep","leave-for-now"]}]}]}
```

- A note row's `id` is the note's `id`; `text` is its first two lines after any
  frontmatter and `more` the rest. For a `worktree`, `guess` or `named` folder, `evidence` names its old path.
- A note with `secret`: add `secret: {kind, part}`, offer
  `["reword","personal","leave","delete"]` (never `repo`), suggest `reword` with a
  `spot`, and use `find`'s text, where the value is already cut. Say in its
  `evidence` that Personal and Reword save the text without the value and delete
  the note, so only Leave keeps the value (the backup holds it for 30 days).
- A row with `secret` starts on Leave or on nothing, even when it also carries a
  `flag`.
- A note with `flags` (email or phone): add `flag: {kind, reason}`, suggest
  `personal`.
- A hard row's `id` is the `hard-lines` id; choices
  `["soften","keep","leave-for-now"]`; `proposal` fills the Soften box, `reason`
  the Keep hard box.
- A prune row: any new id, choices `["delete","leave-for-now"]`, suggest `delete`.

**The decisions file.** Turn the reply's `Sorted:` JSON (`id`, `choice`, `spot?`,
`text?`, `reason?`) into `memory-decisions.json` in the session folder:

```json
{"notes":[{"note":"<id>","hash":"<hash from find>","choice":"repo","insert":{"file":".agents-docs/AGENTS-testing.md","heading":"## Targeted tests","text":"- Run one page test alone first: the full run is flaky on a busy machine."}}],
"hardLines":[{"line":"<id>","choice":"soften","replace":{"file":"AGENTS.md","before":"- Never run the full suite.","after":"- Run the targeted suite first; the full run takes minutes."}}],
"personal":{"path":".agents-docs/AGENTS-personal.md","create":true,"gitignore":true}}
```

- Note choices are `repo`, `personal`, `leave`, `delete`. A note's `reword` becomes
  `repo` with the person's `text`, as they wrote it. `leave` and `delete` take no
  `insert`. Every note keeps its `find` `hash`.
- `heading` is the whole heading line in the chosen file. The person changed the
  `spot`: pick the heading in the new file. The `Failure log` spot is
  `AGENTS.md`, `## Failure log`.
- `replace` (`file`, `before` as one whole line, `after`) stands in for `insert`
  to merge into an entry. One line takes one replacement: when two notes merge
  into one entry, the first carries the combined `replace` and the second becomes
  `delete`, which the review says.
- Hard rows: `soften` uses the reply's `text` as `after`; `keep` is the line with
  the reply's `reason` added; `leave-for-now` is `{"line":id,"choice":"leave"}`.
- A pruned entry is a `hardLines` entry with `"choice":"soften"` and `"after":""`.
- `personal` only when a note goes there: `create` when the file is missing,
  `gitignore` when git does not already ignore it.
- AGENTS.md has no link to `personal.path` (whether or not the file is new): add
  one more `hardLines` entry (`"line":"personal-link"`, `"choice":"soften"`) with a
  `replace` in `AGENTS.md`: `before` is the last line that is not blank above the
  first `##` heading, and `after` is that line, a blank line and "Read [personal
  notes](./<personal.path>) if the file exists." Never put the link inside a `##`
  section: `inspect` would take it for that section's detail file. It already links
  it: add nothing. That line is in AGENTS.md more than once (a `---` rule, a
  closing fence), or there is no `##` heading: use the `# ` title line as
  `before`.

**Plan.**

```
node "<S>/agent-memory.mjs" plan --file <session>/memory-decisions.json --out <session> [--folder <path>] [--guess <path>]
```

- `refused` (a secret headed for a checked-in file): post those rows again on a new
  `sort` card as secret rows, keep the other picks, and plan again.
- `problems`: fix the decisions file and rerun.
- No `repo` files and no `outside` entries: say nothing changes, and end.

**One review**, before anything is written. A `review` card on one doc: an `md`
block listing the outside deletes and index lines grouped by folder (each with its
old path when gone, and `indexKept` with its reason), the `backup` folder, any
`flagged` note, any secret note whose value leaves with its file and any note
deleted because another now carries it; then `{"id":"diff","diff":"memory.diff"}`, left out when `diff` is
null.

```json
{"docs":[{"id":"memory-change","title":"The change","blocks":[{"id":"outside","md":"## Deleted outside the repository\n\n..."},{"id":"diff","diff":"memory.diff"}]}],
"items":[{"id":"memory-review","kind":"review","title":"Approve the change","doc":"memory-change","body":"Read the project edits and the deletes, then approve or reject.","verdicts":[{"id":"approve","label":"Apply it"},{"id":"reject","label":"Change nothing","danger":true}]}]}
```

## 4. In the terminal

No card. Go section by section, in the same groups and with the same rules: a
numbered list (the note's first two lines, its agent and file, the evidence, the
suggestion) and one question per section. A section whose suggestion is Delete asks
for the numbers to delete. A secret note shows only the cut value, with the same warning that only Leave
keeps it. Then write the
decisions file in the OS temp folder, run `plan` with `--out` there, print the diff
and the outside list with the backup folder, and ask one yes or no.

## 5. Apply and sum up

Only on the yes (console: verdict `approve`):

```
node "<S>/agent-memory.mjs" apply --plan <planFile> --confirm
```

On a no, or `reject`: say nothing was written, and end.

- A file changed since the plan: nothing was written. Plan again and show the new
  change.
- `left` entries: name each `path` and `reason`, and give its `command` for the
  person to run. What `landed` stays. A later run shows leftover notes again.
- You may not write or delete there: give the person the `apply` command above.

Sum up in a few lines: what moved where, what was deleted, anything left and why,
the backup folder and the exact `restore` line (backups sit in
`~/.plan2code/memory-backups/` for 30 days). When
`find`'s `authors` is more than 1, add: "Teammates' agent notes are on their own
machines; they can run Update AGENTS.md too." On the console this summary is the
`finish` body.
