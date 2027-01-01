# The Canvas

A board is a canvas that you and your agent both add to and rearrange: a place to lay out options, sketch how parts connect or collect screenshots while you work. It is part of the [web console](web-console.md), and you can also use it with no agent running.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../docs/screenshots/canvas-dark.webp">
  <img src="../docs/screenshots/canvas-light.webp" alt="The canvas: a board with a region of text cards joined by an arrow, a sticky note, a web link, a to-do card, a project doc card, a project picture, a quiet HTML page card and a link to another board.">
</picture>

## Contents

- [What a board holds](#what-a-board-holds)
- [Opening the canvas](#opening-the-canvas)
- [Your boards](#your-boards)
- [Keeping a board with the project](#keeping-a-board-with-the-project)
- [Moving around](#moving-around)
- [Adding and editing](#adding-and-editing)
- [Regions](#regions)
- [Project files on a board](#project-files-on-a-board)
- [HTML pages](#html-pages)
- [Links between boards](#links-between-boards)
- [Asking the agent](#asking-the-agent)
- [While the agent works, and Undo](#while-the-agent-works-and-undo)
- [Send to board](#send-to-board)
- [Where boards live](#where-boards-live)
- [Limits](#limits)
- [The board file and other tools](#the-board-file-and-other-tools)

## What a board holds

- **Text cards and notes**, written in Markdown. A note is the same thing with a sticky note look.
- **Pictures** you paste, drop or pick, and pictures that are already in your project.
- **Project docs and HTML pages**, shown from the files as they are on disk.
- **Links to other boards**.
- **Arrows** between two items, with an optional label.
- **Regions**, tinted boxes that group cards and can line them up.
- **Web links**.

## Opening the canvas

Press **Canvas** in the top bar, left of **Notebook**. It is there on every screen, the agent-less setup page included, and it fills the window. **< Console** goes back. `Esc` never closes the canvas: it closes the innermost thing that is open, then lets go of the selection.

## Your boards

Each open board has a tab along the top. The canvas remembers your tabs, and where you were looking on each board.

- **Make one.** **+** beside the tabs, or **Boards**, then **+ New board**, then **Blank**. It starts as *Untitled board* with the title ready to type over (1 to 80 characters). With an agent running, that menu also offers the [starters](#starters-and-suggested-asks).
- **Find one.** **Boards** lists **Recent**, **Project** and one group per feature (a spec folder's name). Its search box looks in board titles and in the words on text cards and notes, across every board of this folder. When you have both kept and private boards, **All**, **Kept** and **Private** filter the list.
- **Finished features.** A feature whose folder is in `specs--completed/` is filed under **Finished** at the bottom, closed until you open it. Search, **Recent** and board links still reach its boards.
- **No spec folder here.** A group whose feature has no spec folder on this machine says *no spec folder here*, and **Move all to** moves the whole group to another feature or to **Project**. This is common for a kept board from a teammate, since many projects do not commit `specs/`.
- **Rename.** Double-click the tab you are on, or press `F2` on it, or use **⋯** beside the board in the list.
- **Move.** **⋯**, then **Move to**, puts a board under **Project** or under a feature. A new board lands under the spec your session is working on, or under Project.
- **Delete.** **⋯**, then **Delete**, asks first. It removes the board and its pictures. For a private board this cannot be undone; for a [kept one](#keeping-a-board-with-the-project) the question says what others and git still have. The **x** on a tab only closes the tab.

With no boards yet, the list opens by itself.

## Keeping a board with the project

A new board is private: it stays with this folder on this machine. To take one along with the repository, open **Boards**, press **⋯** beside it, then **Keep with the project**. It first says what will happen, including how many pictures go along and how much they weigh. The board then moves into `.plan2code/boards/` in your project. That file is the board; there is no second copy.

**Committing it is yours to do.** The console never stages or commits a board, and the Implementation Loop, the Review Loop and XSI leave boards out of their commits.

- Others get a kept board, and each later change to it, only once you commit and push. A board git has changes for is marked *changes to commit* in the list.
- If git does not take files from that folder, or the project is not a git repository, Keep says so first. You can still go on, and the board is marked *kept, only on this machine*.
- A doc, page or picture card whose file git ignores is marked *only on this machine* on a kept board, and so is a link to a private board.
- A kept board you pull has the same switches as one you kept. Anyone can edit it, and your agent changes it the same way as a private one. Git merges it like any file; a merge git cannot finish you fix in git.
- The Undo of the agent's changes stays on the machine where they were made.

**Stop keeping**, in the same menu, moves the board back to this machine. It does not delete it. Others still have it until you commit and push the removal.

If a kept board's file goes away while it is open (you switched branches, say), the board says *This board's file is gone from the project.* and offers **Save a private copy**, pictures included, or **Close**. If a board turns up both in the project and on this machine with different contents, the project's file stays the board and yours becomes a second one named *<title>, private copy*.

## Moving around

| To | Do this |
| --- | --- |
| Pan | Drag an empty spot, turn the wheel, or move two fingers on a trackpad |
| Zoom | `Ctrl` (`⌘` on a Mac) and the wheel, or pinch: it zooms toward the pointer |
| Zoom by button | **−** and **+** at the bottom right. **Fit** frames every card |
| Select | Click an item. `Shift` and click adds or removes one. `Shift` and drag draws a selection box |
| Select everything | `Ctrl` + `A` (`⌘` + `A`) |
| Move | Drag an item, or use the arrow keys (`Shift` with an arrow key moves 1 pixel instead of 20) |
| Delete | `Delete` or `Backspace`, or the **x** on the bar above the selection |
| Open for typing | Double-click, or `Enter` with one item selected |

The wheel over a card with more text than fits scrolls that card first.

## Adding and editing

The strip on the left adds things: **Text card**, **Note**, **Picture**, **Region**, **Arrow**, **Web link**, **Project file** and **Link to a board**. In a short window the last three sit under **⋯**.

Selected items get a bar above them with six colors and no color. A selected item also has a corner to resize it (not arrows), and anything but an arrow or a region has a small handle beside its right edge that you drag to another item to join them.

- **Text cards and notes.** Double-click to type. The words save about a second after you stop, every few seconds while you go on, and when you close the page. `Ctrl` + `Enter` (`⌘` + `Enter`), `Esc` or a click elsewhere finishes. Task boxes (`- [ ]`) can be ticked without opening the card. The bar switches one between **Card** and **Note**.
- **Web links.** A new link starts as `https://example.com` with its box open. Type an address that starts with `http://` or `https://` and press `Enter`. **Open** shows it in your browser.
- **Pictures.** Use the **Picture** tool, paste, or drop picture files on the board. Each is shrunk and saved as a JPEG (2000 px on the long edge at most). Resizing keeps its proportions, and a double-click shows it full screen. Only pictures can be dropped; add other files with **Project file**.
- **Arrows.** Pick **Arrow** and drag from one item to another, or use the handle. Double-click an arrow to label it (up to 80 characters). One arrow runs each way between two items. An arrow between items that touch, or nearly touch, is kept but not drawn until you move them apart.

Your own changes save as you make them and have no Undo on the board, apart from the editor's own undo while you are typing in a card. Undo on the board is for what the agent did.

## Regions

Pick **Region** and drag a box (a click makes one of the usual size). Double-click its edge or its label to name it.

A card belongs to the region that its middle is in, and moving a region takes its cards along. Deleting a region leaves the cards.

Select a region to choose its layout:

| Layout | What it does |
| --- | --- |
| **Free** | Cards stay where you put them |
| **Row** | Lines them up side by side |
| **Column** | Stacks them |
| **Grid** | Arranges them in rows and columns |

In a row, column or grid, drag a card within the region to change the order. A region grows when its cards need the room.

## Project files on a board

Press **Project file** and search for a doc (`.md`, `.markdown`), an HTML page (`.html`, `.htm`) or a picture in your project. Boards themselves are not listed, and neither are files git ignores, except under `specs/` and `specs--completed/`. Your agent can add one by its path.

A card holds only the path, never a copy. While the board is open the console looks at its files every few seconds and redraws a card whose file changed, keeping your scroll place. Nothing you do on the board writes to the file.

- **Doc cards** are read only and scroll inside. **Open**, or a double-click, reads the whole doc over the board. A link in it to another doc opens that one there.
- **Project pictures** are shown as they are on disk. A double-click shows one full screen.
- A card whose file is not there keeps its place and size, shows the path and *Not found here*, and fills in by itself when the file appears. For a file git ignores it adds *This file is not saved with the repository.*

## HTML pages

A page's card shows its title and path. Nothing runs until you press **Run**: not opening the board, and not anything your agent does. Any HTML file inside the project can be a card, saved prototypes under `specs/` included.

A running page has the mouse and the keys only while its card is selected. Click the board or press **Done** to give them back; the page keeps running. **Stop** ends it, and so does leaving the board or closing the canvas. When the file changes, the card offers **Run again**.

The page runs in a locked frame:

| It can | It cannot |
| --- | --- |
| Run its scripts | Reach the console, your other cards or your sign-in |
| Load styles, scripts, pictures, fonts, sound and video from the project | Load anything from the internet, or connect anywhere |
| | Read data files such as `.json` or `.csv`, in the project or elsewhere |
| | Open windows, send forms or take the window somewhere else |

Files and folders whose names start with a dot are not served to it, unless the page itself lives in that folder. A page that asked for files from the web says *This page uses files from the web, which are not loaded here.* **Open in browser** opens it in your own browser, outside these limits, so use it for pages you trust.

**Run** is offered in Chrome, Edge and other Chromium browsers from version 152, and in the desktop app on Windows. In Safari, the desktop app on Mac and Linux (which uses Safari's engine) and Firefox a card offers only **Open in browser**; everything else on a board works there.

All running pages share one browser process. A page stuck in an endless loop does not freeze the console, but it holds up the other pages: stop them, wait 15 seconds and run again.

## Links between boards

Press **Link to a board** and pick one. The card shows that board's title and feature; **Open**, or a double-click, goes to it. A link does not put one board inside another. A link to a deleted board says *This board is gone.*, and one to a board file that cannot be read says *This board cannot be read.*

## Asking the agent

Press **Ask** at the top right of the canvas. The panel is the same conversation as the console's [Ask tab](web-console.md#ask-a-quick-question), beside the board, and it folds away again. It is not offered on the setup page, which has no agent.

A question typed there tells the agent which board you are looking at (its title, id and file) and which items you have selected (the first 20 by name, and how many there are). So "add three risks next to these" is enough. You can also ask from your agent's terminal or in any note; name the board when more than one could be meant.

The agent changes a board only when you ask, and it never keeps a board or stops keeping one. A request such as "keep this board up to date while we work" holds for that one board until the session ends. An unattended run (the Implementation Loop, the Review Loop or XSI) can read boards and never changes one. Its commits leave boards out, the Review Loop's **Discard** leaves your board edits alone, and XSI puts back a kept board that was changed in its copy of the project.

### Starters and suggested asks

Pressing an ask or a starter only fills the Ask box. Nothing is sent until you send it.

A **starter** asks the agent to lay out a whole board:

- **The project's key docs**
- **This feature at a glance** (offered when your session is working on a spec)
- **How the project fits together**

They are in the middle of an empty board, in its Ask panel, and under **+ New board**. On an empty board the starter fills that board; from **+ New board** or the console's Ask tab it asks for a new one. A starter's changes land as one set with one Undo. A board built this way remembers its starter and offers **Bring this board up to date** in Ask, which adds what is new and moves nothing you arranged. The agent never refreshes it unasked.

The console's Ask tab offers up to two asks that fit your step before the conversation starts. The canvas's Ask offers up to three about the open board, such as grouping cards into regions or summarizing the ones you selected, and folds them behind **Ideas** once the conversation starts.

## While the agent works, and Undo

The agent applies its changes in one set. While it does, a strip says *The agent is changing this board*: you can pan, zoom and read, and editing comes back when it is done. A set usually lands so fast that you will hardly see the strip. If it stays, **Take the board back** appears after 20 seconds. **Back to the console** leaves the canvas. Words you were typing when the agent began are kept: they are saved afterwards, or shown for you to copy if the agent changed or deleted that card.

After a set, a notice at the top of the board says what changed:

- Click the sentence to list what happened to each card.
- **Show me** frames and outlines what the set touched.
- **Undo** takes back that set and nothing else. A card you have changed since is kept as it is, and the notice says so.
- **Put it back** appears after an Undo. It is grayed once those cards have changed since.
- **x** dismisses the notice.

A dot on a board's tab means it holds agent changes you have not looked at. The Ask conversation also lists the sets made since that conversation began, with the same Undo and Put it back.

## Send to board

**Send to board** in the [Notebook](web-console.md) copies the tab you are on to a board, with no agent needed: one text card named after the tab, and each of its pictures as a card. Pick a board or **New board**; the list starts on the one you opened last, or one for the feature you are working on.

It is a one-time copy, so later edits to the note do not follow. The agent can read boards, so it can read what you send, and on a kept board the note can end up in a commit; the picker says both. While the agent is changing that board the send waits. A send that would pass the board's 200 pictures is refused whole. Afterwards the Notebook says where the tab went, with **Open board**, and you can send it again. The send is not one of the agent's sets, so it has no Undo.

## Where boards live

A board is in one of two places.

**Private boards stay with this folder on this machine.** They are in your home folder, so nothing about them reaches git:

```
~/.plan2code/boards/<folder-name>-<12 hex>/
  <title>.canvas          one file per private board
  <board id>.pictures/    its pictures
  .local/                 the lock, the agent's remembered sets, your open tabs
```

**Kept boards are in your project**, for you to commit:

```
<project>/.plan2code/boards/
  <title>.canvas
  <board id>.pictures/
```

`.local/` stays in your home folder for kept boards too. Each folder has its own private boards, so a new git worktree or another machine starts without them; kept boards come with whatever git has checked out there. Cleanup never offers to delete boards.

## Limits

- 200 pictures on a board, each at most 4 MB after shrinking. Project pictures do not count.
- A project picture of at most 10 MB.
- A doc shows its first 512 KB.
- 20 running pages at once.
- The last 20 sets of agent changes are remembered for each board, on this machine only. Older ones can no longer be undone.

## The board file and other tools

A board is a [JSON Canvas](https://jsoncanvas.org) 1.0 file, so other tools that read the format can open it. Cards, links, regions and arrows use the standard fields, and a project doc, page or picture is a file card with its path from the project's top folder. Plan2Code adds a few of its own (a `plan2code` object with the board's id and title, `p2cLook` for notes, `p2cLayout` for region layouts and `p2cBoard` for a link to a board). Expect another tool to show a board link as a text card with the title, a note as an ordinary card and to ignore layouts, and pictures may not show there. Obsidian keeps the extra fields when it saves (checked in December 2026 by moving a card there and opening the board here again). Other tools have not been checked, so keep a copy before editing a board in one of them.

Plan2Code keeps what it does not know: a kind of card it cannot draw shows as a placeholder and stays in the file. A board saved by a newer Plan2Code opens read only.
