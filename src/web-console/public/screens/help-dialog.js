// Plan2Code Web Console - the Help dialog and the first-run Welcome (named so it is never confused with the pure help.js).

import { looksReady, looks, saveLooks } from "../looks.js";
import { skyStars, themeSky } from "../art.js";
import { hooks, page } from "../state.js";
import { isDashboard, finish, agentAdrift, agentClosed } from "../selectors.js";
import { releasesLink, el, copyButton, lightDismiss } from "../render.js";
import { HELP_TABS, helpGroupStart, helpTabFor } from "../help.js";
import { wireTabs } from "../tabs.js";
import { CATALOG_GROUPS, SKILL_CATALOG } from "../answers.js";
import { DEFAULT_THEME_ID } from "../themes.js";

const $ = (id) => document.getElementById(id);

// The first dashboard a person ever sees gets a Welcome dialog. Closing it by
// any route (button, Esc, backdrop) saves looks.welcomeSeen, which rides in
// looks.json like every other preference. Waits out the wake-up animation and
// never lands on top of another open dialog. A person who has never picked a
// theme (still on Default) is offered the first-run setup after the hello.
// Once the Welcome has been seen, the same moments may bring What's New after
// an update (screens/whats-new.js, through a hook).
export function maybeWelcome() {
  if (!looksReady || !page.S || !isDashboard() || finish() || page.wake) return;
  if (looks.welcomeSeen === true) {
    hooks.maybeWhatsNew();
    return;
  }
  if (document.querySelector("dialog[open]")) return;
  openWelcome({ offerSetup: looks.themeId === DEFAULT_THEME_ID });
}

// Under the app the agent runs in the window's terminal panel, not a terminal.
function renderWelcomeTerminalHelp() {
  if (!page.inApp) return;
  $("welcome-terminal-text").textContent = "If the page goes quiet, your agent may be asking permission in the terminal panel.";
}

// Help's Show the welcome again offers the setup too, so a person can walk
// through it again; What's New's Pick a theme opens it on a step (`at`).
export function openWelcome({ offerSetup = true, at } = {}) {
  renderWelcomeTerminalHelp();
  // The steps are screens/welcome-setup.js's, reached through a hook since a
  // screen never imports another.
  const focusTarget = hooks.startWelcome({ offerSetup, at });
  if ($("help-modal").open) $("help-modal").close();
  const slot = $("welcome-bot");
  if (!slot.firstElementChild) {
    const bot = $("planny").cloneNode(true);
    bot.removeAttribute("id");
    bot.setAttribute("class", "planny is-point v1");
    slot.appendChild(bot);
  }
  paintWelcomeSky();
  const dlg = $("welcome-modal");
  if (!dlg.open) dlg.showModal();
  focusTarget.focus();
}

// The Welcome poster's sky. Default's is six still dots in the markup; a theme
// with a sky of its own turns it into a sky like the dock's, its particles
// drawn in the theme's shapes and moved by its motion (/theme.css), small and
// slow to suit the poster. Back on Default, the six dots return.
function paintWelcomeSky() {
  const host = document.querySelector("#welcome-modal .welcome-sky");
  if (!host) return;
  const sky = themeSky();
  if (sky && sky.themed) {
    const flight = document.createElement("div");
    flight.className = "sky welcome-flight";
    flight.append(...skyStars({ count: 14, hotEvery: 5, dur: [6, 14], y: [6, 70], size: [2, 3] }, sky));
    host.replaceChildren(flight);
  } else if (host.querySelector(".welcome-flight")) {
    host.replaceChildren(...Array.from({ length: 6 }, () => document.createElement("i")));
  }
}

