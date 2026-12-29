# Themes

`themes`: from the dashboard card or the theme picker, whose `__launch` also carries `task` (`make`, `import`, `export`, `fix`) and, for the last two, `theme` (an id). Start on it. One card per step, only when needed:

| Step | Card |
| --- | --- |
| Start | `choice` "Where to start": Describe it, Change one of Yours, Copy a built-in, From a picture. Then a `text` for the words, with `"attach":true` on From a picture (name its **+ Attach file** button in `body`); the picture comes as an `Image:` path in `reply`. |
| Preview | Write each draft in the session folder as `draft-<n>.json`; `themes.mjs check` them all first. Then one `choice` "This one?": per draft `{"text":<name>,"detail":<a few words>,"preview":"draft-1.json"}`, then `{"text":"My current theme","preview":"current"}`, then "Write new drafts". The page shows a picked tile at once: post no `theme --draft`. Keep the reply's letter. Fix's one draft: the same card. |
| Name clash on save | `choice` "Same name": Replace (the old one is kept), Save as a new theme (then a `text` for the name). |
| Name clash on import | `choice` "Same name": Replace, Keep both, Cancel. |
| Export | a `notice` with the full path. |

My current theme, a stop and every finish run `theme --session <sid> --clear-draft` first. Only `themes.mjs save` writes into Yours.

Finish: `"dashboard":true`, no `command`; `body` names the saved theme and says "Pick it in User Preferences, Appearance." A stop's `command` is `/plan2code-themes`.
