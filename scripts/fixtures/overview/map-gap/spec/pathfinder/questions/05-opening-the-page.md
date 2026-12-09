> Pathfinder planning note - decisions, not implementation work. Archive with the spec; do not delete.

# Opening the page

Type: research · AFK
State: resolved
Blocked by: none
Claimed: none
Resolved: 2026-12-05
Locked: no

## Question

Can a page in specs/<idea>/overviews/ open in the default browser from both the browser console and the desktop app on Windows, macOS and Linux, through the existing open-a-page path (open-link.mjs openFile, /open-prototype, ui-prototype.mjs open)? What exactly must widen to allow the overviews folder safely, and what happens on SSH, containers or NO_BROWSER?

## Evidence

**Browser console**
- Page POSTs `{spec, name}` to `/open-prototype` (`src/web-console/public/screens/docs.js:324-332`); route at `src/web-console/routes.mjs:132`, handler `routes.mjs:468-480`. It resolves via `prototypeHtmlPath(root, specInView(...), name)` then `openFile(file)`; 404 if unresolved, 500 if no launch.
- `specInView` (`routes.mjs:433-436`): non-dashboard sessions use `state.specDir`; dashboard accepts only a spec dir listed in `state.scan.specs`.
- `openFile` (`src/web-console/open-link.mjs:33-36`) passes the absolute path with no shell to `launch` (`open-link.mjs:39-56`); it has no extension or folder check of its own, the caller's resolver is the only gate.
- `/open-link` is http(s) only (`open-link.mjs:12-21`, `routes.mjs:1606-1613`); it cannot carry a local file.

**Desktop app**
- The app starts the console as a `node ... open --no-open` child on the same machine (`plan2code-app/src-tauri/src/console_supervisor.rs:296-306`), so the server that handles `/open-prototype` is local and can spawn a browser process. The webview opens off-page links via `/open-link` (`public/screens/core.js:2544-2559`, `openOutside` at `core.js:2491-2502`); `docs.js:321-323` states the webview opens no windows and an http page cannot open `file://`.
- Tauri `tauri = "2.12"` (locked 2.12.4, `plan2code-app/src-tauri/Cargo.toml:16`, `plan2code-app/Cargo.lock:3646-3647`); `tauri-plugin-opener = "2.7"` (`Cargo.toml:18`, init at `src/main.rs:1947`). Capability allows only `opener:allow-open-url` for `https://*` and `http://*` (`capabilities/default.json`); no shell permission, no file opener permission. So the app path for a local file is the console server, not Tauri. CSP `frame-src http://127.0.0.1:*` (`tauri.conf.json:26`).
- Rust `open_url` honors NO_BROWSER and PLAN2CODE_NO_BROWSER (`main.rs:219-225`); this is for URLs, not files.

**Per-OS launch**
- Console: Windows `rundll32.exe url.dll,FileProtocolHandler <path>`, macOS `open <path>`, Linux `xdg-open <path>` (`open-link.mjs:42-47`; Linux passes `null` as opener, so `BROWSER` is ignored for files). Skill script: same, but Windows gets a `file://` URL (`ui-prototype.mjs:398-404`) and Linux honors `$BROWSER`.
- Only Windows is the dev host here. macOS and Linux behavior of these commands: UNVERIFIED (not run). Linux `xdg-open` needing a desktop session and a registered `.html` handler: UNVERIFIED.

**Path safety and what must widen**
- Folder is hardcoded: `prototypesDir` resolves `<root>/<specDir>/prototypes` (`src/web-console/sessions.mjs:633-644`), realpath must sit inside the root. `fileIn` requires a bare name matching `PROTOTYPE_NAME_RE` (`sessions.mjs:625`: no separators, `.md|.html|.htm`), realpath dirname equal to the folder, and a regular file (`sessions.mjs:654-663`). Symlinks out and `../` are refused. `prototypeHtmlPath` is the html entry (`sessions.mjs:696-698`).
- To admit `overviews/`: the folder segment `"prototypes"` at `sessions.mjs:637` must become a parameter or a second resolver (same checks reused), `openPrototypeRoute` (`routes.mjs:468-480`) needs a folder/kind field or a sibling route (new route needs an entry in the table at `routes.mjs:132`, with `origin: true`), and the UI caller (`docs.js:324`) must pass it. The listing helper `listPrototypes` (`sessions.mjs:666`) and `/prototypes` list route (`routes.mjs:448-453`) are prototypes-only and would also need a counterpart if overviews must be listed.
- CLI `ui-prototype.mjs open` already admits any existing `.html` under `<root>/specs/` at any depth (`ui-prototype.mjs:422-426`), so `specs/<idea>/overviews/x.html` passes with no change; non-`.html` and files outside `specs/` or the drafts root are refused (exit REFUSED, `:431-433`). Note it is looser than the console route (no folder, name, or symlink-realpath check; `isInside` is lexical, `ui-prototype-drafts.mjs:58-61`).
- Tauri side: nothing to widen (no file permission exists to widen).

