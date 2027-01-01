# Release checklist

Run this before every release of the desktop app, on each system the release builds for: Windows
x64, macOS Apple silicon and Linux x64. Automated tests cover the logic and never start a real
window, a real terminal panel, or a real Claude, Devin or Codex, so everything here is by hand.

Work from the pre-release build: publish a GitHub pre-release so `release-app.yml` attaches the files,
then install from it. Tick each box per system and note anything that is a rough edge rather than a
failure.

`npm run build` here runs `tauri build` with bundling on, so a local build also produces `.msi`/NSIS
`.exe`/`.dmg`/`.deb` installer packages under `src-tauri/target/release/bundle/`. Ignore those: the
release workflow builds with `--no-bundle` and attaches only the plain executable per system (see
`.github/workflows/release-app.yml`); `install.js` is the only installer, and it places that plain
file directly after checking it against the release's checksum list.

## Before you start

- [ ] `node scripts/check-versions.mjs --tag v<version>` passes (version.json, package.json,
      CHANGELOG.md and the app's tauri.conf.json, package.json and Cargo.toml all agree)
- [ ] `npm test` passes at the repo root, with the app absent
- [ ] `cargo fmt --check`, `cargo clippy --workspace --all-targets -- -D warnings` and
      `cargo test --workspace` pass in `plan2code-app/`, and the `app` workflow is green on all
      three systems
- [ ] The pre-release has one `plan2code-app-<version>-<os>-<arch>` file per system and a
      `plan2code-app-<version>-SHA256SUMS.txt`

## Install and launch (each system)

- [ ] Run the installer from the pre-release: it offers the app, downloads it, verifies the checksum
      and places it in `~/.plan2code/app/`
- [ ] A deliberately corrupted download is rejected with the checksum message, and the skills and
      the `plan2code` command are still installed
- [ ] `plan2code` in a project asks for the agent, whether to turn its permission prompts off, and
      the model, then opens the app on that folder
- [ ] Answering `n` to the permission question starts the agent with its approval prompts on and no
      checks-off note in the bar; Enter starts it with checks off and the note shown
- [ ] With an app older than the launcher (install.json's `appVersion` below 3.4.4), answering `n`
      runs the agent in the terminal with the prompts on, never in the old app
- [ ] The agent and model picked in the launcher are the ones the app starts at once, with no
      launch card or checklist shown first, and New Session keeps them
- [ ] `plan2code --classic` runs the agent in the terminal with the app installed
- [ ] Linux only: with `DISPLAY` and `WAYLAND_DISPLAY` unset, `plan2code` runs the terminal flow
- [ ] The desktop shortcut opens the folder menu (Choose a folder first, recent folders under it) and then the app
- [ ] macOS: started from the desktop shortcut or `plan2code` in Terminal, the app's window opens in
      front of Terminal, as the active app
- [ ] macOS: the first start is stopped by Gatekeeper, **Open Anyway** in System Settings (Privacy &
      Security) lets it through, and `docs/desktop-app.md` describes what you saw
- [ ] macOS and Linux: start the app from the Dock, Finder or a `.desktop` file (not a terminal) on
      a machine where Node is only on PATH through nvm, Homebrew or Volta: the first-run checklist
      still finds Node and the installed CLIs, and the console and an agent still start
- [ ] macOS: from Finder, with Node set up by nvm in `~/.zshrc` only (not `~/.zprofile`), Node and
      the agent are found at start
- [ ] macOS: with Node and an agent on the login PATH (Homebrew, or nvm in `~/.zprofile`),
      `~/.zshrc` is read only on Check again, not at start
- [ ] macOS: with Homebrew's Node and the agent installed by npm under nvm in `~/.zshrc`, the agent
      is found at start
- [ ] macOS: the window opens within about a second, also with a `~/.zprofile` that hangs (given up
      on after 5 s) or a `~/.zshrc` that hangs (10 s); with Node found nowhere, the Node check then
      names the shell that timed out and offers Check again, not the install message
- [ ] macOS and Linux: `PLAN2CODE_RESOLVING_ENVIRONMENT` is `1` inside the shells that lookup
      starts (a `~/.zshrc` line that writes it to a file shows it), and unset in the agent's terminal
- [ ] macOS and Linux: after the app is force quit (Activity Monitor, or `kill -9`) with a dashboard
      showing, `ps -Ao pid,command | grep server.mjs` lists no console two minutes later
- [ ] macOS: canceling the folder picker (the `plan2code` launcher's, or Workspace's add folder)
      reads as a cancel; a picker that fails instead (an `osascript` error other than -128) shows
      an error in the console, and makes the launcher ask for the folder path to be typed
- [ ] Windows: SmartScreen's **More info**, then **Run anyway**, lets it through, and
      `docs/desktop-app.md` describes what you saw
- [ ] `plan2code update` updates the skills, the command and the app, including while the app is
      running (Windows replaces the file by renaming the old one aside)
- [ ] **Update and restart** (bar, with a newer release out): the bar shows the installer's progress,
      the app reopens on the same project, and says **Updated to vX** once; with an agent running it
      asks first, and Stay leaves the app up with **Restart Plan2Code** offered; a failed update
      (try it offline) leaves the old app running with a readable reason; **What's new** opens the
      release page in the default browser

## The window (each system)

- [ ] The dashboard shows in the frame and the terminal panel is visible beneath it
- [ ] macOS: the frame signs in by itself (WebKit gives it no cookie, so the console moves it under
      its own `/f/<key>/` path on `127.0.0.1`); a blank frame or a sign-in page in it is a failure
- [ ] Resizing the window keeps both usable; dragging the handle resizes the panel
- [ ] The bar shows the project folder; the permission note appears only while an agent started
      with checks off is running, never otherwise
- [ ] The OS window title (and so the taskbar entry) reads **Plan2Code - &lt;folder name&gt;**,
      not just **Plan2Code**; open a second window on a different folder and confirm they read
      apart in the taskbar without needing to restore either one
- [ ] The first run (no `firstRunDone` saved yet) shows the checklist (Node, an agent CLI, the
      project folder, the skills version) before the launch card; a later launch goes straight to
      the launch card
- [ ] The launch card offers agent, a model dropdown (the same models.json list the `plan2code`
      launcher asks with, hidden for an agent with no listed models), effort (Claude and Codex
      only) and permission mode (checks off is ticked by default, matching the plain `plan2code`
      launcher; untick it for an agent that keeps its normal approval prompts); a CLI it could
      not find is named, not just disabled
- [ ] **Dock the terminal to the right**: the splitter becomes vertical, and the
      dashboard keeps the rest of the width; dock it back to the bottom (the dock button is an icon with a tooltip and a label)
- [ ] **Collapse** the terminal to a thin strip (either dock) and its expand button (**Show the terminal**) brings it
      back; its size from before collapsing is remembered
- [ ] Docked right, collapsed: the strip holds only the expand button (and the pill, reading top-to-bottom),
      with nothing running off the edge
- [ ] Collapse the terminal (or shrink it small), let the agent go quiet for a while mid-answer: the
      **Agent may need you** pill appears on the strip; pressing it expands the terminal and focuses it, and the pill clears
- [ ] The splitter takes the keyboard (Tab to it, arrows step it 2%, Home and End go to the ends)
      and a double-click returns it to the default width; Ctrl or Cmd with plus, minus and 0 change the
      terminal's text size, and it is the same size after a relaunch
- [ ] Switch the theme (and the highlight) in User Preferences: the bar, the terminal frame, the terminal's
      colors and the OS title bar all follow at once, and a relaunch opens in that theme with no flash of
      the other one (check WebView2 on Windows, and WebKit on macOS and Linux: scrollbars, fonts, title bar)
- [ ] The window appears already painted (no white or blank frame), says "Starting Plan2Code" until the
      first screen, remembers its size and position, and opens maximized only on the very first launch
- [ ] Narrow the window: the model text leaves the top bar first, then the status line (both then sit in
      the agent menu), and the bar never scrolls; **+N more** opens a list of the other steps
- [ ] The top bar's project and agent menus open under their name, close on a click elsewhere (the
      console frame and the terminal included) or Escape, and are not cut off by the bar
- [ ] **Change project** in the top bar's project menu, with an agent running: it asks first, then the folder
      picker (Choose a folder, then recent folders) opens; canceling the picker leaves the running agent and its project untouched
- [ ] Start the app with no arguments: it shows the folder picker, not the last project; a recent folder opens in one click
- [ ] Change project, pick a different folder: the old agent and console stop, and the same agent starts in the new folder
      on the same model and mode, with its dashboard showing (the launch card, or the checklist if its own
      first run has not passed yet, only when no agent was in use)
- [ ] Reload the window (or navigate away and back) while an agent is running: the terminal redraws
      from where it was, not blank, and the dashboard reconnects to the same session
- [ ] When the app and the installed skills differ in version, the bar's right end offers **Update
      skills**, and nothing updates until it is pressed; with the console stopped as well, Reconnect
      the console shows first and "+1 more" names the update

## The terminal panel, with each real agent (each system)

Do each of Claude Code, Devin and Codex for a few minutes:

- [ ] Startup screen draws correctly
- [ ] Typing a prompt and getting an answer
- [ ] A long streamed answer scrolls and stays readable
- [ ] Resizing the window reflows the agent's screen
- [ ] Pasting several lines
- [ ] A line with Unicode and emoji
- [ ] Select text in the terminal: it copies on its own; Ctrl+Shift+C (Windows, Linux) or Cmd+C
      (macOS) copies the selection too; Ctrl+V (Windows, Linux) or Cmd+V (macOS) pastes
- [ ] macOS: Cmd+V pastes the text once, at once, with no **Paste** menu popping up first
- [ ] macOS: Ctrl+V reaches the agent instead of pasting (Claude Code pastes a copied image with it)
- [ ] Exiting the agent: the agent menu reads "ended" with the reason beside it, and New Session stays
      just left of it

## Agent lifecycle

- [ ] Start, then **New Session**: it confirms once, with Planny on a coffee break and no claim about unsaved
      work, then a fresh agent starts on the same agent, model, effort and permission mode, and the
      dashboard shows the pick-up chip with a brief that matches the session
- [ ] macOS and Linux: once New Session's dashboard shows, `ps -Ao pid,command | grep server.mjs` lists
      the new console only; the old one has stopped
- [ ] An agent that ends by itself leaves the app asking nothing until New Session is pressed or an agent
      is picked in the agent menu
- [ ] With an agent running, the agent menu lists the installed agents with a tick on that one; picking
      another asks first (with the handoff question when there is one), and its dashboard loads
- [ ] **Model and options** opens over the dashboard, filled with the running agent's choices; Cancel and
      Escape leave the agent running
- [ ] New Session's box offers **Use a different agent**, which opens the same dialog
- [ ] Pick an agent that cannot start: the app says so, and New Session brings the earlier one back
- [ ] Closing the window while an agent runs asks first, and "no" keeps the window open
- [ ] macOS: Cmd+Q and the app menu's Quit ask the same while an agent works, in the window; Quit
      from the Dock's menu quits at once with no question, and its cleanup still runs
- [ ] macOS: with another app in front, the window's close button asks in front of it, and one
      click on Quit quits; Cmd+Q with the window minimized brings the window back with the question
- [ ] macOS and Linux: after each way of quitting (Cmd+Q, the app menu's Quit, closing the window,
      a plain `kill` of the app, Ctrl+C or closing the terminal when the app's program was run from
      one, and on macOS Quit from the Dock), with an agent running, nothing is left:
      `ps -Ao pid,pgid,command | grep -E 'plan2code-app|server.mjs'` shows no app, no agent or
      process of its group, and no console the agent opened. After an agent that ended by itself,
      the same shows no app and no console it opened, while a process it left running in its
      group on purpose (a backgrounded dev server) is still there
- [ ] Windows only: start a CLI installed through npm (a `.cmd` shim), then New Session; check Task
      Manager and confirm no leftover `node.exe` (or the CLI's own process) is left running

## Agents and the taskbar (each system)

- [ ] A custom agent added in the console's User Preferences → Agents & models (the fake agent in `fake-agent/` works) shows in the launch card's picker after the built-ins, starts, and **New Session** starts the same agent again; the bypass box adds its bypass arguments
- [ ] With no agent CLI on `PATH` and no custom agent, the first-run checklist and the launch card show the explainer with each install command and an **Install page** link, and Start is off
- [ ] Each **Install page** link opens the right page in the default browser (Claude Code, Devin, Codex)
- [ ] Install an agent (or add a custom one), press **Check again**: it appears and Start turns on without restarting the app
- [ ] With only one agent installed and nothing remembered, the launch card starts on that agent, not Claude Code
- [ ] Windows: the taskbar button shows a green dot when it is your move and a red dot when Plan2Code needs attention, a green dot on a finished screen that still offers a button (back to the dashboard, a review), and no dot while the agent is busy, once a finished step has nothing left to press, or after the agent ends
- [ ] Windows: with the window unfocused, the button gives one short burst of flashes when it becomes your move or needs attention (not again on a repeat) and stays lit until the window gets focus
- [ ] macOS: the dock shows a red `!` badge when Plan2Code needs attention (no badge on your move), and bounces once when it becomes your move or needs attention while the app is in the background
- [ ] Linux: where the desktop shows badges, a count of 1 appears on needs attention, and the window is marked as wanting attention while unfocused
- [ ] Reloading the window, or ending the agent, clears the dot
- [ ] User Preferences → System → Desktop app (shown only inside the app, not in a browser tab) has **Show on the taskbar when Plan2Code needs me**, on by default; switching it off clears the dot at once and stops flashes, and the choice is still off after quitting and reopening the app

## Standalone path

- [ ] `/plan2code` typed inside an agent with the app closed opens the dashboard exactly as before
- [ ] `npm test` still passes with the app installed on this machine

## XSI (each system)

XSI is the optional second program (`plan2code-xsi`, guide in `docs/xsi.md`). Its release files are
built apart from the app's, so check them too. Test from the pre-release, on Windows, macOS and
Linux, and write what each system showed into `docs/xsi.md`.

- [ ] The pre-release has one `plan2code-xsi-<version>-<os>-<arch>` file per system (Windows x64,
      macOS arm64 and x64, Linux x64) and a `plan2code-xsi-<version>-SHA256SUMS.txt`

### First start

- [ ] The installer asks whether to add XSI, says what it does, and No is the default; a no is not
      asked again
- [ ] The first start of the unsigned app: note what the system shows and how to let it through
- [ ] The tray or menu bar icon appears, and its menu works
- [ ] Closing the window leaves XSI running; opening XSI again shows the same window
- [ ] Starting a second copy shows the first one's window and starts no second program
- [ ] Start at sign-in: switch it on, sign out and in, and XSI is running; note what the system shows
- [ ] One notification arrives
- [ ] Linux only: on GNOME without the tray extension there is no icon, and opening XSI again still
      shows the window

### Sleep and waking

- [ ] A turn missed while the computer slept starts once, 10 minutes after waking
- [ ] A run cut off by sleep carries on from its last finished step

### Updating and removing

- [ ] `plan2code update` during an XSI run: "after" waits for the run, then updates; "now" cuts the
      run off and it carries on later
- [ ] An update after a run and one with XSI not running both work
- [ ] The sign-in entry still starts XSI after an update
- [ ] Removing XSI alone leaves Plan2Code and the `XSI` branches; removing everything also leaves the
      branches
- [ ] `plan2code update` and an ordinary loop behave the same with XSI installed as without it