// Whether the two halves are actually talking, in the one place someone goes
// when they are asking that question. Written on open rather than kept live,
// because a line that rewrites itself under a reader is worse than a stale one
// they can close and reopen.
function renderAbout() {
  const line = $("about-live");
  line.className = "about-live";
  if (finish()) {
    line.textContent = "Right now: the session is finished, and the command above is all that is left to do.";
  } else if (page.gone) {
    line.classList.add("is-bad");
    line.textContent = page.inApp
      ? "Right now: this page cannot reach that program. Either it has stopped, or the machine went to sleep. The app's own bar notices and offers to reconnect it."
      : "Right now: this page cannot reach that program. Either it has stopped, or the machine went to sleep. The link from the terminal will bring it back.";
  } else if (agentClosed()) {
    line.classList.add("is-bad");
    line.textContent = "Right now: this page is fine, but the agent has closed, so nothing can answer it. Press New Session in the app's bar to start a fresh one.";
  } else if (agentAdrift()) {
    line.classList.add("is-bad");
    line.textContent = page.inApp
      ? "Right now: this page is fine, but Plan2Code has not checked in for a few minutes. Have a look at the terminal panel; it may have finished its turn, hit an error, or be waiting on you there. If it is idle, press continue web console in the line beside Planny to wake it."
      : "Right now: this page is fine, but Plan2Code has not checked in for a few minutes. Have a look at the terminal; it may have finished its turn, hit an error, or be waiting on you there. If it is idle, type continue web console there to wake it.";
  } else {
    line.classList.add("is-good");
    line.textContent = "Right now: both halves are talking to each other.";
  }
}

// Under the app, a new release is the bar's one click, Update and restart;
// the command stays as the fallback, run outside the terminal panel, and the
// restart is the app's, not a new /plan2code; a skills/app mismatch is the
// bar's one-click Update skills (see docs/desktop-app.md). Patched once, the
// first time Help opens, since page.inApp never changes for the session's life.
function renderUpdateHelp() {
  if (!page.inApp) return;
  $("help-update-text").replaceChildren(
    "When a newer Plan2Code release is out, the dashboard shows ",
    el("strong", null, "Update available"),
    " at the top and the app's top bar shows ",
    el("strong", null, "Update available"),
    " with ",
    el("strong", null, "Update and restart"),
    ", which installs the new release and reopens the app on the same project. If that fails, run ",
    el("code", null, "plan2code update"),
    " in a terminal outside the app (not its terminal panel), then close the app and open it again. When the app and the installed skills fall out of step, the bar offers ",
    el("strong", null, "Update skills"),
    " instead, which brings them level in one click."
  );
}

// Same reasoning as ending.js's own close guide: the command still works
// under the app (its terminal panel runs the agent itself), just not in "a
// new conversation" that does not exist there.
function renderFinishingHelp() {
  if (!page.inApp) return;
  $("help-finishing-command-text").replaceChildren(
    "Press ",
    el("strong", null, "Copy"),
    ", then paste the command into the terminal panel below. When the next step is another Plan2Code step, the command already ends with ",
    el("code", null, "--web"),
    ", which asks Plan2Code to open this page again, so you carry on here rather than in the terminal panel."
  );
}

// Two more Finishing explainers that describe behavior already reworded for
// the app elsewhere (renderDashboardOffer's gone branch, the meter-fresh
// popover): kept in sync here so Help never teaches the classic-only version
// of something the screen itself no longer does under the app.
function renderFinishingDashboardHelp() {
  if (!page.inApp) return;
  $("help-finishing-dashboard-text").replaceChildren(
    "A finished screen (never a stopped one) has a ",
    el("strong", null, "Back to the dashboard"),
    " button, and ",
    el("strong", null, "Dashboard"),
    " in the top bar stays where it was and does the same. It turns this page back into the cards, in the same conversation, so the next step starts right here. Where Stop was, a quiet Finished or Stopped says how the session ended. On a stopped screen, or once the session has closed, Dashboard is grayed, and pressing it says why and what to do instead. Plan2Code listens for it for as long as the session is open. Once the session has closed, the app's own bar notices and offers to reconnect it, no command needed."
  );
}

