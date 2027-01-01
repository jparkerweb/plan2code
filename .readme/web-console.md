# The Web Console

## Contents

- [New here? A two-minute tour](#new-here-a-two-minute-tour)
- [Quick start](#quick-start)
- [What you get](#what-you-get)
- [Using it](#using-it): the dashboard, no agent found, your role, your workspace, subagents, the canvas, your notebook, Activities, the session meter, building, review, ending a session, attachments, Ask, updates, themes, keyboard
- [User Preferences](#user-preferences)
- [Troubleshooting](#troubleshooting)
- [Is it safe?](#is-it-safe)

## New here? A two-minute tour

**Launch it.** After installing, run `plan2code` in your project folder. It starts Claude Code or
Devin on the dashboard, and the page opens in your browser. In any other agent, run `/plan2code`
inside it, or add `--web` to a skill (`/plan2code-1-plan --web plan a lunch voting app`).

**What you see.**

- **The dashboard** has a card for every skill. The one it suggests next is flagged. Pick a card and
  that skill starts on the same page.
- **Questions** come laid out with the trade-offs next to each option and a progress bar on top.
  Nothing is sent until you press **Send**, and half-typed answers survive a closed tab.
- **Tabs** show the document taking shape, the build progress and, always last, **Ask**, where you can
  put a quick question to the running agent.
- **Sign-off** asks for your approval at the end of a phase. You can run the code review first from
  the same card, or press **Show me it working** to have the agent start the app and show you
  screenshots of the change right on the page.

**The first time.** Planny's wake-up plays with no Skip button (Escape still ends it); later ones have one. Your first dashboard then opens a Welcome. Press **Choose my look** for four short
steps: Light or dark, a theme (each click tries it on live, listed as in Appearance, built-ins then **Yours**,
with a **Surprise me**), how wide the page should be (Ultra wide unless you pick another), then your
highlight color, Moving art, sounds, **Ask for suggestions automatically** (checked for a new person) and whether to skip the wake-up intro. Every choice saves as you
make it; **Skip and start building** keeps Default, and Help's **Show the welcome again** (or **Run the guided setup** at the top of User Preferences,
Appearance) brings the steps back.

**Where next.** [walkthrough.md](walkthrough.md) follows one feature from the first idea to the
last phase. The rest of this file is the reference: every card, button and rule. Prefer the terminal?
Answer **terminal** the one time a skill asks (or add `--terminal`); the
files under `specs/` are identical.

---

The web console is the main way to use Plan2Code: a local page in your browser
where you pick a step, answer its questions, watch the documents and the build
take shape, and approve the work. Every skill runs on it, and `/plan2code` is
the front door: it opens a dashboard of all of them, and whichever you pick
starts right there on the same page.

It exists because the hardest part of adopting Plan2Code is not the engineering.
It is getting the person who actually knows what the product should do into the
room. Pathfinder and Planning are the two steps where that person matters most,
and they were the two steps that looked like a wall of terminal text.

## Quick start

1. Install Plan2Code (see [Install and start](../README.md#install-and-start) in the README).
2. Run `plan2code` in your project, or `/plan2code` inside your agent. The dashboard opens in your
   browser.
3. Pick a card. The same page becomes that step's session.
4. Answer on the page and press **Send to Plan2Code**.

Starting a step by its own command instead? Add `--web` (for example `/plan2code-1-plan --web`) and
it opens on the page without asking.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../docs/screenshots/dashboard-dark.webp">
  <img src="../docs/screenshots/dashboard-light.webp" alt="The Plan2Code dashboard: a Set up card, then the steps in order as cards, one of them marked Suggested.">
</picture>

Scroll down for the utilities. Outside a git repository the **Git** card says so and still offers to start one:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../docs/screenshots/dashboard-utilities-dark.webp">
  <img src="../docs/screenshots/dashboard-utilities-light.webp" alt="The utility cards: Get a PR ready, Write missing tests, Clear out dead code, Prototype a screen, Changelog, and Git, which notes that the folder is not a git repository yet and offers to start one.">
</picture>

---

## What you get

- **Every question laid out**, with the trade-offs next to each option, a progress bar ("4 of 9 settled") and Previous and Next under each card.
- **Help with the answer.** An *Autofill suggestion* button puts an example in the box for you to edit, and *Ask for suggestions* in the notes panel asks Plan2Code what it would pick and why (on the lessons card, its pick for each lesson is outlined with a dashed ring, never chosen for you; User Preferences, System, *Ask for suggestions automatically* presses it for you on every such question). Some pick lists open with the suggestion already ticked; an empty pick is an answer too.
- **Settled answers read as answers**: what you chose, in words, with the rest locked. A question you have sent is held until Plan2Code answers it, and the page carries on working meanwhile.
- **Nothing is sent until you press Send**, and nothing gets lost: close the tab, reload, restart the machine, and your half-typed answers are still there.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../docs/screenshots/question-dark.webp">
  <img src="../docs/screenshots/question-light.webp" alt="A Plan question card, How tasks are paged, with three options, the first marked Suggested, each with its trade-off underneath.">
</picture>

- **The document taking shape**, in a tab, with the parts that are still guesses marked as guesses. A spec's **Overview**, **Map**, **Plan draft** and **Prototypes** tabs appear when the files exist: read-only, and read fresh from disk each time you open one.
- **A brief, on demand** (Pathfinder). *Write a brief*, choose how far back, and a plain-English report of what is decided, open and next opens in its own tab with Print and Save. It is the thing you take to a meeting.
- **Visual overviews** (Pathfinder, Plan, Revise plan, X-ray, Diagnose, Implement, Implement + Review and Finalize). *Visual overview*, right before the *Ask* tab and only when there is something to draw, draws the work in front of you as an explanatory page: a header with an optional progress ring, the picture's own tabs, diagrams, short explanations and an optional glossary, every part of it drawn from the work's own files and checked against them, with anything the check cannot match flagged at the top. Pathfinder, Plan and Revise plan draw the map or the plan, X-ray an answer or its rough spots once one is up, Diagnose the diagnosis once it is saved, and Implement, Implement + Review and Finalize the build picture, what the spec has done so far and what is left; anywhere else it is not shown. Each picture has its own tabs: a plan's are Overview, How it works, Requirements and risks, Phases and Glossary, a build's Overview, Done so far, Still to do, How it works and Glossary. The popover takes an optional note on what to stress, then **Draw**; when a picture is already drawn it says when, with **Open**, so a second press never redraws by accident. In a build skill the drawing waits for your next turn, after the task in hand; the popover says *Drawn when the agent next hands you the turn*. The button reads *Drawing…* until the picture is done, and the page then opens it in your browser once, by itself. Every picture is saved with the work, in `specs/<spec>/overviews/`, or in `~/.plan2code/overviews/` until there is a spec folder, and the Prototypes tab lists them in an **Overviews** group ("on this machine" for the ones not yet in a spec), a build picture under the name *Build picture*. Like every page Plan2Code draws, it runs no script and loads nothing from the network. On a machine with no browser (over SSH, in a remote container, or with `NO_BROWSER` or `PLAN2CODE_NO_BROWSER` set), a notice says why it could not open, with the full path and a **Copy** button; a prototype or a link that cannot open says so the same way.
- **It tells you when the other half stops listening.** The terminal and the page fail separately, so the page says so and what to do; answering anyway still works, because what you send is held on disk until something comes for it.
- **Whose turn it is, at a glance.** A chime plays when new questions arrive or a tab joins (a *Play sounds* switch and a box per moment are in User Preferences, with a menu of 19 sounds for seven of them). The tab icon's bar is dashed amber while Plan2Code works, solid green on your move and solid red when it has gone quiet or the connection is lost. After about 30 silent seconds, Planny asks whether it is still working or waiting on an approval in your terminal.
- **Yours to set up.** Light or dark and a highlight color, a **Card width** of Narrow (720px), Comfortable (880px), Wide (1080px) or Ultra wide (1440px, the default; on a smaller window it simply fills the space), and a role that puts the most useful starters first (see *Your role*). All remembered on your machine.
- **Files in your notes, and a notebook of your own.** Attach a screenshot or a document to any note or quick question (see *Attachments in notes and questions*), and keep a private notebook per folder (see *Your notebook*).
- **Where you are, at the bottom.** The footer names the folder and its git branch; click it to open the Workspace dialog (see *Your workspace*).
- **Help.** The **?** at the top right opens a Help dialog with 26 topics, one per tab, opening on the one for where you are. It is part of the page, so it reads fully even when the page has lost its program.
- Works offline, on your own machine only. No account, no install, no network.

An Implement phase ends on a sign-off card: read the completion report, then review the code first, approve the phase, or ask for changes. Implement + Review has already reviewed the code, so its card has no review button. Finalize always offers one last review of the whole feature after its checks, before the summary is written and the spec is archived.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../docs/screenshots/signoff-dark.webp">
  <img src="../docs/screenshots/signoff-light.webp" alt="The Approve this phase card, with a button to read the completion report and three choices: Review the code first, Approve this phase, and I want changes.">
</picture>

The **Ask** tab is a chat beside the cards, for a quick question at any point. When a question is really a new task, the answer ends with a ready-to-paste prompt in a block with a Copy button.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../docs/screenshots/ask-dark.webp">
  <img src="../docs/screenshots/ask-light.webp" alt="The Ask tab: the question Where are tasks paged? and Plan2Code's answer naming the file.">
</picture>

## Using it

The easy way in is the dashboard: type `/plan2code` in your agent, or run `plan2code` in your project. A page opens with every skill as a card (the setup pair, the pipeline in order, the utilities alongside), a note about what it made of your project, and a *Suggested* flag on the card it would pick. Click a card and the same page becomes that skill's console, already running.

- **Local skills.** When your repository keeps skills of its own, in `.claude/skills/` or `.agents/skills/`, a **Local skills** group comes last on the dashboard and at the bottom of the left rail, one card per skill (a name found in both folders shows once; a skill marked `user-invocable: false` is left out). Its **Start** pane has an optional **Starting input** box: what you type there reaches the skill as if typed after its command. A local skill always runs as your repository's own, even when it shares a name with a Plan2Code skill, and runs on the page: its questions come as cards. When it asks for a password, token or key, the page tells you to type it in the terminal, and it never appears on the page. Only the repository's folders are read: skills installed for your whole machine (your home folder's skills) are not listed. Stopped with a handoff, a local skill is picked up in Quick task with the note, since a handoff cannot find the skill's folder again.
- **Specs and their states.** The picker at the top chooses the spec. A diagnosed bug reads *Bug diagnosed* (Quick task suggested, Plan lit), then *Bug fixed* once Quick task has fixed it; a held-back upgrade from Update dependencies reads *Upgrade ready*, then *Upgrade done*. A finished one can be archived, or deleted from its chip. Once Finalize has written the next slice of a large plan, its folder reads *Next slice ready*, with Plan suggested. The delete dialog's **Folder** value is a link that shows that folder in File Explorer, Finder or your file manager.
- **Handoffs.** Handoffs this folder has not picked up follow the specs as dashed chips. Select one to preview it, then **Pick it up here**, **Read it all**, **Copy for a new conversation** or **Delete**. A handoff for Implement or Review also has that card's **Review** and **Loop** checkboxes: Review decides whether the phase is reviewed before sign-off, and Loop (desktop app only) opens the loop's setup for the handoff's spec. A loop does not read the handoff's notes, and the handoff counts as picked up once the loop has started. They live in `~/.plan2code/handoffs/`, written by *Stop with a handoff* (below), by the Handoff skill, and by the desktop app's **New Session** when you pick **With a handoff** in its confirm.
- **Git and the utilities.** **Git** opens a board with three tabs (Changes, Branches, Sync) and asks before every push, publish and delete (**Commit and push** is the exception: pressing it is the yes). Its Save step is a form with the commit message, where to commit, your files and an **Add to .gitignore** box on each new one; after **Commit it now** the suggested message and its files are waiting there, ready to change. Outside a repository it offers to start one. On either the Save step or the Changes tab, the name of a modified or renamed file opens a side by side view of the last commit and the file on disk now, which is what Commit takes. It folds unchanged stretches, marks changed words, can ignore whitespace, steps through changes (`n`, `p`) and files (`]`, `[`) and carries the file's commit tick. It only reads, and a file that may hold a secret shows its line counts and never its lines. **Codebase X-ray**, **Diagnose a bug** and **Update dependencies** are always available too.
- **Learning.** A row shows *Not set up*, *Off*, *On* or *Paused for you*; **Pause for me** pauses it for you alone. A banner offers **Review** while lessons are waiting. Before you see them, each waiting lesson is checked against the code by a separate reader, and the card shows any Doubt or Fail with its reason (and, where it helps, a better wording to use); you still decide. The lessons reader shows how often each lesson was followed. **More, Tidy up lessons** (and a banner nudge once general lessons reach 22 of 25, or an area file 30) has the agent propose merges, rewords, retires and moves, one change each, checked like any lesson and applied only on your **Apply**. Kept lessons go to `.plan2code/lessons/` in the project; waiting lessons and your pause stay on this machine, and nothing is committed for you.
- **Planny wakes up.** A fresh dashboard starts with him asleep; click to wake him (**Skip** or Escape skips it, and reduced motion shows the awake dashboard at once).

Or start any step by its command (the full list is in the README's [Prefer the terminal?](../README.md#prefer-the-terminal) section). Until you save a default, it asks "In your browser (suggested)" or "Here in the terminal" each time; say "make the terminal (or web console) my default" and every skill in every project starts there (saved in `~/.plan2code/console/interface.json`). Add `--web` or `--terminal` to use the other one for one session (`/plan2code-1-plan --web plan a lunch voting app`), or just ask for it in your request; say "make the web console my default" to change it, or "ask me again" to clear it. One-session choices never change your default, and a task that is only *about* web code is not a request for the console. The page opens straight away at a `127.0.0.1` address, with a starting screen while the skill reads your project. You can switch to the terminal at any point: the files under `specs/` are the same either way.

While the page is open, the agent's messages in the terminal end with `→ Look at the web console` and, while it waits on you, say *Waiting on your answer in the web console*.

The link only works on your own machine, by design, so to work through a session together, share your screen. For the same reason an agent in a cloud VM, a container or over SSH stays in the terminal.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../docs/screenshots/doc-dark.webp">
  <img src="../docs/screenshots/doc-light.webp" alt="A document taking shape in its own tab beside the questions.">
</picture>

### When no agent is found

The console does not always have an agent behind it. When `plan2code` finds no agent it can start
(no built-in and no working custom agent), it opens the console anyway on its **setup**
page: the one session with no agent attached, whose only job is getting you one. The desktop app
opens the same page in its window from a **Set up an agent** button.

Each built-in is listed with what Plan2Code found when it looked (the same lookup the `plan2code`
command and the app use, so all three agree):

- **Found**: installed and ready. **Start with this agent** picks it.
- **Found outside PATH**: installed, but not where `PATH` looks (it turned up on the saved
  Windows PATH, in npm's global folder or in its documented install folder). **Use it from here**
  saves that location, no `PATH` editing needed; the steps for doing it by hand are there too.
- **Not found**: not installed, or not anywhere Plan2Code looks. Its install commands for your
  system are listed, each with a Copy button, beside an **Install page** link.

**Check again** re-runs the lookup without restarting anything, so an agent you just installed
turns up. Under the list are five starter templates (GitHub Copilot CLI, OpenCode, Gemini CLI,
Pi, Cursor CLI): starting setups for agent CLIs Plan2Code does not ship, which fill in the same form as adding
an agent by hand and save as custom agents. The page's Help has a *Setting up an agent* topic, and
signing in to the agent itself is always your own step.

Pressing Start shows a "Starting <agent>..." pane while the new agent's session opens, then the
tab moves to it by itself. If the move never comes, a line after about two minutes points you at
the terminal and offers a way back to the list. Inside the app there is no Start: the app hears
that the page found an agent, closes the page and picks it on the launch card.

### Your role

Near the bottom of *User Preferences*' Appearance tab (the gear button) is **Role**:
Engineer, Product lead / PM, Architect / tech lead, Designer (UX), QA / test
engineer, Engineering manager, or **Not set / none of these**, the default.
It only reorders things: the starter templates on an idea card and the starter
questions on the Ask tab. It never changes what a skill asks or does. It is
kept in `looks.json` with your colors, so it follows you into every session,
and **Reset this tab** on that tab sets it back to *Not set*.

Your first dashboard shows only the cards. Once you have started a skill,
and until you have chosen, one quiet line at the top reads *Two optional
extras: set your role, switch on Learning.* (just the role when Learning is
already set up), with a **Not now**. Choosing any role, *Not set* included, or
pressing *Not now* puts it away for good.

### Starter templates

The first "What's the idea?" box in Pathfinder, Plan and Quick task has a row
of starter templates above it: **Blank** first, then outlines to fill in (an
engineering spec, product requirements, a design decision, a bug
investigation, a refactor, a data migration, and so on), in the order your
role puts them. With a role chosen, the first one carries a *For your role*
pill. Pick one and the box fills with editable Markdown, one `## heading` per
answer with the answer on the lines under it, and the first `[blank]` is
selected so you can type straight over it. Brackets mark only the parts you
fill in; everything else is a default you can keep or edit. If you have
already typed something, a strip asks **Replace** or **Keep mine** first.
Only what is in the box is sent, exactly as if you had typed it.

The templates live in the page (`public/starters.js`), not in the prompts. A
skill only marks its fresh-idea card with `"templates": "idea"`, and `post`
refuses that flag on anything but a `text` card. A resumed map or plan asks
no idea question, so it shows no templates, and the terminal never has them.

### Leave for later (Pathfinder)

Pathfinder's scope question is **Leave for later** — *"Which of these features
are we leaving out this time?"* It is a tick-any list of 3–5 features someone
might expect, each ending with what leaving it out means ("Scheduled exports
(Leaving this out = someone runs each export by hand)"), with a recommended
set to tick in one go. The features you tick become the first lines of the
map's *Out of scope*. Every option names a feature, never a rule to keep, so a
tick always means "not this time".

### Skipping a question

**Skip this one**, on an optional question, now moves you straight on: the card
reads *Skipped* for a beat (about a quarter of a second) and the next open
question comes up. On the last one, focus goes to **Send to Plan2Code**
instead. A click or a key press in that beat cancels the move. **Do not skip**
on a skipped card brings it back.

### Your workspace

The folder label in the middle of the footer — `shop · main`, or
`shop + 2 folders · main` once you have added some (shorter on a narrow
window) — opens the **Workspace** dialog: the folders the agent uses as
context for this console session.

- **The folder you started in** is always first. It can be renamed and given a
  description, but not removed.
- **Add a folder** by pasting a path (`../shared-ui` counts from the folder
  you started in; `~` is your home folder) or with **Browse…**, which opens
  your system's own folder picker. Browse… is hidden when the page looks like
  it is being reached from another machine (SSH, a dev container, a
  Codespace). A path that is not a folder, one already in the list, and a name
  already taken are each refused with a message (a taken name comes with a
  **Use @name-2** button); a folder inside another one in the list is
  accepted, with a note.
- **Open folder** beside each folder's **Copy path** shows it in your file
  manager (File Explorer, Finder, or your Linux desktop's own). Like Browse…,
  it is hidden when the page looks like it is being reached from another
  machine; when nothing opens, the folder's row says why.
- **Every folder has an `@name`** (lowercase letters, numbers and hyphens) and
  an optional one-line *What is it?*. Type `@` in the Ask box, a note or a
  typed answer and a list of names pops up; the agent reads `@shared-ui` as
  that folder.
- **What the agent does with them.** It is told the list when its session
  opens and each change once after that. Added folders are read-only
  reference: it reads them, reads each one's `AGENTS.md` (or `CLAUDE.md`)
  before first using it, and changes one only if you ask. Your harness may
  ask permission the first time it reads outside the project.
- **Marks.** *This folder no longer exists* when it is gone from disk; *The
  agent can't read this yet* when the agent reported a failed read (in Claude
  Code with a copyable `/add-dir <path>` to run); *Inside another folder in
  the list* for a nested one.

The workspace carries across skills you start from the dashboard and back, and
it is remembered for next time:

- **Saved on every change**, in `~/.plan2code/console/workspaces.json` (beside
  `looks.json`, never in the project, since the paths are your machine's),
  keyed by the folder you started in.
- **One list per spec.** *Start from scratch* on the dashboard shows the
  project's list. Picking a spec loads its own; the first time, it starts as a
  copy of the project's, and after that the two are separate. A spec created
  mid-run (Pathfinder, Plan) takes the list in force with it. The line under
  the dialog's title says whose list it is.
- **Forgotten on archive.** Finalize's Spec Cleanup step says it will forget
  the spec's list and runs `console.mjs forget --spec specs/<name>` after the
  move.

### Subagents

On most skills (all but the dashboard, Changelog, Git, Handoff, UI Prototype and
Themes), the agent can hand independent pieces of work to subagents
while it keeps the conversation with you.

- **The setting.** It lives in [User Preferences](#user-preferences), on the
  **Subagents** tab: one table of every skill that uses subagents, for the
  project you are in, with the skill you are in on top. From a skill, **Change**
  on the Subagents tab beside Ask opens that skill's row.
- **A row.** **Edit** opens it: **Use subagents** or **Work alone**, how many
  subagents may run at once (1 to 20; your agent's own limit still applies), and
  the instruction the agent follows (**Reset to default** puts the shipped one
  back). **Subagent strength** sets how strong a model and how much effort
  subagents get: **Balanced** (the default), **Thrifty** (one step lighter;
  reviews never below standard), **Best** (strongest and high effort, except
  lookups) or **Match my session** (nothing set on subagents). **Save** keeps
  it; for the skill you are in, the agent hears of it at its next check-in, as a
  setting, not as something you typed.
- **Set all**, above the table, sets on or off, the count and the strength for
  every skill at once and leaves each skill's instruction as it is.
- **Saved per project and per skill**, on until switched off, in
  `~/.plan2code/console/subagents.json`. The next session of the same skill
  in the same folder starts the same way.
- **The Subagents tab beside Ask.** There from the start on every skill that
  uses subagents, when the skill's copy of the console can pass the setting on.
  It says what the skill is set to, with **Change** beside it, then shows one
  row per subagent with what it was asked and whether it
  is running, done or failed, plus a one-line result at the end. Rows change at
  the agent's check-ins, not live. *Working alone* means your agent has no way
  to start subagents here. Each row may carry one quiet line such as "Standard,
  medium effort" ("Session model" when the subagent runs on yours). The rules
  live in `helper-strength.md` and apply in terminal sessions too. The rows
  clear when you go back to the dashboard.
- **Pathfinder's research** always uses subagents, whatever the setting says, and
  they show in the tab too.

### The canvas

The top bar's **Canvas** button, left of **Notebook** on every screen, opens full-screen boards for the folder you are working in: Markdown cards and sticky notes, pictures, arrows, regions and web links that you and your agent both add to. **Ask** sits beside the board, and you can undo what the agent did. It works with no agent running, and boards stay on your machine unless you keep one with the project. The Subagents control is no longer in the top bar: it is in [User Preferences](#user-preferences). See [the Canvas guide](canvas.md).

### Your notebook

The **Notebook** icon in the top bar, on the dashboard, every skill and the
finished screen, opens a large dialog with a scratch pad for the folder you are
working in.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../docs/screenshots/notebook-dark.webp">
  <img src="../docs/screenshots/notebook-light.webp" alt="The Notebook: named tabs of Markdown and pictures beside the page.">
</picture>

- **Tabs.** A row of named tabs sits across the top, each with its own text and
  its own pictures. **+ New tab** asks for a name first (1 to 40 characters, no
  two the same in any case, up to 20 tabs), in a small dialog. There is no
  toolbar under the row: a double-click (or **F2**) on a tab renames it, the **x**
  beside its name deletes it (the **Delete** key does too), and tabs are moved
  only by dragging them. The tab you left open is the one you come back to.
  Delete opens a dialog that asks twice and takes the tab's text and pictures
  with it; with no tab left, the dialog asks you to make one. A notebook from before tabs opens
  as one tab called **Notes**.
- **Markdown, styled as you type.** The editor shows Markdown in place:
  headings grow, bullets draw, bold, code, quotes and links take their look, and
  the marks come back on the line you are on. The text itself stays plain
  Markdown (saved as the tab's `note.md`, up to 1 MB).
- **Pictures beside it.** Paste a screenshot, drop files on the dialog or press
  **Add picture**: each becomes a thumbnail in a strip under the text (up to 200
  per tab). Click one for a full-screen preview (arrow keys step through; Esc or a
  click off the picture closes); its **X** asks before it deletes.
- **It saves itself**, about a second after you stop typing, when you close the
  dialog and before you switch tabs. If a tab's text cannot be saved, switching
  is refused ("Not saved yet, so staying on this tab") rather than losing it.
  If the connection drops, your text stays in the page and is retried, and the
  browser tab warns before you close it with something unsaved.
- **One per folder, kept between sessions.** Every session started in the same
  folder (each git worktree counts as its own) opens the same notebook, in
  `~/.plan2code/notepads/<folder-name>-<12 hex>/`: `meta.json` (which folder it
  belongs to), `tabs.json` (the tabs, their order and the last one open) and one
  folder per tab, `tabs/<id>/`, holding its `note.md` and `images/`. Two pages
  open on one folder share it, and the last save wins.
- **Private.** It never goes into your project, your session or anything the
  agent reads, so the agent never sees it, unless you send a tab: to a skill
  (next bullet) or to a canvas board with **Send to board**, where the agent can
  read the copy. The notebook itself stays on this machine; a copy on a kept
  board is saved with the project, so it can end up in a commit. A box filled
  from a tab is an ordinary draft from then on: like anything you type, its text
  is kept with the session's draft and its pictures with its uploads, unread
  until you send it.
- **Sent from the dashboard.** On a lit Pathfinder, Plan or UI Prototype card
  with *Start fresh*, on a lit Diagnose card whatever is picked, on a lit
  Quick task card whatever is picked except a folder of saved prototypes
  (that launch opens on a recap of the prototype, not an idea box), and on a
  lit Revise plan card with a spec picked that has
  no plan change waiting, the confirm pane offers **Start with a note from your
  Notebook**. Turn it on and pick a tab: empty tabs are grayed, a tab you have
  sent shows a small **sent** badge, and a preview shows the whole tab, its text
  and its pictures. The first five pictures are ticked; at most five can be, so
  untick one to tick another. A tab over 50 KB gets a *Long tab* note so you can
  trim it first, and the pane's command line reads `+ note: <tab>`. Pressing
  **Start** is the consent, and nothing is put on the launch itself. The skill's
  first open text box marked `"fill": "note"` (the idea box, Diagnose's
  *What is wrong*, UI Prototype's *What to prototype*, or Revise plan's
  *What should change* box) then arrives filled, once, with the tab's text and
  the ticked pictures attached, and you can edit it before you press **Send**. A
  tab or picture deleted in between leaves the box empty (with a note) or skips
  the picture. Only sending that box hands the agent the text: **Send**, or
  **Stop** or **Back to the dashboard**, which take the answers you have ready
  with them (their dialog says so). Start alone, then going back before the box
  is sent, sends nothing and marks nothing. After it, the tab shows the **sent**
  badge and a muted *Sent to <Skill> · <Date>* line under its text.
- **Removed only when you say.** No automatic cleanup touches it. Once the
  newest file in a notebook is 30 days old or more, *User Preferences →
  System → Cleanup* offers it as one item named after its folder's full path
  (*Notebook for /home/sam/code/shop*),
  and deleting it removes the whole notebook, every tab's text and pictures.

### Activities

The **die** in the top bar opens **Activities**: thirteen small games to play while you wait, say through a long build (Snake, Mini golf, Light Trails, Bug Hunt, Sunset Drive, Stack Deploy, Bumper Ring, Rapids Run, Hot Potato, Crossing Rush, Bounce Road, Ghoul Rush and Flock Dash). A game pauses the moment it is your turn, and only you resume it. Best scores stay in `~/.plan2code/console/looks.json` on your machine and never reach the agent. User Preferences → Sounds & activities hides the die and the sounds. Every game, with its rules and controls, is in [the Activities guide](activities.md).

### Session meter

A small ring pill in the top bar — **Conversation: fresh** (green), **Conversation:
getting long** (yellow), **Conversation: time for a fresh one** (red) — counts the
work this console session has done. Click it for the count, a list of each
step that added points and what it added (for example *Quick task started +1*),
and a **What is this?** link to Help.

Each skill run adds points (`WEIGHTS` in `public/meter.js`): Plan, Document,
Review, Init and Init update 2; Revise plan, Quick task and Finalize 1; a
Pathfinder map 2 and each question its research subagents settle 1; a built phase by its size,
one point per 3 tasks it completed (rounded up), plus 1 for Implement + Review
(a flat 2, or 3, if the agent did not report a task count); Handoff and the dashboard 0.
A build counts while it runs: each task the progress bar ticks off adds to the
build's row (*Implement + Review: 9 tasks built so far*), Implement + Review's
review stage adds its 1 as it starts, and the approved phase takes the row over
with its final score, so the meter never waits for the sign-off to catch up.
On top of that, every 2 questions you answer on the page add 1 point to the
skill run you answered them in (`ANSWERS_PER_POINT`), so a long Pathfinder or a
Plan with many clarifying questions weighs more than a short one. A review run on the
page after a quick task or a phase sign-off counts as a Review too. Green is
under 5, yellow from 5, red from 10, and the ring is full at 15. At red the dashboard
also shows a banner: starting a **new console session** keeps the agent sharp
(resuming this one carries the count along). It is a rule of thumb, not a
reading of the agent's real context, and it never blocks anything.

### While something is being built

Implementation, Implement + Review and a Quick task spend most of their time
building rather than asking, so the page shows the build instead:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../docs/screenshots/build-dark.webp">
  <img src="../docs/screenshots/build-light.webp" alt="A phase being built: the progress bar and the phase's task list ticking over.">
</picture>

- **What it is doing right now**, beside Planny ("Task 5 of 9: the rate
  limiter"), and the progress bar counting tasks done. Tasks are counted
  within the phase, to match the bar — the phase is already named in the
  headline — so you never see "Task 4.2 of 6"; the page rewrites that form if
  an agent still sends it.
- **The phase file itself** (`phase-3.md`) in its own tab: the
  prerequisites and every task in full, each one ticking as it lands on
  disk.
- **Any question the build needs answered** (which phase, a spec conflict,
  failing tests) appears as an ordinary question, and the sign-off is a
  **Completion report** tab with an *Approve this phase* card.
- A long task is not mistaken for a stall. The build says how long it may go
  quiet, and the page only calls it stuck after that.

### Review before you approve

The *Approve this phase* card carries a **Review the code first** button beside
the approval. Press it and the same session runs a focused code review of
exactly the files the phase changed, before you are asked to approve anything.
The findings come back as a tab, and a *Which to fix* card lists every one with
its severity: tick the ones to fix (or use the *Critical and warnings (not
rare)* / *All of them* quick picks), press Send, and it fixes them,
re-checking the fixes when they were more than a small change, before the
approval card comes back.

A quick task has no approval step, so its offer sits on the finished screen
instead: a large **Review it now** button above the next step, with **No
thanks, I am done** beside it. If the session has already closed, the button
turns into the `/plan2code-review` command to run in the terminal.

Implement + Review shows neither: it reviews every phase before sign-off
already.

Where fixes land outside a sign-off (Review, a quick task's review, and the
final reviews in Finalize and Dead code), a fresh helper re-checks only the
fixes when they were more than a small change (more than two files, or a
Critical or Warning). The *Sign off the fixes* card then says what was fixed,
what the re-check found, and what it recommends: stop, check only the fixes, or
another round over the areas it names, with the suggested button marked. You
always decide. **Review again** runs that round, with anything you left open
carried forward. In the terminal, the replies are `approved`, `review` and, when
offered, `check fixes`.

### When a session ends

A finished session says so, and ends in one of three shapes:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../docs/screenshots/finish-dark.webp">
  <img src="../docs/screenshots/finish-light.webp" alt="The finish screen: what was done and the one next step.">
</picture>

- **A next step.** What happened, and the exact command to run next (with a
  Copy button) — the next phase, Finalize, a commit.
- **All done.** Nothing is left to run, so there is no command to copy:
  *"All done, nothing left to run."* Init, Init update and Handoff end this
  way, and so do Review and Finalize when nothing landed that needs committing.
  After one slice of a large plan, Finalize's card reads *"This slice is
  finished."* and offers the next one (below).
- **Stopped.** You pressed *Stop*. The card names what was saved and
  gives the command that picks it up later. Nothing else is offered.

*Stop* offers two ways to stop (on the dashboard, where nothing has
started, it is a plain Stop). **Stop with a handoff**, the suggested one,
saves your place as usual and also has the agent write a handoff: where the
work stands and the next task, kept in `~/.plan2code/handoffs/` rather than in
your project. The stopped card names the file, and the dashboard offers it as a
chip until it is picked up. **Just stop and save** saves your place and gives
the resume command, nothing more; where the step has nothing saved yet it reads
*Stop anyway*, under a warning about what is lost.

When the next step is another Plan2Code skill, the screen also has a
**Continue here** button beside it: one press starts that skill in the same
conversation, as a dashboard card would. It disappears once the session meter is
red, when a fresh conversation is the better choice. A finished Quick task or
Finalize that ends on a commit can also offer **Update CHANGELOG first**, beside
**Commit it now**: it opens Changelog right there, and Changelog's yes to
*Commit this now?* carries on to Git. Either way, the suggested message and
its files wait in the Save step, ready to change.

A finished Finalize that wrote a next slice shows a **Plan the next slice** button above the next step, after the commit offers. It starts Plan on the new `specs/<feature>-slice-<N>/` folder in the same conversation, as Continue here does. Where that is not possible (the session has ended, or the meter is red), a copy of the command `/plan2code-1-plan specs/<folder>` takes its place. In the terminal the same is said in words, with that command. If you commit or close first, the folder waits on the dashboard as Next slice ready.

**A next step** and **All done** also carry a **Back to the dashboard** button (beside the next
step, or as the main button under "All done"). Press it and the same page turns
back into the skill menu, in the same conversation, so the next skill starts
right there. The agent keeps listening for it for about ten minutes after the
session ends; after that, or once the session has closed, the button turns into
the `/plan2code` command instead. That command is on both of these screens
anyway, for starting the dashboard in a fresh conversation — the better choice
after a long skill, since a fresh conversation starts with a clean context.

The Implementation Loop is app only: with a spec picked, open **Implement** on the dashboard, or pick
a handoff for it, tick its **Loop** checkbox, and press **Set up Implementation Loop**. Its setup asks how many review rounds
per phase to allow (default 2): when a phase's own review leaves Critical or Warning, fresh reviewers
run up to that many more rounds before the phase is committed. Its commits leave canvas boards
alone: a kept board is yours to commit. Its own end screen works the same way:
finished or stopped, its actions sit beside a **Back to the dashboard** button that opens
a fresh dashboard in the frame, and its status line marks it
as your move rather than leaving a stale "starting" line behind. The loop ended
its agent, so that dashboard has none yet: press **New Session** to start one
with the same agent, model and permission mode, then pick a skill. Until then
starting a skill, picking up a handoff, deleting and Learning's changes are off,
since no agent would read them; a loop can still be started, because the app runs it.

The **Review Loop** is app only too: open **Review** on the dashboard, or pick a handoff for it,
tick its **Loop** checkbox, and press **Set up Review Loop**. It reviews and fixes a
finished change in rounds while you are away (round 1 the whole change, each later round only the last
round's fixes, a fresh reviewer every time), stops on a round with no Critical or Warning, the round cap, your stop or a failure,
and ends on its own screen with the report, **Continue**, the Suggestions pick, an optional squash, **PR
Prep**, **Fix what's left by hand** and **Back to the dashboard**. It leaves canvas boards out of its
commits, and **Discard** leaves your board edits alone. The desktop app's guide covers it under
"Review Loop".

A stopped loop also offers **Ask a question**, first in the row. The app ended
its agent when the loop stopped, so the Ask tab says no agent is available;
the button wakes an ordinary agent on the same page, without starting the loop
or changing anything, and **Continue building** is still there afterwards; once
the agent is up, the button opens the Ask tab instead. **Back to the dashboard**
ends that agent too. The stop screen leads with a short reason, puts one line
under each button saying what it does, and highlights the one that fits the
stop: **Continue building** after a crash, a silence or your own stop, **Fix
together with an agent** after a failed check, a blocked task, a refused commit
or a question. The phases and uncommitted files sit under **Details**.

You don't have to finish first. On every skill but the dashboard itself,
**Dashboard** sits left of *Stop* in the top bar. Press it, confirm, and the
agent saves your place exactly as a stop would, with any answers you have ready going along. Then the page turns into
the dashboard instead of showing a finish card. Pick the same skill again to
carry on, or pick another one. Like Stop, it only works on your turn, and where
nothing is saved yet (early in a plan) the confirm says what would be lost.

When a session ends, the top bar keeps still. **Dashboard** stays where it
was, and on a finished screen that offers the way home it goes there at once,
like the card's *Back to the dashboard*; a press of any of those buttons grays
all of them. Where Stop was, a quiet **Finished** or **Stopped** says how the
session ended, so nothing after it slides. On a stopped screen, or once the
session has closed or lost its connection, Dashboard is grayed, and pressing it
says why and what to do instead.

If the agent stops listening while something you sent is waiting (it ended
its turn, or you answered after it went quiet), type `continue web console` in
its terminal, or press the desktop app's **continue web console** button, which
types it for you. The button never answers the agent for you: when the terminal
is on a question of its own, such as a permission or trust prompt, it presses
nothing, opens the terminal and says so. Those words tell the agent to collect
what is waiting before anything else. Claude Code, Codex, Gemini CLI and Devin are also reminded on
their own: the installer adds a small prompt hook to each one it finds (Codex
asks you once to trust it), which tells the agent, out of sight, that a send is
waiting. When nothing is waiting but a question is still open on the page, it
tells the agent to record what you typed in the terminal as your answer, so the
page stops asking. In Claude Code a second hook runs when the agent ends its
turn: if the page still waits for you and nobody is listening, it sends the
agent back to wait, so you need not type anything. It cannot help after you
press Esc or close the terminal. The hooks only read Plan2Code's own session
files and stay silent otherwise. Uninstalling Plan2Code (`plan2code uninstall`) removes them and leaves
your other hooks and settings alone.

A session that has ended stays ended: its finish shows read only, with no
buttons to press, and the desktop app does not reopen it. Start a new
conversation to carry on. Only your **Done** press or Plan2Code's own stop
ends a session: the desktop app's restarts (after Update skills, or
Reconnect) keep a finish's buttons.

### Attachments in notes and questions

Any note, any quick question on the Ask tab, and the fresh-idea box on
Pathfinder, Plan and Quick task can carry files (on a card they travel with your
answer as a note attachment), three ways:

- the **+ Attach file** button beside the box (pick one or more files),
- **paste** a screenshot or a copied file straight into the box,
- **drag and drop** files onto the notes panel or the Ask composer.

Two kinds are allowed:

- **Images.** Each is shrunk and re-encoded in your browser (JPEG, 2000 px on
  the long edge at most, phone-photo rotation kept) and shows as a thumbnail.
- **Documents**: text, code and PDF (`.md`, `.txt`, `.json`, `.yaml`, `.csv`,
  `.log`, `.js`, `.ts`, `.py`, `.sql`, `.pdf` and the like), up to 10 MB each.
  They upload exactly as they are and show as a chip with the file type, name
  and size. The server checks the contents match the type (a PDF header, or
  UTF-8 text with no NUL bytes), and a document is never opened from the page.

Up to 5 attachments per note and 5 per question, images and documents counted
together. Anything else (`.docx`, a file over 10 MB, a dotfile such as `.env`)
picked or dropped is refused with a message naming the file; a paste only
picks up the files it can attach, and leaves any text to paste as usual. Each
file uploads straight away while you carry on typing, and sits in a tray with a
remove button; removing one deletes its file. A failed upload offers retry or
remove and holds back only that note, so the rest of your answers still send.

The files are stored with the session, in
`~/.plan2code/console/sessions/<id>/uploads/`, never in your project, under a
random name the server picks. When you send, each note is followed by one line
per attachment:

```
Note on Header row: Please keep the header row.
  Image: /home/sam/.plan2code/console/sessions/<id>/uploads/<uuid>.jpg (header.png)
  File: /home/sam/.plan2code/console/sessions/<id>/uploads/<uuid>.pdf (api-spec.pdf)
```

and the agent opens those paths with its own file reader. Uploads from sessions
untouched for 30 days are swept away the next time a session opens.

**Keeping the ones a spec cites.** When the agent is about to write a file
under `specs/<idea>/` that links to one of your note attachments (a plan, the
overview, a phase file, a Pathfinder question or the map), it first copies the
attachment into `specs/<idea>/attachments/` with `console.mjs keep` and links
the copy, so the spec still shows it after the session is swept. The copy is
named `<slug of your file name>-<8 characters of the upload id>.<ext>`, so
keeping the same upload twice reuses it. Attachments nothing cites stay in the
session, and quick-question attachments are never kept. `keep` is run by the
agent, in its own shell; the server itself still never writes into your
project, except boards you keep, under `.plan2code/boards/` (apart from those,
its one delete there is Cleanup's, below).

### Ask a quick question

The **Ask** tab, always the last tab, on the dashboard and in every skill,
opens a **Quick question** chat. Ask anything about the project's files, or
anything at all, without waiting for a card. The agent running the skill
answers at its next check-in (in a build, after the task it is on), and the
workflow carries on meanwhile. Asking never holds up a card send, and a card
send never holds up a question.

- **Context only when you add it.** A question starts with no context, so it
  reads as a general question. **+ Add context**, beside *+ Attach file*,
  lists the last 3 places you visited (question cards, document sections, a
  spec picked on the dashboard) plus *This spec*; pick one and an *About: …*
  chip sits above the box. × removes it, and it clears after the question is
  sent.
- **Starter questions.** An empty conversation offers a few questions to start
  from, chosen for the skill you are in and ordered by your role; the ones
  that need context appear once you have added some. Clicking one fills the
  box without sending it.
- **Pictures.** The same as notes: the button, paste, or drag and drop, up to 5
  per question.
- **Ten questions per conversation.** The `N of 10` counter is always in view.
  After the tenth is answered, **New conversation** starts a clean one.
  Switching skills through the dashboard keeps the conversation going.
- **Edits need your approval.** Ask for a change to a file and the agent
  replies with a summary and the list of files it would touch, with
  **Approve** and **Decline**. Nothing changes until you approve. Afterwards
  it lists what changed, with line counts, and nothing is committed unless you
  spell out a commit in your message. It never edits the running skill's own
  files under `specs/`, and a chat message never answers a card or moves the workflow on: that is what the cards are for.
- **When you cannot send.** Two different lines explain it: "That's 10
  questions in this conversation" means start a new one, and "No agent is
  connected right now" means the session has finished or the agent has gone
  quiet, so resume it to ask. Either way the conversation above stays
  readable.

A reply that lands while you are on another tab puts a dot on **Ask** and
chimes once (if sounds are on).

### When an update is out

When a newer Plan2Code release is out, the dashboard shows an **Update
available** banner at the top. In the desktop app, the top bar's **Update and
restart** does the whole update in one click and reopens the app; the banner's
dialog points at it first. Click it for the details: the version you
have, the new one (linked to its Releases page) and the command that updates
you, `plan2code update`, with a Copy button. It updates everything that was
installed (the skills, the `plan2code` command, the app and the status line; the
metrics and bot extras only from a git checkout), with
no menu, and never uninstalls anything. If the `plan2code` command is not
installed, the dialog also shows the install command,
`npx --allow-git=all git+https://github.com/jparkerweb/plan2code.git#release`, to run
instead. **×** hides the banner for this session; the next dashboard shows it
again until you update.

The `plan2code` command tells you too: before it starts your agent it prints
one line, `Plan2Code v<latest> is out (you have v<installed>). Run: plan2code update`.
It reads the same saved check, so it never waits on the network; when that
check is missing or old, it refreshes it in the background for next time.

After you update, the first dashboard you open shows **What's new**: a few
lines on each release since the version you last saw, with a link to every
release note. It shows once per version (**Got it**, `Esc` or a click outside
all count), never in the middle of a skill, and never right after your first
Welcome. A release with nothing to tell shows nothing. Help's first topic has
**See what's new** to read it again.

The check uses your own git login to read the repo's release tags, once an
hour at most. If git cannot reach the repo (no git, no access, offline), you
simply see no banner, and nothing waits on it. The version in Help always
links to the Releases page. The small card beside **Close** in Help links to
[Highwater](https://highwater.equilllabs.com), a free app from the maker of
Plan2Code that shows how much of your AI allowance is left. It loads nothing
until you click it.

### Themes

The console page and the desktop app's window can wear a **theme** — a full look, not just a highlight color. *User Preferences → Appearance → Theme* shows one card per theme, drawn as a little page in that theme, so you see the real thing: the built-ins (Default first) and, under **Yours**, any you have made or imported. Click a card and the theme applies and saves at once, with an **Undo** offer for a few seconds. **Random** at the top of Appearance rolls Light or Dark and another theme on each press, leaving the dialog open to roll again (Undo takes back the last roll). Tick **Pick a random theme each time the console opens**, just below it, and every new session opens in another working theme (yours included, never a broken one), drawn that way from the first paint; your Mode is kept, a note names the theme with an **Undo**, and a theme you pick by hand stays until the next session. **Use Default** — or `Ctrl` + `Shift` + `D` (`⌘` + `Shift` + `D` on a Mac) anywhere — puts Default back.

The selected card's detail offers **Make a copy** and **Delete** (Yours only; a delete asks first and keeps the file in `.previous/` under `~/.plan2code/themes/`). **Export** writes the theme file to your Downloads to share, and a broken theme shows its reason with a **Fix it with the Themes skill** button. **Make a theme** and **Import** at the top do what they say — all four open the [Themes](../README.md#themes) skill right in the session (it asks first while another skill is running), and its drafts show on the question card one to a row, each with a large picture of the theme: click one (or use the arrow keys) to see it on the whole page at once, next to your current theme, and send the one to keep. The first-run Welcome also picks a theme from the same cards, for a person still on Default.

### Keyboard

| Key | Does |
| --- | --- |
| `Ctrl` + `Enter` (`⌘` + `Enter` on a Mac) | Send |
| `Ctrl` + `Shift` + `D` (`⌘` + `Shift` + `D` on a Mac) | Back to the Default theme |
| `Tab` / `Space` | Move between options and pick one |
| In the Ask box: `Enter` / `Ctrl` + `Enter` (`⌘` + `Enter`) | `Enter` is a new line; `Ctrl` + `Enter` sends the quick question, never the cards |
| `Esc` | Closes whichever dialog is open; on the dashboard, backs out of a pick |
| In Help: arrow keys, `Home`, `End` | Move between topics (the arrows wrap). `Ctrl` + `Enter` does nothing inside Help |
| In User Preferences: arrow keys, `Home`, `End` | Move between its five tabs (up and down in the side list, left and right in the strip on a narrow window) |

Every control is a real button, radio or checkbox, so screen readers and
keyboard-only navigation work.

## User Preferences

The gear button in the top bar opens **User Preferences**, always on its first tab. Its five tabs sit in a side list, or in a strip along the top on a window narrower than 720px, and the arrow keys, `Home` and `End` move between them:

| Tab | What it holds |
| --- | --- |
| **Appearance** | Mode (Follow my system, Light or Dark), Card width, Highlight color, Theme (a picker for the look; see [Themes](../README.md#themes)), Moving art, Role, Feedback (hide Finalize's "Rate this run" question, also ticked by **Don't ask again** on that question) and Intro (skip the wake-up intro) |
| **Agents & models** | The agents `plan2code` can start, and the models each one offers |
| **Subagents** | Whether each skill hands work to subagents, how many and how strong, for the project you are in (see [Subagents](#subagents)) |
| **System** | Cleanup, Suggestions, and Desktop app (only inside the desktop app) |
| **Sounds & activities** | Sounds and Activities |

On Appearance and Sounds & activities each change saves the moment you make it, and a small **Saved** mark shows beside it. **Close** (or `Esc`) shuts the dialog. **Reset this tab** resets only the tab on screen, and offers **Undo** for a few seconds: every Appearance setting (Theme back to Default, Role back to *Not set*), or every sound and the two Activities switches (Show Activities and Play activity sounds); Activities best scores stay. It is not shown on Agents & models, Subagents or System: Agents & models has its own Save and Discard, each Subagents row its own Save, and System's one switch (Ask for suggestions automatically) saves as you change it and is not reset by any tab.

### Agents & models

Most people never need this tab: Plan2Code finds the agents installed on the machine and ships an up-to-date model list with every release. It opens on a roster of cards, one per agent, each showing whether its command was found on this machine, the model Thrifty, Balanced and Best use, and how many models it has. Opening a card puts that agent's form in a drawer over the roster, with two tabs: **Models & strengths** and **Launch** (a built-in's Launch tab only reads, because Plan2Code ships and updates its command). **Add agent** opens a chooser: the same starter templates the setup page has (GitHub Copilot CLI, OpenCode, Gemini CLI, Pi), each saying whether its command is installed here, or a **Custom agent**. Picking a template opens the new-agent form prefilled rather than saving anything behind your back; a template whose command an agent already uses is shown as *Already added*. Nothing on this tab saves as you type: each form has its own **Save** and **Discard**, and shows an **Unsaved** badge while it holds a change. Leaving a form with an unsaved change (another tab, **Close** on the drawer or a click outside it, **Close** on the dialog, `Esc`) asks first: save it, discard it, or keep editing. `Esc` backs out of the chooser, then the drawer, before it closes Preferences. Saving one agent never sends another's half-typed edit.

**Models.** The `plan2code` launcher's model menu comes from `models.json`, which every install overwrites with the authors' curated list. Each built-in agent's form (Claude, Devin, Codex) shows that list under *Comes with Plan2Code*, and below it **Models you added**, each a model id and the name shown in the menu, for a model that came out before Plan2Code was updated. Additions are kept in `~/.plan2code/models.json` and survive updates, unless the curated list now includes them; **Remove** takes one out. Restart `plan2code` to see a change. You can always run `plan2code --model <id>`, or switch model inside your agent before running a skill. Devin ids ending `-xhigh` or `-max` are refused. Maintainers refresh the curated list, and the shipped agent list's install data, with the repo-local `/plan2code-launcher-update` skill, which shows a diff and changes only what they approve.

**Strengths in the loop.** On the *Models & strengths* tab, an **In the loop** box shows the model **Thrifty**, **Balanced** and **Best** use for that agent (and an effort, for agents that take one), and tapping a word on a model in the list below it makes that model the pick, one per word. Rows you have not changed show as shipped, tagged *default*; a changed row has **Reset**. The Implementation Loop's **Strength per phase** setting reads these three words to start each phase, its retry and its subagents on the model you chose (see the Implementation Loop in the desktop app's guide). Saved with the agent's form in `~/.plan2code/models.json`.

**Agents.** An agent you add is an agent CLI Plan2Code did not find on its own, which the `plan2code` command and the desktop app can then start. Each one has a name, the command to run (a bare name looked up on `PATH`, or a full path), and optional fields:

- **Start prompt**: `/plan2code` by default. Leave it blank to start the agent with nothing typed.
- **Models**: a list to offer, each an id and an optional label.
- On the **Launch** tab, under the **Command-line arguments** fold:
  - **Arguments**: one per row. `{prompt}` is replaced by the start prompt (for example `--message={prompt}`); with no `{prompt}` anywhere, the prompt is added last.
  - **Bypass arguments**: added when permission checks are off.
  - **Model arguments**: added when a model is chosen, with `{model}` replaced (`--model` and `{model}` by default).

**Test** beside the command shows where it is found, or "Not found on PATH", and never runs it. Saving a duplicate name, a blank command or a built-in id marks the field and writes nothing. **Delete agent** asks once more on the form before it removes one. The list is plain text in `~/.plan2code/agents.json`, shared by the `plan2code` command and the desktop app; this page is the only thing that writes it, and a broken file or entry is skipped with a warning shown on the tab, never a crash. If the file holds something the page could not read, saving asks first (**Save anyway**). `/plan2code` works only in agents that load the installed Plan2Code skills.

### System

**Cleanup** lists what Plan2Code does not need in `~/.plan2code/`, with sizes, before anything is deleted (**Find files to clean up**, then tick what to delete and press **Delete N items**: sessions, named by skill, title and age, and strays start ticked, Notebooks and old completed specs start unticked); what it offers and what always stays is under *Or clean up on demand* below. Your canvas boards, in `~/.plan2code/boards/`, always stay.

**Suggestions** holds one switch, **Ask for suggestions automatically** (off by default; the first-run Welcome turns it on for a new person, on its last step; saved the moment you change it). While it is on, the page presses **Ask for suggestions** for you as soon as it can be pressed: in the Notes panel of a question with options to pick (a choice, a pick list, a yes or no, the lessons card) and in the dashboard's lessons dialog. Each question is asked once, one at a time; one you already asked about, by hand or automatically, is never asked again, and switching it on asks the open questions not yet asked. It never asks while the Implementation Loop drives the page.

**Desktop app** appears only when the page is open inside the desktop app. Its switch, **Show on the taskbar when Plan2Code needs me** (on by default), controls the app's taskbar signal: on Windows a green dot on your move and a red one when it needs attention, plus one short burst of flashes when the window is not focused (the button stays lit until you look); on macOS a red `!` dock badge when it needs attention and one bounce; on Linux a badge where your desktop supports it. Turning it off clears the dot and stops flashes. The choice is kept by the app in its own `~/.plan2code/app.json`.

---

## Troubleshooting

| What happened | What to do |
| --- | --- |
| You closed the tab | Open the link again. Everything is where you left it. After about two minutes with no tab open the link stops working: ask the agent to resume the session for a new one. |
| The link stopped working | Tell the agent. It restarts the session and gives you a new link. |
| Your agent session died while you were mid-answer | In the desktop app the page says the agent has closed, and **New Session** there starts a fresh one; buttons that need an agent are off until then. In a browser the page only goes quiet after a few minutes. A new session opens a page of its own and does not read what you sent to the old one, so copy anything you want to keep. |
| The page says Plan2Code is not running, or has gone quiet | It has not checked in for a few minutes. Look at the terminal: it may have finished its turn, hit an error, or be waiting on you there. The desktop app can see its agent, so there the page says it has stopped checking in while it is still open, and that it has closed once it ended. If it is idle, type `continue web console` in the terminal and it picks your answers up (in the desktop app, the **continue web console** or **Reconnect to agent** button in the sidebar, beside Send on the Ask tab, and on a saved launch types it for you). Answering here still works, and what you send is held for it. |
| You pressed something and the page came back to where it was, with a line saying so | The agent picked the press up and then did not carry it out, for example because someone pressed Esc in the terminal. Nothing was lost, and the button works again: press it once more, or look at the terminal for why. |
| You are not sure anything is connected | The **?** at the top right opens Help. Its *What this page is* tab says what keeps the page alive and whether both halves are talking at that moment, and *When something looks stuck* covers what to check. |
| You would rather use the terminal after all | Say so. Nothing is lost. |

---

## Is it safe?

The console is a local server on `127.0.0.1`, bound to your own machine, that reads files in your project and never writes to it, except boards you keep, under `.plan2code/boards/`. Its state lives in your home folder, your canvas boards included (`~/.plan2code/boards/`), and every request needs a per-session token. The full model, with every route, is in [the internals guide](web-console-internals.md#security).

---

More: [the Canvas guide](canvas.md) · [the Activities guide](activities.md) · [how it works, routes and security](web-console-internals.md) · [the .readme index](README.md)
