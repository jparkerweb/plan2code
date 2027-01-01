// Plan2Code Web Console - the parts both loop setup screens draw, so neither screen imports the other; defines only.
//
// The Implementation Loop's screen (screens/loop-setup.js) and the Review Loop's
// (screens/review-loop-setup.js) share these: the field builders, the strength
// words, the notification fields with their checks, and the silence input. The
// page's shape test keeps a screen from importing another screen, so what two
// screens use lives here, beside state.js.

import { el } from "./render.js";
import { page } from "./state.js";

export const STRENGTH_WORDS = [
  ["thrifty", "Thrifty"],
  ["balanced", "Balanced"],
  ["best", "Best"],
];
export const MATCH_SESSION = "Match my session";

export const DEFAULT_NOTIFY_PARAM = "message";
// What the setup can send a notification to. `name` is the label for the field
// the person names, on the kinds that have one.
export const NOTIFY_KINDS = [
  { id: "query", label: "A web address, with the message in its query string", placeholder: "https://example.com/hook", hint: "The app calls this address with a GET.", name: "Query string name for the message" },
  { id: "discord", label: "Discord webhook", placeholder: "https://discord.com/api/webhooks/...", hint: "In Discord: Edit Channel, Integrations, Webhooks, then Copy Webhook URL." },
  { id: "slack", label: "Slack webhook", placeholder: "https://hooks.slack.com/services/...", hint: "An Incoming Webhook URL from your Slack app's settings." },
  { id: "teams", label: "Microsoft Teams webhook", placeholder: "https://...", hint: 'In Teams: Workflows, the template "Post to a channel when a webhook request is received", then copy its URL.' },
  { id: "google-chat", label: "Google Chat webhook", placeholder: "https://chat.googleapis.com/v1/spaces/...", hint: "In the space: Apps & integrations, Webhooks, then copy the URL." },
  { id: "json", label: "A web address, with the message in a JSON body", placeholder: "https://example.com/hook", hint: "The app sends a POST with a JSON object holding the message, for any other service.", name: "JSON field name for the message" },
];

export const hasMapping = (resolved) => Boolean(resolved) && Object.keys(resolved).length > 0;

/**
 * What is wrong with the web address fields as typed, or "". The server checks
 * again on save; this is the line that shows while typing.
 */
