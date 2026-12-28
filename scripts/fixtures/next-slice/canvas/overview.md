# Canvas - Overview

## Later slices

A first slice was offered and accepted on 2026-12-27: a private board the person and the agent both work on (the canvas screen, text cards and sticky notes, pictures, arrows, regions and web links in the final file format, `board.mjs`, the lock, the change record with Undo, Ask beside the board, and the Subagents move). The requirements below are left for later slices and are not planned in detail here.

Suggested order (slices 2 and 3 do not depend on each other and can swap):

1. **Keeping.** FR-2 to FR-9, FR-33, NFR-4, the Keep line of FR-37 and the Kept filter of FR-40, together with the Loop, Review Loop and XSI commit rules, FR-68 to FR-70, which only matter once a board can be in the repository. Rests on [Where boards are kept](./pathfinder/questions/01-where-boards-are-kept.md), [When a board stops being kept](./pathfinder/questions/14-when-a-board-stops-being-kept.md), [Unattended runs and kept boards](./pathfinder/questions/15-unattended-runs-and-kept-boards.md), [Boards during unattended runs](./pathfinder/questions/22-boards-during-unattended-runs.md) and [Boards on a second machine or worktree](./pathfinder/questions/27-boards-on-a-second-machine-or-worktree.md). The Review Loop's staging must be read first (see section 6).
2. **Live project files.** Doc cards, HTML page cards, project pictures and the missing-file state: FR-27 to FR-32, FR-35, FR-38, NFR-5, and the doc and HTML kinds of FR-19. Rests on [HTML pages on a board](./pathfinder/questions/05-html-pages-on-a-board.md), [Project docs on a board](./pathfinder/questions/06-project-docs-on-a-board.md) and [Pictures on a board](./pathfinder/questions/25-pictures-on-a-board.md).
3. **Finding and leading.** Board link cards (FR-25), finished and missing features in the board list (FR-41, FR-42), suggested asks and starters (FR-74 to FR-78) and Send to board from Notebook (FR-79, FR-80). Rests on [How boards are organized](./pathfinder/questions/07-how-boards-are-organized.md), [A feature's boards after the feature ends](./pathfinder/questions/16-a-feature-s-boards-after-the-feature-ends.md), [Suggested asks that lead people to the canvas](./pathfinder/questions/20-suggested-asks-that-lead-people-to-the-canvas.md), [Board starters](./pathfinder/questions/21-board-starters.md) and [Sending a Notebook note to a board](./pathfinder/questions/26-sending-a-notebook-note-to-a-board.md).

How a later slice is built: after Finalize moves this folder to `specs--completed/canvas/`, start `/plan2code-1-plan` with no spec picked and name that folder as the brief ("Plan the next canvas slice: keeping boards. The requirements and decisions are in specs--completed/canvas."). Plan confirms that slice's requirements, reads the code the first slice produced, and writes a new spec such as `specs/canvas-keeping/`. A later slice may adjust a detail to fit the real code; it does not reopen a Pathfinder decision or change the board file's shape.

## Quick Reference

Nothing here belongs to the list (FR-1).
