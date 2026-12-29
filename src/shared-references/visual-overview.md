# Visual overview: drawing a picture
> Read by Pathfinder, Plan, Revise plan, X-ray, Diagnose, Implement, Implement + Review and Finalize when a send carries an `__overview` action, and by the helper that draws for them. Never invoked as a skill.

## The job

A teammate who has never seen this spec opens the page and, in about five minutes, knows what it is for, how it works and where it stands. Diagrams carry most of that; short paragraphs say what a diagram cannot. Every fact on the page cites something the sources hold (`src`), so a reader can check it, and nothing is added that the sources do not say. Write plain words for a newcomer: no insider names left unexplained, no filler, nothing the person did not ask to show.

## When

A send whose `session` holds `{"i":"__overview","picture":"<p>","note":"..."}`: the person pressed Draw on the Visual overview button. `picture` is `map`, `plan`, `xray-explain`, `xray-spots`, `diagnose` or `build`; `note` is what they want shown (may be empty; it steers emphasis, never adds facts). It is no hop and answers no question: draw, then go back to what you were doing.

## First

Post at once, before reading anything:

`{"overview":{"state":"drawing","picture":"<p>"},"agent":{"activity":"Drawing the <picture> picture"}}`

## Who draws

- **Subagents on** for this skill: one background helper draws it, at the strength and effort `helper-strength.md`'s drawing rows give. Report it on the Subagents tab (`helpers`, `console-subagents.md`) and keep the conversation going while it works; its result comes back to you, and you post the answer.
- **Subagents off**, or no helper able to start: draw it yourself. Post an activity line first, such as "Drawing the plan picture; your questions wait a few minutes".

## The helper brief

Give the helper, and nothing it must guess:

- the picture name and the person's note, word for word;
- the source paths (below) and the project root;
- the data file path: `overview-<picture>.json` in the console session folder (the `session` path `open` printed), never in the project;
- the picture's section of this file (its data shape and what it must show) and The check below;
- the `draw` command with every flag filled in, and the one fix round;
- the rule: it writes only the data file and runs only `overview.mjs`. It edits no source, opens no page, posts nothing to the console, and reports back the `draw` output (or why nothing could be drawn) and every gap left.

## The data file

One JSON object. `overview.mjs` refuses unknown fields (exit 4 lists each problem with its path). The envelope every picture shares:

- `picture` (the `--picture` value), `title` (120 characters at most), `note` (optional, 400).
- `tab` (a diagram, paragraph or freehand drawing, below): must be one of the picture's own tab ids.
- `banner`: `{ "kind", "text", "detail"? }`; the kind each picture takes is in its section.
- `cards`: `{ "id", "src", "state", "title", "gist"?, "badge"?, "lane"?, "who"?, "dashed"?, "outlined"?, "column"?, "rank"?, "fold"?: { "title", "items": [...] } }`. `id` is lowercase letters, digits and hyphens, unique; `src` names what the card stands for in the sources (its form is per picture). `state` is one of `decided`, `done`, `open`, `blocked`, `in-progress`, `warn`, `faulty`, `guess`, `revised`, `added`, `not-reached`, `info`.
- `links`: `{ "from", "to", "kind"?, "step"?, "label"?, "dashed"? }` between card ids, with no loops.
- `warnings`: `{ "text", "on"? }`, `on` a card id. `rail`: a list of lines. `gauges`: `{ "label", "score", "of", "bar" }`.

Plain text only: no HTML, no markdown links. Copy names and wording from the sources; never invent a fact, a gist or a number.

**Problems visible.** Open items, gaps, missing scores, odd shapes (everything waiting on one question, a requirement nothing delivers, a step with no test) are drawn as `warnings` or `warn` cards. Never smooth them over to make the page look finished.

## Tabs

The page is a briefing: a header, then one tab at a time. Every picture has its own tabs; a tab with nothing on it is not drawn, so never pad one. Put each block on the tab where a newcomer would look for it. `tab` must be one of the picture's ids below, or the data is refused (exit 4).

