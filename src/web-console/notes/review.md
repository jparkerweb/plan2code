# Review

Standalone with nothing named: first a `choice` "What should I review?" from a quick scan (branch changes, uncommitted changes, specs, files you name; each with its size). A build's review skips it. Launched from the dashboard: `open --resume <sid> --no-open --workflow review`. Post `activity` while you read.

Findings are doc `report`; the fix menu is a `multi` or `choice` keyed by finding id with `"doc":"report"`, settled (`"settle":true`) in the post that takes the picks up.

Closing gate: `review` "Sign off the fixes", `"doc":"report"`, `"nothingYet":false`; body, verdicts (`fixesonly` when fixes were left unread) and recommended mark as `building-review.md` (Quick Task) says. `again`: another round, as its "Review again" says, but here the doc is `report` and its in-build rules (no commit) do not apply; a round with no findings goes to the lessons card, then the finish.

Lessons first: with lessons to offer (`references/lessons.md`, End), post its `card` as one `lessons` item with `--wait` before the finish.

Completion finish: `command` is the suggested commit when fixes landed (AGENTS.md format, `"where":"When you are happy with it, commit it from your terminal:"`, `"commit":true`), else none; `"dashboard":true`. A stop's `command` is the bare `/plan2code-review`, no dashboard.

Under `--loop` (a Review Loop round, desktop app only): read `notes/review-loop.md` after `console.md`; it replaces the scope card, the fix menu and the sign-off.