export function notifyProblem(url, param, kind = "query") {
  const address = url.trim();
  if (!address) return "";
  if (!/^https?:\/\//i.test(address)) return "The web address must start with http:// or https://.";
  let good = /^https?:\/\/[^/?#@]+([/?#][!-~]*)?$/i.test(address) && !/[^!-~]/.test(address);
  if (good) {
    try {
      good = Boolean(new URL(address).hostname);
    } catch {
      good = false;
    }
  }
  if (!good) return "That is not a web address the app can call. Leave out any user name or password, and percent-encode spaces and accents.";
  const named = NOTIFY_KINDS.some((k) => k.id === kind && k.name);
  if (named && !/^[A-Za-z0-9._~-]{1,64}$/.test(param.trim() || DEFAULT_NOTIFY_PARAM)) return "The name can only use letters, digits, and - _ . ~";
  return "";
}

/**
 * The chat service a pasted address belongs to, or "". A webhook needs a POST:
 * a GET to a Discord webhook answers 200 and posts nothing, so staying on the
 * query string kind would look like it worked.
 */
export function kindForUrl(url) {
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch {
    return "";
  }
  const host = parsed.hostname.toLowerCase();
  const under = (domain) => host === domain || host.endsWith(`.${domain}`);
  if ((under("discord.com") || under("discordapp.com")) && parsed.pathname.startsWith("/api/webhooks/")) return "discord";
  if (host === "hooks.slack.com") return "slack";
  if (host === "chat.googleapis.com") return "google-chat";
  if (under("logic.azure.com") || under("powerplatform.com") || under("powerautomate.com")) return "teams";
  return "";
}

/** The Start screens' line on boards with uncommitted changes, or "" with none. It never holds Start. */
export function boardsPendingLine(count) {
  if (!(count > 0)) return "";
  return `${count} ${count === 1 ? "board has" : "boards have"} uncommitted changes. The loop leaves boards alone and never commits them.`;
}

/** The end screens' line on boards the loop left alone, or "" with none (an older app sends no count). */
export function boardsLeftLine(count) {
  if (!(count > 0)) return "";
  return `${count} ${count === 1 ? "board has" : "boards have"} changes left for you to commit.`;
}

export function field(label, hint) {
  const box = el("div", "loop-field");
  box.appendChild(el("p", "loop-label", label));
  if (hint) box.appendChild(el("p", "loop-hint", hint));
  return box;
}

export function toggle(id, text, checked, onChange) {
  const label = el("label", "loop-switch");
  const input = el("input");
  input.type = "checkbox";
  input.id = id;
  input.checked = checked;
  input.addEventListener("change", () => onChange(input.checked));
  label.append(input, el("span", null, text));
  return label;
}

export function radios(name, options, current, onChange) {
  const group = el("div", "loop-radios");
  group.setAttribute("role", "radiogroup");
  for (const [value, text, detail] of options) {
    const label = el("label", "loop-radio");
    const input = el("input");
    input.type = "radio";
    input.name = name;
    input.id = `loop-${name}-${value}`;
    input.checked = current === value;
    input.addEventListener("change", () => input.checked && onChange(value));
    const body = el("span", "loop-radio-body");
    body.appendChild(el("span", "loop-radio-text", text));
    if (detail) body.appendChild(el("span", "loop-radio-detail", detail));
    label.append(input, body);
    group.appendChild(label);
  }
  return group;
}

/** A plain select: [value, text, disabled?] options, the chosen value, a change handler. */
export function select(id, label, options, value, onChange) {
  const box = el("select", "loop-select");
  box.id = id;
  box.setAttribute("aria-label", label);
  for (const [v, text, disabled] of options) {
    const o = el("option", null, text);
    o.value = v;
    o.disabled = Boolean(disabled);
    box.appendChild(o);
  }
  box.value = value;
  box.addEventListener("change", () => onChange(box.value));
  return box;
}

/** The "stuck after this many minutes" number input, bound to `f.silenceMinutes`. */
export function silenceField(f, text = "Count the agent as stuck after this many minutes with no activity") {
  const silence = el("label", "loop-number");
  silence.appendChild(el("span", null, text));
  const silenceInput = el("input", "is-compact loop-text loop-narrow");
  silenceInput.type = "number";
  silenceInput.id = "loop-silence";
  silenceInput.min = "1";
  silenceInput.max = "60";
  silenceInput.step = "1";
  silenceInput.value = String(f.silenceMinutes);
  silenceInput.addEventListener("input", () => {
    f.silenceMinutes = Number(silenceInput.value);
  });
  silence.appendChild(silenceInput);
  return silence;
}

/**
 * The "Send a notification" field: kind, address, the name for the message, the
 * per-step toggle and Send a test. `s` is the screen's state (`starting`,
 * `notifyKindChosen`), `f` its form (`notifyKind`, `notifyUrl`, `notifyParam`,
 * and the toggle's key). `o` says what the toggle is called and keys on, and what
 * Send a test does (`onTest`, required); the Implementation Loop's screen takes the
 * other defaults.
 */
export function notifyFields(s, f, options = {}) {
  const o = {
    intro:
      "When the loop waits on your answer or ends, except when you stop it yourself, the app sends a short message saying which, with the project, the phase, what it built and how long it took. Leave the address empty to send nothing.",
    phasesId: "loop-notify-phases",
    phasesKey: "notifyPhases",
    phasesText: "Also tell me when each phase is complete",
    ...options,
  };
  const notify = field("Send a notification", o.intro);
  const kindLabel = el("label", "loop-number");
  kindLabel.appendChild(el("span", null, "Send to"));
  const kindSelect = el("select", "is-compact loop-text");
  kindSelect.id = "loop-notify-kind";
  for (const kind of NOTIFY_KINDS) {
    const option = el("option", null, kind.label);
    option.value = kind.id;
    kindSelect.appendChild(option);
  }
  kindSelect.value = f.notifyKind;
  kindLabel.appendChild(kindSelect);
  const kindHint = el("p", "loop-hint");
  const notifyInput = el("input", "is-compact loop-text");
  notifyInput.type = "text";
  notifyInput.inputMode = "url";
  notifyInput.id = "loop-notify-url";
  notifyInput.value = f.notifyUrl;
  notifyInput.maxLength = 2000;
  notifyInput.setAttribute("aria-label", "Web address to call");
  const paramRow = el("div");
  const paramLabel = el("label", "loop-number");
  const paramText = el("span");
  paramLabel.appendChild(paramText);
  const paramInput = el("input", "is-compact loop-text loop-param");
  paramInput.type = "text";
  paramInput.id = "loop-notify-param";
  paramInput.value = f.notifyParam;
  paramInput.placeholder = DEFAULT_NOTIFY_PARAM;
  paramInput.maxLength = 64;
  paramLabel.appendChild(paramInput);
  paramRow.appendChild(paramLabel);
  const phasesRow = toggle(o.phasesId, o.phasesText, f[o.phasesKey], (v) => {
    f[o.phasesKey] = v;
  });
  const notifyWarn = el("p", "loop-warn");
  const testRow = el("div", "loop-test");
  const testButton = el("button", "btn", "Send a test");
  testButton.type = "button";
  testButton.id = "loop-notify-test";
  testButton.addEventListener("click", () => o.onTest());
  testRow.appendChild(testButton);
  const testLine = notifyTestLine();
  if (testLine) testRow.appendChild(testLine);
  const showNotify = () => {
    const kind = NOTIFY_KINDS.find((k) => k.id === f.notifyKind);
    kindSelect.value = kind.id;
    kindHint.textContent = kind.hint;
    notifyInput.placeholder = kind.placeholder;
    paramText.textContent = kind.name || "";
    paramRow.hidden = !kind.name || f.notifyUrl.trim() === "";
    phasesRow.hidden = f.notifyUrl.trim() === "";
    const problem = notifyProblem(f.notifyUrl, f.notifyParam, kind.id);
    notifyWarn.textContent = problem;
    notifyWarn.hidden = !problem;
    testButton.disabled = Boolean(problem) || f.notifyUrl.trim() === "" || Boolean(page.loopNotifyTest && page.loopNotifyTest.waiting) || s.starting;
  };
  // What a test said was about the address as it was.
  const forgetTest = () => {
    if (page.loopNotifyTest && !page.loopNotifyTest.waiting) {
      page.loopNotifyTest = null;
      testRow.querySelector("p")?.remove();
    }
  };
  notifyInput.addEventListener("input", () => {
    f.notifyUrl = notifyInput.value;
    forgetTest();
    // A pasted webhook picks its own kind, unless the person chose one here.
    const service = kindForUrl(f.notifyUrl);
    if (service && f.notifyKind === "query" && !s.notifyKindChosen) f.notifyKind = service;
    showNotify();
  });
  kindSelect.addEventListener("change", () => {
    f.notifyKind = kindSelect.value;
    forgetTest();
    s.notifyKindChosen = true;
    showNotify();
  });
  paramInput.addEventListener("input", () => {
    f.notifyParam = paramInput.value;
    forgetTest();
    showNotify();
  });
  showNotify();
  notify.append(kindLabel, notifyInput, kindHint, paramRow, phasesRow, notifyWarn, testRow);
  return notify;
}

/** The line beside Send a test, or null with nothing to say. */
export function notifyTestLine() {
  const test = page.loopNotifyTest;
  if (!test) return null;
  if (test.waiting) return el("p", "loop-why", "Waiting for the app's confirm...");
  if (!test.ok) return el("p", "loop-error", test.error);
  if (test.sent) return el("p", "loop-why", "Sent, and the address answered OK. Check that the message arrived.");
  return null;
}

