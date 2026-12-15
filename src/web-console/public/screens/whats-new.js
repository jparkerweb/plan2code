// Plan2Code Web Console - the What's New dialog: once per update, on the
// dashboard, the highlights of every release since the version this person
// last saw (whatsNewPlan() in ../whats-new.js decides). Closing it by any
// route saves looks.whatsNewSeen, so it never shows twice for one version;
// the first-run Welcome marks the version seen too (markVersionSeen), so a
// new person gets the Welcome and not both. Help's "See what's new" reopens
// the latest note. The browser page and the desktop app's window share it,
// since the app wears this page.

import { looks, looksReady, saveLooks } from "../looks.js";
import { finish, isDashboard } from "../selectors.js";
import { el, lightDismiss, releasesLink } from "../render.js";
import { hooks, page } from "../state.js";
import { WHATS_NEW_ACTIONS, latestNotes, whatsNewPlan } from "../whats-new.js";

const $ = (id) => document.getElementById(id);

// The running console's version, read once (GET /version); null when the
// server has none to give, and asked again on the next visit after a failure.
let versionRead = null;
function currentVersion() {
  versionRead ??= fetch("version", { cache: "no-store" })
    .then((res) => (res.ok ? res.json() : {}))
    .then((body) => (typeof body.version === "string" ? body.version : null))
    .catch(() => null)
    .then((version) => {
      if (!version) versionRead = null;
      return version;
    });
  return versionRead;
}

// Decided once per page: after the dialog has shown (or the version was
// marked) nothing asks again until the next load. `quiet` is set when the
// Welcome showed on this page, which speaks for this version itself.
let decided = false;
let deciding = false;
let quiet = false;
// The version the open dialog is about, marked seen when it closes.
let showingFor = null;

// Whether the page is in a state to show a dialog of its own: the dashboard,
// past the wake-up, nothing finished and no other dialog open.
const canShow = () => looksReady && page.S && isDashboard() && !finish() && !page.wake && !document.querySelector("dialog[open]");

// Called wherever the Welcome may be (help-dialog.js maybeWelcome(), once the
// Welcome has been seen): show the note, mark the version quietly, or nothing.
export function maybeWhatsNew() {
  if (decided || deciding || quiet || looks.welcomeSeen !== true || !canShow()) return;
  deciding = true;
  currentVersion()
    .then((current) => {
      if (decided || quiet || !current || !canShow()) return;
      const plan = whatsNewPlan({ seen: looks.whatsNewSeen, welcomeSeen: looks.welcomeSeen === true, current });
      if (plan.mark) {
        decided = true;
        markSeen(current);
      } else if (plan.show) {
        decided = true;
        openWhatsNew(plan.show, current);
      } else {
        decided = true;
      }
    })
    .finally(() => {
      deciding = false;
    });
}

// The Welcome closed: this version's news is the Welcome's, so mark it seen
// and keep the dialog away for the rest of this page.
export function markVersionSeen() {
  quiet = true;
  currentVersion().then((current) => {
    if (current) markSeen(current);
  });
}

function markSeen(version) {
  if (looks.whatsNewSeen === version) return;
  looks.whatsNewSeen = version;
  saveLooks();
}

// Help's "See what's new": the latest release line's notes up to the running
// version (a patch's note with its minor release's).
export function openWhatsNewFromHelp() {
  currentVersion().then((current) => {
    const entries = latestNotes(current);
    if (!entries.length) return;
    if ($("help-modal").open) $("help-modal").close();
    openWhatsNew(entries, current);
  });
}

/* ------------------------------------------------------------ drawing */

function openWhatsNew(entries, current) {
  showingFor = current || null;
  const single = entries.length === 1;
  $("whats-new-title").textContent = single ? entries[0].title : "Since you last looked";
  document.querySelector("#whats-new-modal .whats-new-kicker").textContent = single
    ? `What's new in Plan2Code ${entries[0].version}`
    : `What's new: ${entries.length} updates`;
  const sections = entries.map((entry) => {
    const section = el("section", "whats-new-release");
    if (!single) section.append(el("h3", "whats-new-version", `${entry.version}: ${entry.title}`));
    const list = el("ul", "whats-new-items");
    for (const item of entry.items) {
      const li = el("li", "whats-new-item");
      li.append(el("strong", null, item.title), el("p", null, item.text));
      const label = item.action && WHATS_NEW_ACTIONS[item.action];
      if (label) {
        const b = el("button", "btn sm whats-new-action", label);
        b.type = "button";
        b.dataset.action = item.action;
        li.append(b);
      }
      list.append(li);
    }
    section.append(list);
    return section;
  });
  $("whats-new-body").replaceChildren(...sections);
  $("whats-new-body").scrollTop = 0;
  $("whats-new-all").replaceChildren(releasesLink("All release notes"));
  const slot = $("whats-new-bot");
  if (!slot.firstElementChild && $("planny")) {
    const bot = $("planny").cloneNode(true);
    bot.removeAttribute("id");
    bot.setAttribute("class", "planny is-done v1");
    slot.append(bot);
  }
  const dlg = $("whats-new-modal");
  if (!dlg.open) dlg.showModal();
  $("whats-new-done").focus();
}

export function wireWhatsNew() {
  const dlg = $("whats-new-modal");
  lightDismiss(dlg);
  $("whats-new-done").addEventListener("click", () => dlg.close());
  dlg.addEventListener("close", () => {
    if (showingFor) markSeen(showingFor);
    showingFor = null;
    const about = $("btn-about");
    if (about && !document.querySelector("dialog[open]")) about.focus();
  });
  // Pick a theme: the first-run setup, straight on Light or dark.
  $("whats-new-body").addEventListener("click", (e) => {
    const b = e.target.closest && e.target.closest(".whats-new-action");
    if (!b) return;
    dlg.close();
    if (b.dataset.action === "setup") hooks.openWelcome({ offerSetup: true, at: "mode" });
  });
}
