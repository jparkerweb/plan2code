> Pathfinder planning note - decisions, not implementation work. Archive with the spec; do not delete.

# Button and flow

Type: grill · HITL
State: resolved
Blocked by: none
Claimed: 2026-12-05 15:52
Resolved: 2026-12-05
Locked: no

## Question

Where does the Visual Overview button sit on a screen, and what happens from the click to the page opening? Sub-decisions: top bar (like Write a brief) or on the sign-off card itself; the optional note box for a redraw; how the page says it is drawing and when it is ready; how a finished overview reopens later; and where the off switch lives in User Preferences.

Recommended answer to react to: A top-bar button beside Write a brief, enabled on screens that offer an overview; a small popover with an optional note and Draw; a ready notice with Open; the overview listed on the spec's page for one-click reopen; an off switch under User Preferences, Appearance.

## Evidence
- Checked 2026-12-05: the top bar's second row in `src/web-console/public/index.html` holds Dashboard, `#btn-brief` (Write a brief, shown only for Pathfinder by `renderBriefButton()` in `public/screens/docs.js`, disabled when the session is gone or finished) and `#btn-subagents`. User Preferences has four tabs: Appearance, Agents & models, System, Sounds & activities.
- Probes and replies, 2026-12-05 (web console): Button place A (top bar beside Write a brief), Pressing it A (popover, note optional), While it draws A (opens by itself), Reopening later A (Prototypes tab), Old overviews A (latest per picture), Off switch A (none). Hint on the card: yes. Recap confirmed.
- The person asked for suggestions on the first probe of each batch; the agent gave reasoning for all six in the cards' threads before the picks.
- No lock offered: every part is easy to change later.

## Answer

**Decision.**

- **Place:** a Visual Overview button in the top bar's second row, beside Write a brief. Enabled only on screens that offer an overview, grayed with a reason elsewhere.
- **Pressing it:** a small popover with an optional note ("What should it stress?") and Draw. When an overview already exists it also offers to open that one (with the time it was drawn), so a second press never redraws by accident.
- **While it draws:** the button reads Drawing with the agent's activity line; the page opens in a new tab by itself when done; a small notice confirms, with Open again.
- **Reopening later:** an Overviews group at the top of the existing Prototypes tab, reusing its list and open path; the tab keeps its name.
- **Old overviews:** one per picture per spec (the map picture and the plan picture); Draw again replaces it.
- **Off switch:** none.
- **Hint:** the map-cleared and draft sign-off cards carry one plain line pointing at the button ("See it as a picture: Visual Overview, top bar"), with no button of their own.

**Rejected**

- **A button on the sign-off card, or on both:** gone from view once the card is answered, or two places to build, test and describe; the hint line covers discoverability instead.
- **Draw at once, no popover:** no way to steer a drawing, and the redraw would hide behind a small arrow.
- **Always draw fresh:** a second press would throw away minutes of drawing; reopening would mean finding the file.
- **Notice, then click:** an extra step after the person already asked to see it.
- **Silent until done:** minutes of nothing reads as broken.
- **Its own Overviews tab:** one more tab, Help line and list for two files per spec.
- **Popover only for reopening:** the button lives only on overview screens, so elsewhere the person would hunt the folder.
- **Keep every draw, or latest plus one:** clutter, and "the overview" stops meaning one file.
- **A switch under Appearance or System:** the button costs nothing until pressed, like Write a brief, which has no switch.

**Consequences**

- [First-build screens](./09-first-build-screens.md) decides which screens enable the button.
- [When the page cannot open](./11-when-the-page-cannot-open.md) now replaces the "opened" notice on a remote or no-browser machine; the auto-open makes that path more visible, since the person expects a tab.
- [Check pass](./08-check-pass.md) runs inside the Drawing state, before the page opens; a failed check's warning has to fit this flow (redraw or open with a warning).
- [Helper strength](./07-helper-strength.md) sets how long the Drawing state lasts; the popover's note is passed to whoever draws.
- The file names are fixed per picture (one map, one plan per spec), which the Overviews group and the popover's Open read.
- Plan inherits the wiring pattern from Codebase context: a no-hop request from the page, like Write a brief, with the agent answering through a patch.

**Gist:** Top-bar button beside Write a brief; a popover with an optional note, Draw, and Open for an existing one; Drawing state, then the page opens by itself; reopened from an Overviews group in the Prototypes tab; one file per picture, replaced on redraw; no off switch; a hint line on the sign-off cards.
