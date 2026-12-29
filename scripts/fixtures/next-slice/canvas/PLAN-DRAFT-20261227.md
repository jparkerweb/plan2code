# Canvas - Implementation Plan

**Status:** Complete

## 2. Requirements

### 2.1 Functional Requirements

**Where boards live, and keeping**

- [ ] **FR-2:** Keep moves one board (and its pictures folder) into a boards folder under `.plan2code/` in the repository, beside `lessons/`; that file is the board, with no private original and no export
- [ ] **FR-3:** The console server may save, rename and remove board files in that folder, and write JPEG files in each kept board's pictures folder there, and nothing else in a project; the folder cannot be moved by a setting
- [ ] **FR-4:** Stop keeping moves the board back to the private store with its change record, writing the private copy first and removing the repository file second; it never deletes a board, and the page says teammates still have the board until the removal is committed and pushed
- [ ] **FR-5:** A kept board that arrived by a pull gets the same Keep and Stop keeping switch, with no record of who kept it
- [ ] **FR-6:** When a kept board's file disappears while its tab is open, the page offers Save a private copy (pictures included) before the tab closes
- [ ] **FR-7:** The console never stages or commits a board; removals and changes on kept boards are the person's to commit
- [ ] **FR-8:** While the board list has no private boards it shows: "Private boards stay with this folder on this machine. Keep a board to take it with the repository." The list never shows or counts private boards from the project's other folders
- [ ] **FR-9:** Keeping is the only way a board travels in the first version: no Save as a file, no Open a file, no Show in folder

**The board file**


**What a board holds**

- [ ] **FR-19:** Eight kinds of item: text cards, images, arrows, project doc cards, HTML page cards, web link cards, tinted regions and board link cards
- [ ] **FR-25:** A board link card opens another board; boards are never nested; on a kept board a card pointing at a private board is marked "only on this machine", and a card pointing at a deleted board says the board is gone

**HTML pages, project docs and pictures**

- [ ] **FR-27:** An HTML card shows the page's title and path until the person clicks it; the click runs the page in a sandboxed frame served from the console's own local address, where it cannot read the console page, the session or other cards, and cannot open windows
- [ ] **FR-28:** Only HTML files inside the project can be an HTML card (saved prototypes under `specs/` included); pages under `~/.plan2code/` and web addresses cannot
- [ ] **FR-29:** A running page may load its own files from the project and nothing from the internet; a page that leans on outside files shows without them, says so, and offers Open in browser
- [ ] **FR-30:** A started page runs until the person leaves the board, with a Stop button per card; nothing about running is saved, and nobody but the person in that visit can start a page
- [ ] **FR-31:** A doc card is a read-only view of any project Markdown file by path, in a card of the person's size that scrolls inside, with a button that opens the whole doc in a reader over the board
- [ ] **FR-32:** While a board is open the server checks that board's project files every few seconds, read-only, and a changed card redraws by itself, keeping its scroll place
- [ ] **FR-33:** On a kept board, a doc or picture card for a file git ignores is marked "only on this machine", worked out from git when shown and never stored
- [ ] **FR-35:** An image card can also show a project picture by path, as it is on disk, redrawn when the file changes and never copied
- [ ] **FR-37:** A board takes at most 200 pasted pictures (project pictures do not count), and Keep says how many pictures go along and how much they weigh
- [ ] **FR-38:** A doc card, HTML card or project picture whose file is absent keeps its place and size and shows its path with "Not found here" (plus "This file is not saved with the repository." for a file git ignores); it fills in by itself when the file appears, carries no buttons of its own, and the board file is not changed

**Finding boards**

- [ ] **FR-40:** The board list groups by Project and by feature, with a Recent row, one search box across all boards, a "kept" mark and a Kept or Private filter in one list
- [ ] **FR-41:** A feature whose folder is in `specs--completed/` under the same name is filed under a Finished section at the bottom, closed until opened; Search, Recent and board links still reach its boards
- [ ] **FR-42:** A board whose feature has no folder on this machine stays grouped under the feature's name with a quiet "no spec folder here" note and one action that moves the whole group to another feature or to Project

**The canvas screen and input**


**The lock, the record and Undo**


**How the agent works on a board**

- [ ] **FR-68:** The Implementation Loop's phase commits and its clean-tree check leave board files and their pictures out; the Start screen says how many boards have uncommitted changes, and the end screen can say a board has changes left for the person
- [ ] **FR-69:** XSI leaves board files out of its commits; a board file changed in its copy is dropped from the commit with a note and the run carries on; XSI's rules tell the agent boards are read-only in a run
- [ ] **FR-70:** The Review Loop applies the same rule: a round never commits a board file and a changed board does not hold up its start

**Ask, suggested asks and starters**

