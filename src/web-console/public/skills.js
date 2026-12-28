// Plan2Code Web Console - the skill list.
//
// Every per-skill fact the console uses; data only, imported by the page and
// by Node. One entry per workflow: the dashboard's cards first, in their
// order on the page, then the workflows with no card (the dashboard itself).
// The older tables (SKILL_CATALOG, START_POSES, LAUNCH_COUNTED and the rest)
// are lookups on this list. No imports and no DOM access: nothing runs at
// load but building the frozen data.
//
// Per entry:
//   skill      the installed skill's name; `command` is "/" + skill
//   workflow   the console's name for it (`open --workflow`)
//   label      the badge the page header wears
//   name       how the session meter's rows name it ("7 answers in Plan")
//   pose       the Planny drawn on its starting screen (index.html's
//              <template id="start-poses">), or null for the flight
//   builds     a build: the header counts tasks done, Help opens on Building
//   phased     a phased build: tasks numbered "Task 4.2" and counted on the
//              meter as the headline's `cleared` rises
//   metered    the launch itself scores on the session meter
//   templates  the first "What's the idea?" card offers starter templates
//   weight     what the launch and its `run` event score on the session
//              meter (meter.js WEIGHTS), or null when it has no weight there
//   started    the meter's label for the launch ("Plan started"), or null
//   ran        the meter's label for its `run` event ("Plan drafted"), or null
//   resume     what the resume command takes after the skill's command:
//              "overview" for <specDir>/overview.md, "folder" for
//              <specDir>/pathfinder, null for no argument
//   subagents  the Subagents switch's standing instruction, or null when the
//              switch is not offered
//   states     the spec states its card takes, as spec-states.js names them,
//              plus "none" for no spec picked; "any" for a card that is
//              always on whatever is picked; null for no card
//   marksNext  the card can be a state's natural next step, so its answer
//              always says whether it is (`next`)
//   greyed     (the field keeps its old spelling) its grayed reasons: `default`, plus one per state whose
//              wording differs, and `finished` for any finished state
//              (spec-states.js); Init and Init update use `default` for the
//              AGENTS.md check, which is a rule on the scan, not on the spec
//   review     the skill the card launches instead when its Review box is
//              ticked (Implement's card, which draws the box), or absent
//   loop       the app-only entry its Loop box opens the setup screen for, or absent
//   card       the dashboard card (group, chip, title, blurb, about, and
//              `spec: true` when it takes the picked spec), or null; an
//              optional `help` is Help's line for the card when it differs
//              from `blurb`, `appNote` is a line only the desktop app shows (card and Help), and `icon` names the `ci-*` symbol in
//              index.html's card-icons sheet drawn before the title
//   appOnly    the entry is a feature the desktop app alone offers (the
//              Implementation Loop and the Review Loop, opened from their
//              parent card's Loop box): no workflow, no installed skill, and no
//              list derived from the workflows (WORKFLOWS, the meter, the
//              resume command, Help's card list) holds it. `skill` is an id
//              only; `workflow` is null. Use FLOW_SKILLS for those lists.
//   generic    an entry with an agent but no skill of its own (Local skill):
//              it runs whatever skill file its launch names, so it has no
//              command, no card and no resume. Checked through isGeneric().

// Shared by Implement and Implement + Review.
const BUILD_HELPERS =
  "Hand independent tasks in a phase to helpers: tasks that touch different files and do not depend on each other. Keep tasks that share files, the phase's tests and the sign-off with you. Pick each helper's strength and effort from helper-strength.md's table: light for a 1-2 file task the task file spells out, standard for multi-file or debugging work.";

// Pathfinder's and Plan's reason on a finished spec (a fixed bug).
export const FIXED_REASON = "This bug is fixed. Delete it with the Delete button on its chip, or move it to specs--completed/.";

// Pathfinder's and Plan's reason on a finished upgrade brief, and Pathfinder's
// on one still waiting (Plan takes it).
export const UPGRADED_REASON = "This upgrade is done. Delete it with the Delete button on its chip, or move it to specs--completed/.";
const UPGRADE_REASON = "An upgrade brief. Apply it in a quick task, or plan it.";

// The reason on the cards that need a plan first, for a slice only briefed.
const SLICE_REASON = "Plan this slice first";

