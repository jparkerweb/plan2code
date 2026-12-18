#!/usr/bin/env node
// XSI's command for agents. Node 18 or later, no packages.
//
//   node xsi.mjs done "<reason>"     the step is finished
//   node xsi.mjs failed "<reason>"   the step cannot be finished, and why
//   node xsi.mjs save-status <file>  save the JSON on stdin to <file> (an agent's
//                                     status line runs this) and print "xsi"
//
// It reads XSI_DOOR (the door's address) and XSI_KEY (this run's key) from the
// environment and posts to XSI's local door. Room is left for ask, decide and
// check, which come later.
//
// Exit: 0 saved, 2 wrong use (or the door refused it), 3 the door did not answer.

import { readFileSync, renameSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const USAGE = 'Use: node xsi.mjs done "<reason>" | failed "<reason>" | save-status <file>';
const WAIT_MS = 10000;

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

const [command, ...rest] = process.argv.slice(2);
if (command === "done" || command === "failed") await signal(command, rest.join(" "));
else if (command === "save-status") saveStatus(rest[0]);
else wrongUse(USAGE);
