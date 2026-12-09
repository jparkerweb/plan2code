# Diagnosis: CSV export drops rows for one customer

**Date:** 2026-12-06
**Status:** Diagnosed

## The Report
One customer's monthly export is missing rows. Expected: 12 rows in the file. Actual: 9.

## Reproduction
None could be built: the rows go missing only with that customer's file, which we cannot copy.

## The Cause
Rows go missing between the parser and the writer · `src/export/build.mjs` `buildRows()` · **Unproven**
No reproduction, so the cause is ranked guesses.

## Ranked Guesses
1. `readRow()` in `src/parse.mjs` splits a quoted comma. Evidence: every missing row holds quotes. Confirm: export one row with a quoted comma and count its columns.
2. `buildRows()` in `src/export/build.mjs` drops rows over 4 KB.
   Evidence: two of the missing rows are long.
   Confirm: export a 5 KB row and see whether it arrives.

## Suggested Fix
Find which guess holds before changing any code, then decide the fix · **Size:** Big (Plan)
