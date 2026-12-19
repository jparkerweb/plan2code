#!/usr/bin/env node
// XSI's command for agents. Node 18 or later, no packages.
//
//   node xsi.mjs done "<reason>"     the step is finished
//   node xsi.mjs failed "<reason>"   the step cannot be finished, and why
//   node xsi.mjs save-status <file>  save the JSON on stdin to <file> (an agent's
//                                     status line runs this) and print "xsi"
//   node xsi.mjs check <file>        the loop's quick check: ask XSI's guard
//                                     about the changed files, print one line
//   node xsi.mjs ask <file.json>     have a marked choice challenged: the file
//                                     holds step, question, options, pick,
//                                     reasons and mark; prints the challenger's
//                                     argument with its number (up to 10 minutes)
//   node xsi.mjs decide <number> <kept|changed> "<final answer>" "<why>"
//                                     record what became of a challenge, once
//
// done, failed, ask and decide read XSI_DOOR (the door's address) and XSI_KEY
// (this run's key) from the environment and post to XSI's local door. check
// reads the door's address and the run's check key from <file>, a file in
// XSI's own folder, never from the environment.
//
// Exit: 0 saved (check: passed), 1 check: not passed, 2 wrong use (or the door
// refused it), 3 the door did not answer.

import { readFileSync, renameSync, writeFileSync, mkdirSync } from "node:fs";
import { request } from "node:http";
import { dirname } from "node:path";

const USAGE = 'Use: node xsi.mjs done "<reason>" | failed "<reason>" | save-status <file> | check <file> | ask <file.json> | decide <number> <kept|changed> "<final answer>" "<why>"';
// The guard reads every changed file, so it may take a while on a big change.
const CHECK_WAIT_MS = 120000;
const WAIT_MS = 10000;
// A challenge starts a fresh agent and may try twice.
const ASK_WAIT_MS = 10 * 60 * 1000 + 30000;
const CHOICE_KEYS = ["step", "question", "options", "pick", "reasons", "mark"];

function say(line) {
  process.stdout.write(`${line}\n`);
}

function wrongUse(line) {
  say(line);
  process.exit(2);
}

async function signal(call, reason) {
  const door = process.env.XSI_DOOR;
  const key = process.env.XSI_KEY;
  if (!door || !key) wrongUse("XSI_DOOR and XSI_KEY are not set: run this inside an XSI step.");
  if (typeof reason !== "string" || !reason.trim()) wrongUse(`Give a short reason: node xsi.mjs ${call} "<reason>"`);
  let answer;
  try {
    answer = await fetch(`${door.replace(/\/+$/, "")}/${call}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-xsi-key": key },
      body: JSON.stringify({ reason: reason.trim() }),
      signal: AbortSignal.timeout(WAIT_MS),
    });
  } catch {
    say("XSI's door did not answer, so nothing was saved.");
    process.exit(3);
  }
  if (!answer.ok) wrongUse(`XSI's door refused this (${answer.status}), so nothing was saved.`);
  say(call === "done" ? "Saved: XSI knows this step is done." : "Saved: XSI knows this step failed.");
  process.exit(0);
}

// Post `body` to the door's `call` with this run's key; the parsed answer, or
// exit 3 when the door does not answer. Sent with node:http, not fetch: fetch
// gives up when no answer has begun after 5 minutes, and a challenge may take
// longer than that.
function post(call, body, waitMs) {
  const door = process.env.XSI_DOOR;
  const key = process.env.XSI_KEY;
  if (!door || !key) wrongUse("XSI_DOOR and XSI_KEY are not set: run this inside an XSI step.");
  const text = JSON.stringify(body);
  return new Promise((resolve) => {
    let settled = false;
    const noAnswer = () => {
      if (settled) return;
      settled = true;
      say("XSI's door did not answer, so nothing was saved.");
      process.exit(3);
    };
    let req;
    try {
      req = request(
        `${door.replace(/\/+$/, "")}/${call}`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "content-length": Buffer.byteLength(text), "x-xsi-key": key },
        },
        (answer) => {
          let got = "";
          answer.setEncoding("utf8");
          answer.on("data", (chunk) => (got += chunk));
          answer.on("end", () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (answer.statusCode !== 200) wrongUse(`XSI's door refused this (${answer.statusCode}), so nothing was saved.`);
            try {
              resolve(JSON.parse(got));
            } catch {
              wrongUse("XSI's door gave an answer that could not be read.");
            }
          });
          answer.on("error", noAnswer);
        },
      );
    } catch {
      noAnswer();
      return;
    }
    const timer = setTimeout(() => {
      req.destroy();
      noAnswer();
    }, waitMs);
    req.on("error", () => {
      clearTimeout(timer);
      noAnswer();
    });
    req.end(text);
  });
}