function renderFinishingContinueHelp() {
  if (!page.inApp) return;
  $("help-finishing-continue-text").replaceChildren(
    "When the next step is another Plan2Code step, the Next step block also has a ",
    el("strong", null, "Continue here"),
    " button. It starts that step in this same conversation, the way a dashboard card would, with this page turning into the new step. It goes away once the session meter is red, because a long conversation is the reason to start a fresh one: press New Session at the top of the window instead."
  );
}

// The Troubleshooting tab's own "getting a new link" recovery flow: classic
// only, since it ends with a command that prints a fresh browser link. Under
// the app there is no link to print or open: the bar's next-step slot and its
// Reconnect the console (app.js) already notice and bring the page back.
function renderStuckReconnectHelp() {
  if (!page.inApp) return;
  $("help-stuck-not-connected-ref").textContent = "the app's own bar notices and offers to reconnect it";
  $("help-stuck-table-reconnect-text").textContent = "The app's own bar notices and offers Reconnect the console.";
  $("help-stuck-reconnect-title").textContent = "Reconnecting";
  $("help-stuck-reconnect-text").textContent =
    "To get it back, press Reconnect the console in the app's own bar (it tries on its own first). Everything you typed, sent or not, is still there.";
  // Not just .hidden: .handoff-command's own display:flex outranks the
  // default [hidden] rule, so the element comes out of the DOM instead.
  $("help-stuck-reconnect-command").remove();
}

// A handoff's "Copy for a new conversation" button is for carrying work to
// a wholly separate agent (another machine, another terminal); under the app
// that still works, but "a new conversation" is this one's own wording for
// what New Session does, so name that instead to avoid sounding like a
// second, missing feature.
function renderHandoffCopyHelp() {
  if (!page.inApp) return;
  $("help-handoff-copy-text").replaceChildren(
    "A ",
    el("strong", null, "Handoff"),
    " is a note on where the work stands. It is left when you stop a step with a handoff, by the Handoff skill, or by New Session. It shows as a dashed chip after the specs. Pick one and the cards give way to a preview with its Next task and four buttons: ",
    el("strong", null, "Pick it up here"),
    " starts the step the preview names, ",
    el("strong", null, "Read it all"),
    " shows the whole note, ",
    el("strong", null, "Copy for another session"),
    " puts a ready prompt on the clipboard, for pasting into the terminal panel after a New Session or anywhere else you carry the work, and ",
    el("strong", null, "Delete"),
    " removes it. A picked-up handoff drops off the list, but stays in ",
    el("code", null, "~/.plan2code/handoffs/"),
    " until the 30-day sweep."
  );
}

// The Ask tab's "carry away" prompt is meant to start a genuinely fresh,
// separate task: under the app that means pasting it into the terminal panel
// after a New Session, not into "a new conversation" that does not exist there.
function renderAskPromptHelp() {
  if (!page.inApp) return;
  $("help-ask-prompt-text").replaceChildren(
    "When what you ask is really a new task, or you ask for a prompt, the answer ends with a ready-to-paste prompt in a box with a ",
    el("strong", null, "Copy"),
    " button. Press New Session for a clean context, then paste it into the terminal panel: it names the skill to use and the files to read, so nothing said here needs repeating."
  );
}

// Matches ending.js's own renderStopping, which already says "paste into the
// terminal panel" under the app instead of "a new conversation".
// The Planny-poses catalog's own "Done" entry said the same "close the tab":
// there is no tab under the app, only the one window.
function renderPlannyDoneHelp() {
  if (!page.inApp) return;
  $("help-planny-done-text").textContent = "A green star and both arms up. The session is finished. You can close the window.";
}

function renderFinishingStopHelp() {
  if (!page.inApp) return;
  $("help-finishing-stop-text").replaceChildren(
    el("strong", null, "Stop"),
    ", at the top, ends the session and saves your place. Any answers you have ready go with it, and Plan2Code gives you a command to pick up where you left off, to paste into the terminal panel."
  );
}

// A phrase that reads differently under the app carries its app wording in
// `data-app`, and the browser wording stays in the markup as it was. Whole
// paragraphs that differ are `.for-app` / `.for-browser` siblings instead,
// switched by help.css. Plain text only: anything with markup in it is a pair.
function renderAppWording(root) {
  if (!page.inApp) return;
  for (const node of root.querySelectorAll("[data-app]")) node.textContent = node.getAttribute("data-app");
}

