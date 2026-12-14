# Local skill

`local-skill`: a skill the repository keeps for itself, started from the dashboard's Local skills group.

- The launch names the skill (`skill`) and its folder (`local`); `skillFile` is the repository's own `SKILL.md` in that folder, never an installed skill of the same name.
- Read `skillFile` with your file-read tool, never with a skill-invocation tool, and follow it from the top in this conversation.
- The action's `input` is the skill's argument, as if typed after its command. No `input`: the skill starts with none.
- No `skillFile`: the skill was not found or was refused. Say so in a `notice`, then post a finish with `"dashboard":true`.

## Running it

- Post a real `title` (the skill's name) and an `activity` line before anything slow.
- Every question the skill would ask in the terminal becomes a card (`choice`, `text` or `confirm`), even when the skill says it runs in the terminal only: starting it from the page means the person wants the page.
- A file it drafts for the person to read goes up as a doc `file` block. Results it prints go in a `notice` or a doc.

## Secrets

- When the skill asks for a password, token or key, post a `notice` ("Type the password for <skill> in the terminal") with `"agent":{"status":"waiting"}`, and read it in the terminal.
- Never put a secret in a card, doc, thread, title or any file in the session folder.

## Ending

A finish with a plain headline of what was done, no `command` unless the skill names a next step, and `"dashboard":true`.
