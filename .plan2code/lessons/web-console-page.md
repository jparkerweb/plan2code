# Web console page
Paths: src/web-console/public/**

### A .btn.x:hover rule in shell.css loses to .btn:hover:not(:disabled) in pieces.css, which loads later, so write it with :not(:disabled) or use a .btn variant such as primary.
- Kind: correction
- About: src/web-console/public/styles
- Why: A colored Close button turned pale under the pointer and its label vanished; the tests passed until a hover check was added.
- Noted: 2026-12-23, quick-task

### A change to the welcome setup's steps also updates README.md, .readme/web-console.md, Help in index.html, AGENTS.md and the welcome-setup.js row in AGENTS-architecture-console-page.md.
- Kind: convention
- About: src/web-console/public/screens/welcome-setup.js
- Why: The setup's controls are listed in all five, and a change missed two of them until review.
- Noted: 2026-12-31, quick-task

### A choice option drawn as a tile makes its label the tile's whole box: with display: contents the gaps and padding between its parts do not pick it.
- Kind: correction
- About: src/web-console/public/draft-tiles.js
- Why: A click on the gap inside a draft picture tile did nothing until the label became the tile's box.
- Noted: 2026-12-18, quick-task

### A dashboard or left rail control that sends to the agent (launch, pick-up, delete, Learning) is also disabled while lessonsWorking() holds, with LESSONS_WORKING as its title.
- Kind: convention
- About: src/web-console/public/selectors.js, src/web-console/public/screens/dashboard.js, src/web-console/public/screens/core.js
- Why: A send pressed while Review, Tidy up or a lessons save runs lands mid-job and interrupts it; only the banner's own button was locked before.
- Shows in: src/web-console/public/screens/dashboard.js | should match | lessonsWorking()
- Noted: 2026-12-18, quick-task

### A document-level key handler that must ignore typing has to read e.composedPath(): the Markdown editors live in a shadow root, so e.target is their .md-host element, not the contenteditable inside.
- Kind: how-it-works
- About: src/web-console/public/md-field.js, src/web-console/public/screens/core.js
- Noted: 2026-11-17, implement-review

### A keydown handler that dismisses an overlay with Escape calls preventDefault(), or the same press also closes a dialog that opens as the overlay goes.
- Kind: correction
- About: src/web-console/public/boot.js
- Why: Escape on the wake-up also closed the Welcome, so a first-time person would never see it.
- Noted: 2026-12-08, quick-task

### A new dialog wider than 440px needs max-width: none next to its width, sized like the Notebook dialog (min(1200px, 90vw)); the base .modal caps every dialog at 440px, so a width alone has no effect.
- Kind: correction
- About: src/web-console/public/styles/learning.css, src/web-console/public/styles/pieces.css
- Why: The Lessons dialog declared width: min(720px, ...) without max-width: none and rendered about 440px wide.
- Noted: 2026-11-15, quick-task

### A new Help topic needs a HELP_TABS entry, a matching hi-<id> icon and help-panel in index.html in the same order, and the topic count raised in the session test and the docs that state it.
- Kind: convention
- About: src/web-console/public/help.js
- Why: openHelpOn() stays on the default topic for an id Help lacks, so the Review Loop link shipped opening Implementation Loop.
- Noted: 2026-11-28, quick-task

### A new page control that changes the saved theme calls dropPreview() from draft-tiles.js before it changes looks, or a picked theme draft goes back up over the new theme.
- Kind: convention
- About: src/web-console/public/draft-tiles.js
- Why: Reviews found Random, Delete, Back to default and the guided setup each missing the call.
- Noted: 2026-12-18, quick-task

### A new way for a Notebook tab to leave the Notebook also updates the privacy sentence in the dialog and Help (index.html), README.md, QUICK-REFERENCE.md, .readme/web-console.md and AGENTS.md.
- Kind: convention
- About: src/web-console/public/index.html
- Why: Send to board left four guides promising the agent reads a tab only through a skill start.
- Noted: 2026-12-31, implement-review

### A page screen never imports another screen (the shape test forbids it): what two screens share, such as the loop setup field builders, goes in a module beside state.js, like public/loop-parts.js.
- Kind: convention
- About: src/web-console/public/loop-parts.js
- Why: The shape test fails any screen that imports another screen.
- Noted: 2026-11-28, implement-review, checked 2026-12-19

### Anything added to the Activities window's bottom bar takes height from the board when the bar wraps, which can push a game under its smallest size, so fit it without adding a row (see fitLegend).
- Kind: how-it-works
- About: src/web-console/public/screens/activities.js
- Noted: 2026-12-31, quick-task

### Before naming a new console CSS class, grep all of src/web-console/public/styles/: CSS_ORDER joins them into one sheet, so a reused name (git-tools, git-path, stop-mark) restyles both places.
- Kind: correction
- About: src/web-console/public/styles
- Why: A reused git-tools laid a new git board fold-out side by side, and a reused stop-mark made the top bar marker overflow its slot.
- Noted: 2026-12-08, implement-review

### Check a models.json label change in three places on the Agents & models tab: the card tooltips (agents-summary.js), model rows (agents-form.js) and strengths panel (agents-strengths.js).
- Kind: how-it-works
- About: src/web-console/public/screens/agents
- Noted: 2026-11-17, implement-review, checked 2026-12-26

### Element.append(), after() and before() write a null argument as the text "null", so filter a list that may hold null before spreading it into them.
- Kind: correction
- About: src/web-console/public/screens/canvas.js
- Why: A folded Move all to control printed "null" in the Boards panel and every page test still passed.
- Noted: 2026-12-31, implement-review

### h1 to h3 and .md-h get text-wrap: balance from tokens.css, so a long heading such as a lesson title splits into two even halves; set text-wrap: wrap where a heading runs longer than a line.
- Kind: how-it-works
- About: src/web-console/public/styles/tokens.css, src/web-console/public/styles/learning.css
- Noted: 2026-11-19, quick-task, checked 2026-12-26

### In a Markdown field (md-field.js), CodeMirror's scroller and content are only as tall as the text, not the bordered host: code that hit-tests the scroller must not assume it fills the box.
- Kind: how-it-works
- About: src/web-console/public/md-field.js
- Noted: 2026-11-17, quick-task

### In adopt() (screens/core.js), a sent list, text, multi, checklist, choice or sort card the agent re-asks comes back with its answer staged, so staged is not done when picking where to land.
- Kind: how-it-works
- About: src/web-console/public/screens/core.js
- Noted: 2026-12-15, quick-task, checked 2026-12-23

### In public/canvas/store.js, keep() builds a board's cache entry from named fields only, so a page-only mark such as lost must be named there or showBoard() drops it.
- Kind: how-it-works
- About: src/web-console/public/canvas/store.js
- Noted: 2026-12-31, implement-review

### Keep the sticky Clear answer row (.options-clear) last on a one-answer card: a control added after it goes inside that row.
- Kind: convention
- About: src/web-console/public/screens/cards.js
- Why: Its negative bottom margin and panel background covered the top of Skip this one when Skip sat below it.
- Noted: 2026-12-07, quick-task

### On the git board an idle gitMode() does not mean the agent answered: an agent silent past the limit also reads idle, so check agentWorking() before deciding that a sent click failed.
- Kind: correction
- About: src/web-console/public/screens/git-host.js
- Why: A commit held by a slow hook was counted as failed on a redraw, so the Save form kept its old message after the commit landed.
- Noted: 2026-12-23, review

### Open the canvas before putting words or a cursor in Ask's box: the canvas draws a box of its own, and anything set on the page's box is lost.
- Kind: correction
- About: src/web-console/public/screens/ask.js, src/web-console/public/screens/canvas.js
- Why: The console's starter left the cursor at the start of its words, and the page test only checked the text.
- Noted: 2026-12-31, implement-review

### Put work that must follow a loop's start in the desktop app (main.rs), not in the page's loop-start-result handler: the start can end the agent and the page's server with it.
- Kind: how-it-works
- About: plan2code-app/src-tauri/src/main.rs, src/web-console/public/app-bridge.js
- Why: Marking a handoff picked up from the page could reach a server that is already gone, so handoff::mark_used runs in the app.
- Noted: 2026-12-28, quick-task

### Reset this tab puts its Undo mark on the Appearance panel's first fieldset, so a new row placed above Mode must be a div, with its Saved mark aimed at that div.
- Kind: how-it-works
- About: src/web-console/public/screens/prefs-dialog.js, src/web-console/public/index.html
- Noted: 2026-12-15, quick-task

### Stacked checkboxes share one left edge: center the group as a block, never each row on its own.
- Kind: correction
- About: src/web-console/public/styles/pieces.css
- Why: Rows centered one by one left the welcome setup's boxes out of line, and it had to be redone.
- Noted: 2026-12-31, quick-task

### The canvas page asks the server only about the tab on show (or a busy one), so server code cannot count on a tab behind another to ask again for anything it dropped.
- Kind: how-it-works
- About: src/web-console/public/screens/canvas.js, src/web-console/board-moves.mjs
- Why: A review fix let a board's safety copy go because the other window would make it again, and a background tab never did.
- Noted: 2026-12-31, review

### The status line in screens/core.js turns a bolded part into the app's continue button only when it equals the exact continue phrase, so a rewording of that phrase must change that match too.
- Kind: how-it-works
- About: src/web-console/public/screens/core.js
- Noted: 2026-12-08, implement-review

### The tab strip nav#views also holds the persistent Visual Overview slot: renderViews() removes only .view-tab buttons and inserts tabs around the slot, so never call replaceChildren() on #views.
- Kind: how-it-works
- About: src/web-console/public/screens/core.js
- Noted: 2026-12-08, implement-review

### What a finished session means is worded twice: the card in public/screens/ending.js and the bottom bar in public/screens/core.js, so a new finish field needs both checked.
- Kind: how-it-works
- About: src/web-console/public/screens/core.js, src/web-console/public/screens/ending.js
- Noted: 2026-12-28, implement-review

### While a canvas save is on its way the page does not show the agent's lock; a refused save redraws the board first and only then tells the code that sent it.
- Kind: how-it-works
- About: src/web-console/public/canvas/ops.js, src/web-console/public/canvas/cards.js
- Noted: 2026-12-31, implement
