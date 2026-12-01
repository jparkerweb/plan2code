# The Interface Pick: Terminal or Web Console

Part of the web console contract (`console.md`). Read when the `interface`
command's rule tells you to ask, or when the person asks to switch a running
session between the terminal and this page.

## Which one: the request, the saved default, or ask

Every skill's first step is `node "<CONSOLE>" interface`. It prints
`{ interface, rule }`: the person's saved default (`"web"`, `"terminal"` or
`null`) and the rule to follow. In short: a cue in their request wins for this
session (`--web`, `--terminal`, or plain words asking for one), then the saved
default, and only with neither do you ask. The answer is for this session only:
nothing is saved until the person asks for a default, so someone who has not
chosen one keeps being offered both.

The default is one file for the person, `interface.json` in the console folder
(`~/.plan2code/console/`), shared by every skill in every project. A cue, an
answer to the question or a mid-session switch never changes it. "Make the
terminal my default" does: `interface --set terminal`. `interface --set ask`
clears it, so the next skill asks again.

When the rule says to ask, use the structured question tool if you have one.
If you have none, ask it as an ordinary numbered question in prose. Either way
it is one question with two answers:

> **How would you like to work through this?**
>
> - **In your browser** (suggested) — a page opens with the questions laid out,
>   what we have agreed so far, and everything saved as you go. Easier to follow,
>   and far easier if you are walking through this with someone else.
> - **Here in the terminal** — one question at a time, right where you are.

If it lands on the terminal, ignore the rest of the console's files until they
ask to switch. If the console fails to start for any reason, say so in one line
and carry on in the terminal: never let this block the session.

## Switching mid-session

The person can move a running session either way whenever they say so ("web
console", "terminal", "switch to the browser"). The files under `specs/` are the
only source of truth and neither channel owns them, so nothing is lost. A switch
is for this session only and leaves the saved default alone.

- **Terminal → web console:** `open --workflow <yours>` (with `--spec` if you
  know it), read `console.md` (and `building.md` for a build), then post where
  the session stands: what is already settled as answered items, and the
  question that is open now. Never re-ask something they answered in the
  terminal.
- **Web console → terminal:** in one patch, post a `finish` with a headline
  such as "Carrying on in the terminal", a body saying their answers are
  saved, and `"console": false`, and clear any `"stopWarning"` with `""` (a
  `finish` is refused while one is set). Then `stop`, and carry on in the
  terminal from the same point, re-asking there whatever was still open on
  the page.