let helpBuilt = false;
// The tabs, wired by tabs.js once the content is built.
let helpTabs = null;

async function renderHelpVersion() {
  const slot = $("help-version");
  try {
    const res = await fetch("version", { cache: "no-store" });
    const { version } = res.ok ? await res.json() : {};
    slot.replaceChildren(...(version ? [releasesLink("Plan2Code v" + version)] : []));
    slot.hidden = !version;
  } catch {
    slot.hidden = true;
  }
}

const HELP_MOODS = [
  ["point", "Your turn"],
  ["work", "Working"],
  ["happy", "All caught up"],
  ["done", "Done"],
  ["adrift", "Not running"],
  ["gone", "Not connected"],
];

// The help content waits in its <template> until the first time ? is pressed,
// so none of it costs the first paint. The tab buttons come from HELP_TABS.
function buildHelp() {
  const content = $("help-content").content.cloneNode(true);
  const modal = $("help-modal");
  const tabs = $("help-tabs");
  const panels = $("help-panels");
  // In the dialog itself, so every <use href="#hi-..."> resolves.
  modal.appendChild(content.querySelector(".help-icons"));
  for (const panel of content.querySelectorAll("section.help-panel")) panels.appendChild(panel);
  // Tab 3 shows the real Planny in each mood, cloned the way the dashboard's
  // confirm pane does, so the moods can never drift from the drawing.
  const moods = panels.querySelector(".help-moods-row");
  for (const [mood, label] of HELP_MOODS) {
    const bot = $("planny").cloneNode(true);
    bot.removeAttribute("id");
    bot.setAttribute("class", `planny is-${mood} v0 help-mood-bot`);
    bot.setAttribute("aria-hidden", "true");
    const cell = el("div", "help-mood");
    cell.appendChild(bot);
    cell.appendChild(el("span", null, label));
    moods.appendChild(cell);
  }
  // The dashboard topic lists the cards from the catalog, grouped and in the
  // dashboard's order, so Help can never name a card the dashboard lacks.
  // A card's help line, when it has one, says more than its blurb.
  const cards = panels.querySelector(".help-cards");
  for (const g of CATALOG_GROUPS) {
    const head = el("p");
    head.appendChild(el("strong", null, g.title));
    const list = el("ul");
    for (const e of SKILL_CATALOG.filter((x) => x.group === g.id)) {
      const li = el("li");
      const strong = el("strong", null, e.title + ".");
      if (e.icon) {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("class", "help-card-icon");
        svg.setAttribute("aria-hidden", "true");
        const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
        use.setAttribute("href", "#ci-" + e.icon);
        svg.appendChild(use);
        strong.prepend(svg);
      }
      li.appendChild(strong);
      li.appendChild(document.createTextNode(" " + (e.help || e.blurb)));
      // The app-only pointer (Review's line about the Review Loop), shown in the app.
      if (e.appNote && page.inApp) li.appendChild(el("span", "help-app-note", " " + e.appNote));
      list.appendChild(li);
    }
    cards.append(head, list);
  }
  for (const row of panels.querySelectorAll("[data-copy]")) {
    const code = row.querySelector("code");
    row.appendChild(copyButton(code.textContent, "btn sm handoff-copy", code));
  }
  helpTabs = wireTabs({
    tabs: HELP_TABS,
    list: tabs,
    panels,
    prefix: "help",
    tabClass: "help-tab",
    groupStart: helpGroupStart,
    groupClass: "help-tab-group",
    renderTab: (t, btn) => {
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("class", "help-tab-icon");
      svg.setAttribute("aria-hidden", "true");
      const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
      use.setAttribute("href", "#hi-" + t.id);
      svg.appendChild(use);
      btn.appendChild(svg);
      btn.appendChild(el("span", null, t.label));
    },
    onSelect: () => {
      $("help-panels").scrollTo(0, 0);
    },
  });
  // The filter box: a topic stays when every word typed is in its label or its
  // panel's text (the panels are all in the page once Help is built).
  const filterBox = $("help-filter");
  filterBox.addEventListener("input", () => {
    const words = filterBox.value.toLowerCase().split(/\s+/).filter(Boolean);
    const shown = helpTabs.filter(
      words.length
        ? (t) => {
            const text = (t.label + " " + (panels.querySelector(`[data-tab="${t.id}"]`)?.textContent || "")).toLowerCase();
            return words.every((w) => text.includes(w));
          }
        : null
    );
    $("help-filter-empty").hidden = shown > 0;
  });
  // From the filter box, the down arrow steps into the topics that are left.
  filterBox.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowDown") return;
    const first = helpTabs.shown()[0];
    if (!first) return;
    e.preventDefault();
    $("help-tab-" + first.id).focus();
  });
  helpBuilt = true;
}

