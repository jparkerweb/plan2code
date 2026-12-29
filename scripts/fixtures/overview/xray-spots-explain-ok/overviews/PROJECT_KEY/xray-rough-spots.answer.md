🩻 [X-RAY] whole repo

Sources: code, git history

1. Export split across three files  [files that change together]
   Files: src/export/route.mjs, src/export/build.mjs, src/export/csv.mjs
   Why it hurts: changed together in 14 of 16 commits.
   Today: to change a column you must touch route.mjs, build.mjs and csv.mjs.
2. Report store reached from the page  [tangled boundaries]
   Files: src/db/reports.mjs, src/page/list.js
   Why it hurts: list.js reads the store's rows directly in 9 commits.
   Today: to change how rows are stored you must touch reports.mjs and list.js.
3. Untested quoting  [untested hot spot]
   Files: src/export/csv.mjs
   Why it hurts: 11 changes in 90 days and no test touches it.
   Today: to change quoting you must touch csv.mjs, with nothing to catch a break.
