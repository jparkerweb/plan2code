# Canvas Boards
> Read by every Plan2Code skill, the dashboard included, when the person asks for something on a canvas board. Never invoked as a skill.

A board is a canvas the person and you both add to: Markdown cards, sticky notes, web links, pictures, the project's own docs and HTML pages, links to other boards, tinted regions and arrows. Boards are the person's. A board is private, on this machine under `~/.plan2code/boards/`, or kept with the project under `.plan2code/boards/`, where `kept` is `true`. Both are listed, read and changed the same way, with the script.

## When you may change one

- Change or make a board only when asked. Asked means one of these:
  - the person's own words in this turn, wherever they typed them;
  - a suggested ask or a starter they sent;
  - a standing ask, such as "keep this board up to date while we work". Say back what you will keep up to date and when. It holds for that one board, until the session ends.
- Never offer a board change on a workflow page, and never make one because a step finished.
- Keeping a board and no longer keeping it are the person's, from the Canvas page. Never do either yourself, by moving or copying its files or any other way.
- Never stage or commit a board unless the person asks for a commit in their own words.
- When a message does not say which board it means and more than one fits, ask.
- In an unattended run (a phase of the Implementation Loop, a Review Loop round, or an XSI run) boards are read-only, a standing ask included. The script refuses a change with exit 5 and a `line`: put that line in the run's report and carry on.

## How to change one

`<S>` is this skill's `scripts/` folder. Run the script from any folder of the project. It prints one JSON object; on a non-zero exit read `message` and do what `next` says. Never edit a `.canvas` file with your own file tools, a kept one included, even though it is in the project.

1. Find the board: `node "<S>/board.mjs" list`, or `find --name "<words>"`, or `find --feature "<name>"`. To make one: `new --title "<title>" [--feature "<name>"]`.
2. Read it: `node "<S>/board.mjs" read --board <id>`. Keep `read`, the board's fingerprint.
3. Write one batch to a JSON file outside the project (the console session folder or the system's temporary folder). One batch is one set of changes and one Undo for the person, so put a whole piece of work in one batch.
4. Apply it: `node "<S>/board.mjs" apply --file <path>`. It lands whole or not at all. `--dry-run` checks it and writes nothing.
   - Exit 4: nothing changed. `problems` says what is wrong; `at` is the operation's place in `ops`, counted from 0. Fix it and apply again.
   - Exit 5 with `reason` `stale`: the board changed since you read it. Read it again and rebuild the batch. Never reuse the old one with a new fingerprint.
   - Exit 5 with `reason` `locked`: wait a few seconds and try again. `newer`: this board cannot be changed from here; tell the person. `outside`: a kept board's files are a link or lead out of the project; leave them and tell the person.
5. Tell the person what changed in a sentence, from `summary`.

`say` is written for the person: one plain sentence, at most 200 characters, such as "Added the two export options and joined them."

## The operations

An item is named by its `id`, or by the `as` name an earlier operation in the same batch gave it.

| `op` | Fields | Does |
|---|---|---|
| `add` | `kind` and its fields below; optional `place`, `width`, `height`, `color`, `as` | Adds an item |
| `edit` | `id` and any of the kind's fields (not a picture's `file`) | Changes what an item says or how it looks. On an arrow: `label`, `color` |
| `move` | `id`, and either `x` and `y` or a `place` | Moves an item. A region takes its cards along |
| `resize` | `id`, `width`, `height` | At least 40 each |
| `connect` | `from`, `to`; optional `label`, `as` | Draws an arrow from one item to another |
| `delete` | `id` | Removes an item and the arrows joined to it, or one arrow |
| `board` | `title`, `feature`, `starter` (any of them; `""` clears the feature or the starter) | Changes the board itself |

| `kind` | Fields |
|---|---|
| `text` | `text` (Markdown), `look`: `note` (a sticky note) or `card` |
| `link` | `url` (http or https) |
| `region` | `label`, `layout`: `row`, `column`, `grid` or `free` |
| `image` | `file`: a picture from the project (`png`, `jpg`, `jpeg`, `gif`, `webp`, `avif`, `bmp`, `svg`), or one already on this board, as `read` shows it |
| `doc` | `file`: a Markdown file of the project (`.md`, `.markdown`) |
| `page` | `file`: an HTML file of the project (`.html`, `.htm`) |
| `board` | `board`: the id of the board to link to, from `list`; optional `text`, the title to show (filled in when left out) |

**Project files.** A `file` path runs from the project's top folder, with forward slashes (`docs/design.md`). The card shows the file as it is on disk now and never holds a copy, so never paste a doc's text into a card to show it. A path cannot be changed by `edit`: delete the card and add another. `read` marks a card whose file is not there with `missing: true`. An HTML page is shown as a quiet card, and only the person can start it.

**Board links.** A `board` card opens another board. Boards are never nested: a link is a card, and says nothing about where a board belongs. `edit` changes its `text` and `color`, never which board it points to. `read` marks a link to a board that no longer exists with `gone: true`.

`color` is `"1"` to `"6"` (red, orange, yellow, green, cyan, purple) or `"#rrggbb"`; `""` clears it.

**Placing.** Let the script find the room: `{ "in": "<region>" }`, `{ "beside": "<item>" }`, `{ "below": "<item>" }`, or no `place` for anywhere free. Give exact positions (`{ "x": 0, "y": 0 }`) only for a deliberate layout, such as a timeline. A card belongs to the region its middle is in, and a region with a layout lines its cards up by itself.

## Starters

A starter is an ask to lay out a whole board. Know it by a line of the message that begins:

| `starter` | The line begins |
|---|---|
| `key-docs` | "Look through the docs, plans and designs" |
| `feature-glance` | "Lay out <feature> at a glance" |
| `project-map` | "Lay out how this project fits together" |

1. Read the project first. A board is locked only while a batch is applied, so the person keeps using it meanwhile.
2. If the message's `Board:` line names an empty board, fill it. Otherwise make one with `new`: a `--title` for what it lays out, and `--feature` when it is about one feature.
3. Apply one batch, so the person gets one line and one Undo. It holds `{ "op": "board", "starter": "<id>" }` and the layout: docs as `doc` cards by path (never copied text), regions with a `layout`, arrows where asked, 40 cards at most, the main parts only.

**"Bring this board up to date"** moves nothing. Read the board first (its `starter` says what it was laid out as), add only what is new, and put `"addOnly": true` in the batch beside `say`: anything already there that would move or change is refused (a region may grow). A card added into a region with a layout can shift its others; place it beside the region instead. When nothing is new, change nothing and say so.

## A worked batch

Two cards in a new region, joined by an arrow:

```json
{
  "board": "3f9a1c0b7d24e865",
  "read": "<the fingerprint read printed>",
  "say": "Added the two export options and joined them.",
  "ops": [
    { "op": "add", "kind": "region", "label": "Export", "layout": "row", "as": "export" },
    { "op": "add", "kind": "text", "text": "## CSV\nOpens in a spreadsheet.", "place": { "in": "export" }, "as": "csv" },
    { "op": "add", "kind": "text", "text": "## JSON\nFor scripts.", "place": { "in": "export" }, "as": "json" },
    { "op": "connect", "from": "csv", "to": "json", "label": "then" }
  ]
}
```

`names` in the answer gives the id behind each `as` name. Apply again only with the new `read`.
