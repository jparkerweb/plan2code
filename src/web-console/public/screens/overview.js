// Plan2Code Web Console - the Visual overview button: shown only where a
// picture can be drawn and hidden everywhere else, its popover (a note, Draw, and Open for a picture already drawn),
// the `__overview` send, the Drawing state, and opening the finished picture
// once by itself; defines only. Never named renderOverview: docs.js already
// draws the spec's overview.md under that name.

import { agentAdrift, agentClosed, agentWorking, docs, finish, loadPrototypes, pressMark, workingSilent } from "../selectors.js";
import { AGENT_CLOSED_WHY } from "../labels.js";
import { hooks, page, redraw } from "../state.js";
import { fetchOverviewList, localTime, openAndTell } from "../overviews.js";

const $ = (id) => document.getElementById(id);

// The phrase after "Draw a visual overview of" for each picture.
const PHRASE = {
  map: "the map",
  plan: "the plan",
  build: "the build so far",
  "xray-explain": "this X-ray answer",
  "xray-spots": "the rough spots",
  diagnose: "the diagnosis",
};

// The workflows that build or finish a spec: they offer the build picture.
const BUILD_FLOWS = ["implement", "implement-review", "finalize"];

// The X-ray doc in view: the later of `answer` and `spots`, or null.
function xrayDoc() {
  const found = docs().filter((d) => d && (d.id === "answer" || d.id === "spots"));
  return found.length ? found[found.length - 1].id : null;
}

/**
 * What the button does on this screen: { picture } when it can draw, {} when it
 * cannot (the button is hidden then), or { hidden: true } on the agent-less
 * setup page, where a picture is not even watched for.
 */
export function overviewOffer() {
  const S = page.S;
  if (!S || S.workflow === "setup") return { hidden: true };
  const flow = S.workflow;
  const ended = page.gone || Boolean(finish());
  if (ended) return {};
  if (flow === "pathfinder") return { picture: "map" };
  if (flow === "plan" || flow === "revise-plan") return { picture: "plan" };
  if (BUILD_FLOWS.includes(flow)) return S.specDir ? { picture: "build" } : {};
  if (flow === "xray") {
    const doc = xrayDoc();
    if (!doc) return {};
    return { picture: doc === "spots" ? "xray-spots" : "xray-explain" };
  }
  if (flow === "diagnose") {
    const cause = docs().find((d) => d && d.id === "cause");
    return cause && cause.saved ? { picture: "diagnose" } : {};
  }
  return {};
}

const overviewState = () => (page.S && page.S.overview && typeof page.S.overview === "object" ? page.S.overview : null);

// Drawing: asked here and not yet answered, or the agent said it is drawing.
// Neither outlives the agent: one that closed, fell silent, or came back
// without drawing owes no picture, and the button is free to ask again.
export function drawingNow() {
  const said = overviewState()?.state === "drawing";
  if (agentClosed()) return false;
  if (said) {
    if ((page.S.helpers || []).some((h) => h && h.state === "running")) return true;
    // No fixed cap: a big picture from an agent that keeps checking in is never
    // cut off. One that works in silence past its allowance, or waits with no
    // one there, owes no picture.
    return agentWorking() ? !workingSilent() : !agentAdrift();
  }
  return Boolean(page.overviewAsked) && !(agentAdrift() && !page.pendingResult);
}

const activityLine = () => (page.S && page.S.agent && typeof page.S.agent.activity === "string" ? page.S.agent.activity.trim() : "");

export function renderOverviewButton() {
  const btn = $("btn-overview");
  const offer = overviewOffer();
  // Watch before any hide but the setup page's: a picture that finishes after
  // the session ended still opens by itself, and a failure still warns.
  if (!offer.hidden) watchOverview();
  btn.hidden = !offer.picture;
  if (!offer.picture) {
    btn.removeAttribute("aria-busy");
    showPop(false);
    return;
  }
  if (drawingNow()) {
    // The tabs' tiny ring in front of the label, built once so a redraw does
    // not restart its turn; the not-drawing branch's textContent drops it.
    if (!btn.querySelector(".tab-spin")) {
      const spin = document.createElement("span");
      spin.className = "spinner tiny tab-spin";
      spin.setAttribute("aria-hidden", "true");
      btn.replaceChildren(spin, "Drawing…");
    }
    btn.setAttribute("aria-busy", "true");
    btn.title = activityLine() || "Drawing the picture";
  } else {
    btn.textContent = "Visual overview";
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
  else if (picture === "build") names = (n) => n === "build.html";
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
  const draw = $("overview-draw");
  draw.disabled = drawing || agentClosed();
  draw.title = agentClosed() ? AGENT_CLOSED_WHY : "";
  $("overview-later").hidden = !BUILD_FLOWS.includes(page.S && page.S.workflow);
  popExisting = existingFor(picture, popList);
  $("overview-existing").hidden = !popExisting;
  if (popExisting) $("overview-existing-text").textContent = `A picture drawn ${localTime(popExisting.saved)} already exists`;
}

function showPop(show) {
  const pop = $("overview-pop");
  if (pop.hidden === !show) return;
  pop.hidden = !show;
  $("btn-overview").setAttribute("aria-expanded", String(show));
  // Hung from the slot's right edge, it opens leftward; where a wrapped tab
  // strip leaves too little room for that, it opens rightward instead.
  pop.classList.remove("from-left");
  if (show && pop.getBoundingClientRect().left < 8) pop.classList.add("from-left");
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
  if (!offer.picture || drawingNow() || agentClosed()) return;
  // The same guard Write a brief uses: two turns in flight is the one thing
  // this protocol will not do.
  if (page.gone || page.pendingResult) {
    hooks.banner("Your last answers are still being picked up. Try again in a moment.", "warn");
    return;
  }
  const note = $("overview-note").value.trim();
  const go = $("overview-draw");
  go.disabled = true;
  const mark = pressMark();
  const was = JSON.stringify(overviewState());
  try {
    const res = await fetch("submit", {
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
    page.overviewAsked = { picture: offer.picture, at: Date.now(), mark, was };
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
