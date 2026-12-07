# Themes

`themes`: from the dashboard card, or from the theme picker, whose `__launch` also carries `task` (`make`, `import`, `export`, `fix`) and, for `export` and `fix`, `theme` (an id). Start on that task. One card per step, only when needed:

| Step | Card |
| --- | --- |
| Start | `choice` "Where to start": Describe it, Change one of Yours, Copy a built-in, From a picture. Then a `text` for the words; on From a picture it carries `"attach":true` (a **+ Attach file** button under the box; name it in `body`, not a paperclip), and the picture comes as an `Image:` path in `reply`. |
| Preview | Write each draft as a new file directly in the session folder, named `draft-<something>.json` (`draft-1.json`, `draft-2.json`), `themes.mjs check` it, then `node "<CONSOLE>" theme --session <sid> --draft draft-1.json`. Then a `choice` "This one?": Keep, Try another, Back to my theme. |
| Name clash on save | `choice` "Same name": Replace (the old one is kept), Save as a new theme (then a `text` for its name). |
| Name clash on import | `choice` "Same name": Replace, Keep both, Cancel. |
| Export | a `notice` with the full path. |

Back to my theme, a stop and every finish run `theme --session <sid> --clear-draft` first. A draft never goes into Yours: only `themes.mjs save` writes there.

Finish: `"dashboard":true`, no `command`; `body` names the saved theme and says "Pick it in User Preferences, Appearance." A stop's `command` is `/plan2code-themes`.
