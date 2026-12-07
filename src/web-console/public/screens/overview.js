// Plan2Code Web Console - the Visual Overview button: lit or grayed with a
// reason, its popover (a note, Draw, and Open for a picture already drawn),
// the `__overview` send, the Drawing state, and opening the finished picture
// once by itself; defines only. Never named renderOverview: docs.js already
// draws the spec's overview.md under that name.

import { docs, finish, loadPrototypes } from "../selectors.js";
import { hooks, page, redraw } from "../state.js";
import { fetchOverviewList, localTime, openAndTell } from "../overviews.js";

const $ = (id) => document.getElementById(id);

const GENERIC = "Draws the map, the plan, an X-ray answer or a diagnosis; open one of those to use it";
const ENDED = "The session has ended";

// The phrase after "Draw a visual overview of" for each picture.
const PHRASE = {
  map: "the map",
  plan: "the plan",
  "xray-explain": "this X-ray answer",
  "xray-spots": "the rough spots",
  diagnose: "the diagnosis",
};

// The X-ray doc in view: the later of `answer` and `spots`, or null.
function xrayDoc() {
  const found = docs().filter((d) => d && (d.id === "answer" || d.id === "spots"));
  return found.length ? found[found.length - 1].id : null;
}

/**
 * What the button does on this screen: { picture } when lit, { reason } when
 * grayed, or { hidden: true } on the agent-less setup page. Exported for tests.
 */
export function overviewOffer() {
  const S = page.S;
  if (!S || S.workflow === "setup") return { hidden: true };
  const flow = S.workflow;
  const ended = page.gone || Boolean(finish());
  if (flow === "pathfinder") return ended ? { reason: ENDED } : { picture: "map" };
  if (flow === "plan" || flow === "revise-plan") return ended ? { reason: ENDED } : { picture: "plan" };
  if (flow === "xray") {
    if (ended) return { reason: ENDED };
    const doc = xrayDoc();
    if (!doc) return { reason: "Comes once the X-ray answer is up" };
    return { picture: doc === "spots" ? "xray-spots" : "xray-explain" };
  }
  if (flow === "diagnose") {
    if (ended) return { reason: ENDED };
    const cause = docs().find((d) => d && d.id === "cause");
    if (!cause || !cause.saved) return { reason: "Comes once the diagnosis is saved" };
    return { picture: "diagnose" };
  }
  return { reason: GENERIC };
}

const overviewState = () => (page.S && page.S.overview && typeof page.S.overview === "object" ? page.S.overview : null);

// Drawing: asked here and not yet answered, or the agent said it is drawing.
const drawingNow = () => Boolean(page.overviewAsked) || overviewState()?.state === "drawing";

const activityLine = () => (page.S && page.S.agent && typeof page.S.agent.activity === "string" ? page.S.agent.activity.trim() : "");

export function renderOverviewButton() {
  const btn = $("btn-overview");
  const offer = overviewOffer();
  btn.hidden = Boolean(offer.hidden);
  if (offer.hidden) {
    showPop(false);
    return;
  }
  watchOverview();
  const drawing = drawingNow() && !offer.reason;
  if (offer.reason) {
    btn.setAttribute("aria-disabled", "true");
    btn.title = offer.reason;
    btn.textContent = "Visual Overview";
    btn.removeAttribute("aria-busy");
    showPop(false);
    return;
  }
  btn.removeAttribute("aria-disabled");
  if (drawing) {
    btn.textContent = "Drawing…";
    btn.setAttribute("aria-busy", "true");
    btn.title = activityLine() || "Drawing the picture";
  } else {
    btn.textContent = "Visual Overview";
    btn.removeAttribute("aria-busy");
    btn.title = "Draw a picture of " + PHRASE[offer.picture];
  }
  if (!$("overview-pop").hidden) fillPop(offer.picture);
}

/* ------------------------------------------------------------- watching */

// The last overview state seen, so a failed patch warns once and a reload
// never warns about a failure from before it.
let lastSeen;

function watchOverview() {
  const ov = overviewState();
  const key = ov ? JSON.stringify(ov) : null;
  const first = lastSeen === undefined;
  const changed = key !== lastSeen;
  lastSeen = key;
  if (!ov) return;
  if (ov.state === "failed" && changed && !first) {
    page.overviewAsked = null;
    hooks.banner(`The overview could not be drawn: ${ov.reason || "no reason was given."}`, "warn");
  }
  if (ov.state === "done" && typeof ov.drawn === "string" && ov.drawn && ov.drawn !== page.overviewOpened) {
    page.overviewOpened = ov.drawn;
    page.overviewAsked = null;
    openAndTell({ spec: page.S.specDir || "", where: ov.where, name: ov.file, drawn: ov.drawn, gaps: ov.gaps }).then(() => loadPrototypes());
  }
}

