// Plan2Code Console - the client's entry.
//
// index.html loads this file, and it is the only page file that starts
// anything: the start-up block at its end. Everything else only defines:
// screens/core.js (connection, the render loop, the page chrome and Send),
// the screens beside it under screens/, state.js (the shared state and the
// redraw and save hooks) and the modules next to it. A test keeps every file
// but this one loadable under plain Node, and keeps the screens from
// importing one another.
//
// Two objects on `page`, strictly separated by ownership:
//   page.S      the server's truth (state.json). Never mutated here.
//   page.local  what you have staged but not sent. Mirrored to localStorage
//               on every change, so a closed tab or a reload loses nothing.
//
// Nothing you do reaches the agent until you press Send. Everything before
// that is local and reversible. For someone who has never used a tool like
// this, that reversibility is the whole point.

import { page, onRedraw, onSave, useHooks, bootData } from "./state.js";
import {
  adopt, askSuggestions, banner, clearBanner, connect, fillSky, fitGrowBox, loadState, markSent, maybeWelcome, render, renderFooter,
  renderSidebar, renderWhere, save, startClock, startLooks, stagedPayload, syncWorkspaceScope,
  wakeHoldsChime, wireAsk, wireCards, wireChrome, wireCleanup, wireDashboard, wireDocs, wireOverview, wireEnding,
  wireActivities, wireLoopSetup, wireHelp, launchSkill, sendLearning, beginLearningSave, renderLearningRow, learningBlocked, openHelpOn, openLoopSetup, openReviewLoopSetup, wireLooks, wireNotepad, wireCanvas, wirePrefs, wireWorkspace,
  openPrefs, markSaved, confirmUnsaved, loadAgentsView, wireAgentsView, hasUnsaved, unsavedName, saveOpen, discardOpen, focusOpen,
  renderCard, send, refreshLessonsSend, loadThemePicker, themeChanged, wireThemePicker, startWelcome, wireWelcomeSetup,
  openWelcome, markVersionSeen, maybeWhatsNew, openWhatsNewFromHelp, wireWhatsNew,
} from "./screens/core.js";
import { sound } from "./sound.js";

/* ------------------------------------------------------------- start-up */

// Everything else only defines. This is the one place the page starts, in the
// order it always has: the saved looks before anything is drawn, the
// listeners and the dialogs' wiring, the watchdog and the status clock, and
// last the session itself (its first state and the stream). The draft's save
// and the few calls a screen makes into another are handed to state.js first.
onSave(save);
useHooks({
  launchSkill, sendLearning, beginLearningSave, renderLearningRow, learningBlocked, openHelpOn, openLoopSetup, openReviewLoopSetup, askSuggestions, banner, clearBanner, fitGrowBox, markSent, maybeWelcome, renderFooter, renderSidebar, renderWhere, stagedPayload, syncWorkspaceScope,
  openPrefs, markSaved, confirmUnsaved, loadAgentsView, wireAgentsView, hasUnsaved, unsavedName, saveOpen, discardOpen, focusOpen,
  renderCard, send, refreshLessonsSend, loadThemePicker, themeChanged, fillSky, startWelcome,
  openWelcome, markVersionSeen, maybeWhatsNew, openWhatsNewFromHelp,
});

const boot = bootData();
startLooks(boot);
fillSky(boot && boot.theme ? boot.theme.sky : undefined);

wireCards();
wireWorkspace();
wireHelp();
wireWelcomeSetup();
wireWhatsNew();
wireDashboard();
wireEnding();
wireLooks();
wirePrefs();
wireThemePicker();
wireCleanup();
wireDocs();
wireOverview();
wireAsk();
wireNotepad();
wireCanvas();
wireActivities();
wireLoopSetup();
wireChrome();
startClock();

// The theme's page art ends where the footer begins, so its bottom edge is not
// hidden behind the footer, and where the right panel begins (0 while that
// panel is not drawn or sits stacked under the page, as at responsive.css's
// 1080px breakpoint), so its right edge is not hidden behind it: themes/build.mjs
// insets body::before and body::after by these.
{
  const stacked = matchMedia("(max-width: 1080px)");
  const watch = (selector, property, side) => {
    const el = document.querySelector(selector);
    if (el && typeof ResizeObserver === "function") {
      new ResizeObserver(() => document.documentElement.style.setProperty(property, `${side(el)}px`)).observe(el);
    }
  };
  watch(".footer", "--footer-h", (el) => el.offsetHeight);
  watch(".aside", "--aside-w", (el) => (stacked.matches ? 0 : el.offsetWidth));
}

// Screens draw again through state.js's redraw(); the render loop answers it.
onRedraw(render);
// The state came with the page, so the real screen is drawn in this same
// task, before the browser's next paint. Only a page without it asks.
if (boot && boot.state) adopt(boot);
else await loadState();
connect();
// He is on the page already; this is the first hello. After the first draw,
// so fetching the chime never stands in front of it. A dormant wake-up plays
// the boot-up sound instead, as he powers on.
setTimeout(() => {
  if (!wakeHoldsChime) sound("sessionStart");
}, 0);

// Inside the desktop app's frame, tell the app this page drew. A frame the
// browser refused (or a server that died) never sends it, which is how the app
// tells a blocked page from a slow one. The message carries no data.
if (window.parent && window.parent !== window) {
  try {
    window.parent.postMessage({ plan2code: "console-ready" }, "*");
  } catch {
    /* no parent to tell */
  }
}