| Picture | Tab ids (in order) | What goes on each |
| --- | --- | --- |
| `plan` | `overview`, `how`, `requirements`, `phases`, `glossary` | the point and the gauges; how it works (the steps and a diagram); requirements, risks and criteria; the phases |
| `build` | `overview`, `done`, `left`, `how`, `glossary` | the point and the phase bars; finished phases; phases with work left; how the parts fit |
| `map` | `overview`, `decided`, `open`, `glossary` | the destination and gauges; decided questions; questions still open |
| `xray-explain` | `answer`, `how`, `files`, `glossary` | the answer in short; how the traced use runs; the files it cites |
| `xray-spots` | `overview`, `spots`, `glossary` | the summary and files; the ranked spots |
| `diagnose` | `symptom`, `cause`, `fix`, `glossary` | expected against actual; the code path to the cause; the fix |

The `glossary` tab holds the `glossary` terms: put no diagram or paragraph on it.

## Diagrams

`diagrams`: up to 6, each `{ "id", "tab", "shape", "title", "desc"?, "nodes", "arrows"? }`, at most 30 nodes (split a bigger one in two). A node is `{ "id", "src", "label", "detail"?, "layer"? }`; an arrow is `{ "from", "to", "label"? }` between two different node ids. The script lays it out; you never place anything.

- `flow`: a path or pipeline, left to right by arrow. Arrows may not form a loop.
- `layers`: a stack or a system in its surroundings. Every node names its `layer` (a band, top to bottom in first-seen order); arrows are optional.
- `timeline`: phases or history, nodes read in order. No `arrows`.

```json
{"id":"request-path","tab":"how","shape":"flow","title":"A vote, start to finish","nodes":[{"id":"vote","src":"step-1","label":"Person votes"},{"id":"tally","src":"step-2","label":"Tally updates"}],"arrows":[{"from":"vote","to":"tally","label":"one per day"}]}
{"id":"stack","tab":"how","shape":"layers","title":"Where it sits","nodes":[{"id":"page","src":"step-2","label":"Page","layer":"Browser"},{"id":"route","src":"step-1","label":"vote.js","layer":"Server"}]}
{"id":"order","tab":"phases","shape":"timeline","title":"The build order","nodes":[{"id":"p1","src":"phase-1","label":"Voting"},{"id":"p2","src":"phase-2","label":"Results"}]}
```

## Explanations

`explain`: `{ "tab", "src", "text" }`, up to 24. `text` is one short paragraph of 400 characters at most, in plain words, saying what its diagram or card cannot. One source each: the `src` is the thing the paragraph is about, and every sentence must hold up against it.

## Glossary

`glossary`: `{ "term", "means", "src" }`, optional, up to 12. Each term must be used elsewhere on the page (a term nothing uses is a gap), `means` is 300 characters at most, and `src` is where the sources define or use it. Leave the glossary out when nothing needs defining.

## Freehand

`freehand`: up to three drawings, `{ "svg", "title", "desc", "tags", "tab"? }`, only for what the shapes above cannot say. The SVG is sanitized (no script, no outside links, no event handlers). `tags` lists every fact the drawing shows as `{ "kind", "src" }`, so the check can count it; a drawn fact missing from `tags` is a gap. One object alone is read as a list of one.

## The pictures

### map (Pathfinder)

