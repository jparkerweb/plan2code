// Plan2Code Web Console - presses the agent dropped.
//
// A press the agent answers by acting (a launch, the way home, a stop, a
// finish's button, a delete, a Visual overview) is held on the page until the
// agent carries it out. When the agent collected it and then handed the turn
// back instead (pressDropped() in selectors.js), the press comes down here and
// one banner says why. Called by the core on every render and clock tick.

import { hooks, page, saveNow } from "./state.js";
import { finish, finishKey, isDashboard, pressDropped, sessionEnded } from "./selectors.js";

// A press the agent collected and then did not carry out: it came back with the
// turn handed over instead (pressDropped() in selectors.js), as when someone
// presses Esc in the terminal. The press is over, so the screen it was made on
// is live again and one line says why, rather than a ring that never stops.
// Returns whether anything came down.
export function dropPresses() {
  const l = page.local;
  let line = "";
  let dropped = false;
  const drop = (key, words) => {
    l[key] = null;
    line = words;
    dropped = true;
  };
  if (finish()) {
    // A finish ends a stop and a way home by itself (below, and renderStopping()).
    if (l.afterBuild && l.afterBuild !== "done" && !sessionEnded() && pressDropped(l.afterBuildMark)) {
      // A different finish is the agent's answer to the press: its offers start fresh.
      const same = !l.afterBuildFinish || l.afterBuildFinish === finishKey(finish());
      drop("afterBuild", same ? "Plan2Code came back without doing that. The buttons work again." : "");
      l.afterBuildFinish = null;
      l.afterBuildMark = null;
    }
  } else {
    if (l.launching && isDashboard() && pressDropped(l.launching.mark)) {
      drop("launching", `${l.launching.title} did not start. Pick it again when you are ready.`);
      // A launch that did not go through takes no Notebook tab anywhere.
      l.noteSend = null;
    }
    if (l.homeward && !isDashboard() && pressDropped(l.homeward.mark)) drop("homeward", "Plan2Code came back here instead of opening the dashboard.");
    if (l.stopping && pressDropped(l.stopping.mark)) drop("stopping", "Plan2Code came back without stopping. This session is still open.");
    // The agent's fresh menu says what became of a delete.
    if (l.deleting && pressDropped(l.deleting.mark)) drop("deleting", line);
  }
  // Only while nothing was said of the picture since the press: what the agent
  // did say is for screens/overview.js (a helper may still be drawing it).
  const asked = page.overviewAsked;
  if (asked && pressDropped(asked.mark) && asked.was === JSON.stringify(page.S.overview || null)) {
    page.overviewAsked = null;
    if (!finish()) line = line || "The picture was not drawn. Press Visual overview to ask again.";
    dropped = true;
  }
  if (!dropped) return false;
  saveNow();
  if (line) {
    const shown = hooks.banner(line, "info");
    setTimeout(() => !page.gone && hooks.clearBanner(shown), 8000);
  }
  return true;
}