export function selectHelpTab(id) {
  helpTabs.select(id);
}

export function openHelp() {
  if (!helpBuilt) {
    buildHelp();
    renderAppWording($("help-panels"));
    renderUpdateHelp();
    renderFinishingHelp();
    renderFinishingDashboardHelp();
    renderFinishingContinueHelp();
    renderStuckReconnectHelp();
    renderAskPromptHelp();
    renderFinishingStopHelp();
    renderPlannyDoneHelp();
    renderHandoffCopyHelp();
  }
  // A filter left typed in a closed Help would hide the topic it opens on.
  const filterBox = $("help-filter");
  if (filterBox.value) {
    filterBox.value = "";
    helpTabs.filter(null);
    $("help-filter-empty").hidden = true;
  }
  const id = helpTabFor({
    view: page.view,
    dashboard: isDashboard(),
    gone: page.gone,
    adrift: agentAdrift(),
    finished: !!finish(),
    workflow: page.S && page.S.workflow,
    workspace: $("workspace-modal").open,
    meterRed: page.meterFrame?.level === "red",
  });
  selectHelpTab(id);
  renderAbout();
  renderHelpVersion();
  $("help-modal").showModal();
  $("help-tab-" + id).focus();
}

// Help opened straight on one topic, when Help has that topic; otherwise it
// stays wherever openHelp() landed.
export function openHelpOn(id) {
  openHelp();
  if (!HELP_TABS.some((t) => t.id === id)) return;
  selectHelpTab(id);
  $("help-tab-" + id).focus();
}

// Help's and Welcome's buttons and keys, and the Workspace dialog's link to Help.
export function wireHelp() {
  $("workspace-help").addEventListener("click", openHelp);
  lightDismiss($("help-modal"));
  lightDismiss($("welcome-modal"));

  $("welcome-done").addEventListener("click", () => $("welcome-modal").close());
  $("welcome-modal").addEventListener("close", () => {
    if (looks.welcomeSeen !== true) {
      looks.welcomeSeen = true;
      saveLooks();
      // A first Welcome speaks for this version: no What's New after it.
      hooks.markVersionSeen();
    }
    $("btn-about").focus();
  });
  $("help-panels").addEventListener("click", (e) => {
    if (e.target.closest && e.target.closest('[data-action="welcome"]')) openWelcome({ offerSetup: true });
    if (e.target.closest && e.target.closest('[data-action="whats-new"]')) hooks.openWhatsNewFromHelp();
  });

  $("btn-about").addEventListener("click", () => {
    openHelp();
  });
  $("help-done").addEventListener("click", () => $("help-modal").close());
  // Opened from inside the Workspace dialog, focus goes back there.
  $("help-modal").addEventListener("close", () =>
    ($("workspace-modal").open ? $("workspace-help") : $("btn-about")).focus()
  );
  $("help-modal").addEventListener("keydown", (e) => {
    // The page-wide Ctrl/Cmd+Enter already stands down while any dialog is open;
    // this keeps the key inside Help as well.
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
    }
  });
}