// Shared by Implement and Implement + Review.
const BUILD_GREYED = { default: "Needs the phase checklists written up first", built: "All tasks are already done", "next-slice": SLICE_REASON };

function skill(entry) {
  const card = entry.card ? Object.freeze({ ...entry.card }) : null;
  const states = Array.isArray(entry.states) ? Object.freeze([...entry.states]) : entry.states;
  const greyed = entry.greyed ? Object.freeze({ ...entry.greyed }) : null;
  return Object.freeze({ marksNext: false, ...entry, command: entry.skill ? "/" + entry.skill : null, states, greyed, card });
}

export const SKILLS = Object.freeze([
  skill({
    skill: "plan2code-init",
    workflow: "init",
    label: "Setting up",
    name: "Init",
    pose: "init",
    builds: false, phased: false, metered: true, templates: false,
    weight: 2, started: "Init started", ran: "Init run", resume: null,
    subagents: "Use helpers to map the project in parallel, one per area: what it holds, how it builds and runs, and the conventions it follows. Keep every question, the judgment on what matters and the writing of AGENTS.md with you. Recon at light strength, low effort.",
    states: "any",
    greyed: { default: "AGENTS.md is already written. Refresh it instead." },
    card: {
      group: "setup",
      chip: "Set up",
      title: "Set up this project",
      icon: "init",
      blurb: "Reads your project and writes AGENTS.md, the guide every later step works from.",
      about:
        "Plan2Code reads the whole project: how it is organized, how it runs, and where the sharp edges are. Then it writes AGENTS.md, the guide every later step steers by. It asks a few questions as it goes, so nothing important gets guessed. Run this once per project, or again when the project has moved on.",
    },
  }),
  skill({
    skill: "plan2code-init-update",
    workflow: "init-update",
    label: "Refreshing",
    name: "Init update",
    pose: "init",
    builds: false, phased: false, metered: true, templates: false,
    weight: 2, started: "Init update started", ran: "Init update run", resume: null,
    subagents: "Use helpers to re-check areas in parallel: what has moved since AGENTS.md was written, and where it shows. Keep every question and the edits to AGENTS.md and its notes with you. Recon at light strength, low effort.",
    states: "any",
    greyed: { default: "Needs an AGENTS.md. Set the project up first." },
    card: {
      group: "setup",
      chip: "Set up",
      title: "Refresh AGENTS.md",
      icon: "init-update",
      blurb: "Brings AGENTS.md up to date and sorts the notes your agents keep about the project.",
      about:
        "The project moved on since AGENTS.md was written: new commands, new habits, new gotchas. This re-reads the project, asks what changed, and folds it into AGENTS.md and the notes beside it. It ends by sorting the notes your agents keep about the project on this machine, and nothing changes until you approve. Cheaper than a fresh setup, and whatever is still right is kept.",
    },
  }),
  skill({
    skill: "plan2code-0-pathfinder",
    workflow: "pathfinder",
    label: "Pathfinder",
    name: "Pathfinder",
    pose: "pathfinder",
    builds: false, phased: false, metered: false, templates: true,
    weight: null, started: null, ran: null, resume: "folder",
    subagents: "Use helpers for codebase recon, sketches and lookups beside the conversation. Keep every question for the person with you. Recon and lookups at light strength, research questions at standard.",
    states: ["none", "unrecognized", "exploring", "next-slice"], marksNext: true,
    greyed: {
      default: "This spec is already past the questions",
      diagnosed: "The cause is found. Fix it in a quick task, or plan it.",
      upgrade: UPGRADE_REASON,
      upgraded: UPGRADED_REASON,
      finished: FIXED_REASON,
    },
    card: {
      group: "pipeline",
      chip: "Step 0",
      spec: true,
      title: "Pathfinder",
      icon: "pathfinder",
      blurb: "A foggy idea becomes a clear list of decisions, settled one question at a time.",
      about:
        "You have a rough idea and a lot of unknowns. Pathfinder asks one question at a time: who it is for, what it must do, what could go wrong. Each answer is written down in a spec folder. It ends with a list of decisions clear enough to plan from, and nothing gets built yet.",
    },
  }),
  skill({
    skill: "plan2code-1-plan",
    workflow: "plan",
    label: "Planning",
    name: "Plan",
    pose: "plan",
    builds: false, phased: false, metered: true, templates: true,
    weight: 2, started: "Plan started", ran: "Plan drafted", resume: null,
    subagents: "Use helpers for research and recon beside the conversation: reading the files and references the person points you to, mapping separate areas of the codebase in Phase 2, and gathering evidence on each open tech choice in Phase 4. In Phase 7, one fresh helper may cross-check the PLAN-DRAFT against the PLAN-CONVERSATION; confirm each gap it finds yourself. Keep every question, decision and sign-off, and the writing of the PLAN-DRAFT, with you. Recon and lookups at light strength, the cross-check at standard.",
    states: ["none", "unrecognized", "diagnosed", "upgrade", "next-slice", "mapped", "planned"], marksNext: true,
    greyed: {
      default: "The plan is written. Revise it instead if it moved.",
      exploring: "Pathfinder is not finished with this spec yet",
      upgraded: UPGRADED_REASON,
      finished: FIXED_REASON,
    },
    card: {
      group: "pipeline",
      chip: "Step 1",
      spec: true,
      title: "Plan",
      icon: "plan",
      blurb: "Requirements, technical design and your approval: the shape of what gets built.",
      about:
        "Turns what you bring into a real plan: a finished Pathfinder map, a folder of design notes, or just the idea in your head. You get requirements, a technical design, a phase-by-phase breakdown, and a final version to approve before anything is built. This is where 'what are we building' becomes 'how it gets built'.",
    },
  }),
  skill({
    skill: "plan2code-1b-revise-plan",
    workflow: "revise-plan",
    label: "Revising the plan",
    name: "Revise plan",
    pose: "plan",
    builds: false, phased: false, metered: true, templates: false,
    weight: 1, started: "Revise plan started", ran: "Plan revised", resume: "overview",
    subagents: "Use helpers for lookups at Steps 1 and 2: reading the code behind the affected tasks, and behind the completed tasks the change could undo. After the Step 2 approval, when the revision touches 3 or more phase files, one helper per phase file may apply the edits the approved plan spells out for it, editing under specs/ only. Keep the questions, the approval, overview.md, task numbering across phases and the consistency check with you, and re-read every file a helper edited. Lookups at light strength, low effort; phase-file edits at light, medium.",
    states: ["documented", "building", "built"],
    greyed: { default: "Needs a spec that is already written up", "next-slice": SLICE_REASON },
    card: {
      group: "pipeline",
      chip: "Step 1b",
      spec: true,
      title: "Revise the plan",
      icon: "revise-plan",
      blurb: "Requirements changed mid-build? Adjust the plan without starting over.",
      about:
        "Requirements moved mid-build: a feature added, a rule dropped, a deadline pulled in. This adjusts the existing spec for the change, shows you what it affects, and only rewrites what actually has to move. The approved plan stays the plan.",
    },
  }),
  skill({
    skill: "plan2code-2-document",
    workflow: "document",
    label: "Documenting",
    name: "Document",
    pose: "document",
    builds: false, phased: false, metered: true, templates: false,
    weight: 2, started: "Document started", ran: "Spec documented", resume: "overview",
    subagents: "Use helpers for lookups while you write the phases: the files, seams and sizes behind the work a task names. Keep the breakdown, the writing and every question with you. Lookups at light strength, low effort.",
    states: ["planned"], marksNext: true,
    greyed: {
      default: "Needs a drafted plan first",
      "next-slice": SLICE_REASON,
      documented: "The phases are already written up",
      building: "The phases are already written up",
      built: "The phases are already written up",
    },
    card: {
      group: "pipeline",
      chip: "Step 2",
      spec: true,
      title: "Document",
      icon: "document",
      blurb: "The plan becomes a checklist of small tasks, grouped into phases, that a developer can just do.",
      about:
        "Writes the plan as numbered phase files. Each phase is a checklist of tasks small enough to just do, with the details a builder needs right there. This is the file the build step works from, and the thing a later session can pick up cold.",
    },
  }),
  skill({
    skill: "plan2code-3-implement",
    workflow: "implement",
    label: "Building",
    name: "Implement",
    pose: "implement",
    builds: true, phased: true, metered: false, templates: false,
    weight: null, started: null, ran: null, resume: "overview",
    subagents: BUILD_HELPERS,
    review: "plan2code-3-implement-review",
    loop: "plan2code-loop",
    states: ["documented", "building"], marksNext: true,
    greyed: BUILD_GREYED,
    card: {
      group: "pipeline",
      chip: "Step 3",
      spec: true,
      title: "Implement",
      icon: "implement",
      blurb: "Builds the next phase, task by task, then reviews it, with your sign-off at the end.",
      about:
        "Builds the next phase of the spec. Tasks get checked off one by one, with progress and the occasional decision landing on this page as it goes. With Review ticked, a fresh pass then hunts for problems in exactly what changed and you pick what gets fixed. It ends with a report of what was built and a sign-off card you approve before the phase counts as done.",
    },
  }),
  skill({
    skill: "plan2code-3-implement-review",
    workflow: "implement-review",
    label: "Building + review",
    name: "Implement + Review",
    pose: "implement",
    builds: true, phased: true, metered: false, templates: false,
    weight: null, started: null, ran: null, resume: "overview",
    subagents: BUILD_HELPERS,
    states: ["documented", "building"], marksNext: true,
    greyed: BUILD_GREYED,
    // No card of its own: Implement's card launches it when Review is ticked.
    card: null,
  }),
  // The desktop app's Implementation Loop: not a skill. It has no SKILL.md
  // and no console workflow; it drives Implement (or Implement + Review) once
  // per phase, each in a fresh agent. No card of its own: the entry exists for
  // its availability facts only (`appOnly`, `states`, `greyed`), and
  // Implement's Loop box opens its setup screen.
  skill({
    skill: "plan2code-loop",
    workflow: null,
    appOnly: true,
    label: "Implementation Loop",
    name: "Implementation Loop",
    pose: null,
    builds: false, phased: false, metered: false, templates: false,
    weight: null, started: null, ran: null, resume: null,
    subagents: null,
    states: ["documented", "building"],
    greyed: BUILD_GREYED,
    card: null,
  }),
  // The desktop app's Review Loop: review and fix rounds over a finished
  // change, each round checked by a fresh reviewer. No card of its own: the
  // entry exists for its availability facts only (`appOnly`, `states`,
  // `greyed`), and Review's Loop box opens its setup screen, which picks the
  // scope.
  skill({
    skill: "plan2code-review-loop",
    workflow: null,
    appOnly: true,
    label: "Review Loop",
    name: "Review Loop",
    pose: null,
    builds: false, phased: false, metered: false, templates: false,
    weight: null, started: null, ran: null, resume: null,
    subagents: null,
    states: "any",
    greyed: null,
    card: null,
  }),
  skill({
    skill: "plan2code-4-finalize",
    workflow: "finalize",
    label: "Wrapping up",
    name: "Finalize",
    pose: "finalize",
    builds: false, phased: false, metered: true, templates: false,
    weight: 1, started: "Finalize started", ran: "Finalize run", resume: "overview",
    subagents: "Run Step 2.5's final review analysis in one fresh helper briefed only with the spec and the feature's change set (references/reviewer-brief.md); verify every finding yourself before you report. Keep the audit, every question, the fixes and the archive with you. At standard strength or above (strongest when the feature touches security, auth or data), high effort.",
    states: ["built"], marksNext: true,
    greyed: { default: "Needs a spec that is fully built", "next-slice": SLICE_REASON },
    card: {
      group: "pipeline",
      chip: "Step 4",
      spec: true,
      title: "Finalize",
      icon: "finalize",
      blurb: "Checks the work, writes the summary, files the specs away and suggests the commit message.",
      about:
        "The closer. Checks every task against the spec, makes sure the build actually works, writes the summary into overview.md, updates the project docs, and suggests the commit message. Run it when the feature is done. It leaves the project tidy behind it.",
    },
  }),
  skill({
    skill: "plan2code-quick-task",
    workflow: "quick-task",
    label: "Quick task",
    name: "Quick task",
    pose: "quick-task",
    builds: true, phased: false, metered: true, templates: true,
    weight: 1, started: "Quick task started", ran: "Quick task built", resume: null,
    subagents: "Use helpers for side lookups, such as reading unfamiliar code or checking documentation, while you make the change yourself. Side lookups at light strength, low effort.",
    states: "any",
    greyed: null,
    card: {
      group: "extra",
      chip: "Utility",
      title: "Quick task",
      icon: "quick-task",
      blurb: "Too small for the full process? A quick plan, then it just builds it.",
      about:
        "A fix, a tweak, a small feature. Not worth a spec folder. Describe it, confirm the one-line plan, and it builds it right there, with a report at the end. The fast lane for work the full process would over-plan.",
    },
  }),
  skill({
    skill: "plan2code-review",
    workflow: "review",
    label: "Review",
    name: "Review",
    pose: "review",
    builds: false, phased: false, metered: true, templates: false,
    weight: 2, started: "Review started", ran: "Code review run", resume: null,
    subagents: "Run the review's analysis in one fresh helper briefed only with the spec and the change set (references/reviewer-brief.md); verify every finding yourself before you report. At standard strength or above (strongest for branch or full scope), high effort.",
    loop: "plan2code-review-loop",
    states: "any",
    greyed: null,
    card: {
      group: "extra",
      chip: "Utility",
      title: "Review",
      icon: "review",
      blurb: "A second opinion on the changes. Problems ranked, and you pick what gets fixed.",
      about:
        "A fresh-eyes pass over what changed: bugs, gaps, and the things the builder was too close to see. Problems come back ranked with a suggestion each, you pick which ones get fixed, and it fixes them.",
    },
  }),
  skill({
    skill: "plan2code-xray",
    workflow: "xray",
    label: "X-ray",
    name: "X-ray",
    pose: "xray",
    builds: false, phased: false, metered: true, templates: false,
    weight: 1, started: "X-ray started", ran: "X-ray run", resume: null,
    subagents: "Use helpers for the reading both modes lean on: explain mode's area files and history leads, and rough-spots mode's top candidates, one helper per area or candidate. Keep the judgment, the citations, the ranking, the pick and every question with you. Lookups at light strength, low effort.",
    states: "any",
    greyed: null,
    card: {
      group: "extra",
      chip: "Utility",
      title: "Codebase X-ray",
      icon: "xray",
      blurb: "Explain how and why an area works, or find the rough spots worth fixing.",
      about:
        "Two ways into code you did not write. Explain an area: how it works, step by step, and why it is that way, citing the files and the commits and pull requests behind it. Or find the rough spots: files that always change together, thin layers, tangled boundaries and busy code with no tests, ranked with a concrete example each. You tick the ones worth fixing and they become a brief for Pathfinder or Plan. It never changes code.",
    },
  }),
  skill({
    skill: "plan2code-diagnose",
    workflow: "diagnose",
    label: "Diagnosing",
    name: "Diagnose",
    pose: "diagnose",
    builds: false, phased: false, metered: true, templates: false,
    weight: 1, started: "Diagnose started", ran: "Diagnose run", resume: null,
    subagents: "Use helpers for side lookups while you narrow: the code path a suspect change touches, a suspect function's callers, and the docs behind the failing behavior. Keep the reproduction, any bisect, the cause judgment and every question with you. Lookups at light strength, low effort.",
    states: "any",
    greyed: null,
    card: {
      group: "extra",
      chip: "Utility",
      title: "Diagnose a bug",
      icon: "diagnose",
      blurb: "Find a bug's cause and write it up, without fixing it.",
      help: "Finds a bug's cause and writes it up without fixing it, ready to hand to Quick Task or Plan.",
      about:
        "Something is broken and nobody knows why. Diagnose asks what goes wrong and how to see it, then builds a command that fails on the bug before it forms a theory. It narrows the cause down to a file and a function, says how sure it is, and sizes the fix. The write-up lands in a spec folder, and the dashboard then offers Quick Task to fix it, or Plan when the fix is big. It never changes code.",
    },
  }),
  skill({
    skill: "plan2code-pr-prep",
    workflow: "pr-prep",
    label: "PR prep",
    name: "PR Prep",
    pose: "pr-prep",
    builds: false, phased: false, metered: true, templates: false,
    weight: 1, started: "PR Prep started", ran: "PR Prep run", resume: null,
    subagents: "Use helpers to read the files behind changes no test map row covers, and to draft the Changes by area section of the description. Keep the check plan, the runs, the verdict and every question with you. Light strength, low effort.",
    states: "any",
    greyed: null,
    card: {
      group: "extra",
      chip: "Utility",
      title: "Get a PR ready",
      icon: "pr-prep",
      blurb: "Runs the checks your branch needs, says if it is ready, and writes the PR description.",
      help: "Picks and runs the checks a branch needs, gives a readiness verdict and writes a PR description to copy.",
      about:
        "Before you open a pull request. PR Prep reads what changed on the branch and picks the checks that cover it from the project's test map (or from its config files when there is no map), each with a reason. You untick what to skip, then it runs the rest and says Ready, Ready with notes or Not ready. It writes a PR description to copy, following the repo's template when there is one, and gives the link to open the PR. It never commits, pushes or opens the PR for you.",
    },
  }),
  skill({
    skill: "plan2code-test",
    workflow: "test",
    label: "Testing",
    name: "Test",
    pose: "test",
    builds: false, phased: false, metered: true, templates: false,
    weight: 1, started: "Test started", ran: "Test run", resume: null,
    subagents: "Use helpers to read the nearest tests and runner configs for each runner group. Keep the gaps, the plan, the style block, every question and the writing of tests with you. Light strength, low effort.",
    states: "any",
    greyed: null,
    card: {
      group: "extra",
      chip: "Utility",
      title: "Write missing tests",
      icon: "test",
      blurb: "Finds code with no tests and writes them in your project's own style.",
      help: "Finds untested files, shows a test plan in the project's style, then writes and runs unit and integration tests.",
      about:
        "When parts of the code have no tests. Test asks where to look (the branch's changes, one folder or the whole project) and finds the files no test covers, and offers a real coverage run when the project already has a coverage tool. It shows a plan that opens with how this project writes tests, so the new tests match the old ones, then writes and runs unit and integration tests. It never changes source code: a test that finds a real bug is handed to Diagnose.",
    },
  }),
  skill({
    skill: "plan2code-dead-code",
    workflow: "dead-code",
    label: "Dead code",
    name: "Dead Code",
    pose: "dead-code",
    builds: false, phased: false, metered: true, templates: false,
    weight: 1, started: "Dead Code started", ran: "Dead Code run", resume: null,
    subagents: "Use helpers for the caller search, one batch of candidates each, returning what each searched and found, never a label. Keep the labels, the Safe call, the removals, the checks and every question with you. Light strength, low effort.",
    states: "any",
    greyed: null,
    card: {
      group: "extra",
      chip: "Utility",
      title: "Clear out dead code",
      icon: "dead-code",
      blurb: "Finds code nothing uses, says how safe each piece is to remove, and removes only what you pick.",
      help: "Finds unused code, labels each piece Safe, Check first or Warning, removes only what you pick, then runs the tests and build.",
      about:
        "For code nothing calls anymore. Dead Code uses the project's own dead-code tool when there is one (Knip, vulture, cargo check and others), or searches by itself when there is not, then checks every item for callers across the whole project. Each one gets a label: Safe to remove, Check first or Warning, with the reason. It removes only what you pick, runs the tests and build, and puts back anything that breaks them. It never commits and never installs anything.",
    },
  }),
  skill({
    skill: "plan2code-deps",
    workflow: "deps",
    label: "Update dependencies",
    name: "Update Dependencies",
    pose: "deps",
    // Not metered: the launch scores nothing, and the `deps` run event scores
    // `weight` once, posted only by a run that applies something.
    builds: false, phased: false, metered: false, templates: false,
    weight: 1, started: "Update Dependencies started", ran: "Update Dependencies run", resume: null,
    subagents: "Use helpers for the assess step, one batch of up to 8 packages of one ecosystem each (packages that move together in the same batch), reading the release notes and searching for callers, each returning one record per package, never a label. Keep the labels, the pick list, every apply, every check and every question with you. Light strength, medium effort.",
    states: "any",
    greyed: null,
    card: {
      group: "extra",
      chip: "Utility",
      title: "Update dependencies",
      icon: "deps",
      blurb: "Finds outdated packages, says how safe each update is, and applies only what you pick.",
      help: "Finds outdated dependencies, labels each update Safe, Check first or Warning, applies only what you pick in batches, then runs the install and checks.",
      about:
        "For a dependency backlog. Update dependencies scans every manifest in the project (npm, pnpm and Yarn, Cargo, pip and uv, Go and .NET), reads the release notes and checks which changed APIs your code calls. Each update gets a label: Safe, Check first or Warning, with the reason. It applies only what you pick, in batches, runs the install and your checks after each one, and puts back anything that breaks them. Updates that need code changes become a brief for Quick Task or Plan. It never commits, never edits source code and never installs a tool.",
    },
  }),
  skill({
    skill: "plan2code-ui-prototype",
    workflow: "ui-prototype",
    label: "UI prototype",
    name: "UI Prototype",
    pose: "ui-prototype",
    // The launch scores nothing (not metered, no `weight`, as Pathfinder): each
    // round drawn scores through the `ui-prototype-round` run event in meter.js.
    builds: false, phased: false, metered: false, templates: false,
    weight: null, started: null, ran: null, resume: null,
    subagents: null,
    states: "any",
    greyed: null,
    card: {
      group: "extra",
      chip: "Utility",
      spec: true,
      title: "Prototype a screen",
      icon: "ui-prototype",
      blurb: "Several versions of a screen on one page, tuned with live dials, and your pick brought back.",
      help: "Draws several versions of a screen or flow on one page with live dials; Copy and paste brings your pick back, saved into a spec only when you say.",
      about:
        "For when you want to see a screen before it gets built. UI Prototype draws several versions of a screen or flow on one page that opens in your browser. Flip between them, tune fonts, colors, spacing and feel with live dials, then press Copy and paste the result back so the next round starts from your pick. Nothing is saved into a spec until you say so, and it never changes your code.",
    },
  }),
  skill({
    skill: "plan2code-changelog",
    workflow: "changelog",
    label: "Changelog",
    name: "Changelog",
    pose: "changelog",
    builds: false, phased: false, metered: true, templates: false,
    weight: 1, started: "Changelog started", ran: "Changelog run", resume: null,
    subagents: null,
    states: "any",
    greyed: null,
    card: {
      group: "extra",
      chip: "Utility",
      title: "Changelog",
      icon: "changelog",
      blurb: "Checks the CHANGELOG version against the main branch and suggests entries for what is new.",
      about:
        "Works out the right version from the default branch, then compares your branch with the latest CHANGELOG entry and suggests the entries it is missing. You edit them before anything is written, it keeps package.json in step, and it offers to commit the result in Git. If the newest version is not released or on another branch yet, it adds to that entry instead of starting a new one.",
    },
  }),
  skill({
    skill: "plan2code-git",
    workflow: "git",
    label: "Git",
    name: "Git",
    pose: "git",
    builds: false, phased: false, metered: true, templates: false,
    weight: 1, started: "Git started", ran: "Git run", resume: null,
    subagents: null,
    states: "any",
    greyed: null,
    card: {
      group: "extra",
      chip: "Utility",
      title: "Git",
      icon: "git",
      blurb: "Branches, pull, push and commits on one board that stays open while you work.",
      help: "Branches, pull, push and commits on one board, asking before anything leaves your machine. See \"The git board\".",
      about:
        "Shows your branch, what is ahead or behind, and every local and remote branch. Switch, create, delete or clean up branches, pull (rebasing when they have split, with help on conflicts), push or publish, and commit with a clear message. It asks before every push, publish and delete, and never force-pushes.",
    },
  }),
  skill({
    skill: "plan2code-handoff",
    workflow: "handoff",
    label: "Handoff",
    name: "Handoff",
    pose: "handoff",
    builds: false, phased: false, metered: false, templates: false,
    weight: 0, started: null, ran: "Handoff written", resume: null,
    subagents: null,
    states: "any",
    greyed: null,
    card: {
      group: "extra",
      chip: "Utility",
      title: "Handoff",
      icon: "handoff",
      blurb: "Pack the current session into a document a fresh session can pick up cold.",
      about:
        "Writes down everything a new session would need, as a single document: what was decided, what is done, what is left. Use it when a conversation got long, a machine changed, or tomorrow-you deserves the context today-you has.",
    },
  }),
  // Always the last card on the dashboard (a test holds it there): the
  // dashboard draws cards in this list's order.
  skill({
    skill: "plan2code-themes",
    workflow: "themes",
    label: "Themes",
    name: "Themes",
    // Borrows UI Prototype's Planny: both are about how a screen looks.
    pose: "ui-prototype",
    builds: false, phased: false, metered: true, templates: false,
    weight: 1, started: "Themes started", ran: "Themes run", resume: null,
    subagents: null,
    states: "any",
    greyed: null,
    card: {
      group: "extra",
      chip: "Utility",
      title: "Themes",
      icon: "themes",
      blurb: "Make, preview and share looks for the console and the app.",
      help: "Makes a theme from words, one of yours, a built-in or a picture, previews it live on this page, and saves, exports or imports it. See \"Themes\".",
      about:
        "A theme sets the whole look of this page and the app's window: colors, fonts, corners, spacing, a background and art, without moving anything. Describe what you want, start from one of yours or a built-in, or attach a picture to take colors from. Drafts show live on this page, and nothing lands in your themes until you keep one. It also exports a theme to your Downloads folder and imports one someone sent you, checking it first. Pick a saved theme in User Preferences, Appearance.",
    },
  }),
  // The agent-less setup page: opened by the `plan2code` command (or the app)
  // when no agent can run. It is a workflow, not a skill: no command, no card,
  // and every list derived from FLOW_SKILLS leaves it out (no card, no command,
  // no resume, metered false). `agentless` switches off the agent-silence
  // states, the Ask and Subagents tabs, the Notebook send and most of the top
  // bar, all checked through isAgentless().
  skill({
    skill: null,
    workflow: "setup",
    agentless: true,
    label: "Agent setup",
    name: "Setup",
    pose: "setup",
    builds: false, phased: false, metered: false, templates: false,
    weight: null, started: null, ran: null, resume: null,
    subagents: null,
    states: null,
    greyed: null,
    card: null,
  }),
  // A skill the repository keeps for itself (.claude/skills/ or
  // .agents/skills/), started from the dashboard's Local skills group. The
  // launch names the folder, and the hop hands the agent that folder's
  // SKILL.md (cmd-post-wait.mjs): `generic`, so no command, no card, no
  // resume, metered false and no Subagents switch.
  skill({
    skill: null,
    workflow: "local-skill",
    generic: true,
    label: "Local skill",
    name: "a local skill",
    pose: null,
    builds: false, phased: false, metered: false, templates: false,
    weight: null, started: null, ran: null, resume: null,
    subagents: null,
    states: null,
    greyed: null,
    card: null,
  }),
  skill({
    skill: "plan2code",
    workflow: "dashboard",
    label: "Dashboard",
    name: "the dashboard",
    pose: null,
    builds: false, phased: false, metered: false, templates: false,
    weight: null, started: null, ran: null, resume: null,
    subagents: null,
    states: null,
    greyed: null,
    card: null,
  }),
]);