- [ ] **FR-74:** A fixed list of canvas asks ships with the page, picked by the running step, where the spec stands and whether the open board is empty, has cards or has a selection: up to two among the console's Ask starter questions while the conversation is empty, up to three in the canvas's Ask, folding behind an Ideas button once the conversation starts
- [ ] **FR-75:** Pressing an ask or a starter fills the Ask box and never sends; the first list is the one recorded in [Suggested asks that lead people to the canvas](./pathfinder/questions/20-suggested-asks-that-lead-people-to-the-canvas.md), with its empty-board line replaced by the starters
- [ ] **FR-76:** Three starters ship (the project's key docs; this feature at a glance, only with a spec; how the project fits together), pressable in the Ask panels, in the middle of an empty board until its first card, and in New board's menu
- [ ] **FR-77:** A starter pressed on an empty board fills that board, and anywhere else makes a new board named for what it lays out; it lands as one batch with one Undo
- [ ] **FR-78:** A starter-built board remembers its starter, is never refreshed unasked, and offers "Bring this board up to date", which adds what is new as one set and moves nothing the person arranged

**Notebook and Subagents**

- [ ] **FR-79:** Send to board on a Notebook tab is a one-time copy made by the page and server with no agent: one text card named after the tab plus each picture as an image card, placed in free room on a board picked from a short list (starting on the board open last or the running feature's, kept boards marked, plus New board)
- [ ] **FR-80:** After a send a line says "Sent to (board)" with an Open board link, the tab is marked the same way and can be sent again; a send waits while the agent holds that board, is not listed among the agent's sets, and is refused whole if it would pass the board's 200 pictures

### 2.2 Non-Functional Requirements

- [ ] **NFR-4:** A test fails if the console server writes anywhere in a project other than the kept boards folder and its pictures folders; links and paths outside the folder are refused, following the Prototypes tab's precedent
- [ ] **NFR-5:** Tests show that a page running in an HTML card's frame cannot reach the console and cannot load anything from the web; the only page rule loosened is frames from the console's own local address

## 5. Implementation Phases

### Phase 1: Board core

**Covers:** FR-2 to FR-9

### Later slices

A first slice was offered and accepted on 2026-12-27: a private board the person and the agent both work on (the canvas screen, text cards and sticky notes, pictures, arrows, regions and web links in the final file format, `board.mjs`, the lock, the change record with Undo, Ask beside the board, and the Subagents move). The requirements below are left for later slices and are not planned in detail here.

Suggested order (slices 2 and 3 do not depend on each other and can swap):

1. **Keeping.** FR-2 to FR-9, FR-33, NFR-4, the Keep line of FR-37 and the Kept filter of FR-40, together with the Loop, Review Loop and XSI commit rules, FR-68 to FR-70, which only matter once a board can be in the repository. Rests on [Where boards are kept](./pathfinder/questions/01-where-boards-are-kept.md), [When a board stops being kept](./pathfinder/questions/14-when-a-board-stops-being-kept.md), [Unattended runs and kept boards](./pathfinder/questions/15-unattended-runs-and-kept-boards.md), [Boards during unattended runs](./pathfinder/questions/22-boards-during-unattended-runs.md) and [Boards on a second machine or worktree](./pathfinder/questions/27-boards-on-a-second-machine-or-worktree.md). The Review Loop's staging must be read first (see section 6).
2. **Live project files.** Doc cards, HTML page cards, project pictures and the missing-file state: FR-27 to FR-32, FR-35, FR-38, NFR-5, and the doc and HTML kinds of FR-19. Rests on [HTML pages on a board](./pathfinder/questions/05-html-pages-on-a-board.md), [Project docs on a board](./pathfinder/questions/06-project-docs-on-a-board.md) and [Pictures on a board](./pathfinder/questions/25-pictures-on-a-board.md).
3. **Finding and leading.** Board link cards (FR-25), finished and missing features in the board list (FR-41, FR-42), suggested asks and starters (FR-74 to FR-78) and Send to board from Notebook (FR-79, FR-80). Rests on [How boards are organized](./pathfinder/questions/07-how-boards-are-organized.md), [A feature's boards after the feature ends](./pathfinder/questions/16-a-feature-s-boards-after-the-feature-ends.md), [Suggested asks that lead people to the canvas](./pathfinder/questions/20-suggested-asks-that-lead-people-to-the-canvas.md), [Board starters](./pathfinder/questions/21-board-starters.md) and [Sending a Notebook note to a board](./pathfinder/questions/26-sending-a-notebook-note-to-a-board.md).

How a later slice is built: after Finalize moves this folder to `specs--completed/canvas/`, start `/plan2code-1-plan` with no spec picked and name that folder as the brief ("Plan the next canvas slice: keeping boards. The requirements and decisions are in specs--completed/canvas."). Plan confirms that slice's requirements, reads the code the first slice produced, and writes a new spec such as `specs/canvas-keeping/`. A later slice may adjust a detail to fit the real code; it does not reopen a Pathfinder decision or change the board file's shape.