**Held cases: SSH/containers/NO_BROWSER**
- Console `launch` returns `true` without starting anything when NO_BROWSER or PLAN2CODE_NO_BROWSER is set (`open-link.mjs:41`), so the route answers `ok` though nothing opened (the page shows no failure). It has no SSH, container or DISPLAY check; on a headless Linux, `spawn` of `xdg-open` that exists but fails later is swallowed (`child.on("error")`, `open-link.mjs:50`). Only a spawn throw yields 500.
- Skill script `open` is stricter: returns `{ok:true, opened:false, reason}` for NO_BROWSER, SSH_CONNECTION/SSH_TTY, CODESPACES/REMOTE_CONTAINERS (`ui-prototype.mjs:389-395, 434-435`); it reports spawn errors (`:405-417`).
- Console start-up skips its own browser on NO_BROWSER, SSH_CONNECTION, REMOTE_CONTAINERS (`src/web-console/cmd-open.mjs:866-868`); `remoteWarning` also knows SSH_CLIENT, GITPOD_WORKSPACE_ID (`sessions.mjs:915-923`). These checks are not shared with `openFile`.
- Test main sets PLAN2CODE_NO_BROWSER (`main.rs:2381`), so tests do not open.

**Archived specs**
- Finalize moves the whole `specs/<idea>/` to `specs--completed/<idea>/` (`src/plan2code-4-finalize.md:36, 280`), so `overviews/` travels with it.
- Console route cannot reach it: `specInView` needs the active `state.specDir` or a scan-listed spec (`routes.mjs:433-436`); whether `scan.specs` ever includes `specs--completed` is UNVERIFIED (`completedSpecs`, `sessions.mjs:430-443`, serves the Cleanup list only). CLI `open` refuses it (path is outside `<root>/specs`, `ui-prototype.mjs:425`). Options: leave archived pages unopenable from tools (open the file by hand), or widen the allow-list to `specs--completed/`.

**Gaps**
- No page in `overviews/` has a lookup feature yet; the listing and UI entry points are undecided and not researched here.
- Behavior for self-contained pages that fetch network resources or use `file://` origin restrictions: not checked.

**Research complete:** 2026-12-05

## Answer

**Facts found**

1. Both the browser console and the desktop app can open a local `.html` in the default browser through the same path: the page asks the console server (`/open-prototype`), and the server, which always runs on the person's own machine (the app starts it as a child process), spawns the OS opener with no shell. The app's own webview and Tauri permissions play no part, so nothing on the Tauri side needs widening.
2. The openers are `rundll32 url.dll,FileProtocolHandler` on Windows, `open` on macOS and `xdg-open` on Linux. Only Windows was run; macOS and Linux behavior is UNVERIFIED.
3. The server's only safety gate is the resolver: `prototypesDir` hardcodes `specs/<spec>/prototypes/`, and `fileIn` demands a bare `.md`/`.html` name, a real path inside that folder and a regular file. `openFile` itself checks nothing.
4. To admit `specs/<spec>/overviews/`, three things widen: the folder segment in `prototypesDir` (a parameter or a sibling resolver reusing the same checks), the `/open-prototype` route (a kind field or a sibling route in the route table with `origin: true`), and the page's caller in `docs.js`. A list of overviews would need its own counterpart of `listPrototypes` and `/prototypes`.
5. The skill script `ui-prototype.mjs open` already opens any existing `.html` under `specs/` at any depth with no change, but its check is looser (lexical, no symlink realpath).
6. With `NO_BROWSER` or `PLAN2CODE_NO_BROWSER` set, the console route answers ok while opening nothing, and it has no SSH, container or headless check; a failed `xdg-open` is swallowed. The skill script is stricter and reports `opened:false` with a reason for SSH, Codespaces, remote containers and `NO_BROWSER`.
7. Finalize moves the whole spec, `overviews/` included, to `specs--completed/`; neither the console route nor the script can reach it there today.

**What this implies**

- Opening works on the dev host from both surfaces with a modest widening of one resolver and one route; nothing new is needed in the app.
- On a remote or no-browser machine the console path fails silently today, so the person would click and see nothing unless the flow says otherwise.
- An archived spec's overview is only reachable by opening the file by hand unless the allow-list grows.

**Decisions this enables (not made here)**

- What the person sees when the page cannot open (remote, container, no browser) or the spec is archived: spun off as [When the page cannot open](./11-when-the-page-cannot-open.md).
- Widen the existing route or add a sibling: a planning detail for Plan, not a map question.

**Gist:** Both surfaces open the page through the local console server; widen `prototypesDir`, `/open-prototype` and its caller for `overviews/`; the route fails silently on remote or no-browser machines and cannot reach archived specs.
