// The shared secret and personal-detail check, as it ships beside the scripts.

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT } from "./skill-script-helpers.mjs";

const shipped = (name) => import(pathToFileURL(path.join(ROOT, "skills", "plan2code-init-update", "scripts", name)).href);
const secrets = await shipped("secrets.mjs");
const lessons = await shipped("lessons.mjs");

test("secrets: a key-shaped value is refused, cut to four characters, with its pattern name", () => {
  const key = "AKIA" + "IOSFODNN7EXAMPLE";
  const r = secrets.checkText(`Deploy with ${key} from the shell`);
  assert.deepEqual(r.refused, { pattern: "aws-access-key", part: "AKIA…" });
  assert.ok(!JSON.stringify(r).includes(key));
});

test("secrets: a key holding dashes and underscores is refused and cut whole", () => {
  const keys = [
    "sk-" + "proj-AbCdEfGhIjKlMnOpQrStUv0123456789_abc-DEFGHIJKLMNOP-qrstuvwxyz",
    "sk-" + "ant-api03-Ab_cd-EfGh12345_abcdEFGH-ijklMNOPqrst",
  ];
  for (const key of keys) {
    assert.equal(secrets.checkText(`use ${key} here`).refused?.pattern, "sk-key", key);
    assert.equal(secrets.masked(`use ${key}.`), "use sk-p….".replace("sk-p", key.slice(0, 4)));
  }
  assert.equal(secrets.checkText("the class sk-loading-spinner-container-large").refused, null);
});

test("secrets: a secret that opens with a shorter one is cut whole", () => {
  const short = "ghp_" + "a".repeat(20);
  const cut = secrets.masked(`first ${short} then ${short}BBBBBBBBBBBB end`);
  assert.equal(cut, "first ghp_… then ghp_… end");
});

test("secrets: email addresses and phone numbers are flagged, never refused", () => {
  const email = secrets.checkText("write to jane@example.com today");
  assert.equal(email.refused, null);
  assert.deepEqual(email.flags, [{ pattern: "email", part: "jane@example.com" }]);
  for (const number of ["+1 555 123 4567", "(555) 123-4567", "555-123-4567", "+44 20 7946 0958", "1-800-555-0199", "555.123.4567", "+15551234567", "+44 7911 123456", "+33 1 23 45 67 89", "+49 30 123456", "+61 2 9374 4000", "+91 98765 43210", "+7-3412-12-34-56", "+7 8442-12-34-56", "+49 30 12.34.5678"]) {
    const r = secrets.checkText(`call ${number} about it.`);
    assert.equal(r.refused, null, number);
    assert.deepEqual(r.flags, [{ pattern: "phone", part: number }], number);
  }
});

test("secrets: versions, dates, hashes, ranges and short numbers are not phone numbers", () => {
  const texts = [
    "needs 2.10.1 or later",
    "decided on 2026-12-19",
    "fixed in 3f9a1c7b2e4d5a6f8091",
    "see lines 788-853",
    "see lessons.mjs:788-853 and 1000-1200",
    "a run of 12 345 678 bytes",
    "the id 1234567890 is a timestamp",
    "address 192.168.100.200 on the LAN",
    "logged at 10:00 +0100 2026-12-19",
    "2026-12-19 10:00:00 +0000 2026-12-20 09:00:00",
    "+1000 2026-12-19 was the stamp",
    "+1000 19.12.2026 was the stamp",
    "GMT +01 2026-12-19",
  ];
  for (const text of texts) assert.deepEqual(secrets.checkText(text).flags, [], text);
});

test("secrets: lessons.mjs re-exports the same four names", () => {
  for (const name of ["SECRET_PATTERNS", "FLAG_PATTERNS", "maskPart", "checkText"]) {
    assert.ok(secrets[name], name);
    assert.equal(lessons[name], secrets[name], name);
  }
});
