# Diagnosis: CSV export drops rows with a quoted comma

**Date:** 2026-12-06
**Status:** Diagnosed

## The Report
Exporting a report whose rows hold a quoted comma drops those rows. Expected: 12 rows in the file. Actual: 9.

## Reproduction
`node scripts/repro-export.mjs fixtures/quoted.csv`, and it prints 9 rows where the input has 12.

## The Cause
A quoted comma ends the row early, so the row fails the column count and is dropped · `src/parse.mjs` `readRow()` · **Proven**
The reproduction passes once `readRow()` honors quotes (tried in a scratch copy).
`src/parse.mjs:41` splits on every comma before it looks for quotes.
`src/export/build.mjs:18` skips any row whose column count is wrong.

## Ranked Guesses
(only when unproven)

## Suggested Fix
Make `readRow()` in `src/parse.mjs` skip commas inside quotes · **Size:** Small (Quick Task)
Once fixed, turn the reproduction into a regression test (references/building-habits.md, Find the cause first).
