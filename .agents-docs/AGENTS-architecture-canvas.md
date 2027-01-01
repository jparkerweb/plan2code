# Architecture: Canvas
> Part of [AGENTS.md](../AGENTS.md) and the [Architecture index](./AGENTS-architecture.md): project guidance for AI coding agents.

The canvas: boards one person and their agent both add to and rearrange. Every reader and writer of a board goes through one pure core, so a board file comes out the same whoever wrote it.

## Module map

The screen (`public/screens/canvas.js`) and its sheet (`public/styles/canvas.css`, classes prefixed `cv-`) have their rows in [the page doc](./AGENTS-architecture-console-page.md), and `board.mjs` also has one in [Skill scripts](./AGENTS-architecture-skill-scripts.md). `server.mjs` starts the watcher and `routes.mjs` spreads in the routes; `static.mjs` lists each page module.

| File | Role |
|---|---|
| `public/canvas/board-core.js` | a board read, changed and written one way, with no imports, no file access and no page objects, so the server, the page and the agent's script load the same file. `parseBoard` (any formatting; unknown keys and items kept; a higher `FORMAT_VERSION` reads as `readOnly`; `file` nodes failing `pathProblem` listed in `refused`), `writeBoard` (JSON Canvas, one item per line in a fixed key order), `applyOps` (the operations `add`, `edit`, `move`, `resize`, `connect`, `delete` and `board`, on a copy, whole or not at all), `findRoom` (a free spot, the same every time), `membersOf`, `gridOrder` (cards in reading order) and `layoutRegion` (belonging by a card's middle, never stored; row, column and grid; `layoutRegion` changes the board it is given), `compare`, `titleOf` and `isArrow` (what differs, and the counted sentence), `fileStem` and `fileNameFor` |
| `public/canvas/store.js` | the page's copy of boards and every request about them: `loadBoards(q)`, `loadBoard`, `checkBoard` (the short "still the same?" read), `showBoard`, `holdBoard` and `freeBoard` (an edit on screen before it is saved: no read replaces it until its save is in), `newBoard`, `deleteBoard`, `takeBoardBack`, `saveUi` (one after another), `freshenList` (the list read again for Ask, which shows the agent's sets with the canvas closed too), and `onBoards` / `onBoard` to hear of a change. A kept board whose file goes away with its tab open is held, marked `lost`, until the file is back or the tab closes (the screen draws it read-only and offers Save a private copy). A late answer never replaces a newer one |
| `public/canvas/ops.js` | the one path every change takes: `send(id, ops, { quiet, retried })` (through the shared `applyOps`, on screen at once, then `POST board/ops`, one request at a time per board, each from the fingerprint the last answered, and a change of over 500 operations in several; a refusal drops what waits, puts the server's board back and shows a line through `onLine`), `changeBoard` (title and feature, in the same queue, shown once saved), `turnSet` (Undo and Put it back, for the notice and for the line in Ask: in that queue on an open board, from a fresh fingerprint on another), and the pure `toggleTick` (the Markdown parser says which mark is the nth box), `withIds`, `moveOps`, `movingWith`, `roomAt` |
| `public/canvas/layer.js` | `makeLayer(viewport, nodes)`: the one element that is panned and zoomed (`view`, `setView`, `zoomAt`, `zoomBy`, `fit`, `reveal`, `seen`, `toBoard`, `toScreen`, `onView`); measured only when its size changes. Pure `zoomedView`, `fittedView`, `boxOf` |
| `public/canvas/input.js` | `wireInput()`: a drag on nothing pans, Shift and drag selects, a drag on an item moves it (sent once, at the end), with the Region or the Arrow tool armed (`arm(tool)`) a drag draws one, the wheel pans or scrolls the card under it, Ctrl or Cmd plus wheel and WebKit's gesture events zoom, the board's keys. On a board that cannot be changed a drag on an item pans too (Shift and drag from empty board still selects), and a double-click selects a card's words. The wheel listener is not passive and always calls `preventDefault()`, or the app's window would zoom |
| `public/canvas/selection.js` | the selected ids, one set per open board: `selectOn`, `select`, `toggle`, `clear`, `keepOnly`, `onChange`, and the pure `boxSelect`, `itemAt` (what is at a point: a region only by its rim or label) and `overlaps` |
| `public/canvas/cards.js` | `drawBoard(board, { refused, why })` (`why` says why the board cannot be changed now: its controls stay, with `aria-disabled` and that tip): one element per item, updated in place, in three groups from back to front (regions, arrows, cards), its content drawn when it first comes within a screen of the view and hidden beyond that once the view settles; text cards, notes, web links, tick boxes, pictures, regions, a placeholder for every other kind (saved back untouched); the selection's controls; the one-line box for an address or a label; `openEditor`, `closeEditor`, `editing` (the Notebook's editor in a card, saved a second after the last key). A card changed elsewhere while it is typed in is never written over: the editor takes the new text when nothing is unsaved, or closes and shows the typed words in a box to copy (`.cv-kept`); the same box keeps the words of a card deleted elsewhere, and of a save refused as the editor closes or after. `holdTyping` closes the editor when the agent's lock comes and keeps the words and the caret, and `resumeTyping` puts them back once it lifts, or shows them to copy when the agent changed that card; `outline(ids)` is Show me's. Typed words that did not get saved: `holdTyping` (the lock came), a save refused as `locked` or `stale` after its card closed, and `lastWords` (the page goes away: a `keepalive` request to `POST /board/typed`) hold them in `unsaved.js`; `resumeTyping` puts them in once the board on show is free, `tryHeld` every 2 seconds for a board that is not on show. What can never be saved is shown to copy, beside the page while the canvas is closed (`moveKept`) |
| `public/canvas/unsaved.js` | the words themselves, in memory and in `localStorage` (`p2c-canvas-typed`), so they outlive a page that loads again. A card can have two entries: `hold` drops an older one when it has no words to lose, or when the new one has words of its own that stand for both, a later save that goes through drops the ones it stands for (`letGoOlder`), and only the newest goes on the board (`isOvertaken`), the older shown to copy. An entry another window took out of the storage is no longer held (`isHeld`, `letGo`). Also `heldWords`, `loadHeld`, `isNews` |
| `public/canvas/arrow-geometry.js` | an arrow's math on plain boxes, with no page objects: `edgePoint`, `arrowLine` (edge to edge, null when there is no room for a line; `fromSide` and `toSide` of another tool honored), `arrowHead`, `labelPoint`, `lineBox` |
| `public/canvas/arrows.js` | the only file that turns those numbers into SVG: `drawArrows(edges)` (one small drawing and one label per edge), `followArrows(ids)` (only the arrows joined to what moved, also during a drag), `sweepArrows`, `previewArrow` (the one being drawn), `arrowOf` (an arrow as one of `cards.js`'s items) |
| `public/canvas/regions.js` | `regionBody` (a rim and a label that take a press; the inside lets it through, so a drag there pans), `landingRegion` (where a dragged card would belong, by the core's `membersOf`), `slotOps` (a member dropped in its own region takes the slot nearest its middle), the layouts' names |
| `public/canvas/pictures.js` | `addPictures(boardId, files, at)`: shrunk by `reencode` in `uploads.js`, saved through `POST board/picture`, added side by side in one `send`; `wirePictures()` (paste, drop, the file picker); an image card's body and its full-screen view |
| `public/canvas/record.js` | pure rules and words for the agent's lock and its sets: `lockView` (the strip, and Take the board back after 20 seconds), `unseenSets`, `landedSets` (a set still being saved is not one the agent stopped partway), `touchedSince`, `noticeText`, `timeLabel`, `askText` (a set's line in Ask), `setLines`, `goneLines`, `keptLines`, `whyNot`. `screens/canvas.js` draws the strip, the tab's spinner and dot, and the notices from them |
| `public/canvas/keep.js` | keeping a board with the repository. Pure: `keepWords`, `unkeepWords`, `deleteWords` (what each step says first), `weight` and `whereMark`. Requests: `keepFacts`, `keepBoard` and `unkeepBoard` (each waits for `ops.js`'s `settled(id)`, since a move needs the newest fingerprint) and `saveCopy` |
| `public/canvas/file-cards.js` | the project's files on a board: `watchFiles(boardId)` asks `GET /board/files` at once and then every 3 seconds while the canvas is open and the window visible (none for a board with no project files), `factsOf`, `onlyHere`, `onFiles` (told only the paths that changed), `onCheck` (told after every check), `canRun`; `fileBody` (a doc card with its head, **Open** and its text through `md()`, a project picture from `board/image`, and "Not found here" for a missing one); `beside` (where a link or picture inside a doc points); the reader (`openReader`, also redrawn when the file changes) and the search that adds a file (`pickFile`). It reads and never writes. Also the board link card (`boardBody`, filled from `linkView()` each time the list changes: title and feature as they are now, "This board is gone.", "This board cannot be read.", only on this machine on a kept board; `openBoardLink` goes through `showBoardTab()`) and `pickBoard`, the same search box as `pickFile` over the boards in the list. |
| `public/canvas/page-cards.js` | an HTML page's card: the quiet card (**Run**, **Open in browser**), the page running in an `iframe` with `sandbox="allow-scripts"`, and its head (**Done**, **Stop**, **Run again** when the file changed, what was blocked, a page that does not load). Running pages are kept here only, by card id, and never saved. `isRunning(item)` tells `cards.js` which element it may not move or empty, since an `iframe` loads again when it is moved. The page has the mouse and the keys while exactly its card is selected, no press is under way and the keyboard has not gone outside the board area, to Ask for one (`pressed`, `pressedBeside`, from `input.js`; after a visit to Ask a press on its card or Enter on it gives them back, `enterPage`); otherwise a cover lies over it. `keepKeys` takes the keyboard back from a page whose script grabs it, and stops one that keeps at it |
| `public/canvas/context.js` | where the Canvas screen and Ask meet, since no screen imports another: `boardContext()` (the board on show with its path and up to 20 selected items, which a message typed beside it carries), `showBoardTab(id)`, `boardAsks()` and `openCanvasAsk()`, handed over by `screens/canvas.js`, and `fillAsk(text)`, handed over by `screens/ask.js` |
| `public/canvas/asks.js` | the ready-made asks and starters, pure: `consoleAsks({ workflow, specDir })` (the step's own ask and one starter, for the console's Ask), `boardAsks({ workflow, specDir, board, selectedCount })` (three at most about the open board; none when it cannot be changed), `starterText`, `starterLabel`, `startersOffered`. A press fills the Ask box after any typed words and never sends |
| `public/canvas/events.js` | `onBoardEvent()`, handed each `board` event by `core.js`: reads a changed open board again, lets go of one that is gone, marks the list out of date |
| `public/canvas/board-list.js` | pure rules for the list and the tabs: `boardMarks` and `filterBoards` (kept or private), `groupBoards`, `recentBoards`, `featureNames`, `defaultFeature` (where a new board lands), `tabsToShow`, `titleProblem`, `editedWords`. `groupBoards` also returns `finished` groups and marks `noFolder` ones; `groupTargets`, `movedWords`, `linkView` and `linkChoices` are the rules for Move all to and board links. Whether Finished is open lasts one opening of the canvas. |
| `board-places.mjs` | the two folders a project's boards live in, and nothing about what is in a board: `privatePlace` (`~/.plan2code/boards/<project key>/`), `keptPlace` (`<project>/.plan2code/boards/`, moved by no setting), `placesOf` (the kept one first, left out when it is not there or `keptFolderProblem` says `outside`), and `keptTarget(project, ...parts, { make })`, the only source of a path to write or remove in a project: a board file, a pictures folder or a picture, with no link anywhere on the way, asked for right before each write. Also the home of `BoardRefusal`, which `board-store.mjs` exports again |
| `board-store.mjs` | all the file work for boards, called by the server and the agent's script. Each function finds the board through `placesOf` and works in the folder it was found in, so a kept board and a private one go through the same code. `listBoards` (each with `kept`; `readOnly` gives a hand-made private board no id), `readBoard` (also `kept`), `createBoard` (always private; `dryRun` only describes it), `deleteBoard`; `saveOps`, the one way a board changes (lock, stale-save check by `fingerprint`, `applyOps`, record, atomic write, file renamed after the title), and `previewOps`, the same answer with no lock and nothing written; `withBoardLock`, `lockState`, `takeBack` (a lock file per board in `.local/`, so it outlasts a server; refuses at once; let go when its process is gone or silent for `LOCK_QUIET_MS`); `readSets`, `undoSet`, `putBack`, `canPutBack` (the agent's last `SETS_KEPT` sets, taken back one at a time, leaving what changed since); `addPicture`, `picturePath`, `sweepPictures`; `readUi`, `saveUi` (`.local/ui.json`: which boards the page has open and where it was looking, gone boards dropped); `pieces`, the inner helpers `board-moves.mjs` shares and nothing else uses. Throws `BoardRefusal` (`reason`) or `BoardProblems` (`problems`). Never imports `notepads.mjs` |
| `board-moves.mjs` | everything that takes a board from one folder to the other, never by a rename, since they can be on different drives: `keepBoard` and `unkeepBoard` (note, copy the pictures, copy the board, read the copies back and flush them, look at the copy once more, remove the original, its pictures, the note; the lock is asked for before each step; refused while the other folder has a file that is, or may be, this board; anything that fails before the original goes is taken back and thrown as `MoveProblem`, whose `message` is the reason as one plain sentence), `settleMoves` (called before the boards are read, by the routes, the watcher and `board.mjs`: finishes or drops a cut-short move and parts a board that is in both folders; takes no lock when there is nothing to do and never throws), `copyAsPrivate`, `saveCopy` (an open tab's board as a new private one), `holdPictures`, `releasePictures` and `releaseClosed` (the safety copy of an open kept board's pictures), `keepFacts` (what the page says before Keep and Delete), `removeBoard` (Delete) |
| `project-files.mjs` | the project's own files, read only, and what git says of them (3 seconds at most): `ignoredPaths` (one `git check-ignore`, asked in halves only when git refuses a path), `boardGitFacts` (`noGit`, `ignored`, and the names in the boards folder that are `changed` or `tracked`), `everCommitted`; `locateFile` and `projectFile`, the one way a route reaches a project file (real paths compared, no `.git`, regular files only); `fileFacts` (kind, a page's `<title>`, stamp, missing, ignored, cached for 30 s) and `findFiles` (the search: `git ls-files` plus `specs/` and `specs--completed/`, or a walk without git, kept 10 s, never boards) |
| `page-frame.mjs` | the HTML pages that run on a board: `startPage`, `stopPage`, `stopBoard`, `pageFor`, `blockedOf` (a key per running page, in memory only), `consolePages(count)` (told by the event stream; ends every page 30 seconds after the last console page went), `canRunPages(userAgent)`, `guardedHtml(bytes)` (the script that removes WebRTC, before anything of the page's own) and `pageRoute()`, the `/page/` handler. It reads the project and never writes |
| `board-routes.mjs` | the canvas URLs, as `boardRoutes()`, spread into `ROUTES` in `routes.mjs`: `GET /boards` (`?q=` finds words in titles and text cards; the newest 20 sets, and `specs`, each spec folder's name and state from `specStates()` in `scan.mjs`), `GET /board` (`?have=` and `lock=` answer `{ same: true }` when nothing changed), `GET /board/keep`, `POST /board/new`, `/board/delete`, `/board/keep`, `/board/unkeep`, `/board/save-copy`, `/board/ops` (at most 500 operations; the `fingerprint` is required), `/board/picture`, `/board/undo`, `/board/put-back`, `/board/take-back` (`tooSoon` before 20 seconds), `/board/ui`, `GET /board/pictures/<id>/<name>`, and for an HTML page's card `POST /board/run`, `/board/stop`, `/board/open-page` and `GET /board/blocked`, which take a board and a card and never a path. A refusal answers 409 `{ ok: false, refused }` (404 for `missing`), problems 400 `{ ok: false, problems }`. `cleanBoardContext(value)` checks the board a Quick question names, for `chat` in `routes.mjs`. Ids are checked here; only the doc and image routes take a project path, which they only read through `locateFile`; nothing about a board is kept in memory. `GET /boards` also answers `finished` (features boards name that are in `specs--completed/` and not `specs/`) and `noFolder` (in neither), from `completedNames()` in `scan.mjs`; no board is written because a feature ended. A broken board entry carries `lostId` when its file still says one, so a link to it reads as unreadable and not gone. |
| `board-send.mjs` | Send to board: `sendNote(project, target, { name, text, pictures })` puts one text card named after a note and an image card per picture (rows of three, at most 480 wide, sized by `jpegSize`) on a board, or on a new one, in one `saveOps` by `"page"`; refuses whole (`full`, `tooBig`, `locked`, `newer`, `missing`) before writing, and on a failed save removes the pictures it added and the board it made. It is handed the words and bytes by `POST /board/send-tab` in `routes.mjs`, and never imports `notepads.mjs` |
| `public/notepad-send.js` (hands over to the canvas through `canvas/context.js`, `openCanvasBoard`) | the Notebook's Send to board button, its picker, the wait while the agent holds the board, and the words for a refusal; `screens/notepad.js` hands it the tab on screen |
| `board-watch.mjs` | `watchBoards(project, onChange)`, started by `server.mjs`: watches the private boards folder, its `.local`, and the project's `.plan2code/boards/` while it is there (looked for every 2 seconds, never made), and after 300 ms of quiet reads the folder again and tells each board that differs from what was last told, or is now in the other folder, as `{ id, fingerprint, lock, gone }`, sent to every open page as the `board` event. Best effort: the page also checks by itself |
| `src/skill-scripts/board.mjs` | the agent's only way to read and change a board, in every skill: `list`, `find`, `read`, `new` and `apply` (one batch: `board`, `read`, `say`, `ops`), loading the store and the core through `consoleModule()`, with or without a console open, for the checkout's top level whatever subfolder it runs in. Exit 3 no such board, 4 the batch has `problems`, 5 refused with a `reason` (`stale`, `locked`, `newer`, `unattended`) |
| `src/shared-references/board.md` | the wording every skill points at with one line: a board changes only when asked, a standing ask lasts for the session, the operations, a worked batch |

**Ask beside the board.** One conversation, drawn in one place at a time: `core.js` hands `renderAsk()` the panel's body (`canvasAskSlot()`) while the canvas is open, and draws no Ask in `#main` then. A message sent from the panel carries `board`; the agent reads it as `Board:` and `Selected:` lines (`chatReplyLines()` in `inbox.mjs`). The agent's sets since the conversation began stand between the messages by time (`withChanges()` in `public/chat.js`), drawn from the board list and stored nowhere else.

**Unattended runs never change a board.** The Implementation Loop and the Review Loop (`start_phase_with` in `loop_driver.rs`, on a strength or not) and XSI (`job_env` in `agent_runner.rs`) set `PLAN2CODE_UNATTENDED=1` on the agent they start, the same for every agent; `board.mjs` then refuses `new` and `apply` with a `line` for the run's report, and `list` gives a dropped-in board no id. The script also finishes no cut-short move then. A console server does, whatever its environment says: one a loop's agent opened keeps that variable for good.

**Tests:** the two canvas rows of the [test map](./AGENTS-test-map.md) name the suites for the core, store and script and for the console.

## The board file

One board is one `<name>.canvas` file, JSON Canvas 1.0, written only by `writeBoard`: a `plan2code` object, then `nodes`, then `edges`, then any other top-level key another tool added, one item per line with the known keys first in a fixed order. Positions and sizes are whole numbers. Node order runs from back to front, regions first.

| Where | Keys |
|---|---|
| `plan2code` | `version` (`FORMAT_VERSION`, 1; a higher or non-numeric one is read-only), `id` (16 hex, the board's identity whatever the file is called), `title` (1 to 80 characters), `feature` (one folder name; absent for a Project board), `starter` (the starter that laid the board out, set by the agent's `board` operation and never by the page; an id this version does not know is kept) |
| a node | `id`, `type`, `x`, `y`, `width`, `height`, `color` (`"1"` to `"6"` or `#rrggbb`), then by type: `text` (`text`), `link` (`url`, http or https), `file` (`file`, a pasted picture as `<board id>.pictures/<16 hex>.jpg`, or a project doc, page or picture by its path from the top folder), `group` (a region: `label`) |
| extra node keys | `p2cLook: "note"` (a sticky note; absent is a card), `p2cLayout` (`row`, `column` or `grid`; absent is free), `p2cBoard` (on a `text` node: a link to the board of that id, whose title the text holds; anything but 16 hex characters is a plain text card; other tools show the title) |
| an edge | `id`, `fromNode`, `toNode`, `toEnd: "arrow"`, `color`, `label` (`fromSide`, `toSide` and `fromEnd` of another tool are kept) |

The file is named from the title (`fileNameFor`: lowercased, hyphens, at most 60 characters, a number on a clash, `-board` after a name Windows keeps for devices) and renamed when the title changes. A hand-made board with no id is given one and a title at the first listing (never by a read-only listing). A kept one is not touched by looking: it is listed under an id worked out from its file name (`idFromName`), and stores that id and its title with its first change. An id in both folders is listed once, as the kept board. A second file with the same id, or one that does not parse, is listed as `broken` and never written. An item another tool made with no position or size is kept and takes no part in layout.

## Operations

The page and the agent send the same list to `applyOps`; the whole list lands or none of it, and a refusal names the operation's place from 0. An item is named by its id, or by the `as` an earlier operation gave it.

| `op` | Takes | Notes |
|---|---|---|
| `add` | `kind` (`text`, `link`, `image`, `doc`, `page`, `board`, `region`), its fields, optional `id`, `as`, `place`, `width`, `height` | a link needs `url`; a board link needs `board` (never changed by `edit`); an image, a doc and a page need a `file` whose ending fits (`fileKind`); `look` and `layout` set the extra keys |
| `edit` | `id`, the kind's fields (never `file`); `label`, `color` on an arrow | a kind the core does not draw takes `color` only; `""` clears |
| `move` | `id`, and `x` with `y`, or `place` | a region takes its members along |
| `resize` | `id`, `width`, `height` | at least 40 each |
| `connect` | `from`, `to`, optional `label`, `id`, `as` | two different items, one arrow per direction |
| `delete` | `id` | a node takes its arrows with it |
| `board` | `title`, `feature` | either or both |

`place` is `{ x, y }`, `{ in }`, `{ beside }`, `{ below }` or `{ free: true }` (the default). Regions with a layout are lined up again after any operation that changes them, and only ever grow.

**`addOnly`** is a key of `board.mjs`'s batch beside `say` (bringing a starter's board up to date), passed to `saveOps` and `previewOps`, never sent by the page. The list is refused when `compare` finds an item changed, moved or removed (a region may grow) or the board's own title, feature or starter would change.

## Moving a board, and a move cut short

`moveBoard` in `board-moves.mjs` holds the board's lock and goes: note, pictures, board, check (read back, flush), original, its pictures, the note. `settleOne` settles what a stop left. "Copy" is the file in the folder the note says the board was moving to, "original" the one it was leaving.

| What is found | What happens |
|---|---|
| a note, a copy, no original | the remaining pictures are carried, the source's pictures and the note removed |
| a note, copy and original both still as noted (`fingerprint`) | the same, and the original removed after the copy is flushed and read again |
| a note, no copy, no file there that could be this board | the pictures the move brought and the note removed: the board stays where it was |
| a note, no copy, a file there that cannot be read or may be it | only the note removed |
| a note, copy and original, either one changed since | the note removed, then the next two rows |
| in both folders, same text | the repository's file is the board, the private one removed |
| in both folders, different text | the private one is saved as "<title>, private copy" under a new id, then removed |

## Routes and the event

The page URLs are in the `board-routes.mjs` row. Bodies and answers:

| Route | Body | Answers |
|---|---|---|
| `GET /boards[?q=]` | | `{ project, boards, ui, sets }` (each board with `kept`, a kept one also with `onlyHere`, git takes no file from the folder, and `uncommitted`), plus `specs`, or `matches` (at most 50) with `q` |
| `GET /board?id=[&have=&lock=]` | | `{ board, fingerprint, file, kept, lock, sets }` or `{ same: true }` |
| `GET /board/pictures/<id>/<name>` | | the JPEG, or 404 |
| `POST /board/new` | `{ title, feature? }` | the board, as above |
| `POST /board/delete` | `{ id }` | |
| `POST /board/move-group` | `{ from, to }`, feature names; `""` in `to` is Project | `{ moved, left: [{ id, title, refused }] }`: one `board` operation by the page per board, kept ones too; `refused` is `locked`, `newer` or a write failure, and that board stays |
| `GET /board/keep?id=` | | what Keep would do, `{ pictures, bytes, ignored, noGit }`; for a kept board `{ everCommitted }` |
| `POST /board/keep`, `/board/unkeep` | `{ id, fingerprint }` | the board, as above; a move that failed answers 500 with its reason in `error` |
| `POST /board/save-copy` | `{ id, board: { title, feature, starter, nodes, edges } }` | the new private board, and `picturesMissing` |
| `POST /board/ops` | `{ id, fingerprint, ops }` | `{ fingerprint, names }` |
| `POST /board/typed` | `{ id, card, field, text, known }`: no fingerprint, since a page going away may not know the newest; `known` is every text the card may hold by the page's account, and any other is refused as `changed` | `{ fingerprint }` |
| `POST /board/send-tab` (in `routes.mjs`) | `{ tab, board }` or `{ tab, title, feature? }` | `{ board, title }`, and the tab is marked; `refused` as above (`missing` is a 404), `error` `no-such-tab` (404) or `empty` (400) for a tab with neither words nor pictures |
| `POST /board/picture?id=` | raw `image/jpeg` | `{ file }` |
| `POST /board/undo`, `/board/put-back` | `{ id, set, fingerprint }` | `{ fingerprint, kept }` |
| `POST /board/take-back` | `{ id }` | `{ lock: null }` |
| `GET /board/files?id=` | | `{ files: [{ path, kind, title, stamp, missing, ignored }] }` for the board's file cards that are not its own pasted pictures; a kept board also `ignoredPictures`; `canRun`, whether this browser may run an HTML page |
| `GET /board/find-file?q=` | | `{ files: [{ path, kind }] }`, at most 50 |
| `GET /board/doc?path=` | | `{ text, cut, stamp }`, 512 KB at most, cut at a line end |
| `GET /board/image?path=&stamp=` | | the picture, 10 MB at most (`tooBig`), with `content-security-policy: sandbox; default-src 'none'` |
| `POST /board/run` | `{ id, card }` | `{ src, stamp }`, the page's address, a new one each time, and its file's stamp |
| `POST /board/stop` | `{ id, card }`, or `{ id }` for every page of the board | |
| `GET /board/blocked?id=&card=` | | `{ blocked }`, the web addresses the running page asked for, 20 at most |
| `POST /board/open-page` | `{ id, card }` | opens the file in the person's browser; `{ ok: false, reason, path }` with a 200 when nothing opened |
| `POST /board/ui` | any of `last`, `open`, `recent`, `seen`, `views`, `askOpen` | `{ ui }` |

Every answer carries `ok`. Every `POST` checks the origin. The refusal words are `stale`, `locked`, `newer`, `full`, `tooBig`, `notJpeg`, `tooSoon`, `kept`, `notKept`, `outside`, `engine` (409) and `missing` (404).

The event is `board`, sent on the page's event stream: `{ id, fingerprint, lock, gone }`. The page also checks by itself while the canvas is open, so a lost watch only delays a change.

## State on this machine

A kept board's file and pictures are in the project's `.plan2code/boards/`. Everything else, for both kinds of board, is under `~/.plan2code/boards/<project key>/` (`projectKey()` in `files.mjs` of the worktree the session runs in; `PLAN2CODE_BOARDS_DIR` moves the root, for tests): the `.canvas` files, `<board id>.pictures/`, and `.local/` with `<id>.lock.json` (`{ by, pid, token, since, seen }`), `<id>.sets.json` (each set `{ id, at, say, by, state, summary, board?, cards }`, `state` `unfinished`, `done` or `undone`; a damaged one is set aside as `<id>.sets.json.broken`), `<id>.loose.json` (since when nothing names each kept picture), `<id>.move.json` (only while a move is under way: `{ to, fingerprint, at, pictures, folder }`, the last two saying what the move brought), `<id>.held/` (an open kept board's pictures; Stop keeping and Delete let it go at once, and a `POST /board/ui` whose `open` list leaves the board out only 30 days after the board was last seen, since another window may still have it in a tab), `ui.json` and short-lived name, set and lock-break locks. `boards` is on Cleanup's keep list (`KEPT_PLAN2CODE_ENTRIES`).

| Timing or limit | Value | Where |
|---|---|---|
| a lock with no sign of life, or whose process is gone, is stale | 120 s | `LOCK_QUIET_MS` |
| Take the board back is offered and accepted | 20 s after the lock | `TAKE_BACK_AFTER_MS`, repeated in `canvas/record.js` |
| the watcher's quiet period | 300 ms | `QUIET_MS` in `board-watch.mjs` |
| the project's boards folder is looked for | every 2 s | `KEPT_LOOK_MS` in `board-watch.mjs` |
| a move that could not be finished is tried again | after 10 s | `RETRY_MS` in `board-moves.mjs` |
| half-written text a crash left among the kept boards is removed, unless it is the only copy of a board | after an hour | `TEMP_AGE_MS` in `board-moves.mjs` |
| the safety copy of a kept board's pictures is let go | 30 days after the board was last seen, marked once a day | `HELD_KEPT_MS`, `HELD_MARK_MS` in `board-moves.mjs` |
| the page's own check | 2 s | `CHECK_MS` in `screens/canvas.js` |
| a typed card is saved | 1 s after the last key, 5 s at most while the typing goes on, and as the page goes away | `SAVE_PAUSE_MS`, `SAVE_LONGEST_MS` in `canvas/cards.js` |
| the view is remembered | 500 ms after it settles | `VIEW_PAUSE_MS` in `screens/canvas.js` |
| sets remembered per board | 20 | `SETS_KEPT` |
| pictures per board, and each picture's size | 200, 4 MB | `PICTURES_MAX`, `PICTURE_MAX_BYTES` |
| a picture nothing names is swept at a later save | once 10 minutes old; for a kept board, 30 days after a save first found it unnamed, since git may bring back a version that names it (until then it does not count toward the 200) | `PICTURE_GRACE_MS`, `KEPT_PICTURE_GRACE_MS` |
| HTML pages running at once | 20 | `PAGES_MAX` in `page-frame.mjs` |
| running pages end after the last console page went | 30 s | `LEFT_MS` in `page-frame.mjs` |
| what a page could not load is asked for | 2 s after Run, then every 3 s | `BLOCKED_AFTER_MS` in `canvas/page-cards.js` |
| a page that takes the keyboard back is stopped | 5 times in 2 s | `GRABS_MAX`, `GRABS_MS` in `canvas/page-cards.js` |
| operations in one batch or request | 500 | `board-routes.mjs`, `board.mjs` |

## An HTML page that runs

`/page/<key>/<path in the project>` is the one address outside the sign-in: a sandboxed page's requests carry the cookie only some of the time, so the key alone decides, and a cookie without a key gets a 404. It is matched on the raw request line. Files are served by ending (no `.json`, `.csv` or `.xml`), never from `.git` or a folder or file starting with a dot, unless the page itself lives in that one. Sound and video answer a byte range, so a page can jump to a place in one.

What keeps a page in, and what each part is for:

| Part | Closes |
|---|---|
| the frame's `sandbox="allow-scripts"`, and `sandbox` again in the page's own policy | the console's page, its cookies and storage, pop-ups, forms, moving the top page |
| the page's `content-security-policy`, naming its own keyed address | every request elsewhere, and the console's own routes |
| `connection-allowlist: (response-origin)` | WebRTC and early connections, also in the frames a page makes itself: one with `srcdoc` or a `javascript:` address is not stopped by `frame-src 'none'` and has a WebRTC of its own |
| the script `guardedHtml` puts first | WebRTC in the page's own window |
| `frame-src` in the console page's policy | sending the card's frame elsewhere |

The policy never names `'self'` or the console's whole address: both cover every console route, and in the app's cross-site frame the sign-in cookie went along with a page's style, picture and script requests.

`canRunPages()` is the one switch for which browsers run a page (the route's `engine` refusal and `canRun` in `/board/files`): Safari's engine is let in there or nowhere. `connection-allowlist` came with Chromium 152, so it lets only that and later run pages. Firefox does not have the header, and a page there did send WebRTC packets out from a `srcdoc` frame. In Safari's engine none of this was checked.

The browser runs all pages in one process beside the console's. An endless loop never freezes the console, but the other running pages wait for it, and so does one started in the first seconds after its Stop; the card then says the page has not loaded.

## Leaving boards out of commits

A board path is anything below a `.plan2code/boards/` folder at any depth (whole path parts, exact case). The rule is `is_board_path` with the `EXCLUDE` and `ONLY` pathspecs in `plan2code-app/src-tauri/src/board_files.rs`, and `isBoardPath` in `git-repo.mjs` for the setup screens' counts. `scripts/fixtures/board-path-cases.json` holds the cases both must answer. Who uses it:

- **Both loops:** `git_changed` drops boards, boards already staged leave the index before a commit, snapshots and comparisons exclude them, and Discard leaves them ([desktop app](./AGENTS-architecture-desktop-app.md)). A hook that stages files runs after that, so `keep_boards_out` in `loop_tools.rs` checks each new commit and puts a copy without the board change in its place, or takes the commit back and reports a failure. A rename is listed as a deletion and a new file, so a file moved into a boards folder still counts as a change. With commits on, neither loop starts, resumes or continues while a merge, rebase, cherry-pick or revert is open (`refuse_open_merge`).
- **XSI:** `put_back_boards` in `xsi/src/guard.rs` puts a changed board back before a commit, and `commit_changes` excludes them ([XSI](./AGENTS-architecture-xsi.md)). `commit_changes` runs the same `keep_boards_out` check after its commit.

## Rules that must not be broken

- In a project the server writes only kept boards and their pictures, in `.plan2code/boards/`, and every such path comes from `keptTarget()`. The lock, the change record and `ui.json` stay under `~/.plan2code/`. `test-board-places.mjs` records every write with `scripts/board-write-recorder.mjs` and fails on any other, and `test-board-moves.mjs` runs every move through it; new code that writes there joins it. The server never stages, commits or runs a git command that writes.
- While a board is in both folders, the repository's file is the board, and nothing is dropped: a private one that differs becomes "<title>, private copy".
- No board module imports `notepads.mjs`: the Notebook is private, and the agent loads the board store.
- The agent never edits a `.canvas` file itself; `board.mjs` is its only way, so the lock, the stale check and the record cannot be skipped.
- Nothing starts an HTML page but a click on its Run: no key, no agent, no saved state. Any change to what is sent with a page runs `test-web-console-page-canvas-pages.mjs`, whose listeners must hear nothing.
- The reference tool's name never ships: not in code, comments, file names, docs, tests or the changelog.