// The entries that are skills with a workflow, in SKILLS order: what every
// list derived from the workflows is built from (an `appOnly` card is not one).
export const FLOW_SKILLS = Object.freeze(SKILLS.filter((s) => !s.appOnly));

const BY_WORKFLOW = new Map(FLOW_SKILLS.map((s) => [s.workflow, s]));
// Entries with no skill (the agent-less setup page, a local skill) are not
// looked up by one.
const BY_SKILL = new Map(FLOW_SKILLS.filter((s) => s.skill).map((s) => [s.skill, s]));

// Every workflow name the console knows, in SKILLS order.
export const WORKFLOWS = Object.freeze(FLOW_SKILLS.map((s) => s.workflow));

/** Whether a name is one of WORKFLOWS (`open --workflow`, `handoff new --workflow`). */
export function isWorkflow(name) {
  return typeof name === "string" && BY_WORKFLOW.has(name);
}

/** The entry for a workflow ("implement"), or null. */
export function skillFor(workflow) {
  return BY_WORKFLOW.get(workflow) || null;
}

/** The entry for an installed skill's name ("plan2code-3-implement"), or null. */
export function skillByName(name) {
  return BY_SKILL.get(name) || null;
}

export const isBuild = (workflow) => Boolean(skillFor(workflow)?.builds);
export const isPhased = (workflow) => Boolean(skillFor(workflow)?.phased);
export const isMetered = (workflow) => Boolean(skillFor(workflow)?.metered);
export const takesTemplates = (workflow) => Boolean(skillFor(workflow)?.templates);
/** A session with no agent behind it: silence states, Ask and helpers stay off. */
export const isAgentless = (workflow) => Boolean(skillFor(workflow)?.agentless);
/** A workflow with an agent but no skill of its own: it runs the skill file its launch names. */
export function isGeneric(workflow) {
  return Boolean(skillFor(workflow)?.generic);
}

/** The Subagents switch's instruction for a workflow, or null when it is not offered. */
export function subagentsFor(workflow) {
  return skillFor(workflow)?.subagents || null;
}

/** The badge a workflow wears, or null for one the console does not know. */
export function labelFor(workflow) {
  return skillFor(workflow)?.label || null;
}
