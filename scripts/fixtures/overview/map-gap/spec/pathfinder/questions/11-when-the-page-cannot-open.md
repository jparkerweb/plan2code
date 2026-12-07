> Pathfinder planning note - decisions, not implementation work. Archive with the spec; do not delete.

# When the page cannot open

Type: grill · HITL
State: resolved
Blocked by: none
Claimed: 2026-12-05 20:39
Resolved: 2026-12-05
Locked: no

## Question

When the Visual Overview is drawn but the browser cannot be started (an SSH session, a dev container, NO_BROWSER set) or the spec has been archived to specs--completed, what does the person see? Today the console route answers ok and nothing happens. Candidates: a notice on the console page with the saved file's path to copy, a notice plus a link the person can open by hand, or treat it as an error that names the reason.

Recommended answer to react to: A notice on the page that says why the browser did not open, with the file's full path and a Copy button; archived specs say the same and point at the file under specs--completed.

## Evidence
- Opening the page found: with `NO_BROWSER` or `PLAN2CODE_NO_BROWSER` set the console route answers ok while opening nothing, and has no SSH, container or headless check; `ui-prototype.mjs open` reports `opened:false` with a reason for SSH, Codespaces, remote containers and `NO_BROWSER`.
- The person, on the console (2026-12-05): picked "Notice with path and Copy" for no browser and "Nothing for archived specs"; recap confirmed.

## Answer

**Decision.**

- **No browser to open** (an SSH session, a dev container, `NO_BROWSER` or `PLAN2CODE_NO_BROWSER` set, or the OS opener failing): instead of the tab, a notice on the console page says why it did not open, with the saved file's full path and a Copy button. The console's open path learns the same checks `ui-prototype.mjs open` already makes, so it reports not opened and why, never a false ok.
- **Archived specs:** nothing. Once Finalize moves a spec to `specs--completed/`, its overviews are out of the console's view and are opened by hand from the folder. The server's reach does not widen.

**Rejected**

- **View it through the console** (a sandboxed route serving the picture over the console's own address): would work remotely, but adds a route that must be locked down carefully, for a case the path and Copy already cover.
- **Treat it as an error:** names what broke but does not help the person open the file.
- **Let Open reach archived specs:** widens what the server may open, for a rare use.
- **Say where an archived overview is:** no screen would ask, since Pathfinder, Plan and Revise plan never run on an archived spec.

**Consequences**

- [Button and flow](./04-button-and-flow.md)'s "opened" notice has a second form: "not opened, here is why, here is the path". Plan sizes it as part of the same notice.
- [Opening the page](./05-opening-the-page.md)'s widening of the console route now also carries the remote and no-browser checks and an honest not-opened answer, likely shared with or copied from `ui-prototype.mjs`.
- [X-ray picture](./13-xray-picture.md) inherits the same notice when its file is saved outside a spec.
- Risk lowered: the silent no-tab case is gone. Still unverified: opening on macOS and Linux (only Windows was run), a check Plan should list.

**Gist:** No browser (SSH, container, `NO_BROWSER`): a notice saying why, with the file's full path and a Copy button, the console route learning the UI Prototype script's checks; archived specs get nothing.
