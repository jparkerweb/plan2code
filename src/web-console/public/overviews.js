// Plan2Code Web Console - Visual overview pictures: the list, the names and the
// open call, shared by the button's popover (screens/overview.js) and the
// Overviews group on the Prototypes tab (screens/docs.js); defines only.

import { copyButton, el } from "./render.js";
import { hooks } from "./state.js";

/**
 * The pictures the console can open for `spec`: the spec's overviews/ files,
 * then this project's files on this machine, as [{ name, where, picture,
 * saved }]. [] when there are none (the server answers 204) or the list could
 * not be read.
 */
export async function fetchOverviewList(spec) {
  try {
    const res = await fetch("overviews?spec=" + encodeURIComponent(spec || ""), { cache: "no-store" });
    if (res.status !== 200) return [];
    const body = await res.json();
    return Array.isArray(body.files) ? body.files : [];
  } catch {
    return [];
  }
}

// The words after "X-ray: " for an X-ray answer's file, from its name.
const xrayArea = (name) => name.replace(/^xray-/, "").replace(/\.html$/, "").replace(/-/g, " ");

/** The row label for a file in the Overviews group: "Map picture", "Plan picture", "X-ray: <area>", "Diagnosis". */
export function overviewLabel(name) {
  if (name === "map.html") return "Map picture";
  if (name === "plan.html") return "Plan picture";
  if (name === "build.html") return "Build picture";
  if (name === "diagnosis.html") return "Diagnosis";
  if (/^xray-/.test(name)) return "X-ray: " + xrayArea(name);
  return name;
}

// The picture as a notice names it, sentence case at the start of a line.
function pictureName(name) {
  if (name === "map.html") return "the map picture";
  if (name === "plan.html") return "the plan picture";
  if (name === "build.html") return "the build picture";
  if (name === "diagnosis.html") return "the diagnosis picture";
  if (/^xray-/.test(name)) return `the X-ray picture (${xrayArea(name)})`;
  return name;
}
const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/** A saved or drawn time as the person reads it: their own date and time. */
export function localTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

/**
 * Asks the console to open one picture in the default browser. `drawn` (the
 * time a done patch carried) makes it open once per drawing; leave it out for
 * an Open the person pressed. The answer is the server's JSON ({ ok: true },
 * { ok: true, already: true } or { ok: false, reason, path }), or
 * { ok: false, status } when the route answered something else.
 */
export async function openOverview({ spec, where, name, drawn }) {
  const body = { spec: spec || "", where, name };
  if (drawn) body.drawn = drawn;
  try {
    const res = await fetch("open-overview", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.status !== 200) return { ok: false, status: res.status };
    return await res.json();
  } catch {
    return { ok: false, status: 0 };
  }
}

/**
 * Opens a picture and says how it went: the opened notice with Open again (and
 * the gap line when `gaps` is above 0), or the not-opened notice with the
 * reason, the full path and Copy. A second tab's or a reload's `already` shows
 * nothing, and so does a route that refused (an archived spec is out of the
 * console's reach) on the open that follows a done patch; a pressed Open the
 * route refused says so. Answers the server's reply.
 */
export async function openAndTell({ spec, where, name, drawn, gaps }) {
  const answer = await openOverview({ spec, where, name, drawn });
  tellOpen(answer, { spec, where, name, drawn, gaps });
  return answer;
}

/** The notice for one open answer (see openAndTell). */
export function tellOpen(answer, { spec, where, name, drawn, gaps }) {
  if (!answer || answer.already) return;
  const what = pictureName(name);
  if (answer.ok) {
    let text = `Opened ${what} in your browser.`;
    const n = Number(gaps) || 0;
    if (n > 0) text += n === 1 ? " The check found 1 gap; it is listed at the top of the page." : ` The check found ${n} gaps; they are listed at the top of the page.`;
    const again = el("button", "btn sm", "Open again");
    again.type = "button";
    again.addEventListener("click", () => openAndTell({ spec, where, name }));
    const mine = hooks.banner(text + " ", "good", [again]);
    setTimeout(() => hooks.clearBanner(mine), 12000);
    return;
  }
  if (!answer.reason) {
    // The open that follows a done patch stays quiet (an archived spec is out
    // of reach); an Open the person pressed always says something.
    if (!drawn) hooks.banner(`${capital(what)} could not open in your browser. Try again from the Prototypes tab.`, "warn");
    return;
  }
  const extras = [];
  if (answer.path) {
    const shown = el("code", "banner-link", answer.path);
    extras.push(shown, document.createTextNode(" "), copyButton(answer.path, "btn sm", shown));
  }
  hooks.banner(`${capital(what)} could not open in your browser: ${answer.reason} `, "warn", extras);
}
