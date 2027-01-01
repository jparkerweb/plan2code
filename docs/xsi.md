# XSI: the user guide

XSI (eXperimental Self-Improvement) is an optional program that comes with Plan2Code. You point it
at a project, tell it what should get better, and set a schedule. On each turn it starts your AI
agent with nobody watching, picks **one** idea, plans it, builds it, reviews it and leaves the
result for you to judge. You approve the good runs and reject the rest.

- [What XSI is, and is not](#what-xsi-is-and-is-not)
- [The warning](#the-warning)
- [What you need](#what-you-need)
- [Install and open it](#install-and-open-it)
- [Set up a project in four steps](#set-up-a-project-in-four-steps)
- [While it runs](#while-it-runs)
- [Judge a run](#judge-a-run)
- [The line and the limits](#the-line-and-the-limits)
- [What the endings mean](#what-the-endings-mean)
- [Where everything is kept](#where-everything-is-kept)
- [Known limits](#known-limits)
- [When you get stuck](#when-you-get-stuck)

## What XSI is, and is not

XSI **is**:

- A background program with its own window and icon. It starts runs on a schedule while your
  computer is on.
- A worker in its own copy of your project (a second git working copy), on a branch named `XSI`.
- A source of changes you judge. Nothing reaches your branch without you.

XSI **is not**:

- A sandbox or a wall. See [the warning](#the-warning).
- Something that merges, publishes or deploys. It never pushes by itself. A branch is pushed only
  when you press **Push it**.
- A cloud service. No run happens while the computer is off or asleep.
- Part of your normal Plan2Code work. Skills, loops and the desktop app work the same with or
  without it.

**Do not build your own work on the `XSI` branch.** XSI makes that branch again before every run
(the newest main plus the runs that are waiting or approved and not in main yet), so its history
changes. Merging the whole `XSI` branch by hand also brings no changelog entries. Use **Approve**,
which makes a new branch for you.

## The warning

This is the warning you tick **I understand** under. Read it before you add a project.

> XSI runs an agent on this computer with nobody watching and with its permission prompts turned off. It works in its own copy of your project, is told what it may not do, and has its work checked. The easy ways to push or publish are blocked.
>
> This is not a wall. The agent can still read and change anything your account can, and what it reads is sent to the company behind the agent. Only add projects you trust, and keep a backup of anything you cannot lose.

## What you need

- **Plan2Code**, installed with its skills and the `plan2code` command.
- **Node.js 18 or later** (`node --version`).
- **git 2.40 or later** (`git --version`). Ubuntu 22.04 and Debian 12 ship an older one: see
  [Updating git](#updating-git-on-ubuntu-2204-and-debian-12).
- **An agent that is installed and signed in**, with models set for Thrifty, Balanced and Best.
  Claude Code and Devin come with these. For any other agent, add them first in Plan2Code's
  **Agents & models** settings. XSI shows whether an agent was **Tried on whole runs** or **Not
  tried on whole runs yet**; Claude Code and Devin are the ones that say they were.
- **The computer on and awake** at the times you schedule.
- **A project that is a git repository** with at least one commit, no submodules, no sparse
  checkout, and no branch of your own named `XSI` (in any spelling). You add the top folder of the repository.
- **A supported system:** Windows (x64), macOS (Apple silicon or Intel) or Linux (x64). On Linux,
  like the desktop app, XSI needs WebKitGTK 4.1, and its icon needs the AppIndicator library (on
  Debian and Ubuntu: `sudo apt install libwebkit2gtk-4.1-0 libayatana-appindicator3-1`).

A run can use a lot of what your agent allows.

## Install and open it

Run the Plan2Code installer:

```bash
npx --allow-git=all git+https://github.com/jparkerweb/plan2code.git#release
```

- Choosing **I** (Install) asks `Also install XSI (experimental)?`. The default is **No**, so type
  `y`.
- Already said no, or updating an older install? Choose **A** (Advanced), then **X**.
  `plan2code update` never adds XSI. It only updates an XSI you already have.

If the release has no XSI file for your system, the installer says `No XSI build yet` and everything
else installs as usual.

After you say yes, XSI's window opens. Nothing adds XSI to the Start menu, the Dock or a launcher
menu. To open it later, use its icon, or run the program:

| System | Program |
| --- | --- |
| Windows | `%USERPROFILE%\.plan2code\xsi\bin\plan2code-xsi.exe` |
| macOS and Linux | `~/.plan2code/xsi/bin/plan2code-xsi` |

**Closing the window does not stop XSI.** It only hides the window. On Windows and macOS, click the
icon to bring it back; on Linux, use the icon's menu, **Open XSI**. Starting the program a second
time also shows the window. To stop XSI, choose **Quit** in the icon's menu. With a run going it asks:
**Quit when the run is done**, **Quit now and carry on later**, or **Cancel**. It asks too while it is
still working on something you pressed, such as an approval or **Try again**.

The first time you save a schedule, XSI asks **Start with your computer?** The box
**Start XSI when I sign in** is already ticked there. Schedules only run while XSI is running. You
can change it later under **Settings**.

## Set up a project in four steps

Press **Add a project**, then type the folder's full path and press **Add this folder**, or press
**Pick a folder**. XSI checks the folder, git and Node, and says what to fix if something is wrong.
A new project is off until you turn it on. Every change on these pages is saved at once.

### Step 1. Project

- **Start from branch:** the branch each run starts from, usually `main`. If the project has a
  server, XSI uses the newer of the server's copy and yours. It downloads it without touching your
  branches.
- **Agent:** pick one. XSI then runs a short test in its copy (up to three minutes): the agent must
  start with no question in the way, write a file and report back. **Test again** repeats it. XSI
  repeats it by itself before a run when the agent has changed. If the
  agent cannot be started without your connected services, XSI warns you, and you must tick
  **I accept this for this agent**.
- **Strengths per step** (folded away): Thrifty, Balanced or Best for each step. The defaults are fine.
- **Setup command:** what a fresh copy needs before it can run, for example installing packages.
  Press **Try it**, then tick **This setup command is right**. If there is nothing to set up, tick
  **No setup is needed**.
- **Check command** and **Single-check command:** run all your checks, and one check by itself
  (`{test}` stands for its name). XSI fills in suggestions. **Try** them. With no check command, XSI
  has no checks of its own to run your project against, so set one if you can.
- **Private files:** files git ignores that a run needs, such as `.env`. **The agent can read and use
  anything you add here.** They are never committed.
- **Version and changelog:** tick the files that hold your project's version. With none ticked,
  versions are left alone. With no changelog, choose **Start one** or **No**.

### Step 2. What to improve

- **Goals** say what should get better, for example "Make the dashboard quicker to open". A goal
  stays, and every idea has to serve one. **XSI needs at least one goal.**
- **Your ideas** (optional) are single things to build. An idea is used up once a run builds it.
  Without ideas, the agent finds its own from your goals.

**Suggest goals** and **Suggest ideas** ask the agent to read the project for ten, spread across
at least four different kinds of change (**Features**, **Fixes**, **Speed**, **Tests**, **Looks**,
**Docs**, **Safety** and **Cleanup**, or a kind the agent names). Each suggestion has a label for its
kind and one short reason. While the agent reads, the tray shows the time passed and a
**Cancel** button; Cancel puts back what was on screen. Tick the ones you want, then press **Add
ticked goals** or **Add ticked ideas**.

To steer the suggestions, type a **hint** in the box beside the button: a word or a short phrase,
such as "accessibility" or "easier for newcomers". The agent takes it as the theme for all ten, so
they are no longer spread across different kinds. The box is optional, each column has its own, and it
is also there beside **Suggest more** and **Try again**, so you can change direction between rounds.
The hint stays until you clear it or close XSI, and is never saved with the project.

**Suggest more** adds ten that repeat nothing you were shown before, and what you ticked stays
ticked. When fewer than ten come back, a line says how many (for example "7 suggestions came back,
not 10"); with nothing new it says "Nothing new came back." With nothing at all, the tray says "No
suggestions came back. What you wrote is saved." and offers **Try again**. Closing the tray saves
nothing and forgets what was shown.

Each run compares your ideas with the agent's own, three to five in all, and builds one. Yours go
first when two are close. If none is good enough, the run stops.

### Step 3. Limits

| Field | Default | Meaning |
| --- | --- | --- |
| **Hours a run may take** | 6 | The run ends when they are used up. Sleep and waiting are not counted |
| **Phases an idea may need** | 10 | A bigger plan is cut once. Still too big ends the run |
| **Runs that may wait for your approval** | 3 | No new scheduled run starts while this many wait |

- **Off-limits files and folders** (**Pick files**, **Pick folders**): XSI checks these itself. A run
  may not commit a change to them.
- **Off-limits in words:** one sentence per line. The agent is told this, but XSI cannot check it.
- **How you like things done** (optional): the agent reads it when it answers a question for you.
- **Notify me when something needs me** and **Name XSI in commits** (adds a `Built by XSI` line).

Before every commit, XSI also refuses secrets (by file name and by known key patterns), your private
files, files over 5 MB and links that point out of the copy.

Canvas boards under `.plan2code/boards/` are not changed in a run: XSI puts a changed board back,
notes it on the run and never commits one. A change to an off-limits file is still reported.

### Step 4. When it runs

Choose **At set times** (days and times, **Add a time** for more) or **Repeat every** (hours or
minutes; 30 minutes is the shortest). **Catch up after a missed turn** (on by default) runs one turn
for all the ones missed while the computer slept or XSI was closed, 10 minutes after it wakes or
starts. The page shows when the first run will be.

Read [the warning](#the-warning), tick **I understand**, and press **Save and turn on**. While
something is missing, the button names it (for example **Add a goal to turn on**) and takes you
there. **Turn off** at the top stops new turns.

## While it runs

The **Overview** page lists **What needs you** and one row per project, with **Run now**, an **On**
switch and, during a run, **See the run**. **Run now** puts a run in line without waiting for the
schedule; **Take it back** removes it if it has not started.

The **Run going** tab is made for checking in now and then. From the top:

- **The summary line and the bar:** for example "Step 6 of 8 · Build, phase 3 of 4", with a thin bar
  under it. The bar never moves backward, also when a phase is added.
- **Finished steps** are folded into one line ("4 steps finished", with the time they took). Open it
  to see each step and its time.
- **The step going on** is the large entry, with the time it has taken so far and, in Build, its
  phases. A second go at a step shows **Try 2** and a plain line saying that an earlier try did not
  finish, so the step started again. The step is written down the moment it changes, so the tab never
  shows a step that is already over.
- **Still to come** lists the steps not reached yet.
- **Show screen** opens the agent's screen in a window over the page. It is read only: you cannot type
  into it. Close it with its button, a click outside it or Esc.

A run that is held back shows a banner: a run you stopped (with the three answers below, or with
**Carry on** once you chose **Carry on later**), or an agent at its usage limit, which says when the
run carries on by itself and has no button. A run that ended shows a
banner too: **Judge it** when it is ready for you, or the reason when it did not work out, with what
was not reached. A quiet ending (nothing worth doing) has no warning color. The tab keeps the last
ended run on screen until the next run starts. The Overview row shows the same summary line and bar.

**Stop** stops the run and asks what to do:

- **Carry on later:** it waits up to 24 hours for you to press **Carry on**. After that it counts as
  Not now.
- **Wrong idea:** the idea is never tried again.
- **Not now:** the idea is kept with the leftovers. Closing the question means Not now.

Changes you make to a project during a run count from the next run. Schedule changes count at once.

## Judge a run

A finished run waits for you. Open it with **Judge it** on the Overview, or **Judge run N** at the top
of the project.

The page is a reading column on the left and **Your judgment** beside it (above it on a narrow
window). In the reading column:

1. The idea, with **See the infographic** under it (below), and a notice **This run changed since it
   was built**, if XSI had to move or repair it.
2. **What changed:** a plain account in two parts, **What is different** and **Where to look**, and
   the goal the idea serves. When the agent wrote no plain account, the page shows the agent's own
   summary and says so.
3. **Changed files, by area:** the files in groups, each with one plain line. Open a file to read its
   diff, which XSI loads when you first open the file. When the agent did not group its files, they
   are split by kind and the page says so.
4. **Check this:** first **Dropped by a repair**, **Warnings left over** and **Not sure about**, when
   there are any, then the choices the agent made for you. Each shows the question, what was
   **Chosen**, why, and often the argument **Against it** from a second, read-only agent. The labels:
   **Overruled** (the agent kept its pick against a strong argument), **Not challenged**, **Marked**
   (it changes what people see, is hard to undo, or was a guess), and **Choice**. Obvious ones are
   folded under **Routine choices**.
5. **Notes**, including **Something changed in your own folder. Was that you?** XSI lists such
   changes and never undoes them. If it was not you, look into it before you approve anything.
6. **Approve will still add:** the version and changelog, which are not in the run yet.

**Your judgment** has three steps:

1. **Anything flagged?** A button that takes you to **Check this**, or "Nothing. No choice stands out
   and no warning is left."
2. **See it for yourself:** **Try it** (below).
3. **Decide:** **Approve** and **Reject**. When more runs wait, a link such as "2 more runs wait" opens
   the next one. After you approve or reject, the tab moves to the next run that waits.

### See the infographic

As the last thing a run does, after its last commit, the agent draws one illustrated page that shows
what the idea was: one big picture with very few words. It picks what suits the idea, such as a scene,
a before and after, or a journey, so every one looks different. **See the infographic** opens it over
the whole window. **Close** or Esc brings you back.

- It is drawn in a folder of its own, from the run's summary and plan, with the strength you set for
  Finalize. It never touches your project, and its usage counts with Finalize.
- XSI checks the page before it keeps it: no scripts, no links, nothing loaded from the internet, at
  most 512 KB. The agent gets one chance to put a page right. XSI shows it in a locked frame.
- A drawing that fails, takes over 15 minutes or meets a usage limit does not hold up the run. The run
  finishes without the button, and **Notes** says why. Runs that finished before XSI drew
  infographics have no button.

### Try it

**Try it** makes a throwaway copy of the project as this run built it, sets it up with the project's
setup command and opens the folder. While it sets up, the tab shows the time passed and a **Cancel**
button. Then it shows the path with **Copy path**, **Open folder** and **Remove copy**. When the setup
did not finish, the folder is still open and the page says to run the setup there yourself to see why.

- If earlier runs also wait, the run is built on them, and the page says so ("Built on runs 12 and 13,
  which also wait. Try it includes them."). The copy includes them.
- **Changes you make in the copy are never kept.** It is not your project, and it is not a branch.
  XSI does not start the project for you: you start it yourself, in that folder.
- The copy is removed when you approve or reject the run, or when you press **Remove copy**. A folder
  that is in use cannot be removed: the page says so, and you can try again. Copies left over from an
  earlier session are removed when XSI starts.

Nothing is merged by approving.

### Approve

1. Press **Approve**. Tick **Also approve run N** to put more runs on the same branch. If a run needs
   an earlier one, the dialog says so: tick that one too. That can be a run you approved already that
   is not in main yet.
2. XSI asks the agent what kind of change it is and suggests a version and changelog lines. This can
   take a while. Change the **Branch** name (it must start with `xsi-`) or type **Another version**
   if you like.
3. Press **Approve**. XSI makes a new branch from the newest main, with one commit per run and one
   for the changelog and version, and runs your checks. If anything fails, no branch is left behind
   and the dialog says why. It may offer **Try again**.
4. Then **Push it** (if the project has a server), **Open a pull request** (if GitHub's `gh` or
   GitLab's `glab` is installed and signed in), or **Close** and merge the branch yourself.

An approved run stays on the `XSI` branch until it reaches main. After you merge it (a squash merge
counts too), XSI sees it at a later run and drops it from the branch.

### Reject

Press **Reject** and pick a reason. You can also reject a run after approving it, until it is in main:
open the project and press **Approved run N**. The branch you approved it onto stays as it is.

| Button | What happens to the idea |
| --- | --- |
| **Wrong idea (never tried again)** | Closed |
| **Good idea, badly built (goes to your ideas)** | Added to **Your ideas** |
| **Not now (kept with the leftovers)** | Weighed again in a later run |
| **Reject without a reason (never tried again)** | Closed |

The run leaves the `XSI` branch at the next rebuild. Its commits are kept, and a branch you already
made with Approve is not touched. If newer runs change the same files, the dialog names them.

### A run that was set aside

Before each run, XSI rebuilds `XSI` on the newest main. When a waiting run no longer fits, a repair
agent tries to fix the clash. If that fails, the checks fail with it, or little of it is left, the
run is **set aside**: it is off the branch but kept.

Open **Kept runs**:

- **Try again** repairs it and puts it back on top now (not while a run of the project is unfinished).
- **Copy to my project** copies its spec folder into your `specs/`.
- **Delete** (or **Delete ticked**) removes its saved files. The log entry and the commits stay.

A set-aside run that fits again is also put back by itself. A **Rejected** run has **Put back**
there too.

If an **approved** run clashes, XSI asks first: **Is run N already in main?** Answer
**Yes, it is in main** or **No, it is not** on the Overview.

## The line and the limits

- **Runs at once** (**Settings**): 1 by default, up to 3. A project never has two runs at once. Free
  places go to runs carrying on, then **Run now**, then scheduled turns.
- A turn that comes up while that project's run is going, or with one already in line, is skipped. The
  Overview says how many turns were skipped and why.
- **Pause** (Overview or icon menu): a few hours, a day, a week, or until you turn it back on.
  **Resume** ends it. A run already going is not stopped, and turns during a pause are not caught up.
- **Hold runs back when the agent's usage is high** (**Settings**, on by default at 80 percent): no new
  run starts once that much of a usage window is used. **Run now** asks **Run now anyway?** An agent
  that does not report its usage cannot be held back this way.
- A turn also waits while a Plan2Code loop is running on the same project.
- A step that fails is tried up to 3 times, each new try one strength up. A silent agent gets one
  reminder after 5 quiet minutes, and after 20 the try counts as failed.

The row of a waiting project says why it waits.

### An agent at its usage limit

The project's row says the agent is at its usage limit, when it is expected back, and what it said. The run
gives up its place and carries on by itself from its last finished step, 2 minutes after the limit
ends. With no known end, XSI checks every 3 hours. A limit never counts as a failed try, also when it
comes while the run is being set up. **Test again** at the limit keeps the earlier result. A run that
has waited 24 hours in all ends as **Cut off**; time asleep after the limit ended does not count. **Run now** is refused while the agent is at its
limit.

## What the endings mean

Every run ends in one of seven ways. The **Log** page lists them with the reason.

| Ending | Meaning | The idea |
| --- | --- | --- |
| **Finished** | It is on the `XSI` branch, waiting for you | You decide with Approve or Reject |
| **Nothing worth doing** | No idea passed the tests. No change | None was used |
| **Too big** | Still too long after one cut, or no useful first piece | Set down as not passing; it may come back if your goals or project change |
| **Could not start** | Setup failed, or main does not build. Fix it in **Open setup** | None was used |
| **Broke partway** | A step failed for good, a rule was broken, or the time ran out | One more try from the start |
| **Cut off** | 24 hours of waiting ran out | Kept as a leftover |
| **Stopped by you** | You pressed **Stop** | Follows your answer |

Except for **Finished**, the run's work is taken off the `XSI` branch and kept in your project's git
storage.

**If something left your computer** during a run, XSI stops that run at once and tells you first,
starting with "XSI stopped this run at once: something from it is already on a server." Check your
server.

The **Log** page also has **Leftovers** (**Move to my ideas**, **Delete**), **Delete entry** (XSI may
then try that idea again) and **Save as a file** (`XSI-LOG-<project>.md`, in a folder you
pick; a file already there is kept).

## Where everything is kept

XSI's program, settings, logs and runs are under `~/.plan2code/xsi/` (on Windows `%USERPROFILE%\.plan2code\xsi\`):

| Path | Holds |
| --- | --- |
| `bin/` | The program |
| `app.json` | XSI's own settings |
| `line.json` | Turns waiting, pauses, agent limits |
| `copies/<project>/` | XSI's copy of each project (you can [move these](#moving-the-copies)) |
| `copies/.try/<project>-run-<number>/` | The throwaway copy that **Try it** makes, until the run is judged |
| `projects/<project>/project.json` | That project's settings |
| `projects/<project>/log.json` | Its log |
| `projects/<project>/leftovers.json` | Ideas kept for later, and ideas that ended |
| `projects/<project>/runs/<number>/` | Each run: record, answers, saved specs, agent screens |
| `projects/<project>/runs/<number>/try.json` | Where its try copy stands, while one exists |
| `update.log` | What the last update from the window said |

Outside that folder, your system keeps the start-at-sign-in entry and the window's web data, and the
copies sit where you moved them.

In your own project, XSI adds only the `XSI` branch, git's record of the copy, hidden refs under
`refs/xsi/` (commits of rejected, set-aside and failed runs, and unfinished work), and the branches
you approve (named `xsi-...`). It writes files into your folder only when you press
**Copy to my project**.

## Known limits

- **Forks:** **Push it** goes to the repository your main branch follows. When you work on a fork, that
  can be the original one, not yours.
- **A new agent:** an agent you install while XSI is running is found after you quit XSI and open it
  again.
- **Failing checks on main:** when main's checks fail, XSI looks at main again after an hour at the
  earliest, unless main or the project's commands change.
- **Usage limits with no known end:** time asleep then counts toward the 24 hours a run may wait.
- **Refused ideas:** an idea you refused can come back if the agent words it differently.
- **macOS and Linux:** XSI has not been checked by hand on them yet.

## When you get stuck

### An unsigned app

XSI is not code-signed, so your system may warn about it. **None of what follows has been checked
from a release yet.** The first start on Windows is what a trial build showed; the rest is what each
system is expected to show.

| System | When it first starts | At sign-in |
| --- | --- | --- |
| Windows | A copy marked as downloaded showed "Open File - Security Warning" with an unknown publisher. Press **Run**. SmartScreen may show "Windows protected your PC" instead: press **More info**, then **Run anyway** | XSI is expected to appear in Task Manager's Startup apps and to start with no window |
| macOS | It may be stopped. Open **System Settings**, **Privacy & Security**, and press **Open Anyway** | macOS may say that a background or login item was added; check **Login Items** if XSI does not start |
| Linux | Nothing to allow | XSI is expected to start from your session's autostart with no window |

On macOS, if **Open Anyway** does not appear:

```bash
xattr -d com.apple.quarantine ~/.plan2code/xsi/bin/plan2code-xsi
```

On macOS or Linux, if the file will not run: `chmod +x ~/.plan2code/xsi/bin/plan2code-xsi`.

### No icon on GNOME

GNOME shows no tray icons without an extension (such as **AppIndicator and KStatusNotifierItem
Support**; some distributions include one). This has not been checked from a release yet. Without
the icon, XSI can still be running. Run `~/.plan2code/xsi/bin/plan2code-xsi` to bring its window up.
Quit is only in the
icon's menu, so to quit XSI you need the icon: install the extension first. If the AppIndicator
library itself is missing, XSI shows its window when it starts, even at sign-in.

### Updating git on Ubuntu 22.04 and Debian 12

**Ubuntu 22.04** ships git 2.34. Use the git maintainers' package archive:

```bash
sudo add-apt-repository ppa:git-core/ppa
sudo apt update
sudo apt install git
```

**Debian 12** ships git 2.39. XSI's message suggests Debian backports, but `bookworm-backports` had
no git package when this guide was written. Upgrade to Debian 13 (git 2.47), or build a newer git
from the source at [git-scm.com](https://git-scm.com/downloads). Then check `git --version` and add
the project again.

### Updating XSI

XSI and the skills must be on the same version, or no run starts. The window shows a line with an
**Update** button, which updates all of Plan2Code. `plan2code update` does the same. With a run going
you choose: after the run (no new turns start), or now (the run is cut off and carries on later from
its last finished step). In a script, use `plan2code update --xsi after` or `--xsi now`.

### Moving the copies

Open **Settings**, and under **Where XSI keeps its copies** press **Move** and pick a folder. This
works only while no run is going. Use this button rather than moving the folders yourself.

### A copy that looks broken

Open the project's **Project settings** and press **Rebuild the copy**. Unfinished work is saved
first. When XSI says the files cannot be saved, it deletes nothing: move out what you want to keep,
delete the folder, then try again.

### A damaged file

When a project's settings or a run's file cannot be read, XSI sets it aside and says so at the top of
the window until you repair the file and rename it back. A run's file you may also delete, to go on
without that run; until then XSI does not rebuild that project's branch. Do not delete only a
project's settings file: XSI's copy of the project would stay behind and hold the `XSI` branch. If the
file cannot be repaired, delete both it and the project's folder in XSI's copies folder, then add the
project again. Unfinished work in that folder is lost, and runs waiting for you leave XSI.

### Removing XSI

- **One project:** **Project settings**, **Remove this project**. XSI's copy goes and no branch is
  touched. Runs still waiting for you leave XSI for good, also when you add the project again; the
  dialog names them, and their commits are kept under `refs/xsi/`. XSI then asks whether to delete its
  saved specs and log. A run that is going must be stopped first.
- **XSI only:** run the installer, choose **A** (Advanced), then **R** (REMOVE XSI). If a run is
  going, it asks before stopping it. Unfinished work is saved, the copies and the start at sign-in are
  removed, and your branches stay. It then asks whether to delete XSI's settings, logs and kept work
  too (default No). If a project's folder is away (an unplugged drive), XSI is not removed while its
  copy still holds files: bring the folder back and try again.
- **All of Plan2Code:** `plan2code uninstall` removes XSI with the rest.

The `XSI` branch and `refs/xsi/` stay in your project. Delete the branch yourself once you no longer
want the runs on it (`git branch -D XSI`, after XSI's copy is gone).
