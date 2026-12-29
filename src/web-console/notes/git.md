# Git

Launched from the dashboard or a hand-off: resume the session. The board draws itself from `state.git`: **never post `git`** (exit 3). Your cards sit in its card slot.

A click arrives as one session action, and the board locks until your next post:

```jsonc
{"reply":"...","session":[{"i":"__git","op":"create","name":"feature/export-csv","from":"main","then":"commit","files":["src/a.js"],"ignore":["dist/"],"subject":"Export to CSV","push":true}]}
```

| `op` | Fields |
| --- | --- |
| `refresh`, `pull`, `push`, `abort`, `continue`, `done` | none (`refresh` with no remote: `plan refresh` gives no commands, just post `reread`) |
| `publish` | `remote?` (absent with several: `plan publish` asks) |
| `switch`, `delete` | `branch` (remote-only row is `<remote>/<name>`) |
| `create` | `name`, `from` |
| `cleanup` | `branches[]` |
| `commit`; `create` or `switch` with `then:"commit"` | `files[]`, `ignore[]`, `subject?`, `push?`: the Save form's one press, never asked again (the skill's **A commit from the board**). No `subject`: draft one and ask. `files[]` may be empty when `ignore[]` is not: commit only `.gitignore`. |
| `pr-host` | `host`, `kind` (already saved) |

**After an action**, ONE post with `--wait` and `"settle":true`:

```jsonc
{"reread":true,"items":[{"id":"git-result","kind":"notice","op":"push","title":"Pushed 2 commits to origin/feature/x","body":"a1b2c3d, e4f5a6b. [Open pull request](https://github.com/...)"}],"board":{"describe":"export-csv-button","suggest":{"subject":"Add the export button","files":["src/b.js"],"branch":"feature/export-button","part":2,"of":2}}}
```

- `reread` is `true`, or `{"refreshFailed":true}` after a failed Refresh. Only with the `git` workflow, else exit 3.
- `git-result` is one `notice`, replaced: what happened, short hashes, the `pr-url` link after a push or publish, and `op` naming the action that succeeded (one from the table above, or `"init"`): the board shows it as landed. A failure quotes git's stderr verbatim with `classify-error`'s `next` and carries no `op`, which keeps the form as sent; a commit that landed whose push failed keeps `op:"commit"`.
- `board` is replaced whole. `describe`: short kebab-case description of the changes still on the tree (names a new branch). `suggest`, after a hand-off: the commit that fills the Save form, with no card (`subject` and `files` required; `branch`, `part` with `of` optional).

**Cards per `plan`** (`git.mjs plan <op>`):

| `plan` says | On the page |
| --- | --- |
| `confirm` | `confirm` with `title`, `body`, `danger`, `consequences` verbatim; named files as `files:[{"path","state"}]`. |
| `card.kind:"switch"` | `choice` "Bring your changes?", exactly the given `options`: **Switch and bring them** (`bring`), **Commit first** (`commit-first`), **Cancel** (`cancel`); files in `body`, `reason` when git refuses (no `bring` then). `allowOther:false`. |
| `card.kind:"dirty"` | Same `choice`, **Commit first** / **Cancel**, `reason` in `body`. |
| `card.kind:"remote"` | `choice` "Publish to which remote?", one option per remote, `preset` recommended; then `plan publish --remote <it>` and its `confirm` (none when the push came with a commit). |
| `ask:false` | No card: run on the click. |
| exit 4 or 5 | Nothing run: `message` and `next` as the `git-result` notice. |

An `auth` failure: a `notice` that the tool never handles logins, with `next`.

| Commit step | On the page |
| --- | --- |
| A drafted message | Two cards in ONE post: a `text` "Commit subject" (`placeholder` the draft, `pattern` capping it at 100 characters; files in `body`) and a `choice` "Commit or push?": **Commit only** (not on `push:true`), **Commit and push** (recommended with a remote; `detail` names where), **Back to the files**, `allowOther:false`. |
| A split | Doc `commits` (each group's subject and files, files mixing concerns) plus `review` with verdicts `approve`, `change`, `single` ("One commit instead"), `back` ("Back to the files"), and, without `push:true`, a Commit only / Commit and push `choice` in the same post. |
| **Back to the files** | Settle the answered card, `_delete` the other: `reread` with `board.suggest` holding the draft (a split's first group) and the action's `files`. |
| Push | Picked with the commit: `plan push` / `plan publish` at once, no `confirm`. Any other push asks it. |
| `git init` | `confirm` naming folder and first branch (`init-check`'s `branch`, `danger:false`), `consequences` its `commands`. |
| `.gitignore` | A starter file: doc plus `review`. An `ignore[]` path was ticked: write it, no review. |

Risky files (`sensitive`, `large`) go in the card's `body`; a ticked one gets a warning card first. A card after a branch step or a commit goes with `reread:true`.

**Conflict help.** A pull, rebase or merge stopped on conflicts: `choice` "Resolve them for me?": **Yes**, **I'll fix it**, **Abort pull**. On yes, each stop is doc `conflict` (replaced per stop: step N of M, the commit replayed, each file with a one-line reason, per-file diff) plus a `review` with a fresh id per stop, `"nothingYet":false`, verdicts `continue`, `change`, `abort` ("Abort pull", `danger`). Only **Continue** runs `plan continue`'s commands; **Abort pull** runs `plan abort`. A file you cannot resolve confidently keeps its markers, as does **I'll fix it**. A `continue` click from the board's banner means the files are fixed: run `plan continue`; on exit 5 (markers left) post a `reread` with its `message` as the `git-result`. End with a `notice` summary.

**Meter.** Post `run:{"event":"git-commits","id":"<first short hash>","commits":N}` after each commit step, and `run:{"event":"git-conflict","id":"conflict-<n>"}` once per conflict help.

**Finishing.** **Done with git** is `op:"done"`. A `done` while one of your cards is open cancels it: record it `{"items":[{"id":"<id>","status":"answered","answer":{"text":"Canceled by Done with git"}}]}` (not `settle`) in the finish post, or, with nothing done, before resuming as the dashboard. Never run what that card asked. Something done: `finish` with the commits (hashes), pushes and branches created or deleted in `body`, no `command`, `"dashboard":true`. Nothing done: no finish screen; resume as `dashboard` (`open --resume <sid> --no-open --workflow dashboard`), read `~/.agents/skills/plan2code/SKILL.md`, post its `menu` with `--wait`, carry on from "Coming back from another skill". A stop's finish is a pause, "Paused ...", bare `/plan2code-git`.