`--spec specs/<name> --source specs/<name>/pathfinder/map.md` (the map's own file only; anything else is exit 5).

- `banner`: `kind` `destination`, the map's destination in its own words.
- `gauges`: exactly four, `Requirements`, `Feasibility`, `Integration`, `Risk`, each `"of": 25, "bar": 18` and the map's own score.
- `cards`: one per question file in the flow (none for out of scope ones). `src` `q:NN`; `title` the question's name; `gist` the question's `**Gist:**` copied word for word (never write one; leave it out when the question has none); `state` `decided` (resolved), `in-progress` (claimed), `blocked` (waits on an unresolved question) or `open`. A card no arrow points into takes `lane`: `decided`, `open` or `waited-on`. A decided card may take `who` (`You` or `Research`) and a `fold` titled `Rejected` listing the options turned down.
- `links`: one `unblocks` arrow per `Blocked by:` entry between two questions in the flow, from the blocker to the blocked.
- `rail`: one line per out of scope bullet, its words as written (link text without the link).
- `warnings`: what the map's shape says (most questions waiting on one, a dimension under its bar).

```json
{"picture":"map","title":"Map: lunch-vote","banner":{"kind":"destination","text":"A plan for a daily lunch vote."},"gauges":[{"label":"Requirements","score":19,"of":25,"bar":18},{"label":"Feasibility","score":20,"of":25,"bar":18},{"label":"Integration","score":15,"of":25,"bar":18},{"label":"Risk","score":18,"of":25,"bar":18}],"cards":[{"id":"q01","src":"q:01","state":"decided","title":"Who votes","gist":"Anyone on the office network.","who":"You","lane":"decided"},{"id":"q02","src":"q:02","state":"blocked","title":"Tie break"}],"links":[{"from":"q01","to":"q02","kind":"unblocks"}],"warnings":[{"text":"Integration is under its bar.","on":"q02"}],"rail":["Accounts: anyone on the network can vote."]}
```

### plan (Plan, Revise plan)

One file, `plan.html`, at three moments:

- **Mid-conversation** (no draft yet): no `--source`. Add `progress` (`{ "phase", "of": 7, "name" }`, Plan's phase now) and `sections`: one entry per section, `{ "id", "state": "filled" }` or `{ "id", "state": "not-reached", "fillsIn": "Phase 6" }`, ids from `requirements`, `architecture`, `flow`, `risks`, `criteria`, `phases`, `assumptions`. A not-reached section holds no cards. Draw only what the conversation settled.
- **At sign-off**: `--spec specs/<name> --source specs/<name>/PLAN-DRAFT-<date>.md`. Five gauges: `Confidence` (`"of": 100, "bar": 90`) and the four dimensions (`"of": 25, "bar": 22.5`), the draft's own scores. One card per risk (`risk-N`), open question (`oq-N`) and success criterion (`sc-N`), its text as written in `title` or `gist`; one per phase (`phase-N`) saying "N tasks".
- **In Revise plan**: `--spec specs/<name> --source specs/<name>/overview.md`. `banner` `kind` `change`, naming the plan change. One card per phase saying "N of M tasks done" from its phase file, `badge` `Re-opened` on a phase this revision re-opened; this revision's changes are `revised` or `added` cards (a phase card, or a step whose `fold` names the phase), `dashed` while the `**Plan change:**` brief still waits and solid once it is applied. Earlier revisions get no mark.

In every moment: `banner` `kind` `summary` (except Revise plan); `step-N` cards form the flow of how it works, each with `badge` naming the component that does it (at sign-off, a row of the draft's components table, as written); `unblocks` links between steps, and `fails-to` into a `warn` step for a failure branch. One card per requirement (`FR-N`, `NFR-N`); a step or phase whose `gist` names the id delivers it, and a requirement nothing delivers is flagged on the page. Never mark `revised`, `added` or `dashed` outside Revise plan.

```json
{"picture":"plan","title":"Lunch Vote: the plan","banner":{"kind":"summary","text":"People pick a place each morning; the winner shows at noon."},"cards":[{"id":"s1","src":"step-1","state":"info","title":"A person votes","badge":"vote.js (route)","gist":"One vote per day (FR-1)."},{"id":"s2","src":"step-2","state":"info","title":"The winner shows","badge":"Page","gist":"At noon (FR-2)."},{"id":"fr1","src":"FR-1","state":"open","title":"One vote per day"},{"id":"fr2","src":"FR-2","state":"open","title":"The winner at noon"},{"id":"r1","src":"risk-1","state":"warn","title":"Noon passes with no votes"}],"links":[{"from":"s1","to":"s2","kind":"unblocks"}]}
```

### xray-explain and xray-spots (X-ray)

First write the answer (Step 2a) or the ranked list (Step 2b) exactly as shown to `xray-<area>.answer.md` in the folder the picture goes to: `specs/<name>/overviews/` once the answer is saved, else this project's folder on this machine (`~/.plan2code/overviews/<project key>/`, or `PLAN2CODE_OVERVIEWS_DIR`; a `draw` with the wrong `--source` exits 3 naming the exact path). You write this file, not a helper: only you hold the answer as shown. Then `--area <slug> --source` that file, or, once saved, `--spec specs/<name> --area <slug> --source` the saved `XRAY-<area>-<date>.md`, with the same slug as before so the moved picture is replaced. An Explain picture always needs `--area`. The rough spots picture's area defaults to `rough-spots`. Both take a `banner` of `kind` `summary`, and no gauges, progress, rail or sections.

- **xray-explain**: one `info` card per file the answer cites, `src` `file:<path>`, the title its file name; callers and callees outside the area take `"outside": true`. `calls` links, the traced use numbered `step` 1 to N, N the steps under How it works. One `warnings` entry per Worth knowing line, `on` the box it is about. Every commit hash under Why it is this way sits in the `badge` of a box.
- **xray-spots**: one card per file in the spots (`file:<path>`, `info`, or `warn` with "No tests" for an untested hot file), `badge` `Spot N` and `outlined`; `changes-with` links between files that change together, `label` the evidence ("14 of 16 commits"). Then one card per ranked spot, `src` `spot-N`, `state` `warn`, `rank` N, `title` the spot's name as listed, its evidence in `gist`, a `fold` titled `Today` with its "to change X" line.

```json
{"picture":"xray-explain","title":"How the exporter works","banner":{"kind":"summary","text":"A route checks the request and streams rows into a CSV."},"cards":[{"id":"route","src":"file:src/export/route.mjs","state":"info","title":"route.mjs","gist":"Checks the request."},{"id":"csv","src":"file:src/export/csv.mjs","state":"info","title":"csv.mjs","badge":"a1b2c3d"}],"links":[{"from":"route","to":"csv","kind":"calls","step":1}],"warnings":[{"text":"csv.mjs quotes commas but not newlines.","on":"csv"}]}
```

```json
{"picture":"xray-spots","title":"Rough spots in the exporter","banner":{"kind":"summary","text":"Two spots across three files."},"cards":[{"id":"build","src":"file:src/export/build.mjs","state":"info","title":"build.mjs","badge":"Spot 1","rank":1,"outlined":true},{"id":"csv","src":"file:src/export/csv.mjs","state":"warn","title":"csv.mjs","gist":"No tests","badge":"Spot 1, Spot 2","outlined":true},{"id":"spot-1","src":"spot-1","state":"warn","rank":1,"title":"Export split across two files","gist":"Changed together in 14 of 16 commits.","fold":{"title":"Today","items":["To change a column you must touch build.mjs and csv.mjs."]}},{"id":"spot-2","src":"spot-2","state":"warn","rank":2,"title":"Untested quoting","gist":"11 changes in 90 days, no test.","fold":{"title":"Today","items":["To change quoting you must touch csv.mjs, with nothing to catch a break."]}}],"links":[{"from":"build","to":"csv","kind":"changes-with","label":"14 of 16 commits"}]}
```

### diagnose (Diagnose)

`--spec specs/<bug-name> --source specs/<bug-name>/DIAGNOSIS-<date>.md`, once the diagnosis is written.

- `banner`: `kind` `report` (expected vs actual in `text`, the reproduction command in `detail`), or `not-proven` when the cause is not proven.
- `step-N` cards: the code path from the entry point the reproduction hits to where right turns wrong, `badge` the file and function. Proven: the step at the cause is `faulty` and its badge names the cause's file and function; every file in the evidence is on some step.
- Not proven: no `faulty` step; one card per ranked guess, `src` `guess-N`, `state` `guess`, `rank` N, its "Confirm:" line in `gist`, attached to the step it suspects by a `blocked-by` link.
- One fix card, `src` `fix:1`, `badge` the fix's size (`Small` or `Big`) as the diagnosis gives it, linked to the faulty (or suspected) step. Steps link with `calls`.

```json
{"picture":"diagnose","title":"Why the CSV export drops rows","banner":{"kind":"report","text":"Expected 12 rows; the file holds 9.","detail":"node scripts/repro-export.mjs"},"cards":[{"id":"build","src":"step-1","state":"info","title":"Builds the rows","badge":"src/export/build.mjs buildRows()"},{"id":"parse","src":"step-2","state":"faulty","title":"Splits each line","badge":"src/export/csv.mjs readRow()"},{"id":"fix","src":"fix:1","state":"info","title":"Respect quotes when splitting","badge":"Small"}],"links":[{"from":"build","to":"parse","kind":"calls"},{"from":"fix","to":"parse"}]}
```

### build (Implement, Implement + Review, Finalize)

`--spec specs/<name> --source specs/<name>/overview.md` (the spec's own overview.md only). Drawn mid-build or built: what is done so far, what is left and how it fits together. The progress ring (tasks done of total) and every phase's done of total come from the phase files, never from your data.

- `banner`: `kind` `summary` (what the spec builds, from its Summary) or `report`.
- `cards`: one per phase, `src` `phase-N`, `state` `done` for a finished phase and anything else for one with work left; `gist` the phase's goal as written. A phase shown as done with tasks left, or the reverse, is a gap.
- Done so far: the finished phase cards. Still to do: the others, with a waiting plan change flagged. How it works: a `flow` or `layers` diagram of the parts the spec builds, nodes citing `phase-N`, `FR-N`, `NFR-N`, `risk-N` or `sc-N`. No `gauges`, `links`, `rail`, `progress` or `sections`.

```json
{"picture":"build","title":"Lunch Vote: what is built","banner":{"kind":"summary","text":"People pick a place each morning; the winner shows at noon."},"cards":[{"id":"p1","src":"phase-1","state":"done","title":"Voting","gist":"A person can vote once a day."},{"id":"p2","src":"phase-2","state":"open","title":"Results"}],"diagrams":[{"id":"parts","tab":"how","shape":"flow","title":"How the parts fit","nodes":[{"id":"vote","src":"phase-1","label":"Voting"},{"id":"results","src":"phase-2","label":"Results"}],"arrows":[{"from":"vote","to":"results"}]}]}
```

## The check

`<S>` is this skill's `scripts/`. Run from the project root:

`node "<S>/overview.mjs" draw --picture <p> --data <file> [--spec specs/<name>] [--area <slug>] [--source <path> ...]`

- **Exit 4:** the data has problems, each listed in `problems`; nothing was written. Fix them all and run it again (this is not the fix round).
- **Exit 3 or 5:** a missing file or spec folder, or a refused source; `message` and `next` say what to change.
- **Written, with gaps** (`check.gaps` not empty): one fix round. Fix the data against each gap and run `draw` again. Whatever remains opens with its gap banner; never a third run.
- **Then re-read** the page's data against the sources for invented wording (a gist, a name, a number the sources do not hold) and fix it in that same round.

## The answer

From `draw`'s output, post:

`{"overview":{"state":"done","picture":"<p>","file":"<file>","where":"<where>","drawn":"<drawn>","gaps":<check.gaps length>}}`

or, when nothing could be drawn: `{"overview":{"state":"failed","picture":"<p>","reason":"<one line>"}}`. The page opens the picture and shows the notice; never open it yourself. Then carry on where you were.

## Where files go

- Never create a spec folder or ask a feature name in order to draw: with no spec folder yet, a plan or X-ray picture is kept on this machine (leave `--spec` out). A map or diagnose picture always has its spec.
- **Plan** runs `node "<S>/overview.mjs" move --spec specs/<name>` when it creates the spec folder (the Large checkpoint or Phase 7), so an early picture joins the spec.
- **X-ray** runs `node "<S>/overview.mjs" move --spec specs/<name> --area <slug>` when it saves the answer, carrying the picture and its answer file.
- The data file stays in the console session folder; nothing else is written in the project.