/* -------------------------------------------------------------- popover */

// The picture already drawn for this screen, newest first, from the list.
function existingFor(picture, files) {
  let names;
  if (picture === "map") names = (n) => n === "map.html";
  else if (picture === "plan") names = (n) => n === "plan.html";
  else if (picture === "diagnose") names = (n) => n === "diagnosis.html";
  else {
    const named = overviewState()?.file;
    const own = typeof named === "string" && /^xray-/.test(named) ? named : null;
    names = own && files.some((f) => f.name === own) ? (n) => n === own : (n) => /^xray-/.test(n);
  }
  return files.filter((f) => f && names(f.name)).sort((a, b) => String(b.saved).localeCompare(String(a.saved)))[0] || null;
}

let popList = [];
let popExisting = null;

function fillPop(picture) {
  const drawing = drawingNow();
  const line = $("overview-drawing");
  line.hidden = !drawing;
  if (drawing) line.textContent = "Drawing now: " + (activityLine() || "the picture");
  $("overview-draw").disabled = drawing;
  popExisting = existingFor(picture, popList);
  $("overview-existing").hidden = !popExisting;
  if (popExisting) $("overview-existing-text").textContent = `A picture drawn ${localTime(popExisting.saved)} already exists`;
}

function showPop(show) {
  const pop = $("overview-pop");
  if (pop.hidden === !show) return;
  pop.hidden = !show;
  $("btn-overview").setAttribute("aria-expanded", String(show));
}

async function openPop() {
  const offer = overviewOffer();
  if (!offer.picture) return;
  popList = [];
  popExisting = null;
  fillPop(offer.picture);
  showPop(true);
  if (!drawingNow()) $("overview-note").focus();
  const files = await fetchOverviewList((page.S && page.S.specDir) || "");
  if ($("overview-pop").hidden) return;
  popList = files;
  const now = overviewOffer();
  if (now.picture) fillPop(now.picture);
}

/* ----------------------------------------------------------------- send */

// "Draw a visual overview of the plan." plus " Stress: <note>." when typed.
export function overviewPhrase(picture, note) {
  const text = (note || "").trim().replace(/[.\s]+$/, "");
  return `Draw a visual overview of ${PHRASE[picture] || "this"}.` + (text ? ` Stress: ${text}.` : "");
}

async function sendOverview() {
  const offer = overviewOffer();
  if (!offer.picture || drawingNow()) return;
  // The same guard Write a brief uses: two turns in flight is the one thing
  // this protocol will not do.
  if (page.gone || page.pendingResult) {
    hooks.banner("Your last answers are still being picked up. Try again in a moment.", "warn");
    return;
  }
  const note = $("overview-note").value.trim();
  const go = $("overview-draw");
  go.disabled = true;
  try {
    const res = await fetch("/submit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        actions: [{ i: "__overview", type: "overview", picture: offer.picture, note }],
        reply: overviewPhrase(offer.picture, note),
      }),
    });
    if (res.status === 409) throw Object.assign(new Error("pending"), { pending: true });
    if (!res.ok) throw new Error(String(res.status));
    showPop(false);
    $("overview-note").value = "";
    page.overviewAsked = { picture: offer.picture, at: Date.now() };
    page.pendingResult = true;
    redraw();
  } catch (err) {
    if (err && err.pending) {
      page.pendingResult = true;
      hooks.banner("Your last answers are still being picked up. Try again in a moment.", "warn");
    } else hooks.banner("That did not go through. Try again in a moment.", "warn");
    redraw();
  } finally {
    go.disabled = drawingNow();
  }
}

function openExisting() {
  const found = popExisting;
  if (!found) return;
  showPop(false);
  openAndTell({ spec: (page.S && page.S.specDir) || "", where: found.where, name: found.name });
}

// The button and the popover's controls, wired once at start-up.
export function wireOverview() {
  const btn = $("btn-overview");
  btn.addEventListener("click", () => {
    if (btn.getAttribute("aria-disabled") === "true") return;
    if ($("overview-pop").hidden) openPop();
    else showPop(false);
  });
  $("overview-cancel").addEventListener("click", () => {
    showPop(false);
    btn.focus();
  });
  $("overview-draw").addEventListener("click", sendOverview);
  $("overview-open").addEventListener("click", openExisting);
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || $("overview-pop").hidden) return;
    showPop(false);
    btn.focus();
  });
  document.addEventListener("click", (e) => {
    if (!$("overview-pop").hidden && e.target instanceof Element && !e.target.closest(".overview-slot")) showPop(false);
  });
}