function filled(value) {
  if (Array.isArray(value)) return value.some((v) => typeof v === "string" && v.trim());
  return typeof value === "string" && value.trim() !== "";
}

async function ask(file) {
  if (!file) wrongUse(USAGE);
  let choice;
  try {
    choice = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    wrongUse(`The choice file ${file} could not be read as JSON.`);
  }
  const missing = CHOICE_KEYS.filter((key) => !filled(choice?.[key]));
  if (missing.length) wrongUse(`The choice file needs ${missing.map((k) => `"${k}"`).join(", ")}.`);
  if (!Array.isArray(choice.options)) wrongUse('The choice file\'s "options" is a list.');
  const result = await post("ask", choice, ASK_WAIT_MS);
  if (typeof result?.line === "string") say(result.line);
  process.exit(result?.ok === true ? 0 : 2);
}

async function decide(number, outcome, answer, why) {
  if (!/^\d+$/.test(number ?? "")) wrongUse(USAGE);
  if (outcome !== "kept" && outcome !== "changed") wrongUse(USAGE);
  if (!filled(answer) || !filled(why)) wrongUse(USAGE);
  const result = await post("decide", { number: Number(number), outcome, answer, why }, WAIT_MS);
  if (typeof result?.line === "string") say(result.line);
  process.exit(result?.ok === true ? 0 : 2);
}

function saveStatus(file) {
  if (!file) wrongUse(USAGE);
  let text = "";
  try {
    text = readFileSync(0, "utf8");
    JSON.parse(text);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, text);
    renameSync(`${file}.tmp`, file);
  } catch {
    // A status line must never fail the agent: keep the last good file.
  }
  say("xsi");
}

async function check(file) {
  if (!file) wrongUse(USAGE);
  let door;
  let key;
  try {
    ({ door, key } = JSON.parse(readFileSync(file, "utf8")));
  } catch {
    say("XSI check: the check's key file could not be read, so nothing may be committed.");
    process.exit(1);
  }
  if (typeof door !== "string" || typeof key !== "string") {
    say("XSI check: the check's key file is not XSI's, so nothing may be committed.");
    process.exit(1);
  }
  let answer;
  try {
    answer = await fetch(`${door.replace(/\/+$/, "")}/check`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-xsi-key": key },
      body: "{}",
      signal: AbortSignal.timeout(CHECK_WAIT_MS),
    });
  } catch {
    say("XSI check: XSI's door did not answer, so nothing may be committed.");
    process.exit(1);
  }
  let result = null;
  try {
    result = answer.ok ? await answer.json() : null;
  } catch {
    result = null;
  }
  if (!result || typeof result.line !== "string") {
    say(`XSI check: XSI's door refused this (${answer.status}), so nothing may be committed.`);
    process.exit(1);
  }
  say(result.line.replace(/\s+/g, " ").trim());
  process.exit(result.passed === true ? 0 : 1);
}

const [command, ...rest] = process.argv.slice(2);
if (command === "done" || command === "failed") await signal(command, rest.join(" "));
else if (command === "save-status") saveStatus(rest[0]);
else if (command === "check") await check(rest[0]);
else if (command === "ask") await ask(rest[0]);
else if (command === "decide") await decide(rest[0], rest[1], rest[2], rest[3]);
else wrongUse(USAGE);
