🩻 [X-RAY] exporter

Sources: code, git history, PRs

## In one paragraph
The exporter turns a saved report into a CSV file. `src/export/route.mjs` takes the request, `src/export/build.mjs` builds the rows and `src/export/csv.mjs` writes them, reading the report through `src/db/reports.mjs`.

## How it works
Entry point: `src/export/route.mjs`, called by the page's Export button.

1. `src/export/route.mjs` checks the request and calls `build()`.
2. `src/export/build.mjs` reads the report's rows from `src/db/reports.mjs`.
3. `src/export/csv.mjs` quotes each row and streams the file back.

## Why it is this way
- Rows stream instead of loading at once since `a1b2c3d`, after large reports ran out of memory.
- Quoting moved into its own module in `9f8e7d6c` so the import tool could share it.

## Worth knowing
- `src/export/csv.mjs` quotes commas but not newlines.
- `src/db/reports.mjs` returns rows newest first, so an export runs backwards.
