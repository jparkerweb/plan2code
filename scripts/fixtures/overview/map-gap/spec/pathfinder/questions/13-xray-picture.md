> Pathfinder planning note - decisions, not implementation work. Archive with the spec; do not delete.

# X-ray picture

Type: grill · HITL
State: resolved
Blocked by: none
Claimed: 2026-12-05 20:46
Resolved: 2026-12-05
Locked: no

## Question

What does the X-ray Visual Overview show, what does its check pass count, and where is the file saved? X-ray explains an area of code and writes a file (ARCHITECTURE-BRIEF or XRAY-<area>) only when asked, often with no spec folder, while Button and flow assumed one file per picture per spec. Candidates for the picture: a module map (a box per file or module, arrows for what imports or calls what), one request or data path traced through the area, or a layered diagram. Candidates for its home: beside the X-ray brief, a new specs folder for the area, or on this machine only.

Recommended answer to react to: A module map with the explained path drawn over it; the check counts boxes against the files the answer names; saved beside the X-ray brief when one is written, else on this machine only.

## Answer

**Decision.** Both kinds of X-ray answer get a Visual Overview.

- **Explain:** the button lights at the end of the answer. The picture is a module map: a box per file or module, arrows for what calls what, with callers and callees drawn outside the area's edge. The traced use is drawn over it as numbered steps, Worth knowing traps sit as warning callouts on their boxes, and the why shows as small commit tags. The check counts boxes against the files the answer cites, steps against How it works, and callouts against Worth knowing.
- **Rough spots:** the button lights once the ranked list is up. The picture shows the files as boxes, lines between files that change together, each ranked spot outlined and numbered, and untested hot files flagged. The check counts spots against the ranked list.
- **Where it lives:** in `specs/<name>/` beside the saved X-ray answer or architecture brief when the person keeps one. Until then it is kept on this machine only, under `~/.plan2code/`, one per project and area (redrawing the same area replaces it), and it moves into the spec folder if the person later says yes to saving. Drawing never creates a spec folder by itself.
- **Strength:** the drawer works at standard strength and medium effort, the same as the map picture: the answer is already written and cited, so drawing is mostly copying it into the data file.

**Rejected**

- **Explain only:** a smaller build, but no picture for the rough-spots answer, the one that most wants a picture (files that change together are easier to see than to read).
- **A step flow only:** quicker to draw, but loses how the files hang together, usually what a newcomer is missing.
- **Layers (entry, logic, storage bands):** reads well only for layered code; most areas here (the console page, a skill script) would be forced into the wrong band.
- **Always ask for a folder:** always shareable, but a question and a spec folder per X-ray, breaking X-ray's habit of writing nothing into the project unless asked.
- **This machine only:** simplest, but never shareable and never listed in the Prototypes tab.
- **Standard strength, high effort:** slower, for little gain on an answer that is already cited.

**Consequences**

- [Button and flow](./04-button-and-flow.md): its "one file per picture per spec" rule gains an off-spec home for X-ray pictures; the popover's Open has to find a picture on this machine as well as in a spec folder. The Overviews group in the Prototypes tab lists an X-ray picture only once it sits in a spec folder.
- [Opening the page](./05-opening-the-page.md) and [When the page cannot open](./11-when-the-page-cannot-open.md): the open route must reach the new folder under `~/.plan2code/` as well as `specs/<name>/overviews/`. That folder is a new top-level entry, so it joins `KEPT_PLAN2CODE_ENTRIES` in `src/web-console/sessions.mjs` and the Cleanup test (AGENTS.md failure log), or Cleanup would offer it for deletion.
- X-ray's save step gains a move: saving the answer or brief also moves its picture into the spec folder.
- [Check pass](./08-check-pass.md) gains two count sets (Explain and rough spots) beside the map and plan ones.
- [Reference or script](./12-reference-or-script.md): the module map and the change-together picture both fit the script's flow block with boxes and links, so they need data shapes rather than the freehand SVG slot; the numbered path and outlined spots are overlays the script must draw.
- [Helper strength](./07-helper-strength.md) gains a row: X-ray picture at standard strength, medium effort.

**Gist:** Both X-ray answers get a picture: Explain a module map with the traced path, traps and commit tags; rough spots the change-together files with ranked spots outlined; saved beside a kept answer, else on this machine; standard strength, medium effort.

## Evidence

- `src/plan2code-xray.md`: two modes (Step 2a Explain, Step 2b Rough spots); files are written only when the person says yes, as `specs/<name>/XRAY-<area-slug>-<date>.md` or `specs/<name>/ARCHITECTURE-BRIEF-<YYYYMMDD>.md`; "Never edit code. The only files you write are the ones the person asks to keep".
- The person, on the console (2026-12-05): picked Both answers, Module map with the path and With the saved answer, else this machine (each after asking for suggestions on the last two), then Standard, medium effort; the recap was confirmed.
