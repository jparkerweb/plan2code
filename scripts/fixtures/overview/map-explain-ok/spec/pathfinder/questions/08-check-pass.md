> Pathfinder planning note - decisions, not implementation work. Archive with the spec; do not delete.

# Check pass

Type: grill · HITL
State: resolved
Blocked by: 02, 03
Claimed: 2026-12-05 16:03
Resolved: 2026-12-05
Locked: no

## Question

How is a finished overview checked against its source files before it opens? Sub-decisions: what a script counts (questions or phases in the files against boxes and links on the page), what the agent checks by reading, what the page shows about its sources and time, and what happens when the check fails (redraw once, open with a warning, or refuse).

Re-framed after Map overview content and Plan overview content: the pages carry no file links, and the plan picture's step-by-step flow is built by judgment, so it cannot be counted line for line.

Recommended answer to react to: A script counts map boxes against questions, arrows against `Blocked by:` lines and rail cards against out of scope, and checks every plan step names a component from the draft and every requirement, risk, open question and success criterion appears; the agent confirms nothing is invented; the page carries a drawn-from stamp; a failed check redraws once, then opens with a visible warning listing the gaps.

## Evidence
- Existing pattern checked: Plan's drafts already get a script check, `node specs.mjs check-draft` in `src/skill-scripts/specs.mjs` (Status line, required sections, phase headings).
- Probes and replies, 2026-12-05 (web console): How it is checked A (script, then the drawer re-reads), When it fails A (fix once, then warn), Drawn-from stamp A (full footer). Recap confirmed.
- The person asked for suggestions on the first probe; the agent gave reasoning for all three in the cards' threads before the picks.

## Answer

**Decision.**

- **How:** whoever drew the page (the helper, or the main agent with Subagents off) runs a count script, fixes what it finds, then re-reads the page against the source files for anything invented. All of it happens before the page opens, inside the Drawing state.
- **What the script counts:** on the map picture, boxes against question files, arrows against `Blocked by:` lines, rail cards against out of scope, gauges against the confidence line; on the plan picture, every step names a component from the draft's components table, and every requirement, risk, open question and success criterion appears. The page marks its parts with hidden tags so the script can find them, and the drawing instructions require those tags.
- **When it fails:** one fix-and-recheck round; any gap left opens the page anyway, with a warning banner at the top listing each gap.
- **Stamp:** a small footer with the time it was drawn, each source file with its last-saved time, and the check's result (passed, or the number of gaps).

**Rejected**

- **A fresh read-only reader:** catches more wording drift, but adds a helper and a minute or two to every draw.
- **Script only:** invented wording slips through.
- **Reading only:** nothing guarantees every question or requirement is on the page.
- **Warn at once:** more pages with warnings that one fix round would have cleared.
- **Refuse to open:** the person who pressed Draw might get nothing over a small gap.
- **Drawn time only, or no stamp:** a teammate holding the file later cannot tell what it reflects; a file's own date changes when copied.

**Consequences**

- A count script joins the shared skill scripts (map and plan modes), with its own test file; it reads the page's hidden tags, so the tag names are part of the drawing contract.
- Tips [Reference or script](./12-reference-or-script.md) further toward a script: a shell that writes the tags and the footer makes the count reliable.
- [Sample overview](./10-sample-overview.md) should carry the tags, the footer and one example warning banner, so the target look includes them.
- [When the page cannot open](./11-when-the-page-cannot-open.md) is separate: the check runs before opening either way.
- Risk lowered: an overview can no longer silently drop a question; what remains is wording drift the drawer misses on its own re-read.

**Gist:** The drawer runs a count script on hidden tags (questions, arrows, rail, gauges; plan steps against components, every requirement and risk), fixes, re-reads for invented wording; one fix round, then opens with a gap banner; a footer stamps drawn time, sources and result.
