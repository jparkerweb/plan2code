// Plan2Code Web Console - What's New: the release notes the page shows once
// after an update, and the rule for when it shows. PURE, no DOM: the page
// (screens/whats-new.js) and `node --test` both import this file.
//
// WHATS_NEW holds a few hand-written highlights per release worth telling a
// person about (usually a minor release), newest first. A release with no
// entry shows nothing: its version is marked seen quietly. Keep each item to
// a title and a sentence or two in the page's plain voice; CHANGELOG.md keeps
// the full list. `action` names a button the dialog knows how to draw
// (WHATS_NEW_ACTIONS); leave it out for none.

export const WHATS_NEW = Object.freeze([
  {
    version: "3.6.0",
    title: "Canvas: boards you and your agent share",
    items: [
      {
        title: "Cards, notes, pictures and arrows",
        text: "The new Canvas button opens boards of cards, notes, pictures and arrows that you and your agent both work on, with Undo for what the agent did. The Subagents control moved into User Preferences.",
      },
      {
        title: "Boards that hold your project",
        text: "Keep a board with the project, show its docs, pictures and HTML pages on it, link boards to each other, start from a ready-made ask, or send a Notebook tab to one.",
      },
      {
        title: "Pages that say when their agent has closed",
        text: "When the agent closes, the page says so at once and offers New Session, and a button whose press went nowhere works again.",
      },
    ],
  },
  {
    version: "3.5.0",
    title: "Meet XSI (experimental), and theme drafts as pictures",
    items: [
      {
        title: "Improvements while you are away",
        text: "XSI (experimental) is an optional program that runs on a schedule, builds one idea that serves your goals and leaves it on an XSI branch for you to approve or reject. The installer asks about it, and No is the default.",
      },
      {
        title: "Theme drafts as pictures",
        text: "When the Themes skill offers drafts, each shows as a picture tile on one card. Click one and the whole page changes to it at once, so you can compare them before you keep one.",
      },
      {
        title: "A review that knows when to stop",
        text: "After fixes, a fresh helper re-checks them, and the Sign off the fixes card recommends stopping, checking only the fixes or one more round. You always decide.",
      },
      {
        title: "Large plans, one slice at a time",
        text: "Finalizing a slice now saves what is left in its own spec folder. The dashboard shows it as Next slice ready, and Plan carries on from there.",
      },
      {
        title: "See what changed before you commit",
        text: "On the Git page, click the name of a modified or renamed file to see the last commit beside the copy on disk, with the file's commit tick right there.",
      },
    ],
  },
  {
    version: "3.4.1",
    title: "A fix for linked folders on a Mac",
    items: [
      {
        title: "continue web console finds its session",
        text: "On a Mac, Devin missed the hint that picks up a waiting answer when you type continue web console, if the project sat behind a linked folder. It finds the session again now.",
      },
    ],
  },
  {
    version: "3.4.0",
    title: "Review again, and your own skills",
    items: [
      {
        title: "Review as many rounds as you like",
        text: "Every Check the fixes card has a Review again button. It reviews the same files with your fixes in, then offers the fix pick and the card again.",
      },
      {
        title: "Nothing left behind",
        text: "Findings you leave open in one round carry forward to the next, and the closing summary counts every round.",
      },
      {
        title: "Your project's own skills",
        text: "When a project keeps skills of its own in .claude/skills or .agents/skills, the dashboard and the left rail list them under Local skills and start them right there.",
      },
      {
        title: "Open a Workspace folder",
        text: "Each folder in the Workspace dialog has an Open folder button that shows it in File Explorer, Finder or your file manager.",
      },
    ],
  },
  {
    version: "3.3.0",
    title: "Themes, and a picture of the work",
    items: [
      {
        title: "Make it yours with themes",
        text: "Twenty-three built-in themes, from quiet to lively, change the page's colors, fonts and art. Each one applies the moment you click it, and User Preferences, Appearance holds them all.",
        action: "setup",
      },
      {
        title: "Make your own theme",
        text: "The Themes skill turns a few words or a picture into a theme, shows it live on the page, then saves, exports or imports it. It is the last card on the dashboard.",
      },
      {
        title: "The desktop app wears it too",
        text: "The app's bar, menus, terminal and title bar follow the theme. Ctrl+Shift+D (Cmd+Shift+D on a Mac) always brings Default back, in the app and in the browser.",
      },
      {
        title: "See the work as one picture",
        text: "The Visual overview button in the top bar has Pathfinder, Plan, Revise plan, X-ray and Diagnose draw the work as one page, saved with it and opened in your browser.",
      },
      {
        title: "News like this, once per update",
        text: "From now on, the first time you open a new version, this note says what changed. Help's first topic brings it back.",
      },
    ],
  },
]);

// The buttons an item may carry: its label. The dialog wires each one.
export const WHATS_NEW_ACTIONS = Object.freeze({ setup: "Pick a theme" });

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

// Whether a value is a plain x.y.z version.
export const isVersion = (v) => typeof v === "string" && SEMVER.test(v);

// -1, 0 or 1 as a is older than, the same as or newer than b (both x.y.z).
export function compareVersions(a, b) {
  const pa = SEMVER.exec(a).slice(1).map(Number);
  const pb = SEMVER.exec(b).slice(1).map(Number);
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  return 0;
}

// What to do on a dashboard visit, given the saved looks and the version
// running now: { show: entries[] } to open the dialog on those releases
// (newest first), { mark: true } to save `current` as seen without a word,
// or {} for nothing.
//
// - No version known, or a malformed one: nothing.
// - Seen this version or a newer one (a downgrade): nothing.
// - Never seen any: a person who has not had the Welcome yet is new, and the
//   Welcome speaks for this version (it marks it seen when closed), so
//   nothing; a person who has had it updated from before What's New existed
//   and gets the latest release line's notes only (currentLine()).
// - Seen an older one: every release after it, up to this one; none of them
//   with an entry means a quiet mark.
export function whatsNewPlan({ seen, welcomeSeen, current, list = WHATS_NEW }) {
  if (!isVersion(current)) return {};
  const known = list.filter((e) => isVersion(e.version) && compareVersions(e.version, current) <= 0);
  if (isVersion(seen)) {
    if (compareVersions(seen, current) >= 0) return {};
    const newer = known.filter((e) => compareVersions(e.version, seen) > 0);
    return newer.length ? { show: sortNewest(newer) } : { mark: true };
  }
  if (welcomeSeen !== true) return {};
  const line = currentLine(known);
  return line.length ? { show: line } : { mark: true };
}

// The notes Help's "See what's new" opens: the latest release line up to
// this one (currentLine()).
export function latestNotes(current, list = WHATS_NEW) {
  const valid = list.filter((e) => isVersion(e.version));
  return currentLine(isVersion(current) ? valid.filter((e) => compareVersions(e.version, current) <= 0) : valid);
}

// The newest note and every other note of its major.minor, newest first: a
// patch's small note (3.4.1) travels with its minor release's (3.4.0), so
// someone who missed the minor one never gets the patch's alone.
function currentLine(entries) {
  const sorted = sortNewest(entries);
  if (!sorted.length) return [];
  const line = (v) => v.split(".").slice(0, 2).join(".");
  return sorted.filter((e) => line(e.version) === line(sorted[0].version));
}

function sortNewest(entries) {
  return [...entries].sort((a, b) => compareVersions(b.version, a.version));
}
