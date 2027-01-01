// Hide the extra console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use plan2code_app_lib::agent_manager::{AgentEvent, AgentManager, AgentState, BeforeFresh, Sink};
use plan2code_app_lib::agents::{self, Agent, PermissionMode};
use plan2code_app_lib::announce::{AnnounceServer, PageNotice};
use plan2code_app_lib::attention::{self, Badge, Signal};
use plan2code_app_lib::console_supervisor::{
    app_origin, origin_of, session_has_ended, session_on_disk, AnnouncedConsoles, ConsoleSupervisor,
};
#[cfg(unix)]
use plan2code_app_lib::console_supervisor::{
    find_console_dir, stop_announced_on_end, stop_console_session,
};
use plan2code_app_lib::handoff;
use plan2code_app_lib::log;
use plan2code_app_lib::loop_driver::{self, Hooks, LastLoop, LoopFacts, LoopSlot};
use plan2code_app_lib::loop_mark::{LoopMark, MarkKind};
use plan2code_app_lib::models;
use plan2code_app_lib::node_check;
use plan2code_app_lib::project::{self, ProjectDir};
use plan2code_app_lib::quit_prompt::{loop_quit_prompt, quit_prompt, QuitCase};
use plan2code_app_lib::restart_brief;
use plan2code_app_lib::review_loop::{self, ReviewSlot};
use plan2code_app_lib::session_reader;
use plan2code_app_lib::settings;
#[cfg(windows)]
use plan2code_app_lib::task_dialog;
use plan2code_app_lib::ui_confirm;
use plan2code_app_lib::versions;
use plan2code_app_lib::xsi_busy;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{Emitter, Manager, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

type PageChannel = Arc<Mutex<Option<Channel<InvokeResponseBody>>>>;

// The project the app is working on, the console it supervises for it and the
// agent it runs there.
#[derive(Default)]
struct AppState {
    project: Mutex<Option<ProjectDir>>,
    // The agent and model the launcher chose, from its arguments.
    launch: project::LaunchChoice,
    console: Arc<Mutex<Option<ConsoleSupervisor>>>,
    agent: Mutex<Option<Arc<AgentManager>>>,
    // Where the agent's output and state changes go: the page's latest channel.
    page: PageChannel,
    // This window's endpoint for pages the agent's `console.mjs open` wants shown here.
    announce: Arc<Mutex<Option<AnnounceServer>>>,
    // Every console session an agent announced and the window took, to stop
    // when that agent ends or the app quits (macOS and Linux). On Windows the
    // agent's Job Object ends them, so nothing there records or reads this.
    #[cfg_attr(not(unix), allow(dead_code))]
    announced: Arc<AnnouncedConsoles>,
    // The Node check's result: it runs on a background thread after the
    // window opens (Task 9.10), so this is unchecked until it reports.
    node: Mutex<NodeReport>,
    // What the taskbar entry last said, and whether it may say anything.
    attention: Mutex<AttentionState>,
    // The app itself, once it is set up: the agent's sink clears the taskbar
    // through it when the agent ends.
    app: Arc<OnceLock<tauri::AppHandle>>,
    // The Implementation Loop running now, if any: in memory only, so an app
    // restart ends it (NFR-5).
    loop_run: LoopSlot,
    // The Review Loop running now, or the one that stopped and waits for
    // Continue or its report: in memory only, so an app restart ends it.
    review_run: ReviewSlot,
    // The last loop's project, spec, launch choice and confirmed quick check,
    // kept after the running record is gone so Resume, Fix together with an agent and
    // Finalize still work. Memory only.
    last_loop: Mutex<Option<LastLoop>>,
    // The branch the last loop started to push with Push and wait for checks
    // on: a Resume that would push another one shows the Start confirm.
    confirmed_push: Mutex<Option<String>>,
    // The version this app was running before an "Update and restart" brought it up: read
    // from app.json once at launch (and cleared there), for the page to say "Updated to vX".
    updated_from: Option<String>,
    // Confirms the shell's own modal is asked (ui_confirm.rs): the answers still to come, and
    // whether the page has begun listening for requests (until then the OS box asks instead).
    confirms: ui_confirm::Pending,
    confirm_ready: AtomicBool,
    // The mark XSI reads while a loop runs here (loop_mark.rs): taken once a
    // loop has begun, kept between phases, dropped when it ends, stops or the
    // app exits. `loop_ends` counts the loops' last events, so a mark taken
    // just as its loop ended is let go at once.
    loop_mark: Mutex<Option<LoopMark>>,
    loop_ends: AtomicU64,
}

/// What the Node check found, as the page reads it (`app_state` and the
/// `node-status` event share this shape). `checked` is false until the check
/// has finished; `problem` is the failure message, if any.
#[derive(Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct NodeReport {
    checked: bool,
    version: Option<String>,
    binary: Option<String>,
    problem: Option<String>,
}

/// Run the Node check off the main thread and publish its result: store it,
/// tell the page, and on a failure show the dialog and end the app, as
/// `main()` did before the window existed (FR-13). When the person's shell
/// timed out while asked for its PATH, a newer Node may well be installed, so
/// that dialog offers Check again, which asks the shell once more.
fn spawn_node_check(app: tauri::AppHandle) {
    std::thread::spawn(move || loop {
        let status = node_check::check_node();
        let problem = node_check::problem_message(&status);
        let shell_timed_out = !matches!(status, node_check::NodeStatus::Ok(_))
            && node_check::shell_timed_out().is_some();
        let version = match &status {
            node_check::NodeStatus::Ok(version) => Some(version.clone()),
            _ => None,
        };
        let binary = version
            .as_ref()
            .and_then(|_| node_check::node_binary_path());
        let report = NodeReport {
            checked: true,
            version,
            binary,
            problem: problem.clone(),
        };
        if let Ok(mut slot) = app.state::<AppState>().node.lock() {
            *slot = report.clone();
        }
        let _ = app.emit("node-status", &report);
        let Some(message) = problem else {
            return;
        };
        if shell_timed_out {
            // Check again is the default; Quit ends the app.
            let again = app
                .dialog()
                .message(&message)
                .title("Plan2Code could not finish looking for Node.js")
                .kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "Check again".to_string(),
                    "Quit".to_string(),
                ))
                .blocking_show();
            if again {
                node_check::refresh_path();
                continue;
            }
            std::process::exit(1);
        }
        // The first button is the default: Open nodejs.org, then the app ends either way.
        let open_site = app
            .dialog()
            .message(&message)
            .title("Plan2Code needs Node.js")
            .kind(MessageDialogKind::Error)
            .buttons(MessageDialogButtons::OkCancelCustom(
                "Open nodejs.org".to_string(),
                "Quit".to_string(),
            ))
            .blocking_show();
        if open_site {
            let _ = open_url("https://nodejs.org");
        }
        std::process::exit(1);
    });
}

// The console page's last state as the taskbar shows it (attention.rs), and
// the Desktop app switch, `taskbarSignal` in app.json.
struct AttentionState {
    last: Option<Signal>,
    enabled: bool,
}

impl Default for AttentionState {
    fn default() -> Self {
        AttentionState {
            last: None,
            enabled: true,
        }
    }
}

// The operating system and, on Windows, the build number xterm needs for ConPTY.
#[tauri::command]
fn platform_info() -> serde_json::Value {
    let build = if cfg!(windows) { windows_build() } else { None };
    serde_json::json!({ "os": std::env::consts::OS, "windowsBuild": build })
}

// What the launch card offers per agent: whether its CLI is on PATH (else how
// to install it), and whether it takes its own reasoning effort; plus the
// warnings about agents.json. Async, so a refresh, which can spend seconds in
// the person's shell, runs on a blocking thread instead of freezing the window.
#[tauri::command]
async fn agent_availability(refresh: Option<bool>) -> Result<serde_json::Value, String> {
    let refresh = refresh == Some(true);
    tauri::async_runtime::spawn_blocking(move || agent_list(refresh))
        .await
        .map_err(|e| e.to_string())
}

// The agent list `agent_availability` answers with.
fn agent_list(refresh: bool) -> serde_json::Value {
    // "Check again" also works the PATH out again and re-reads the shipped
    // agent list, so a CLI whose installer added a new folder to PATH, or a
    // list an update rewrote, is seen without restarting the app.
    if refresh {
        node_check::refresh_path();
        agents::refresh_agent_list();
    }
    // Built-ins from the shipped list first, then the custom agents, read
    // afresh on every call so "Check again" sees a change to agents.json.
    // `state` is the shared lookup's answer: found (on PATH), outside (on
    // the saved PATH, in npm's folder or an install folder: needs setup,
    // not missing) or missing. `folder` names where an outside hit lives.
    let mut entries: Vec<_> = agents::builtin_entries()
        .iter()
        .map(|entry| {
            let hit = agents::lookup_agent(entry);
            serde_json::json!({
                "id": entry.id,
                "label": entry.name,
                "installed": hit.state == "found",
                "state": hit.state,
                "path": hit.path.map(|p| p.to_string_lossy().into_owned()),
                "folder": hit.folder.map(|p| p.to_string_lossy().into_owned()),
                "installHint": agents::install_hint(entry),
                "installUrl": entry.install_url,
                "hasEffort": agents::has_effort(&entry.id),
                "custom": false,
                "models": models::models_for_builtin(&entry.id),
            })
        })
        .collect();
    let (customs, warnings) = agents::custom_agents();
    for custom in customs {
        let at = Agent::Custom(custom.clone()).installed_at();
        entries.push(serde_json::json!({
            "id": custom.id,
            "label": custom.name,
            "installed": at.is_some(),
            "state": if at.is_some() { "found" } else { "missing" },
            "path": at.map(|p| p.to_string_lossy().into_owned()),
            "installHint": null,
            "installUrl": null,
            "hasEffort": false,
            "custom": true,
            "models": custom.models,
        }));
    }
    // What was skipped in agents.json, so a custom agent that vanished from
    // the picker is explained, as the launcher and the console do.
    serde_json::json!({ "agents": entries, "warnings": warnings })
}

// Opens a built-in agent install page in the default browser. Any other id
// is an error: the page never names the link itself.
#[tauri::command]
fn open_install_page(id: String) -> Result<(), String> {
    open_url(&agents::install_page_url(&id)?)
}

// Opens a web address in the default browser, with the same switches as the console
// open-link.mjs.
fn open_url(url: &str) -> Result<(), String> {
    // The same switches as the console open-link.mjs.
    if std::env::var_os("NO_BROWSER").is_some_and(|v| !v.is_empty())
        || std::env::var_os("PLAN2CODE_NO_BROWSER").is_some_and(|v| !v.is_empty())
    {
        return Ok(());
    }
    let mut command = if cfg!(windows) {
        let mut c = std::process::Command::new("rundll32.exe");
        c.args(["url.dll,FileProtocolHandler", url]);
        c
    } else if cfg!(target_os = "macos") {
        let mut c = std::process::Command::new("open");
        c.arg(url);
        c
    } else {
        let browser = std::env::var("BROWSER")
            .ok()
            .filter(|b| !b.is_empty())
            .unwrap_or_else(|| "xdg-open".to_string());
        let mut c = std::process::Command::new(browser);
        c.arg(url);
        c
    };
    command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    command
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("could not open {url}: {e}"))
}

// `cmd /c ver` prints e.g. `Microsoft Windows [Version 10.0.26300.1234]`.
fn windows_build() -> Option<u32> {
    let mut command = std::process::Command::new("cmd");
    command.args(["/c", "ver"]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let out = command.output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let version = text.split("Version ").nth(1)?;
    version.split('.').nth(2)?.trim().parse().ok()
}

// Sends the agent's output as raw bytes and its state changes as JSON, on the
// page's latest channel. Nothing is sent while no page has registered one. An
// agent that ends takes the taskbar's dot with it, page or no page.
fn page_sink(page: PageChannel, app: Arc<OnceLock<tauri::AppHandle>>) -> Sink {
    Arc::new(move |event| {
        if let AgentEvent::State(snapshot) = &event {
            if let (AgentState::Ended { .. }, Some(app)) = (&snapshot.state, app.get()) {
                clear_attention(app);
            }
        }
        let Ok(guard) = page.lock() else { return };
        let Some(channel) = guard.as_ref() else {
            return;
        };
        let body = match event {
            AgentEvent::Output(bytes) => InvokeResponseBody::Raw(bytes),
            AgentEvent::State(snapshot) => match serde_json::to_string(&snapshot) {
                Ok(json) => InvokeResponseBody::Json(json),
                Err(_) => return,
            },
        };
        let _ = channel.send(body);
    })
}

// The manager for the current project, made on first use. A manager for a
// different folder replaces an idle one.
fn agent_for_project(state: &AppState) -> Result<Arc<AgentManager>, String> {
    let dir = {
        let project = state.project.lock().map_err(|e| e.to_string())?;
        project
            .as_ref()
            .map(|p| p.dir.clone())
            .ok_or("no project folder chosen")?
    };
    let mut guard = state.agent.lock().map_err(|e| e.to_string())?;
    if let Some(agent) = guard.as_ref() {
        // Only the same folder's manager is reused: an active agent for a
        // folder the project has since moved away from must not be handed
        // back as if it belonged to the new one.
        if agent.folder() == &dir {
            return Ok(Arc::clone(agent));
        }
    }
    let sink = page_sink(Arc::clone(&state.page), Arc::clone(&state.app));
    let agent = Arc::new(AgentManager::new(dir, sink));
    agent.set_before_fresh(before_fresh_hook(state));
    agent.set_forget_session(forget_session_hook(state));
    // On Windows the agent's Job Object already ends every console it opened.
    #[cfg(unix)]
    {
        let project_dir = agent.folder().clone();
        let console = Arc::clone(&state.console);
        agent.set_ended(stop_announced_on_end(
            Arc::clone(&state.announced),
            move || followed_sid(&console),
            move |sid| stop_announced_console(&project_dir, sid),
        ));
    }
    *guard = Some(Arc::clone(&agent));
    Ok(agent)
}

// The session the window's console supervisor follows, if any.
fn followed_sid(console: &Mutex<Option<ConsoleSupervisor>>) -> Option<String> {
    console
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .as_ref()
        .map(|sup| sup.session().sid.clone())
}

// The project's folder, or the current one with none chosen.
#[cfg(unix)]
fn project_folder(state: &AppState) -> std::path::PathBuf {
    state
        .project
        .lock()
        .ok()
        .and_then(|p| p.as_ref().map(|p| p.dir.clone()))
        .unwrap_or_else(|| std::path::PathBuf::from("."))
}

// Stops one console an agent announced, from that agent's project folder. A
// failure is only logged, since no page is left to show it.
#[cfg(unix)]
fn stop_announced_console(project_dir: &std::path::Path, sid: &str) {
    let stopped = find_console_dir()
        .and_then(|console_dir| stop_console_session(&console_dir, project_dir, sid));
    if let Err(error) = stopped {
        log::line(&format!(
            "plan2code: could not stop the console {sid}: {error}"
        ));
    }
}

// What New Session does before the fresh agent starts. When the person said
// yes to a handoff in its confirm, it leaves the brief for the dashboard, from
// the console session running now. Either way it then forgets that
// session, so the fresh agent's `open` starts one of its own: a session that
// joined the old one would carry its meter along, still red after the very
// press the red meter asks for. The old console is left running under the
// window until the new page takes over: on macOS and Linux the app stops it
// then (`take_announced`); elsewhere it shuts itself down once its page is gone.
fn before_fresh_hook(state: &AppState) -> BeforeFresh {
    let console = Arc::clone(&state.console);
    let announce = Arc::clone(&state.announce);
    Arc::new(move |leave| {
        let sid = console
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().map(|sup| sup.session().sid.clone()));
        if let (Some(sid), Some(home)) = (sid.as_deref(), session_reader::console_home()) {
            restart_brief::leave_spec(&home, sid, chrono::Utc::now().timestamp_millis());
        }
        let note = sid.and_then(|sid| restart_brief::note_for_restart(&sid, leave));
        if let Ok(guard) = announce.lock() {
            if let Some(server) = guard.as_ref() {
                server.forget_current();
            }
        }
        note
    })
}

// What the loop does before a phase's fresh agent starts: forget the console
// session the window follows, so the new agent's `open` starts its own.
fn forget_session_hook(state: &AppState) -> plan2code_app_lib::agent_manager::ForgetSession {
    let announce = Arc::clone(&state.announce);
    Arc::new(move || {
        if let Ok(guard) = announce.lock() {
            if let Some(server) = guard.as_ref() {
                server.forget_current();
            }
        }
    })
}

fn current_agent(state: &AppState) -> Option<Arc<AgentManager>> {
    state.agent.lock().ok().and_then(|guard| guard.clone())
}

// The origin the app page has, which the console must allow as its frame
// parent. In a release build that is a constant, but `tauri dev` serves the
// page from a loopback dev server, so the window is asked for its real URL.
/// A page the agent's `open` announced: the supervisor follows it, or adopts
/// it when the agent started the console (the app owns its stop from there).
/// Says whether the window should show it. A session outside this app's
/// console store is refused: `cargo test` run by the agent inside the app
/// once announced a test's throwaway console, the window followed it, and
/// when the test shut it down the reconnect opened an empty dashboard, so the
/// build's own page was never seen again.
/// On macOS and Linux, a console an ended agent left under the window stops
/// here, since the window has moved on from it.
fn take_announced(
    state: &AppState,
    notice: &PageNotice,
    origin: String,
    on_disk: impl Fn(&str) -> bool,
) -> bool {
    if !on_disk(&notice.sid) {
        return false;
    }
    // An agent-less setup session never takes the window by announcing
    // itself (NFR-2): the only setup console allowed here is the one the app
    // itself started for Set up an agent, which carries no announce
    // variables and drives the frame through console_setup_start instead.
    if notice.workflow == "setup" {
        return false;
    }
    // The agent opened it: it ends with that agent, or with the app (on
    // Windows the agent's Job Object ends it).
    #[cfg(unix)]
    state.announced.record(&notice.sid);
    if let Ok(mut guard) = state.console.lock() {
        match guard.as_mut() {
            Some(sup) => sup.follow(&notice.url, &notice.sid),
            None => {
                let dir = state
                    .project
                    .lock()
                    .ok()
                    .and_then(|p| p.as_ref().map(|p| p.dir.clone()));
                if let Some(dir) = dir {
                    if let Ok(sup) = ConsoleSupervisor::adopt(dir, origin, &notice.url, &notice.sid)
                    {
                        *guard = Some(sup);
                    }
                }
            }
        }
    }
    #[cfg(unix)]
    {
        let project_dir = project_folder(state);
        state.announced.stop_left(&notice.sid, move |sid| {
            stop_announced_console(&project_dir, sid)
        });
    }
    true
}

fn window_origin(app: &tauri::AppHandle) -> String {
    app.get_webview_window("main")
        .and_then(|window| window.url().ok())
        .and_then(|url| origin_of(url.as_str()))
        .unwrap_or_else(|| app_origin().to_string())
}

// Gives the agent the in-app signal: this window's announce endpoint and the
// origin its console must allow. The agent's own `open` then shows its pages
// here (it asks the window which session is current). Without an endpoint the
// agent gets nothing and opens pages the plain way.
fn sync_agent_env(app: &tauri::AppHandle) {
    let state = app.state::<AppState>();
    let Some(agent) = current_agent(&state) else {
        return;
    };
    let env = match state.announce.lock().ok() {
        Some(guard) => guard
            .as_ref()
            .map(|server| {
                server.agent_env(&window_origin(app), &app.package_info().version.to_string())
            })
            .unwrap_or_default(),
        None => Vec::new(),
    };
    agent.set_env(env);
}

// `on_output` is deliberately not a parameter here: `agent_reattach` already
// registered `state.page` when the page mounted (`main()` on the frontend
// calls it before this), and that registration must stay the only one. Every
// Channel argument Tauri deserializes for an invoke is a fresh wrapper around
// the same frontend id; dropping one (as happened here when it replaced the
// reattach registration) sends the frontend an "end" message that
// unregisters that id for good, breaking all future sends through it.
// The window's own commands that would end or replace the loop's agent refuse
// while a loop runs, between phases too (the slot holds a record then). The
// loop's own agent starts go through `loop_driver::start_with`, not these
// commands, and `agent_input` stays open so a trust or login prompt can be
// answered.
fn refuse_while_looping(state: &AppState, what: &str) -> Result<(), String> {
    if loop_driver::is_running(&state.loop_run) || review_loop::is_running(&state.review_run) {
        return Err(format!(
            "A loop is running. Stop it before you change the {what}."
        ));
    }
    Ok(())
}

// Async, like the other commands that may wait on the PATH lookup: the first start
// can wait for the person's shell (node_check::resolved_path), and must not freeze
// the window meanwhile.
#[tauri::command(async)]
#[allow(clippy::too_many_arguments)] // one argument per key the frontend passes to invoke
fn agent_start(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    kind: String,
    model: Option<String>,
    effort: Option<String>,
    mode: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    refuse_while_looping(&state, "agent")?;
    let kind = agents::find_agent(&kind).ok_or_else(|| format!("unknown agent: {kind}"))?;
    let mode =
        PermissionMode::from_id(&mode).ok_or_else(|| format!("unknown permission mode: {mode}"))?;
    let agent = agent_for_project(&state)?;
    agent.resize(cols, rows)?;
    sync_agent_env(&app);
    agent.start(kind.clone(), model, effort, mode, None)?;
    // A settings file that cannot be written must not stop the agent.
    if let Some(file) = settings::settings_file() {
        let _ = settings::save_last_agent(&file, kind.id());
    }
    Ok(())
}

#[tauri::command]
fn agent_input(state: State<'_, AppState>, data: String) -> Result<(), String> {
    match current_agent(&state) {
        Some(agent) => agent.input(data.as_bytes()),
        None => Ok(()),
    }
}

#[tauri::command]
fn agent_resize(state: State<'_, AppState>, cols: u16, rows: u16) -> Result<(), String> {
    match current_agent(&state) {
        Some(agent) => agent.resize(cols, rows),
        None => Ok(()),
    }
}

/// New Session. `leave_brief` is the person's answer to its confirm: a
/// handoff for the dashboard is written only on a yes.
#[tauri::command(async)]
fn agent_restart(state: State<'_, AppState>, leave_brief: bool) -> Result<(), String> {
    refuse_while_looping(&state, "agent")?;
    current_agent(&state)
        .ok_or("no agent has been started")?
        .restart(leave_brief)
}

/// Change agent while one has been started: end it and start the picked one.
/// `leave_brief` is the person's answer about a handoff, as for New Session.
#[tauri::command(async)]
#[allow(clippy::too_many_arguments)] // one argument per key the frontend passes to invoke
fn agent_change(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    kind: String,
    model: Option<String>,
    effort: Option<String>,
    mode: String,
    leave_brief: bool,
) -> Result<(), String> {
    refuse_while_looping(&state, "agent")?;
    let kind = agents::find_agent(&kind).ok_or_else(|| format!("unknown agent: {kind}"))?;
    let mode =
        PermissionMode::from_id(&mode).ok_or_else(|| format!("unknown permission mode: {mode}"))?;
    let agent = current_agent(&state).ok_or("no agent has been started")?;
    sync_agent_env(&app);
    agent.change(kind.clone(), model, effort, mode, leave_brief)?;
    // A settings file that cannot be written must not stop the agent.
    if let Some(file) = settings::settings_file() {
        let _ = settings::save_last_agent(&file, kind.id());
    }
    Ok(())
}

/// The handoff New Session could leave for the console session the window is
/// on, so its confirm can ask about it. `None` when there is nothing to offer.
#[tauri::command]
fn restart_brief_offer(state: State<'_, AppState>) -> Option<restart_brief::BriefOffer> {
    let sid = state
        .console
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|sup| sup.session().sid.clone()))?;
    restart_brief::offer_for_restart(&sid)
}

fn idle_snapshot_json() -> serde_json::Value {
    serde_json::json!({ "state": "idle", "kind": null, "mode": null, "generation": 0 })
}

/// A page that just mounted (a reload, or this window's first paint while an
/// agent survived it) registers its output channel here instead of through
/// `agent_start`, which would try to start a second agent. Replays the
/// current generation's recent output on it at once, so the terminal does
/// not come up blank.
#[tauri::command]
fn agent_reattach(
    state: State<'_, AppState>,
    on_output: Channel<InvokeResponseBody>,
) -> Result<serde_json::Value, String> {
    let agent = current_agent(&state);
    *state.page.lock().map_err(|e| e.to_string())? = Some(on_output.clone());
    if let Some(agent) = &agent {
        let replay = agent.replay();
        if !replay.is_empty() {
            let _ = on_output.send(InvokeResponseBody::Raw(replay));
        }
    }
    Ok(match &agent {
        Some(agent) => serde_json::to_value(agent.snapshot()).unwrap_or_default(),
        None => idle_snapshot_json(),
    })
}

// Set while a quit box is open, so a second close or quit does not stack another.
static QUIT_OPEN: AtomicBool = AtomicBool::new(false);

// Clears QUIT_OPEN when the box closes, however its handler ends.
struct QuitOpen;

impl Drop for QuitOpen {
    fn drop(&mut self) {
        QUIT_OPEN.store(false, Ordering::SeqCst);
        // Stay was the answer (a Quit has already taken the plan): no restart is pending.
        if let Ok(mut plan) = RESTART_ON_QUIT.lock() {
            *plan = None;
        }
    }
}

// What an "Update and restart" starts once the app has shut down: the app file to run, the
// project folder to hand it, and this app's version for the "Updated to vX" note.
struct RestartPlan {
    exe: PathBuf,
    project: Option<PathBuf>,
    from_version: String,
}

// Set by `restart_app`, taken by `quit_app`. A Stay answer to the quit check clears it
// (`QuitOpen`'s drop), so a later ordinary quit never restarts.
static RESTART_ON_QUIT: Mutex<Option<RestartPlan>> = Mutex::new(None);

// Starts the new app, detached so it outlives this process. The note for its first page goes
// to app.json first.
fn spawn_restart(plan: &RestartPlan) -> Result<(), String> {
    if let Some(file) = settings::settings_file() {
        let _ = settings::save_updated_from(&file, &plan.from_version);
    }
    let mut command = std::process::Command::new(&plan.exe);
    command
        .args(versions::restart_args(plan.project.as_deref()))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0000_0008 | 0x0000_0200); // DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    command
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("could not start {}: {e}", plan.exe.display()))
}

// Asks through the shell's own modal and waits for the answer: one look for every confirm, with the
// safe button first and focused. None when the page cannot show it (no window yet, or its modal is
// not listening): the caller then asks with the OS box. Blocks, so never call it on the event loop.
fn ask_in_window(
    app: &tauri::AppHandle,
    build: impl FnOnce(String) -> ui_confirm::ConfirmRequest,
) -> Option<ui_confirm::Answer> {
    let state = app.state::<AppState>();
    if !state.confirm_ready.load(Ordering::SeqCst) || app.get_webview_window("main").is_none() {
        return None;
    }
    let (id, rx) = state.confirms.register();
    let request = build(id.clone());
    if app.emit("confirm-request", &request).is_err() {
        state.confirms.forget(&id);
        return None;
    }
    let answer = ui_confirm::wait_for(&rx, ui_confirm::ANSWER_TIMEOUT);
    state.confirms.forget(&id);
    // Whatever the page still shows for this request goes away with it.
    let _ = app.emit("confirm-cancel", &id);
    Some(answer)
}

// The modal's answer, by the id the request carried. A stale or invented id changes nothing.
#[tauri::command]
fn confirm_answer(state: State<'_, AppState>, id: String, answer: String) {
    state
        .confirms
        .answer(&id, ui_confirm::Answer::from_word(&answer));
}

// The page is listening for `confirm-request` from now on.
#[tauri::command]
fn confirm_ready(state: State<'_, AppState>) {
    state.confirm_ready.store(true, Ordering::SeqCst);
    // A page that has only now started listening (a reload) shows no older modal: whatever was
    // asked before it listened is Cancel, not a thread waiting out the timeout with the quit
    // check (QUIT_OPEN) held.
    state.confirms.cancel_all();
}

// The bar's "..." menu and the macOS menu's Quit: the same quit check as closing the window.
#[tauri::command]
fn request_quit(app: tauri::AppHandle) {
    if agent_is_active(&app) {
        confirm_quit(&app);
    } else {
        quit_app(&app);
    }
}

// Asks before quitting while an agent runs; anything but Quit keeps the app
// open. The words follow whose turn the page last reported (quit_prompt.rs).
fn confirm_quit(app: &tauri::AppHandle) {
    if QUIT_OPEN.swap(true, Ordering::SeqCst) {
        return;
    }
    let open = QuitOpen;
    let last = app
        .state::<AppState>()
        .attention
        .lock()
        .ok()
        .and_then(|guard| guard.last);
    // A running loop has its own words, naming what is committed.
    let prompt = match loop_driver::quit_facts(&app.state::<AppState>().loop_run) {
        Some((phase, phases, committed)) => loop_quit_prompt(phase, phases, &committed),
        None => quit_prompt(last),
    };
    #[cfg(windows)]
    {
        if let Some(parent) = app
            .get_webview_window("main")
            .and_then(|window| window.hwnd().ok())
        {
            // TaskDialog blocks until it closes, so it runs off the event loop.
            let app = app.clone();
            let parent = parent.0 as isize;
            std::thread::spawn(move || {
                let _open = open;
                if task_dialog::ask(parent as _, &prompt) {
                    quit_app(&app);
                }
            });
            return;
        }
    }
    let kind = match prompt.case {
        QuitCase::Waiting => MessageDialogKind::Info,
        QuitCase::Working => MessageDialogKind::Warning,
    };
    // Closing the window while another app is in front leaves this app inactive, and its web
    // view ignores the first click on an inactive window; a minimized window would show the
    // question to nobody. So the window is unminimized and focused before it asks.
    #[cfg(target_os = "macos")]
    if let Some(window) = app.get_webview_window("main") {
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
        }
        let _ = window.set_focus();
    }
    // Off Windows the shell's own modal asks, with Stay first and focused, so Stay is the default
    // answer everywhere (the plugin's box makes Quit the default). The OS box is the fallback for a
    // page that cannot show it. Both wait off the event loop.
    let app = app.clone();
    std::thread::spawn(move || {
        let _open = open;
        #[cfg(not(windows))]
        {
            let asked = ask_in_window(&app, |id| {
                ui_confirm::quit_request(
                    id,
                    &prompt.heading,
                    &prompt.message,
                    &prompt.quit,
                    &prompt.stay,
                )
            });
            if let Some(answer) = asked {
                if answer == ui_confirm::Answer::Yes {
                    quit_app(&app);
                }
                return;
            }
        }
        // The plugin makes its first button the default, so here Enter means Quit. Stay first
        // would make Esc quit instead, since the plugin reads Esc as "not the first button".
        let quit = app
            .dialog()
            .message(prompt.message.clone())
            .title(prompt.heading.clone())
            .kind(kind)
            .buttons(MessageDialogButtons::OkCancelCustom(
                prompt.quit.clone(),
                prompt.stay.clone(),
            ))
            .blocking_show();
        if quit {
            quit_app(&app);
        }
    });
}

// A running loop counts even between two phases, when no agent runs for a moment.
fn agent_is_active(app: &tauri::AppHandle) -> bool {
    let state = app.state::<AppState>();
    loop_driver::is_running(&state.loop_run)
        || review_loop::is_running(&state.review_run)
        || current_agent(&state).is_some_and(|agent| agent.is_active())
}

// Stops everything this app's work left running, then exits.
fn quit_app(app: &tauri::AppHandle) {
    let restart = RESTART_ON_QUIT.lock().ok().and_then(|mut plan| plan.take());
    one_cleanup_at_a_time(|| {
        shutdown_now(app);
        if let Some(plan) = restart {
            if let Err(error) = spawn_restart(&plan) {
                log::line(&format!("plan2code: restart failed: {error}"));
            }
        }
    });
    app.exit(0);
}

// The quit cleanup for the routes that skip `quit_app` (macOS and Linux): a
// signal, and `RunEvent::Exit`. Safe to call twice, and at once from two routes.
#[cfg(unix)]
fn shutdown(app: &tauri::AppHandle) {
    one_cleanup_at_a_time(|| shutdown_now(app));
}

// Each cleanup step takes its work out of shared state first, so a second
// route that ran meanwhile (Ctrl+C during the bar's Quit, Dock Quit during a
// signal's cleanup) would find nothing left, exit, and cut the first one
// short. It waits for the first to finish instead.
fn one_cleanup_at_a_time<T>(cleanup: impl FnOnce() -> T) -> T {
    static CLEANUP: Mutex<()> = Mutex::new(());
    let _running = CLEANUP.lock().unwrap_or_else(|e| e.into_inner());
    cleanup()
}

fn shutdown_now(app: &tauri::AppHandle) {
    let state = app.state::<AppState>();
    shutdown_with(&state);
    #[cfg(unix)]
    {
        let project_dir = project_folder(&state);
        stop_other_announced(&state, |sid| stop_announced_console(&project_dir, sid));
    }
}

// Stops the loops, the agent, then the console, each before returning: the app
// may exit straight after, and a stop left to a thread would lose that race.
// The loops go first: their records are dropped without a word to the page, so
// their watch threads never take the ended agent for a crash.
fn shutdown_with(state: &AppState) {
    loop_driver::abandon(&state.loop_run);
    review_loop::abandon(&state.review_run);
    drop_loop_mark(state);
    if let Some(agent) = current_agent(state) {
        agent.stop();
    }
    settle_agent_ends(state);
    if let Ok(mut guard) = state.console.lock() {
        if let Some(mut console) = guard.take() {
            if let Err(error) = stop_supervised(state, &mut console) {
                let sid = &console.session().sid;
                log::line(&format!(
                    "plan2code: could not stop the console {sid}: {error}"
                ));
            }
        }
    }
}

// After `shutdown_with`, stops every announced console still recorded, side by
// side on threads of their own, each bounded by the console stop's deadline, so
// a quit waits for the slowest one, not their sum. On Windows the agent's Job
// Object ends those consoles.
#[cfg(unix)]
fn stop_other_announced(state: &AppState, stop_sid: impl Fn(&str) + Sync) {
    let sids = state.announced.take_all();
    let stop_sid = &stop_sid;
    std::thread::scope(|scope| {
        for sid in &sids {
            scope.spawn(move || stop_sid(sid));
        }
    });
}

// Waits for the threads an agent's end or a new page started (macOS and Linux)
// to finish stopping consoles and deciding whether the followed one stays
// recorded. Call it before taking the console lock: an end's thread takes that
// lock too, and a decision made after the stop would record the console again.
fn settle_agent_ends(state: &AppState) {
    #[cfg(unix)]
    state.announced.finish_stops();
    #[cfg(not(unix))]
    let _ = state;
}

// Stops the console the window follows and, on macOS and Linux, forgets it as
// an announced one, so no later agent's end or quit stops it again. Call
// `settle_agent_ends` before taking the console lock.
fn stop_supervised(state: &AppState, sup: &mut ConsoleSupervisor) -> Result<(), String> {
    let stopped = sup.stop();
    #[cfg(unix)]
    state.announced.forget(&sup.session().sid);
    #[cfg(not(unix))]
    let _ = state;
    stopped
}

// The console page's state, told on every change (`attention` from the page):
// the taskbar's dot for this system, and one flash on a change into the
// person's move or needs attention while the window is not focused. An
// unknown word does nothing.
#[tauri::command]
fn set_attention(app: tauri::AppHandle, signal: String) {
    if let Some(next) = Signal::from_id(&signal) {
        apply_signal(&app, next);
    }
}

// The dot and the flash for a state. The page's `attention` message comes here,
// and so does the loop when a question starts holding it: the dot and flash
// then do not depend on the page, which is locked while the loop drives.
fn apply_signal(app: &tauri::AppHandle, next: Signal) {
    let state = app.state::<AppState>();
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let (prev, enabled) = {
        let Ok(mut guard) = state.attention.lock() else {
            return;
        };
        (guard.last.replace(next), guard.enabled)
    };
    apply_badge(
        &window,
        attention::badge_for(next, std::env::consts::OS, enabled),
    );
    if attention::should_flash(prev, next, window.is_focused().unwrap_or(true), enabled) {
        let _ = window.request_user_attention(Some(tauri::UserAttentionType::Informational));
    }
}

// The one place a badge reaches the window, in each system's own form. A call
// that fails changes nothing else: the taskbar is a hint, never a blocker.
#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", target_os = "linux")),
    allow(unused_variables)
)]
fn apply_badge(window: &tauri::WebviewWindow, badge: Badge) {
    #[cfg(target_os = "windows")]
    {
        let icon = match badge {
            Badge::Dot(color) => Some(tauri::image::Image::new_owned(
                attention::dot_rgba(color, attention::DOT_SIZE),
                attention::DOT_SIZE,
                attention::DOT_SIZE,
            )),
            _ => None,
        };
        let _ = window.set_overlay_icon(icon);
    }
    #[cfg(target_os = "macos")]
    {
        let label = match badge {
            Badge::Label(text) => Some(text.to_string()),
            _ => None,
        };
        let _ = window.set_badge_label(label);
    }
    #[cfg(target_os = "linux")]
    {
        let count = match badge {
            Badge::Count(count) => Some(count),
            _ => None,
        };
        let _ = window.set_badge_count(count);
    }
}

// No dot and no flash: the agent ended, the page went away, or the switch was
// turned off. Whose turn it is is unknown until the page tells again, so the
// quit check uses its working words meanwhile (the agent may be mid-step).
fn clear_attention(app: &tauri::AppHandle) {
    if let Ok(mut guard) = app.state::<AppState>().attention.lock() {
        guard.last = None;
    }
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    apply_badge(&window, Badge::None);
    let _ = window.request_user_attention(None);
}

// The app page clears it when a new page loads in the frame or none answers.
#[tauri::command]
fn clear_attention_cmd(app: tauri::AppHandle) {
    clear_attention(&app);
}

// The Desktop app switch in the console's User Preferences (`taskbar` from the
// page). Off clears the dot and stops flashes; on shows the dot for the state
// the page last told at once, since the page only tells it again on a change.
// Either way the last state is kept. Saved in the app's own app.json, never
// in the console's files.
#[tauri::command]
fn set_taskbar_signal(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    on: bool,
) -> Result<(), String> {
    let saved = settings::settings_file()
        .ok_or_else(|| "no home folder found".to_string())
        .and_then(|file| settings::save_taskbar_signal(&file, on));
    let last = {
        let Ok(mut guard) = state.attention.lock() else {
            return saved;
        };
        guard.enabled = on;
        guard.last.unwrap_or(Signal::Plain)
    };
    if let Some(window) = app.get_webview_window("main") {
        apply_badge(
            &window,
            attention::badge_for(last, std::env::consts::OS, on),
        );
        if !on {
            let _ = window.request_user_attention(None);
        }
    }
    saved
}

/// What the page draws its bar from: the folder (or that none is chosen yet)
/// and the agent the picker starts on.
#[tauri::command]
fn app_state(state: State<'_, AppState>) -> serde_json::Value {
    let project = state.project.lock().ok().and_then(|p| p.clone());
    let settings_file = settings::settings_file();
    // The agent picked in the launcher starts the bar's picker, ahead of the app's own last one.
    // An id that no longer resolves (a removed custom agent) is skipped.
    let known = |id: &String| agents::find_agent(id).is_some();
    let last_agent = state
        .launch
        .agent
        .clone()
        .filter(known)
        .or_else(|| {
            settings_file
                .as_ref()
                .and_then(|file| settings::load_last_agent(file))
                .filter(known)
        })
        .or_else(|| project::remembered_agent().filter(known));
    // Null until the person has docked, dragged or collapsed the pane: the
    // page then starts it docked right.
    let term_panel = settings_file
        .as_ref()
        .and_then(|file| settings::load_term_panel(file));
    let first_run_done = settings_file
        .as_ref()
        .is_some_and(|file| settings::load_first_run_done(file));
    let node = state.node.lock().map(|n| n.clone()).unwrap_or_default();
    let terminal_font_size = settings_file
        .as_ref()
        .map_or(settings::DEFAULT_TERMINAL_FONT_SIZE, |file| {
            settings::load_terminal_font_size(file)
        });
    serde_json::json!({
        "projectDir": project.as_ref().map(|p| p.dir.to_string_lossy().into_owned()),
        "projectDirSource": project.as_ref().map(|p| p.source),
        "lastAgent": last_agent,
        "launchModel": state.launch.model,
        // The launcher's permission answer ("checked" or "bypass"), null from a launcher too
        // old to ask it: the auto-start below runs the agent on it.
        "launchMode": state.launch.mode.map(|mode| mode.id()),
        // The Node check runs after the window opens: `nodeChecked` is false
        // until it finishes, then `node-status` is emitted with the same
        // fields. A failure shows its dialog and ends the app.
        "nodeChecked": node.checked,
        "nodeVersion": node.version,
        "nodeBinary": node.binary,
        "nodeProblem": node.problem,
        "skillsVersion": versions::installed_skills_version(),
        "firstRunDone": first_run_done,
        // The launcher always passes `--project` alongside `--agent`, so an
        // explicit `--agent` means skip straight to starting it, no checklist
        // or launch card shown.
        "autoStart": state.launch.agent,
        "termPanel": term_panel,
        "terminalFontSize": terminal_font_size,
        "copyOnSelect": settings_file.as_ref().map_or_else(
            settings::default_copy_on_select,
            |file| settings::load_copy_on_select(file),
        ),
        // Set only on the launch right after an "Update and restart": the version the old app
        // ran. The page says "Updated to v<this app's version>" once.
        "updatedFrom": state.updated_from,
        // The Desktop app switch, for the page's User Preferences.
        "taskbarSignal": state.attention.lock().map_or(true, |guard| guard.enabled),
    })
}

/// The terminal pane's toolbar remembers its shape here: dock side, size and
/// whether it was left collapsed. A settings file that cannot be written is
/// reported to the caller; the pane itself keeps working either way.
#[tauri::command]
fn save_term_panel(dock: String, fraction: f64, collapsed: bool) -> Result<(), String> {
    let file = settings::settings_file().ok_or("no home folder found")?;
    settings::save_term_panel(&file, &dock, fraction, collapsed)
}

/// The terminal's font size (Ctrl/Cmd plus, minus and 0), kept in app.json.
/// A size outside 8 to 32 is refused.
#[tauri::command]
fn save_terminal_font_size(size: u32) -> Result<(), String> {
    let file = settings::settings_file().ok_or("no home folder found")?;
    settings::save_terminal_font_size(&file, size)
}

/// Copy-on-select for the terminal (Task 10.6): whether selecting text copies it at once.
/// The saved choice, or the OS default (on for Linux, off on Windows and macOS).
#[tauri::command]
fn get_copy_on_select() -> bool {
    settings::settings_file().map_or_else(settings::default_copy_on_select, |file| {
        settings::load_copy_on_select(&file)
    })
}

/// Save the copy-on-select choice in app.json.
#[tauri::command]
fn set_copy_on_select(on: bool) -> Result<(), String> {
    let file = settings::settings_file().ok_or("no home folder found")?;
    settings::save_copy_on_select(&file, on)
}

/// The first-run checklist passed once: later launches go straight to the
/// launch card (Task 9.4).
#[tauri::command]
fn save_first_run_done() -> Result<(), String> {
    let file = settings::settings_file().ok_or("no home folder found")?;
    settings::save_first_run_done(&file)
}

/// The app's version (`tauri.conf.json`'s, which Tauri puts in the package info) beside the
/// installed skills' version. The bar shows its Update line when they differ (FR-14).
#[tauri::command]
fn version_status(app: tauri::AppHandle) -> versions::VersionStatus {
    versions::status(
        &app.package_info().version.to_string(),
        versions::installed_skills_version(),
    )
}

/// The release check: `{ latest, problem }`. `latest` is the newest GitHub release's version
/// when it is newer than this app, else null; `problem` is a short sentence when the check
/// could not run (git missing, no network), else null. The page asks at start and again every
/// few hours, and never waits on it.
#[tauri::command]
async fn check_new_release(app: tauri::AppHandle) -> versions::ReleaseCheck {
    let version = app.package_info().version.to_string();
    tauri::async_runtime::spawn_blocking(move || versions::check_new_release(&version))
        .await
        .unwrap_or_else(|_| versions::ReleaseCheck {
            latest: None,
            problem: Some("Could not check for updates: the check did not finish.".to_string()),
        })
}

/// What `update_skills` resolves with: the installer's last line, and the version status
/// re-read afterwards, so the bar can say plainly whether the mismatch is actually gone.
#[derive(serde::Serialize)]
struct UpdateOutcome {
    message: String,
    status: versions::VersionStatus,
}

/// The run XSI has going (its project and step), or null when it has none or is not running,
/// asked through its door's `status` in two seconds at most. The page asks before an update, so
/// it can ask the person whether to update after the run or now (Task 14.11).
#[tauri::command]
async fn xsi_run_going() -> Option<xsi_busy::XsiRun> {
    tauri::async_runtime::spawn_blocking(xsi_busy::xsi_run)
        .await
        .ok()
        .flatten()
}

/// Run the existing installer's update, pinned to this app's own release tag. Only the bar's
/// button asks for it: never silently. `progress` carries each line of the installer's own
/// output live, for the bar to show while it runs. `xsi` is the person's answer while an XSI
/// run is going, `after` or `now`, passed on as `--xsi`; any other word is ignored, and without
/// one the update runs exactly as it always did.
#[tauri::command]
async fn update_skills(
    app: tauri::AppHandle,
    progress: Channel<String>,
    xsi: Option<String>,
) -> Result<UpdateOutcome, String> {
    let version = app.package_info().version.to_string();
    let xsi = xsi.as_deref().and_then(versions::XsiAnswer::from_word);
    let message = tauri::async_runtime::spawn_blocking(move || {
        versions::run_update_answering(&version, xsi, |line| {
            let _ = progress.send(line.to_string());
        })
    })
    .await
    .map_err(|e| e.to_string())??;
    let status = versions::status(
        &app.package_info().version.to_string(),
        versions::installed_skills_version(),
    );
    Ok(UpdateOutcome { message, status })
}

/// "Update and restart", step one: the installer unpinned (the newest release, not this app's
/// own tag), with its output live on `progress`. On success the old app keeps running until
/// `restart_app`; on failure it stays as it was and the error is a readable reason. `xsi` is
/// read as `update_skills` reads it.
#[tauri::command]
async fn update_to_newest(
    app: tauri::AppHandle,
    progress: Channel<String>,
    xsi: Option<String>,
) -> Result<UpdateOutcome, String> {
    let xsi = xsi.as_deref().and_then(versions::XsiAnswer::from_word);
    let message = tauri::async_runtime::spawn_blocking(move || {
        versions::run_update_newest_answering(xsi, |line| {
            let _ = progress.send(line.to_string());
        })
    })
    .await
    .map_err(|e| e.to_string())??;
    let status = versions::status(
        &app.package_info().version.to_string(),
        versions::installed_skills_version(),
    );
    Ok(UpdateOutcome { message, status })
}

/// "Update and restart", step two: start the freshly installed app with this one's `--project`
/// and end this one. With an agent or loop running it first asks through the existing quit
/// check (Windows TaskDialog, or the shell's own modal elsewhere; the plugin box only while the page is not listening) and answers "asking"; Stay leaves
/// everything as it was. `confirmed: true` skips that check, for a page that has already asked
/// in its own confirm. Answers "restarting" when it goes ahead. Fails, leaving this app
/// running, when the installed app file is missing.
#[tauri::command]
fn restart_app(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    confirmed: bool,
) -> Result<&'static str, String> {
    let exe = versions::installed_app_path()
        .ok_or("the new app file was not found, so Plan2Code was not restarted")?;
    let project = state
        .project
        .lock()
        .ok()
        .and_then(|p| p.as_ref().map(|p| p.dir.clone()));
    *RESTART_ON_QUIT.lock().map_err(|e| e.to_string())? = Some(RestartPlan {
        exe,
        project,
        from_version: app.package_info().version.to_string(),
    });
    if !confirmed && agent_is_active(&app) {
        confirm_quit(&app);
        return Ok("asking");
    }
    quit_app(&app);
    Ok("restarting")
}

/// The OS folder picker, the folder picker's Choose a folder row on a bare
/// start; a choice goes to the top of the recent folders.
#[tauri::command(async)]
fn pick_project_folder(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    refuse_while_looping(&state, "project")?;
    let picked = app
        .dialog()
        .file()
        .blocking_pick_folder()
        .and_then(|p| p.as_path().map(|dir| dir.to_path_buf()));
    let Some(dir) = picked else {
        return Ok(None);
    };
    let choice = project::remember_folder(&dir)?;
    let text = choice.dir.to_string_lossy().into_owned();
    *state.project.lock().map_err(|e| e.to_string())? = Some(choice);
    Ok(Some(text))
}

/// Stops the old project's agent and console and clears both from state, so
/// neither `agent_for_project` nor `console_start` can hand either back once
/// the project has moved on (Task 9.5). `state.page` is deliberately left
/// alone: it is the page's own output channel, not the project's, and it must
/// stay the single live registration for `agentChannel`'s id for the page's
/// whole lifetime. Dropping it here (even briefly, to `None`) sends the
/// frontend an "end" message that unregisters that id for good — no later
/// command can ever re-register the same frontend `Channel` object after
/// that, whatever it passes, so a project switch would silently and
/// permanently cut the new agent's output off from the page.
fn teardown_project(state: &AppState) -> Result<(), String> {
    if let Some(agent) = current_agent(state) {
        agent.stop();
    }
    *state.agent.lock().map_err(|e| e.to_string())? = None;
    settle_agent_ends(state);
    if let Ok(mut guard) = state.console.lock() {
        if let Some(mut sup) = guard.take() {
            let _ = stop_supervised(state, &mut sup);
        }
    }
    // The new project's agent asks the window which session is current and
    // joins it; left at the old project's (its console just stopped), its
    // `open` joined a dead page and the dashboard never showed.
    if let Ok(guard) = state.announce.lock() {
        if let Some(server) = guard.as_ref() {
            server.forget_current();
        }
    }
    Ok(())
}

/// Switch to a different project folder, picked fresh: a clean teardown of
/// the old one (its agent stopped, its console stopped) before the new
/// folder is remembered, so `agent_for_project` and `console_start` start
/// fresh for it rather than reusing anything from the one just left. Picking
/// nothing (canceled) leaves the current project untouched. One project per
/// window stays; this replaces it, it does not add a second.
#[tauri::command(async)]
fn change_project(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    refuse_while_looping(&state, "project")?;
    let picked = app
        .dialog()
        .file()
        .blocking_pick_folder()
        .and_then(|p| p.as_path().map(|dir| dir.to_path_buf()));
    let Some(dir) = picked else {
        return Ok(None);
    };

    teardown_project(&state)?;

    let choice = project::remember_folder(&dir)?;
    let text = choice.dir.to_string_lossy().into_owned();
    *state.project.lock().map_err(|e| e.to_string())? = Some(choice);
    Ok(Some(text))
}

/// The recent project folders that still exist, newest first, for the page's
/// folder picker: `{ dir, name }` each, `name` the folder's own name (the full
/// path for a root, which has none). The project already open is left out
/// (none on a bare start), since picking it would change nothing. Off the
/// main thread: each row checks the disk, and a saved folder on an
/// unreachable share must not freeze the window.
#[tauri::command(async)]
fn recent_folders(state: State<'_, AppState>) -> Vec<serde_json::Value> {
    let current = state
        .project
        .lock()
        .ok()
        .and_then(|p| p.as_ref().map(|p| p.dir.clone()));
    project::recent_folders(current.as_deref())
        .into_iter()
        .map(|dir| {
            let full = dir.to_string_lossy().into_owned();
            let name = dir
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| full.clone());
            serde_json::json!({ "dir": full, "name": name })
        })
        .collect()
}

/// Whether opening `dir` must first tear the current project down: only when
/// a project is set and it is a different folder (`same_folder`'s rule, so a
/// trailing separator, and case on Windows, do not count).
fn needs_teardown(current: Option<&Path>, dir: &Path, windows: bool) -> bool {
    current.is_some_and(|cur| {
        !project::same_folder(&cur.to_string_lossy(), &dir.to_string_lossy(), windows)
    })
}

/// Open one of the recent folders from the folder picker. A different folder
/// than the open project tears the old one down first (as `change_project`
/// does) and goes to the top of the recent folders; the same folder is kept
/// as it is, with nothing torn down.
#[tauri::command(async)]
fn open_recent_folder(state: State<'_, AppState>, dir: String) -> Result<Option<String>, String> {
    refuse_while_looping(&state, "project")?;
    let path = Path::new(&dir);
    if !path.is_dir() {
        return Err(format!("{dir} is not a folder"));
    }
    let current = state
        .project
        .lock()
        .map_err(|e| e.to_string())?
        .as_ref()
        .map(|p| p.dir.clone());
    match current {
        Some(cur) if !needs_teardown(Some(&cur), path, cfg!(windows)) => return Ok(Some(dir)),
        Some(_) => teardown_project(&state)?,
        None => {}
    }
    let choice = project::remember_folder(path)?;
    *state.project.lock().map_err(|e| e.to_string())? = Some(choice);
    Ok(Some(dir))
}

/// The console the agent opened, alive and as it is now, or restarted on the
/// same session when it died. The app never starts a dashboard of its own:
/// the agent does, by running the skill, and announces it. The one exception
/// is `console_setup_start` below: the agent-less `setup` page, which is no
/// dashboard and has no agent to announce it, so the app opens it itself.
/// Nothing to show yet is an error the page words for the person.
#[tauri::command(async)]
fn console_start(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    console_start_impl(&state)
}

/// What `console_start` says before the agent has announced any page.
const NO_DASHBOARD_YET: &str = "The agent has not opened the dashboard yet.";

/// The health check runs with the console lock released (the announce thread
/// takes it to follow a new page); a console the person stopped, or one found
/// dead, is opened again on its session, unless a new page was followed
/// meanwhile.
fn console_start_impl(state: &AppState) -> Result<serde_json::Value, String> {
    let probe = {
        let guard = state.console.lock().map_err(|e| e.to_string())?;
        guard.as_ref().ok_or(NO_DASHBOARD_YET)?.probe()
    };
    let alive = !probe.stopped() && probe.alive();
    let mut guard = state.console.lock().map_err(|e| e.to_string())?;
    let sup = guard.as_mut().ok_or(NO_DASHBOARD_YET)?;
    // An ended session is never started again: the window keeps the page it
    // has (its finish, read-only), told so by `ended` in the answer.
    if !alive && sup.probe() == probe {
        if sup.ended() {
            let mut session = serde_json::to_value(sup.session()).map_err(|e| e.to_string())?;
            session["ended"] = serde_json::Value::Bool(true);
            return Ok(session);
        }
        sup.reopen()?;
    }
    serde_json::to_value(sup.session()).map_err(|e| e.to_string())
}

/// Tells the announce server which session the window shows, after the app
/// moved it there itself. Without this an agent's `open` joins the page an
/// agent announced last (a review round's) and pulls the window back to it.
fn mark_window_session(state: &AppState) {
    let page = state.console.lock().ok().and_then(|guard| {
        guard.as_ref().map(|sup| PageNotice {
            url: sup.session().url.clone(),
            sid: sup.session().sid.clone(),
            workflow: String::new(),
        })
    });
    if let (Some(page), Ok(guard)) = (page, state.announce.lock()) {
        if let Some(server) = guard.as_ref() {
            server.set_current(page);
        }
    }
}

/// A loop ended and wrote its stop or finish card to `sid`: the window shows
/// that session. A phase's extra review rounds leave the window on the
/// round's own page, while the end goes to the phase's page, so without this
/// the card was never seen: the round's page sat on "Starting Review" with no
/// agent and nothing to press. The session already followed goes through
/// `console_start` (opened again only when dead, an ended one kept as it is).
#[tauri::command(async)]
fn console_show(state: State<'_, AppState>, sid: String) -> Result<serde_json::Value, String> {
    console_show_impl(&state, &sid, session_on_disk)
}

fn console_show_impl(
    state: &AppState,
    sid: &str,
    on_disk: impl Fn(&str) -> bool,
) -> Result<serde_json::Value, String> {
    if followed_sid(&state.console).as_deref() == Some(sid) {
        let session = console_start_impl(state)?;
        mark_window_session(state);
        return Ok(session);
    }
    if !on_disk(sid) {
        return Err(format!("no console session {sid} to show"));
    }
    let session = {
        let mut guard = state.console.lock().map_err(|e| e.to_string())?;
        let sup = guard.as_mut().ok_or(NO_DASHBOARD_YET)?;
        sup.show(sid)?;
        serde_json::to_value(sup.session()).map_err(|e| e.to_string())?
    };
    mark_window_session(state);
    // On macOS and Linux the round's console outlives its agent: the window
    // has moved on from it, so it stops, as `take_announced` does.
    #[cfg(unix)]
    {
        let project_dir = project_folder(state);
        state
            .announced
            .stop_left(sid, move |left| stop_announced_console(&project_dir, left));
    }
    Ok(session)
}

/// The bar's poll: none (never started or stopped on purpose), running, dead
/// (started but not answering) or ended (not answering, or stopped, and its
/// session ended: a Done press or a stop after a real finish, never reopened).
#[tauri::command(async)]
fn console_status(state: State<'_, AppState>) -> serde_json::Value {
    console_status_impl(&state)
}

/// The health check runs with the console lock released, as in `console_start`.
fn console_status_impl(state: &AppState) -> serde_json::Value {
    let none = serde_json::json!({ "state": "none", "url": null });
    let seen = state.console.lock().ok().and_then(|guard| {
        guard.as_ref().map(|sup| {
            (
                sup.probe(),
                sup.session().url.clone(),
                sup.session().sid.clone(),
            )
        })
    });
    match seen {
        // A stop (the bar's, or a restart's first half) of an ended session
        // is still that session ending: it is never started again either.
        Some((probe, url, sid)) if probe.stopped() => {
            if session_has_ended(&sid) {
                serde_json::json!({ "state": "ended", "url": url })
            } else {
                none
            }
        }
        Some((probe, url, _)) if probe.health() => {
            serde_json::json!({ "state": "running", "url": url })
        }
        Some((_, url, sid)) if session_has_ended(&sid) => {
            serde_json::json!({ "state": "ended", "url": url })
        }
        Some((_, url, _)) => serde_json::json!({ "state": "dead", "url": url }),
        None => none,
    }
}

#[tauri::command]
fn console_stop(state: State<'_, AppState>) -> Result<(), String> {
    console_stop_impl(&state)
}

/// Stop the console but keep its supervisor, so a start after a stop opens
/// the same session again instead of finding nothing to start.
/// Unlike the other stops, it leaves an announced console recorded, since the
/// supervisor may start it again; it then stops as any announced console does.
fn console_stop_impl(state: &AppState) -> Result<(), String> {
    settle_agent_ends(state);
    let mut guard = state.console.lock().map_err(|e| e.to_string())?;
    if let Some(sup) = guard.as_mut() {
        sup.stop_for_restart()?;
    }
    Ok(())
}

/// Set up an agent: the agent-less `setup` page shown in this window. This
/// is the one exception to the app never starting a console of its own (see
/// `console_start` above): the setup page is not a dashboard and has no
/// agent behind it, and nothing else can open it here. The console is
/// started the way the `plan2code` command starts it (`console.mjs open
/// --workflow setup`, no announce variables, so it never claims the window
/// on its own), and the URL comes back for the page to frame. When
/// `console.mjs` cannot be found the error names it, and the page shows its
/// plain "skills are missing" checklist row.
#[tauri::command(async)]
fn console_setup_start(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let origin = window_origin(&app);
    console_setup_start_impl(&state, &origin)
}

fn console_setup_start_impl(state: &AppState, origin: &str) -> Result<serde_json::Value, String> {
    refuse_while_looping(state, "console")?;
    let dir = state
        .project
        .lock()
        .ok()
        .and_then(|p| p.as_ref().map(|p| p.dir.clone()))
        .ok_or("no project folder chosen")?;
    // The setup console starts before the old one is stopped: a failed open
    // (a missing console.mjs, a dead session store) leaves what was showing.
    let sup = ConsoleSupervisor::start_with_workflow(dir, origin.to_string(), "setup")?;
    settle_agent_ends(state);
    let mut guard = state.console.lock().map_err(|e| e.to_string())?;
    if let Some(mut old) = guard.take() {
        let _ = stop_supervised(state, &mut old);
    }
    let session = serde_json::to_value(sup.session()).map_err(|e| e.to_string())?;
    *guard = Some(sup);
    Ok(session)
}

// What the setup screen shows about the agent a loop would use: the running
// agent's launch choice, else what the launcher chose.
#[tauri::command]
fn loop_facts(state: State<'_, AppState>) -> LoopFacts {
    let running = state
        .loop_run
        .lock()
        .map(|guard| guard.is_some())
        .unwrap_or(false);
    if let Some((agent, model, effort, mode)) =
        current_agent(&state).and_then(|a| a.launch_choice())
    {
        return LoopFacts {
            agent: Some(agent.id().to_string()),
            agent_label: Some(agent.label().to_string()),
            model,
            effort,
            permission_mode: Some(mode.id().to_string()),
            prompt_support: loop_driver::prompt_support(&agent),
            running,
        };
    }
    let agent = state.launch.agent.as_deref().and_then(agents::find_agent);
    LoopFacts {
        agent: agent.as_ref().map(|a| a.id().to_string()),
        agent_label: agent.as_ref().map(|a| a.label().to_string()),
        model: state.launch.model.clone(),
        effort: None,
        // After a loop the agent has stopped; Start runs on the last loop's mode, so report it.
        permission_mode: loop_driver::idle_permission_mode(
            state
                .last_loop
                .lock()
                .ok()
                .as_ref()
                .and_then(|last| last.as_ref()),
            state.launch.mode,
        )
        .map(|mode| mode.id().to_string()),
        prompt_support: agent.as_ref().is_none_or(loop_driver::prompt_support),
        running,
    }
}

// What the loop tells the window and the taskbar: the strip's state on every
// change, and the app's own attention when a question holds it.
fn loop_hooks(app: &tauri::AppHandle) -> Hooks {
    let for_strip = app.clone();
    let for_attention = app.clone();
    Hooks {
        emit: Box::new(move |event| {
            if !event.running {
                drop_loop_mark(&for_strip.state::<AppState>());
            }
            let _ = for_strip.emit("loop-state", &event);
        }),
        attention: Box::new(move || apply_signal(&for_attention, Signal::Attention)),
    }
}

// Leave the mark XSI reads for a loop that has begun on `project`, off the
// window's thread (it asks git for the common folder). No mark is fine: the
// loop goes on exactly as it would without one.
fn hold_loop_mark(app: &tauri::AppHandle, project: PathBuf, kind: MarkKind) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        settle_loop_mark(&app.state::<AppState>(), kind, || {
            LoopMark::take(&project, kind)
        });
    });
}

// Takes a mark with `take` for a loop of `kind` that runs now, and keeps it
// unless that loop ended meanwhile or a mark is already held. A mark not kept
// is dropped here, which removes its files.
fn settle_loop_mark(state: &AppState, kind: MarkKind, take: impl FnOnce() -> Option<LoopMark>) {
    let ends = state.loop_ends.load(Ordering::SeqCst);
    let running = match kind {
        MarkKind::Implementation => loop_driver::is_running(&state.loop_run),
        MarkKind::Review => review_loop::is_running(&state.review_run),
    };
    if !running {
        return;
    }
    let Some(mark) = take() else {
        return;
    };
    let Ok(mut slot) = state.loop_mark.lock() else {
        return;
    };
    if keeps_new_mark(ends, state.loop_ends.load(Ordering::SeqCst), slot.is_some()) {
        *slot = Some(mark);
    }
}

// A new mark is kept only when no loop ended while it was made (`ends_before`
// against `ends_now`) and no mark is held already (a Continue of the same run).
fn keeps_new_mark(ends_before: u64, ends_now: u64, held: bool) -> bool {
    ends_before == ends_now && !held
}

// The loop ended, stopped or was abandoned: the mark goes.
fn drop_loop_mark(state: &AppState) {
    state.loop_ends.fetch_add(1, Ordering::SeqCst);
    let mark = state.loop_mark.lock().ok().and_then(|mut slot| slot.take());
    drop(mark);
}

// Whether XSI is running on `project`, asked off the window's thread: two
// seconds at most, and `None` for anything but a clear yes.
async fn xsi_busy_off_thread(project: &Path) -> Option<String> {
    let project = project.to_path_buf();
    tauri::async_runtime::spawn_blocking(move || xsi_busy::xsi_busy(&project))
        .await
        .ok()
        .flatten()
}

// The Start check, off the async thread: it runs the host's tool.
async fn start_check(
    record: loop_driver::RunningRecord,
) -> Result<(loop_driver::RunningRecord, Option<loop_driver::Preflight>), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let pre = loop_driver::preflight(&record);
        (record, pre)
    })
    .await
    .map_err(|e| e.to_string())
}

// Starts a loop on `spec`: checks, the app's own confirm, then the first phase.
// Async so the confirm's blocking dialog never waits on the main thread. The
// setup comes from `loop-setup.json`, never from the page's message. With
// `skip_confirm_if_same`, the confirm is skipped when the quick check and the
// web address are the ones the person last confirmed (Resume): a changed one is
// asked again.
async fn start_loop(
    app: &tauri::AppHandle,
    state: &AppState,
    spec: String,
    skip_confirm_if_same: bool,
) -> Result<bool, String> {
    if loop_driver::is_running(&state.loop_run) || review_loop::is_running(&state.review_run) {
        return Err("A loop is already running in this window.".to_string());
    }
    let project = state
        .project
        .lock()
        .map_err(|e| e.to_string())?
        .as_ref()
        .map(|p| p.dir.clone())
        .ok_or("no project folder chosen")?;
    let agent = current_agent(state)
        .filter(|a| a.folder() == &project)
        .ok_or("Start an agent first, with permission checks off.")?;
    // A stopped agent has forgotten its launch choice; the last loop kept it.
    let launch = agent
        .launch_choice()
        .or_else(|| {
            state
                .last_loop
                .lock()
                .ok()
                .and_then(|last| last.as_ref().map(|l| l.launch.clone()))
        })
        .ok_or("Start an agent first, with permission checks off.")?;
    // Resume (the only caller that skips the confirm) on a spec this app
    // stopped: the stopped phase's uncommitted work is expected in the tree.
    let resuming = skip_confirm_if_same
        && state.last_loop.lock().ok().is_some_and(|last| {
            last.as_ref()
                .is_some_and(|l| l.project == project && l.spec == spec)
        });
    let record = loop_driver::prepare(
        &project,
        &spec,
        launch.3,
        loop_driver::prompt_support(&launch.0),
        resuming,
    )?;
    let check = record.setup.quick_check.clone();
    let notify = loop_driver::confirmed_notify(&record.setup);
    // With Push and wait for checks on, the host's tool is tried first.
    let (mut record, mut pre) = start_check(record).await?;
    // A Resume that rebuilds a phase or takes uncommitted files into its commit
    // is asked again: the confirm is where the person is told. So is one that
    // would push for the first time, or whose Start check fails.
    let unchanged = skip_confirm_if_same
        && record.rebuilt.is_empty()
        && record.resumed_files.is_none()
        && !loop_driver::commits_to_trunk(&record)
        && !loop_driver::push_needs_confirm(
            &record,
            pre.as_ref(),
            state
                .confirmed_push
                .lock()
                .map_err(|e| e.to_string())?
                .as_deref(),
        )
        && state
            .last_loop
            .lock()
            .map_err(|e| e.to_string())?
            .as_ref()
            .is_some_and(|last| {
                last.project == project
                    && last.spec == spec
                    && last.confirmed_check == check
                    && last.confirmed_notify == notify
            });
    if !unchanged {
        // XSI running on this project adds one line; otherwise the confirm is as it was.
        let busy = xsi_busy_off_thread(&project).await;
        let notice = busy.as_ref().map(|step| xsi_busy::notice_line(step));
        loop {
            let asker = app.clone();
            let (asked_record, asked_pre, asked_notice) =
                (record.clone(), pre.clone(), notice.clone());
            // Off the async thread: the lines run git, and the modal blocks.
            let (answer, text) = tauri::async_runtime::spawn_blocking(move || {
                // The shell's modal: the quick check in a code block, the trunk warning as a callout.
                let mut lines = loop_driver::confirm_lines_with(&asked_record, asked_pre.as_ref());
                if let Some(notice) = &asked_notice {
                    lines.push(ui_confirm::ConfirmLine::text(notice.clone()));
                }
                let (primary, secondary) = loop_driver::start_buttons(asked_pre.as_ref());
                let answer = ask_in_window(&asker, |id| ui_confirm::ConfirmRequest {
                    id,
                    title: "Start the Implementation Loop?".to_string(),
                    lines,
                    primary: primary.to_string(),
                    secondary: secondary.map(str::to_string),
                    cancel: "Cancel".to_string(),
                    danger: false,
                    safe_first: true,
                });
                // The page cannot show it: the OS box, with the same words as one paragraph.
                let text = answer.is_none().then(|| {
                    let mut text =
                        loop_driver::confirm_text_with(&asked_record, asked_pre.as_ref());
                    if let Some(notice) = &asked_notice {
                        text.push(' ');
                        text.push_str(notice);
                    }
                    text
                });
                (answer, text)
            })
            .await
            .map_err(|e| e.to_string())?;
            let answer = match answer {
                Some(answer) => answer,
                None => {
                    // Two buttons only: a failed check offers no Check again here.
                    let (primary, _) = loop_driver::start_buttons(pre.as_ref());
                    let go = app
                        .dialog()
                        .message(text.unwrap_or_default())
                        .title("Implementation Loop")
                        .kind(MessageDialogKind::Info)
                        .buttons(MessageDialogButtons::OkCancelCustom(
                            primary.to_string(),
                            "Cancel".to_string(),
                        ))
                        .blocking_show();
                    if go {
                        ui_confirm::Answer::Yes
                    } else {
                        ui_confirm::Answer::No
                    }
                }
            };
            match answer {
                ui_confirm::Answer::No => return Ok(false),
                ui_confirm::Answer::Secondary => {
                    (record, pre) = start_check(record).await?;
                }
                ui_confirm::Answer::Yes => {
                    if pre.as_ref().is_some_and(|p| !p.ok) {
                        loop_driver::start_without_checks(&mut record);
                    }
                    break;
                }
            }
        }
    }
    *state.confirmed_push.lock().map_err(|e| e.to_string())? =
        record.branch.clone().filter(|_| record.setup.push_checks);
    loop_driver::reopen_rebuilt(&record)?;
    loop_driver::begin(
        &state.loop_run,
        agent,
        record,
        launch.clone(),
        loop_hooks(app),
    )?;
    hold_loop_mark(app, project.clone(), MarkKind::Implementation);
    if let Ok(mut last) = state.last_loop.lock() {
        *last = Some(LastLoop {
            project,
            spec,
            launch,
            confirmed_check: check,
            confirmed_notify: notify,
        });
    }
    Ok(true)
}

#[tauri::command]
async fn loop_start(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    spec: String,
    handoff: Option<String>,
) -> Result<bool, String> {
    let started = start_loop(&app, &state, spec, false).await?;
    if started {
        handoff_picked_up(handoff.as_deref());
    }
    Ok(started)
}

// A loop set up from a handoff's preview uses that handoff up, like Pick it up
// here, but only once the loop has started: a Cancel or a refused start leaves
// it on the dashboard. The page cannot do this itself, since the start may take
// its server down with the agent. The loop runs either way, so a failure is
// only logged.
fn handoff_picked_up(id: Option<&str>) {
    let (Some(id), Some(dir)) = (id, handoff::handoffs_dir()) else {
        return;
    };
    if let Err(e) = handoff::mark_used(&dir, id, handoff::now()) {
        log::line(&format!(
            "plan2code: handoff {id} was not marked picked up: {e}"
        ));
    }
}

// Send a test: the setup screen saved first, and the address comes from
// `loop-setup.json`, never from the page's message. The app names it in its own
// confirm. Answers whether a test was sent: false when the person said no.
#[tauri::command]
async fn loop_notify_test(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let project = state
        .project
        .lock()
        .map_err(|e| e.to_string())?
        .as_ref()
        .map(|p| p.dir.clone())
        .ok_or("no project folder chosen")?;
    let setup = loop_driver::read_setup(&project)?;
    let text = loop_driver::notify_test_confirm(&setup)?;
    let go = app
        .dialog()
        .message(text)
        .title("Implementation Loop")
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Send".to_string(),
            "Cancel".to_string(),
        ))
        .blocking_show();
    if !go {
        return Ok(false);
    }
    // The HTTP client blocks, and panics on an async runtime's own thread.
    tauri::async_runtime::spawn_blocking(move || loop_driver::send_notify_test(&setup))
        .await
        .map_err(|e| e.to_string())??;
    Ok(true)
}

// Stop after this phase: it finishes its review, mark and commit, then the
// loop stops instead of starting the next.
#[tauri::command]
fn loop_stop_after_phase(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    on: bool,
) -> Result<(), String> {
    let event = loop_driver::request_stop_after(&state.loop_run, on)?;
    let _ = app.emit("loop-state", &event);
    Ok(())
}

// Stop now: the flag is set first, then the agent (if one is running) ends at
// once. The page asked the person first ("End the agent now? This phase's
// changes stay uncommitted."); the strip says Stopping, and the driver tells
// the stop screen on its next look.
#[tauri::command(async)]
fn loop_stop_now(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let agent = current_agent(&state);
    // The event goes out before the agent is ended (which can take a while), so
    // the strip's "ended" can never be followed by an older "Stopping".
    loop_driver::request_stop_now(&state.loop_run, agent.as_deref(), |event| {
        let _ = app.emit("loop-state", event);
    })?;
    Ok(())
}

// What the loop is doing, for a window that just loaded or just started
// listening: the strip event, or nothing when no loop runs.
#[tauri::command]
fn loop_state(state: State<'_, AppState>) -> Option<loop_driver::LoopStateEvent> {
    loop_driver::current_event(&state.loop_run)
        .or_else(|| review_loop::current_event(&state.review_run))
}

// The project folder and the agent a Review Loop would use, or why there is none.
fn review_target(
    state: &AppState,
) -> Result<(std::path::PathBuf, Arc<AgentManager>, loop_driver::Launch), String> {
    let project = state
        .project
        .lock()
        .map_err(|e| e.to_string())?
        .as_ref()
        .map(|p| p.dir.clone())
        .ok_or("no project folder chosen")?;
    let agent = current_agent(state)
        .filter(|a| a.folder() == &project)
        .ok_or("Start an agent first, with permission checks off.")?;
    // A stopped agent has forgotten its launch choice; the run kept its own.
    let launch = agent
        .launch_choice()
        .or_else(|| {
            state
                .review_run
                .lock()
                .ok()
                .and_then(|run| run.as_ref().map(|r| r.launch.clone()))
        })
        .ok_or("Start an agent first, with permission checks off.")?;
    Ok((project, agent, launch))
}

// What the Review Loop's setup screen shows about the agent a run would use,
// and the notification settings the Implementation Loop's setup holds.
#[tauri::command]
fn review_loop_facts(state: State<'_, AppState>) -> review_loop::ReviewFacts {
    let running =
        loop_driver::is_running(&state.loop_run) || review_loop::is_running(&state.review_run);
    let project = state
        .project
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|p| p.dir.clone()));
    let setup = project
        .as_deref()
        .and_then(|dir| loop_driver::read_setup(dir).ok())
        .unwrap_or_default();
    let agent = current_agent(&state)
        .and_then(|a| a.launch_choice())
        .map(|choice| choice.0)
        .or_else(|| state.launch.agent.as_deref().and_then(agents::find_agent));
    review_loop::facts(agent.as_ref(), running, &setup)
}

// Starts a Review Loop. Async and off the main thread: the pre-run commit and
// the start boundary run git. The notification comes from the Implementation
// Loop's setup file, never from the page's message.
#[tauri::command]
async fn review_loop_start(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    setup: review_loop::ReviewRequest,
    handoff: Option<String>,
) -> Result<bool, String> {
    let (project, agent, launch) = review_target(&state)?;
    // Refused before XSI is asked, so its confirm never shows for a loop that
    // could not start anyway.
    if loop_driver::is_running(&state.loop_run) || review_loop::is_running(&state.review_run) {
        return Err("A loop is already running in this window.".to_string());
    }
    // The Review Loop starts without a confirm of its own; only while XSI is
    // running on this project does the app ask first, with the one line.
    if let Some(step) = xsi_busy_off_thread(&project).await {
        let line = xsi_busy::notice_line(&step);
        let lines = vec![ui_confirm::ConfirmLine::text(line.clone())];
        let asker = app.clone();
        let asked = tauri::async_runtime::spawn_blocking(move || {
            ask_in_window(&asker, |id| ui_confirm::ConfirmRequest {
                id,
                title: "Start the Review Loop?".to_string(),
                lines,
                primary: "Start".to_string(),
                secondary: None,
                cancel: "Cancel".to_string(),
                danger: false,
                safe_first: true,
            })
        })
        .await
        .map_err(|e| e.to_string())?;
        let go = match asked {
            Some(answer) => answer == ui_confirm::Answer::Yes,
            None => app
                .dialog()
                .message(line)
                .title("Review Loop")
                .kind(MessageDialogKind::Info)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "Start".to_string(),
                    "Cancel".to_string(),
                ))
                .blocking_show(),
        };
        if !go {
            return Ok(false);
        }
    }
    let loop_setup = loop_driver::read_setup(&project).unwrap_or_default();
    let setup = setup.into_setup(&loop_setup);
    let (slot, phases) = (state.review_run.clone(), state.loop_run.clone());
    let hooks = loop_hooks(&app);
    let marked = project.clone();
    tauri::async_runtime::spawn_blocking(move || {
        review_loop::start_review_loop(&slot, &phases, agent, launch, project, setup, hooks)
    })
    .await
    .map_err(|e| e.to_string())??;
    hold_loop_mark(&app, marked, MarkKind::Review);
    handoff_picked_up(handoff.as_deref());
    Ok(true)
}

// Stop after this round: it finishes, is judged and committed, then the run stops.
#[tauri::command]
fn review_loop_stop_after(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    on: bool,
) -> Result<(), String> {
    let event = review_loop::request_stop_after(&state.review_run, on)?;
    let _ = app.emit("loop-state", &event);
    Ok(())
}

// Stop now: the flag first, then the agent ends at once. Nothing more is
// committed; the stop screen offers Keep or Discard for the partial changes.
#[tauri::command(async)]
fn review_loop_stop_now(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let agent = current_agent(&state);
    review_loop::request_stop_now(&state.review_run, agent.as_deref(), |event| {
        let _ = app.emit("loop-state", event);
    })?;
    Ok(())
}

// Keep the partial changes of a Stop now, or put the tree back to the last
// finished round.
#[tauri::command]
async fn review_loop_partial(state: State<'_, AppState>, keep: bool) -> Result<(), String> {
    let home = session_reader::console_home().ok_or("no home folder found")?;
    let slot = state.review_run.clone();
    // The end screen is posted through node, so this is not main-thread work.
    tauri::async_runtime::spawn_blocking(move || review_loop::settle_partial(&slot, keep, &home))
        .await
        .map_err(|e| e.to_string())?
}

// Sign off a finished Review Loop: fix the Suggestions the person ticked (one
// fixer session and its fresh check), squash the round commits when asked, and
// show the finished screen. Async and off the main thread: it runs git.
#[tauri::command]
async fn review_loop_sign_off(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    picks: Vec<String>,
    squash: bool,
) -> Result<(), String> {
    let (project, agent, _) = review_target(&state)?;
    let same_project = state
        .review_run
        .lock()
        .ok()
        .and_then(|run| run.as_ref().map(|r| r.project == project));
    if same_project != Some(true) {
        return Err("The project changed since that Review Loop.".to_string());
    }
    let home = session_reader::console_home().ok_or("no home folder found")?;
    let (slot, phases) = (state.review_run.clone(), state.loop_run.clone());
    let hooks = loop_hooks(&app);
    let signed = tauri::async_runtime::spawn_blocking(move || {
        review_loop::sign_off(
            &slot,
            &phases,
            agent,
            hooks,
            loop_driver::Limits::default(),
            home,
            &picks,
            squash,
            true,
        )
    })
    .await
    .map_err(|e| e.to_string())?;
    // The Suggestions fix, when one was picked, runs as the loop again.
    if signed.is_ok() {
        hold_loop_mark(&app, project, MarkKind::Review);
    }
    signed
}

// The finished screen's PR Prep and Fix what's left by hand: an ordinary
// session on the skill, with no `--loop`, so the person talks to the agent.
#[tauri::command]
fn review_loop_next(state: State<'_, AppState>, next: String) -> Result<(), String> {
    let prompt = review_loop::next_prompt(&state.review_run, &next)?;
    let (_, agent, launch) = review_target(&state)?;
    loop_driver::start_with(&agent, &launch, prompt)
}

// Continue a stopped Review Loop: the next round from the last boundary; past
// the cap one round at a time, never above six in all.
#[tauri::command]
async fn review_loop_continue(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (project, agent, _) = review_target(&state)?;
    // A stopped run stays after a change of project: its git work would run
    // in the old folder while the agent works in the new one.
    let same_project = state
        .review_run
        .lock()
        .ok()
        .and_then(|run| run.as_ref().map(|r| r.project == project));
    if same_project != Some(true) {
        return Err("The project changed since that Review Loop.".to_string());
    }
    let home = session_reader::console_home().ok_or("no home folder found")?;
    let (slot, phases) = (state.review_run.clone(), state.loop_run.clone());
    let hooks = loop_hooks(&app);
    tauri::async_runtime::spawn_blocking(move || {
        review_loop::continue_run(
            &slot,
            &phases,
            agent,
            hooks,
            loop_driver::Limits::default(),
            home,
            true,
        )
    })
    .await
    .map_err(|e| e.to_string())??;
    hold_loop_mark(&app, project, MarkKind::Review);
    Ok(())
}

// The last loop, for the stop and finish screens' buttons.
fn last_loop(state: &AppState) -> Result<LastLoop, String> {
    if loop_driver::is_running(&state.loop_run) || review_loop::is_running(&state.review_run) {
        return Err("A loop is running".to_string());
    }
    let last = state
        .last_loop
        .lock()
        .map_err(|e| e.to_string())?
        .clone()
        .ok_or("No loop has run in this session")?;
    let here = state
        .project
        .lock()
        .map_err(|e| e.to_string())?
        .as_ref()
        .map(|p| p.dir.clone());
    if here.as_ref() != Some(&last.project) {
        return Err("The project changed since that loop".to_string());
    }
    Ok(last)
}

// Resume: start again on the same spec. The app reads the setup and the
// spec's marks afresh; the Start dialog is skipped only while the quick check
// is the one the person last confirmed.
#[tauri::command]
async fn loop_resume(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<bool, String> {
    let last = last_loop(&state)?;
    start_loop(&app, &state, last.spec, true).await
}

// Fix together with an agent: an ordinary Implement session on the stopped phase, with no
// `--loop`, so the person talks to the agent as usual.
#[tauri::command]
fn loop_fix(state: State<'_, AppState>) -> Result<(), String> {
    let last = last_loop(&state)?;
    let agent = current_agent(&state).ok_or("No agent is available")?;
    loop_driver::start_with(&agent, &last.launch, loop_driver::fix_prompt(&last.spec))
}

/// Continue building makes the app forget the stop screen's session, and a run
/// that then ends with no page leaves that screen up: remember it again, or the
/// Ask agent's `open` would take the window to a page of its own.
fn rejoin_shown_page(state: &AppState) {
    let shown = state.console.lock().ok().and_then(|console| {
        let session = console.as_ref()?.session();
        Some(PageNotice {
            url: session.url.clone(),
            sid: session.sid.clone(),
            workflow: "implement".to_string(),
        })
    });
    if let (Some(notice), Ok(guard)) = (shown, state.announce.lock()) {
        if let Some(server) = guard.as_ref() {
            server.remember(notice);
        }
    }
}

// Ask a question: an ordinary agent on the stopped phase that changes nothing.
// It starts without the forget step, so its `open` joins the stopped screen's
// session and the Ask tab comes online beside the buttons.
#[tauri::command]
fn loop_ask(state: State<'_, AppState>) -> Result<(), String> {
    let last = last_loop(&state)?;
    let agent = current_agent(&state).ok_or("No agent is available")?;
    rejoin_shown_page(&state);
    loop_driver::start_asking(&agent, &last.launch, loop_driver::ask_prompt(&last.spec))
}

#[tauri::command]
fn loop_finalize(state: State<'_, AppState>) -> Result<(), String> {
    let last = last_loop(&state)?;
    let agent = current_agent(&state).ok_or("No agent is available")?;
    loop_driver::start_with(
        &agent,
        &last.launch,
        loop_driver::finalize_prompt(&last.spec),
    )
}

/// The loop end screen's way home: stop the session it ended on and open a
/// fresh dashboard console in its place. Needs no agent: a dashboard session
/// is only `console.mjs open --workflow dashboard`, which the supervisor runs
/// itself. No agent is started either: the loop's is offered again as one that
/// ended, so New Session and Change agent are there for the person to press.
#[tauri::command(async)]
fn loop_dashboard(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let app = state.app.get().cloned().ok_or("no window yet")?;
    loop_dashboard_impl(&state, window_origin(&app))
}

fn loop_dashboard_impl(state: &AppState, origin: String) -> Result<serde_json::Value, String> {
    let dir = state
        .project
        .lock()
        .ok()
        .and_then(|p| p.as_ref().map(|p| p.dir.clone()))
        .ok_or("no project yet")?;
    // Before anything is stopped, as for the setup page: a dashboard that cannot
    // open leaves the end screen up, with its buttons.
    let sup = ConsoleSupervisor::start(dir, origin)?;
    // An Ask or Fix agent started from the stopped screen would go on answering
    // a session that is about to end: stop it first.
    if let Some(agent) = current_agent(state) {
        agent.stop();
    }
    settle_agent_ends(state);
    let mut guard = state.console.lock().map_err(|e| e.to_string())?;
    if let Some(mut old) = guard.take() {
        let _ = stop_supervised(state, &mut old);
    }
    let session = serde_json::to_value(sup.session()).map_err(|e| e.to_string())?;
    // A New Session's page stops this console when it takes the window: a pick
    // made here that no agent collected would otherwise keep it up for good.
    #[cfg(unix)]
    state.announced.leave(&sup.session().sid);
    *guard = Some(sup);
    drop(guard);
    mark_window_session(state);
    if let Some(agent) = current_agent(state) {
        // The desktop app is the host here: nothing starts, but New Session and
        // Change agent show again, as for an agent that ended.
        agent.offer_restart("the loop is over");
    }
    Ok(session)
}

/// True when the window-state plugin's file does not exist yet.
fn first_launch(app: &tauri::AppHandle) -> bool {
    use tauri_plugin_window_state::AppHandleExt;
    app.path()
        .app_config_dir()
        .map(|dir| !dir.join(app.filename()).exists())
        .unwrap_or(false)
}

// macOS gets a real menu bar: Plan2Code (About, Check for Updates, Help, Use Default Theme, Quit)
// and the standard Edit menu, so Copy, Paste and Select All work in the page's fields. The four
// custom items tell the page (the same actions as the bar's "..." menu; Use Default Theme resets
// the shell's own saved theme and then tells the console). Quit is the app's own item, id `quit`
// on Cmd+Q, not the predefined one: that sends `terminate:`, which never raises `ExitRequested`,
// so it would quit with no prompt while an agent works.
#[cfg(target_os = "macos")]
fn build_mac_menu(app: &mut tauri::App) -> tauri::Result<()> {
    use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder};
    let about = MenuItemBuilder::with_id("about", "About Plan2Code").build(app)?;
    let check = MenuItemBuilder::with_id("check-updates", "Check for Updates...").build(app)?;
    let help = MenuItemBuilder::with_id("help", "Plan2Code Help").build(app)?;
    let default_theme =
        MenuItemBuilder::with_id("use-default-theme", "Use Default Theme").build(app)?;
    let quit = MenuItemBuilder::with_id("quit", "Quit Plan2Code")
        .accelerator("CmdOrCtrl+Q")
        .build(app)?;
    let app_menu = SubmenuBuilder::new(app, "Plan2Code")
        .item(&about)
        .item(&check)
        .separator()
        .item(&help)
        .item(&default_theme)
        .separator()
        .item(&quit)
        .build()?;
    let edit = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let menu = MenuBuilder::new(app).items(&[&app_menu, &edit]).build()?;
    app.set_menu(menu)?;
    app.on_menu_event(|app, event| {
        let id = event.id().as_ref();
        if matches!(id, "about" | "check-updates" | "help" | "use-default-theme") {
            let _ = app.emit("app-menu", id);
        } else if id == "quit" {
            request_quit(app.clone());
        }
    });
    Ok(())
}

// macOS takes the Dock and Cmd+Tab icon from an `.app` bundle, and the app ships as a bare program
// (`tauri build --no-bundle`), so it sets the icon itself, as Tauri does in dev builds only.
#[cfg(target_os = "macos")]
const APP_ICON_ICNS: &[u8] = include_bytes!("../icons/icon.icns");

#[cfg(target_os = "macos")]
fn app_icon_image() -> Option<objc2::rc::Retained<objc2_app_kit::NSImage>> {
    use objc2::AllocAnyThread;
    let data = objc2_foundation::NSData::with_bytes(APP_ICON_ICNS);
    objc2_app_kit::NSImage::initWithData(objc2_app_kit::NSImage::alloc(), &data)
}

// Runs from `setup`, on the main thread AppKit requires; anywhere else it only logs.
#[cfg(target_os = "macos")]
fn set_app_icon() {
    let Some(mtm) = objc2::MainThreadMarker::new() else {
        eprintln!("plan2code: the Dock icon can only be set on the main thread");
        return;
    };
    let Some(icon) = app_icon_image() else {
        eprintln!("plan2code: the app icon could not be read, so the Dock keeps the default one");
        return;
    };
    let app = objc2_app_kit::NSApplication::sharedApplication(mtm);
    // SAFETY: called on the main thread (checked above) with a valid image, as AppKit requires.
    unsafe { app.setApplicationIconImage(Some(&icon)) };
}

// A bare program started from a terminal is not made the active app, so its window would open
// behind that terminal. Called once, at start; later shows leave the active app alone.
#[cfg(target_os = "macos")]
fn activate_app() {
    let Some(mtm) = objc2::MainThreadMarker::new() else {
        eprintln!("plan2code: the app can only be activated on the main thread");
        return;
    };
    // `activate` needs macOS 14; this one works on every macOS the app runs on.
    #[allow(deprecated)]
    objc2_app_kit::NSApplication::sharedApplication(mtm).activateIgnoringOtherApps(true);
}

fn main() {
    let args = std::env::args().collect::<Vec<_>>();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        // Opens the terminal's http and https links (the capability scopes it to those).
        .plugin(tauri_plugin_opener::init())
        // Size and position come back on the next launch. Not VISIBLE (the
        // window stays hidden until the page shows it), nor DECORATIONS or
        // FULLSCREEN (an Activities game's full screen must not stick).
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::SIZE
                        | tauri_plugin_window_state::StateFlags::POSITION
                        | tauri_plugin_window_state::StateFlags::MAXIMIZED,
                )
                .build(),
        )
        .manage(AppState {
            project: Mutex::new(project::resolve(&args)),
            launch: project::launch_choice(&args),
            updated_from: settings::settings_file()
                .and_then(|file| settings::take_updated_from(&file)),
            attention: Mutex::new(AttentionState {
                last: None,
                enabled: settings::settings_file()
                    .is_none_or(|file| settings::load_taskbar_signal(&file)),
            }),
            ..AppState::default()
        })
        .invoke_handler(tauri::generate_handler![
            platform_info,
            confirm_answer,
            confirm_ready,
            request_quit,
            agent_availability,
            open_install_page,
            agent_start,
            agent_input,
            agent_resize,
            agent_restart,
            agent_change,
            restart_brief_offer,
            agent_reattach,
            app_state,
            save_term_panel,
            save_terminal_font_size,
            save_first_run_done,
            version_status,
            check_new_release,
            update_skills,
            update_to_newest,
            xsi_run_going,
            restart_app,
            get_copy_on_select,
            set_copy_on_select,
            pick_project_folder,
            recent_folders,
            open_recent_folder,
            change_project,
            console_start,
            console_show,
            console_status,
            console_stop,
            console_setup_start,
            loop_start,
            loop_notify_test,
            loop_facts,
            loop_stop_after_phase,
            loop_stop_now,
            loop_state,
            review_loop_facts,
            review_loop_start,
            review_loop_stop_after,
            review_loop_stop_now,
            review_loop_partial,
            review_loop_sign_off,
            review_loop_next,
            review_loop_continue,
            loop_resume,
            loop_fix,
            loop_ask,
            loop_finalize,
            loop_dashboard,
            set_attention,
            clear_attention_cmd,
            set_taskbar_signal
        ])
        .on_window_event(|window, event| {
            // Looking at the window is the answer to its flash.
            if let tauri::WindowEvent::Focused(true) = event {
                let _ = window.request_user_attention(None);
            }
            // Closing with an agent running asks first; "no" keeps the window open.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle().clone();
                if agent_is_active(&app) {
                    api.prevent_close();
                    confirm_quit(&app);
                }
            }
        })
        .setup(move |app| {
            let _ = app.state::<AppState>().app.set(app.handle().clone());
            // Pages the agent's `open` announces: the supervisor and the agent's
            // environment follow the console, and the page frame shows it.
            let handle = app.handle().clone();
            let server = AnnounceServer::start(Arc::new(move |notice| {
                let state = handle.state::<AppState>();
                let taken =
                    take_announced(&state, &notice, window_origin(&handle), session_on_disk);
                if taken {
                    // A running loop follows its phase's session from here,
                    // once the agent's `open --loop` has locked it.
                    let page = session_reader::console_home()
                        .and_then(|home| session_reader::load(&home, &notice.sid).ok())
                        .map(|session| session.state)
                        .unwrap_or(serde_json::Value::Null);
                    loop_driver::note_page(&state.loop_run, &notice.workflow, &notice.sid, &page);
                    review_loop::note_page(&state.review_run, &notice.workflow, &notice.sid, &page);
                    let _ = handle.emit("console-page", &notice);
                } else {
                    eprintln!(
                        "plan2code: ignored a page outside the console store: {}",
                        notice.sid
                    );
                }
                taken
            }));
            match server {
                Ok(server) => {
                    if let Ok(mut slot) = app.state::<AppState>().announce.lock() {
                        *slot = Some(server);
                    }
                }
                // Without it the agent opens pages the plain way; nothing else breaks.
                Err(error) => eprintln!("plan2code: no announce endpoint: {error}"),
            }
            // First launch ever (the window-state plugin has saved nothing yet):
            // open maximized. Later launches get the saved size, position and
            // maximized state from the plugin.
            if first_launch(app.handle()) {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.maximize();
                }
            }
            #[cfg(target_os = "macos")]
            build_mac_menu(app)?;
            #[cfg(target_os = "macos")]
            set_app_icon();
            #[cfg(target_os = "macos")]
            activate_app();
            // A plain `kill`, Ctrl+C or a closed terminal still runs the quit cleanup. `shutdown`,
            // not `quit_app`: a signal never starts a pending update's restart.
            #[cfg(unix)]
            {
                let handle = app.handle().clone();
                if let Err(error) = plan2code_app_lib::term_signal::on_terminate(move || {
                    shutdown(&handle);
                    handle.exit(0);
                }) {
                    eprintln!("plan2code: a signal may skip the quit cleanup: {error}");
                }
            }
            spawn_node_check(app.handle().clone());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the Plan2Code app")
        .run(|app, event| {
            // Every exit cleans up here, including a quit with no agent active and, on
            // macOS, Dock Quit, whose `terminate:` raises only this event and never asks.
            // After `quit_app` it finds nothing left.
            #[cfg(unix)]
            if let tauri::RunEvent::Exit = event {
                shutdown(app);
            }
            // An exit not asked for in code (`code: None`) asks first while an agent
            // works; one with `code` set is `quit_app`'s own. On macOS, Cmd+Q goes through
            // the app's own Quit item (`build_mac_menu`) and Dock Quit never reaches here.
            if let tauri::RunEvent::ExitRequested {
                api, code: None, ..
            } = event
            {
                if agent_is_active(app) {
                    api.prevent_exit();
                    confirm_quit(app);
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::{Duration, Instant};

    fn state_for(dir: &str) -> AppState {
        AppState {
            project: Mutex::new(Some(ProjectDir {
                dir: PathBuf::from(dir),
                source: project::ProjectSource::Picked,
            })),
            ..AppState::default()
        }
    }

    fn notice(sid: &str) -> PageNotice {
        PageNotice {
            url: "http://127.0.0.1:5555/s/t/".into(),
            sid: sid.into(),
            workflow: "dashboard".into(),
        }
    }

    /// A supervisor following the build's console, adopted with the repo's own
    /// console source so it never depends on an installed one.
    fn following_the_build() -> ConsoleSupervisor {
        std::env::set_var(
            "PLAN2CODE_CONSOLE_DIR",
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../src/web-console"),
        );
        ConsoleSupervisor::adopt(
            PathBuf::from("."),
            app_origin().to_string(),
            "http://127.0.0.1:4444/s/b/",
            "build",
        )
        .expect("adopt with the repo's console")
    }

    fn sid_followed(state: &AppState) -> String {
        state
            .console
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .session()
            .sid
            .clone()
    }

    /// Adopted, never started here: skip Drop's `stop`.
    fn let_go(state: &AppState) {
        std::mem::forget(state.console.lock().unwrap().take());
    }

    #[test]
    fn a_page_from_outside_the_console_store_never_takes_the_window() {
        // A test's throwaway console, opened by `cargo test` inside the app with
        // the agent's in-app variables: following it swapped a build's page for
        // the test's, then for an empty dashboard once the test shut it down.
        let state = state_for("project-a");
        assert!(!take_announced(
            &state,
            &notice("test-console"),
            app_origin().to_string(),
            |_| false
        ));
        assert!(state.console.lock().unwrap().is_none(), "nothing adopted");

        // Already following the build's own console: it stays on that one.
        *state.console.lock().unwrap() = Some(following_the_build());
        assert!(!take_announced(
            &state,
            &notice("test-console"),
            app_origin().to_string(),
            |_| false
        ));
        assert_eq!(sid_followed(&state), "build");
        let_go(&state);
    }

    // Windows' Job Object ends an agent's consoles with it: nothing is recorded there.
    #[cfg(unix)]
    #[test]
    fn only_an_accepted_announce_is_recorded_for_the_agents_end() {
        let state = state_for("project-a");
        // Refused: outside the console store.
        assert!(!take_announced(
            &state,
            &notice("outside"),
            app_origin().to_string(),
            |_| false
        ));
        // Refused: an announced setup page.
        let mut setup = notice("setup-console");
        setup.workflow = "setup".into();
        assert!(!take_announced(
            &state,
            &setup,
            app_origin().to_string(),
            |_| true
        ));
        assert!(
            state.announced.take_all().is_empty(),
            "nothing refused is recorded"
        );

        // Accepted while following a console, then while following none.
        *state.console.lock().unwrap() = Some(following_the_build());
        assert!(take_announced(
            &state,
            &notice("followed"),
            app_origin().to_string(),
            |_| true
        ));
        let_go(&state);
        assert!(take_announced(
            &state,
            &notice("adopted"),
            app_origin().to_string(),
            |_| true
        ));
        let_go(&state);
        assert_eq!(state.announced.take_all(), vec!["followed", "adopted"]);
    }

    #[cfg(unix)]
    #[test]
    fn shutdown_stops_every_announced_console_once_and_is_safe_twice() {
        let state = state_for("project-a");
        state.announced.record("s1");
        state.announced.record("s2");
        let stopped = Mutex::new(Vec::<String>::new());
        let stop = |sid: &str| stopped.lock().unwrap().push(sid.to_string());

        shutdown_with(&state);
        stop_other_announced(&state, stop);
        // Side by side, so in no set order.
        let mut both = stopped.lock().unwrap().clone();
        both.sort();
        assert_eq!(both, vec!["s1", "s2"], "both, before returning");

        shutdown_with(&state);
        stop_other_announced(&state, stop);
        assert_eq!(
            stopped.lock().unwrap().len(),
            2,
            "a second shutdown stops nothing"
        );
    }

    #[cfg(unix)]
    #[test]
    fn the_quit_stops_announced_consoles_side_by_side() {
        // Each stop runs `node`: one after another, three slow ones would cost
        // the quit three times as long.
        let state = state_for("project-a");
        for sid in ["s1", "s2", "s3"] {
            state.announced.record(sid);
        }
        let started = std::time::Instant::now();
        stop_other_announced(&state, |_| {
            std::thread::sleep(std::time::Duration::from_millis(600))
        });
        let took = started.elapsed();
        assert!(
            took < std::time::Duration::from_millis(1500),
            "took {took:?}, not side by side"
        );
    }

    #[cfg(unix)]
    #[test]
    fn shutdown_never_stops_the_followed_console_a_second_time() {
        // The window follows the build's console, which the agent announced:
        // the supervisor stops it, so the announced list must skip it.
        let state = state_for("project-a");
        *state.console.lock().unwrap() = Some(following_the_build());
        state.announced.record("build");
        state.announced.record("other");
        let stopped = Mutex::new(Vec::<String>::new());

        shutdown_with(&state);
        stop_other_announced(&state, |sid| stopped.lock().unwrap().push(sid.to_string()));

        assert_eq!(*stopped.lock().unwrap(), vec!["other"]);
        assert!(
            state.console.lock().unwrap().is_none(),
            "the supervisor was taken"
        );
    }

    #[cfg(unix)]
    #[test]
    fn shutdown_waits_for_the_stops_an_agents_end_left_running() {
        // The agent ended a moment before the quit: its hook is still
        // stopping that agent's consoles on a thread the exit would cut short.
        let state = state_for("project-a");
        let stopped = Arc::new(Mutex::new(Vec::<String>::new()));
        let log = Arc::clone(&stopped);
        let ended = stop_announced_on_end(
            Arc::clone(&state.announced),
            || None,
            move |sid| {
                std::thread::sleep(std::time::Duration::from_millis(300));
                log.lock().unwrap().push(sid.to_string());
            },
        );
        state.announced.record("s1");
        ended();

        shutdown_with(&state);

        assert_eq!(
            *stopped.lock().unwrap(),
            vec!["s1"],
            "done before returning"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_new_page_stops_the_console_an_ended_agent_left_under_the_window() {
        // New Session: the console the ended agent left under the window stops
        // once the next agent's page is taken.
        let state = state_for("project-a");
        *state.console.lock().unwrap() = Some(following_the_build());
        state.announced.record("build");
        let console = Arc::clone(&state.console);
        let ended = stop_announced_on_end(
            Arc::clone(&state.announced),
            move || followed_sid(&console),
            |_| {},
        );
        ended();
        state.announced.finish_stops();

        assert!(take_announced(
            &state,
            &notice("next"),
            app_origin().to_string(),
            |_| true
        ));
        state.announced.finish_stops();

        assert_eq!(state.announced.take_all(), vec!["next"]);
        let_go(&state);
    }

    #[cfg(unix)]
    #[test]
    fn a_console_the_app_stopped_is_forgotten_so_no_later_end_stops_it_again() {
        // A project switch stops the followed console its agent announced and
        // forgets it, so neither the next agent's end nor the quit stops it again.
        let state = state_for("project-a");
        *state.console.lock().unwrap() = Some(following_the_build());
        state.announced.record("build");
        state.announced.record("other");

        teardown_project(&state).unwrap();

        assert_eq!(state.announced.take_all(), vec!["other"]);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_dock_icon_is_the_apps_own_icon_set_and_macos_can_read_it() {
        let icon = app_icon_image().expect("NSImage reads the bundled icon.icns");
        let size = icon.size();
        assert!(
            size.width > 0.0 && size.height > 0.0,
            "a drawable image, not an empty one: {size:?}"
        );
        // The same artwork the bundle lists for macOS (`bundle.icon` in
        // tauri.conf.json), not a copy: a renamed bundle icon fails here
        // instead of leaving the Dock and the bundle apart.
        let config: serde_json::Value = serde_json::from_slice(
            &std::fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/tauri.conf.json")).unwrap(),
        )
        .unwrap();
        assert!(
            config["bundle"]["icon"]
                .as_array()
                .is_some_and(|icons| icons
                    .iter()
                    .any(|icon| icon.as_str() == Some("icons/icon.icns"))),
            "the bundle lists icons/icon.icns: {}",
            config["bundle"]["icon"]
        );
        assert_eq!(
            APP_ICON_ICNS,
            std::fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/icons/icon.icns")).unwrap()
        );
    }

    #[test]
    fn a_page_from_the_console_store_is_followed() {
        let state = state_for("project-a");
        *state.console.lock().unwrap() = Some(following_the_build());
        assert!(take_announced(
            &state,
            &notice("next"),
            app_origin().to_string(),
            |_| true
        ));
        assert_eq!(sid_followed(&state), "next");
        let_go(&state);
    }

    // Covers the folder-matching rule itself (Task 9.5's fix); a genuinely
    // *active* agent for the old folder needs a real spawned process to
    // prove against, which only the `tests/agent_manager.rs` harness (the
    // fake agent) can build — out of reach for an inline test here. The
    // by-hand "Change project" check (RELEASE-CHECKLIST.md) covers that case.
    #[test]
    fn a_different_folder_never_gets_the_old_manager_back() {
        let state = state_for("project-a");
        let first = agent_for_project(&state).expect("a manager for project-a");
        assert_eq!(first.folder(), &PathBuf::from("project-a"));

        // The project moved on; the slot still holds project-a's manager
        // until a fresh call replaces it.
        *state.project.lock().unwrap() = Some(ProjectDir {
            dir: PathBuf::from("project-b"),
            source: project::ProjectSource::Picked,
        });
        let second = agent_for_project(&state).expect("a manager for project-b");
        assert_eq!(second.folder(), &PathBuf::from("project-b"));
        assert!(
            !Arc::ptr_eq(&first, &second),
            "project-a's manager must never stand in for project-b's"
        );
    }

    #[test]
    fn changing_project_forgets_the_old_projects_session_so_the_new_agent_starts_its_own() {
        // The new agent's `open` asks the window which session is current; left
        // at the old project's (its console torn down) it joined a dead page
        // and never showed its dashboard.
        let state = state_for("project-a");
        announce_page(&state, "s1");
        teardown_project(&state).unwrap();
        assert_eq!(
            state.announce.lock().unwrap().as_ref().unwrap().current(),
            None,
            "the new project's agent must not join the old project's s1"
        );
    }

    /// Starts the announce server on `state` and announces page `sid` to it.
    fn announce_page(state: &AppState, sid: &str) {
        let server = AnnounceServer::start(Arc::new(|_| true)).unwrap();
        let port: u16 = server
            .url()
            .rsplit_once(':')
            .unwrap()
            .1
            .trim_end_matches("/page")
            .parse()
            .unwrap();
        *state.announce.lock().unwrap() = Some(server);
        let body =
            format!(r#"{{"url":"http://127.0.0.1:5000/s/abc/","sid":"{sid}","workflow":"plan"}}"#);
        let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        let token = state
            .announce
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .token()
            .to_string();
        use std::io::{Read, Write};
        write!(
            stream,
            "POST /page HTTP/1.1\r\nHost: 127.0.0.1\r\nx-plan2code-token: {token}\r\ncontent-length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
        let mut answer = String::new();
        stream.read_to_string(&mut answer).unwrap();
        assert!(
            answer.starts_with("HTTP/1.1 204"),
            "the page was announced: {answer}"
        );
        assert_eq!(
            state
                .announce
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .current()
                .map(|n| n.sid),
            Some(sid.to_string())
        );
    }

    #[test]
    fn new_session_forgets_the_windows_session_so_the_fresh_agent_starts_its_own() {
        let state = state_for("project-a");
        announce_page(&state, "s1");

        // No console supervised here, so no brief to write: only the forgetting.
        assert_eq!(before_fresh_hook(&state)(true), None);
        assert_eq!(
            state.announce.lock().unwrap().as_ref().unwrap().current(),
            None,
            "the fresh agent's open must not join s1"
        );
    }

    #[test]
    fn the_same_folder_reuses_the_same_manager() {
        let state = state_for("project-a");
        let first = agent_for_project(&state).unwrap();
        let second = agent_for_project(&state).unwrap();
        assert!(
            Arc::ptr_eq(&first, &second),
            "the same folder should not make a second manager"
        );
    }

    fn have_node() -> bool {
        std::process::Command::new("node")
            .arg("--version")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }

    #[test]
    fn a_setup_session_is_never_taken_from_an_announce() {
        // NFR-2: the only setup page in the window is the one the app itself
        // opened for Set up an agent. Whatever announces "setup" is refused,
        // even a session the console store really holds.
        let state = state_for("project-a");
        let mut setup = notice("setup-console");
        setup.workflow = "setup".into();
        assert!(!take_announced(
            &state,
            &setup,
            app_origin().to_string(),
            |_| true
        ));
        assert!(state.console.lock().unwrap().is_none(), "nothing adopted");
    }

    #[test]
    fn the_setup_console_needs_a_project_to_open_in() {
        let state = AppState::default();
        let error = console_setup_start_impl(&state, "http://127.0.0.1:1430")
            .expect_err("no project, no setup page");
        assert!(error.contains("project"), "{error}");
    }

    /// Held by every test that starts a real console. The console's variables
    /// are process-wide and tests run on parallel threads: when two tests set
    /// `PLAN2CODE_CONSOLE_HOME` to different folders, one test's session was
    /// looked for in the other's home, found gone, and replaced with a fresh
    /// one (a Linux CI failure Windows timing hid).
    static CONSOLE_ENV: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// Take the lock, then point the console at the repo's own source and one
    /// throwaway session home shared by these tests (sids keep them apart),
    /// with no browser and no in-app variables. `None` (lock released) when
    /// node or the console source is not here.
    fn console_test_env() -> Option<std::sync::MutexGuard<'static, ()>> {
        let guard = CONSOLE_ENV.lock().unwrap_or_else(|e| e.into_inner());
        if !have_node() {
            eprintln!("skipping: node is not on PATH");
            return None;
        }
        let console_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../src/web-console");
        if !console_dir.join("console.mjs").is_file() {
            eprintln!(
                "skipping: console source missing at {}",
                console_dir.display()
            );
            return None;
        }
        let pid = std::process::id();
        std::env::set_var("PLAN2CODE_CONSOLE_DIR", &console_dir);
        std::env::set_var(
            "PLAN2CODE_CONSOLE_HOME",
            std::env::temp_dir().join(format!("p2c-main-test-home-{pid}")),
        );
        // The console makes a boards folder for each project it opens.
        std::env::set_var(
            "PLAN2CODE_BOARDS_DIR",
            std::env::temp_dir().join(format!("p2c-main-test-boards-{pid}")),
        );
        std::env::set_var("PLAN2CODE_NO_BROWSER", "1");
        // Run inside the desktop app, the agent's in-app variables would have this
        // console announce itself to the live window and take it over.
        for name in [
            "PLAN2CODE_IN_APP",
            "PLAN2CODE_APP_ANNOUNCE",
            "PLAN2CODE_APP_TOKEN",
            "PLAN2CODE_CONSOLE_SID",
        ] {
            std::env::remove_var(name);
        }
        Some(guard)
    }

    #[test]
    fn the_setup_console_starts_on_the_setup_workflow() {
        let Some(_env) = console_test_env() else {
            return;
        };
        let pid = std::process::id();
        let project = std::env::temp_dir().join(format!("p2c-setup-test-project-{pid}"));
        std::fs::create_dir_all(&project).unwrap();

        let state = state_for("project-a");
        state.project.lock().unwrap().as_mut().unwrap().dir = project.clone();
        let session = console_setup_start_impl(&state, "http://127.0.0.1:1430")
            .expect("the setup page opens");
        let url = session["url"].as_str().unwrap();
        assert!(url.starts_with("http://127.0.0.1:"), "{url}");
        let sid = session["sid"].as_str().unwrap();
        // It is an agent-less setup session on disk, not a dashboard.
        let home = std::env::var("PLAN2CODE_CONSOLE_HOME").unwrap();
        let on_disk: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(
                PathBuf::from(home)
                    .join("sessions")
                    .join(sid)
                    .join("state.json"),
            )
            .expect("the session's own state"),
        )
        .unwrap();
        assert_eq!(on_disk["workflow"].as_str(), Some("setup"), "{on_disk}");
        let _ = state.console.lock().unwrap().take().unwrap().stop();
    }

    /// `cat` stands in for the agent: it waits at its terminal and says nothing.
    #[cfg(unix)]
    #[test]
    fn the_dashboard_after_a_loop_offers_the_loops_agent_again_and_starts_none() {
        let Some(_env) = console_test_env() else {
            return;
        };
        let project =
            std::env::temp_dir().join(format!("p2c-loop-dash-project-{}", std::process::id()));
        std::fs::create_dir_all(&project).unwrap();
        let state = state_for("project-a");
        state.project.lock().unwrap().as_mut().unwrap().dir = project;
        let agent = agent_for_project(&state).unwrap();
        std::env::set_var(agents::AGENT_BIN_ENV, "/bin/cat");
        let started = agent.start(
            agents::find_agent("claude").unwrap(),
            Some("opus".into()),
            None,
            PermissionMode::Checked,
            None,
        );
        std::env::remove_var(agents::AGENT_BIN_ENV);
        started.unwrap();
        // The loop ends its last agent, and its page is still the window's own.
        agent.stop();
        announce_page(&state, "loop-page");

        let session = loop_dashboard_impl(&state, app_origin().to_string()).unwrap();

        let seen = agent.snapshot();
        assert!(
            matches!(seen.state, AgentState::Ended { .. }),
            "New Session shows for an ended agent only: {:?}",
            seen.state
        );
        assert_eq!(seen.kind.as_deref(), Some("claude"));
        assert_eq!(seen.model.as_deref(), Some("opus"));
        assert!(!agent.is_active(), "the person starts it, not the app");
        // The window's own page is the new dashboard, so an agent started from
        // here joins it and not the loop's session.
        let sid = session["sid"].as_str().unwrap().to_string();
        let current = state.announce.lock().unwrap().as_ref().unwrap().current();
        assert_eq!(
            current.map(|page| page.sid),
            Some(sid.clone()),
            "an agent started from here must not join the loop's page"
        );
        // The next page to take the window stops this one.
        assert_eq!(sid_followed(&state), sid);
        let stopped = Arc::new(Mutex::new(Vec::<String>::new()));
        let log = Arc::clone(&stopped);
        state
            .announced
            .stop_left("new", move |sid| log.lock().unwrap().push(sid.into()));
        state.announced.finish_stops();
        assert_eq!(*stopped.lock().unwrap(), vec![sid]);
        let _ = state.console.lock().unwrap().take().unwrap().stop();
    }

    /// Continue building forgot the stop screen's session, and its run ended
    /// before a page opened: that screen is still the window's own.
    #[test]
    fn asking_after_a_run_with_no_page_joins_the_stop_screen_still_up() {
        let Some(_env) = console_test_env() else {
            return;
        };
        let project = std::env::temp_dir().join(format!("p2c-rejoin-{}", std::process::id()));
        std::fs::create_dir_all(&project).unwrap();
        let state = state_for("project-a");
        announce_page(&state, "older-page");
        let current = || {
            let guard = state.announce.lock().unwrap();
            guard.as_ref().unwrap().current().map(|notice| notice.sid)
        };
        let shown = ConsoleSupervisor::start(project, app_origin().to_string()).unwrap();
        let sid = shown.session().sid.clone();
        *state.console.lock().unwrap() = Some(shown);

        rejoin_shown_page(&state);
        assert_eq!(current().as_deref(), Some("older-page"), "never replaced");
        forget_session_hook(&state)();
        assert_eq!(current(), None);
        rejoin_shown_page(&state);
        assert_eq!(current(), Some(sid));
        let _ = state.console.lock().unwrap().take().unwrap().stop();
    }

    /// The stop screen and its buttons are all the person has left then.
    #[test]
    fn a_dashboard_that_cannot_open_after_a_loop_leaves_the_end_screen_up() {
        let Some(_env) = console_test_env() else {
            return;
        };
        let pid = std::process::id();
        let project = std::env::temp_dir().join(format!("p2c-loop-dash-fail-{pid}"));
        let broken = std::env::temp_dir().join(format!("p2c-loop-dash-broken-{pid}"));
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir_all(&broken).unwrap();
        std::fs::write(broken.join("console.mjs"), "process.exit(1);\n").unwrap();
        let state = state_for("project-a");
        state.project.lock().unwrap().as_mut().unwrap().dir = project.clone();
        let shown = ConsoleSupervisor::start(project, app_origin().to_string()).unwrap();
        let sid = shown.session().sid.clone();
        *state.console.lock().unwrap() = Some(shown);

        let working = std::env::var("PLAN2CODE_CONSOLE_DIR").unwrap();
        std::env::set_var("PLAN2CODE_CONSOLE_DIR", &broken);
        let failed = loop_dashboard_impl(&state, app_origin().to_string());
        std::env::set_var("PLAN2CODE_CONSOLE_DIR", working);

        assert!(failed.is_err(), "the console could not open");
        assert!(state.console.lock().unwrap().is_some(), "still followed");
        assert_eq!(sid_followed(&state), sid);
        let mut shown = state.console.lock().unwrap().take().unwrap();
        assert!(shown.health(), "its server still answers");
        let _ = shown.stop();
    }

    #[test]
    fn availability_reports_each_builtins_lookup_state() {
        // Every entry carries the shared lookup's state: found (on PATH),
        // outside (needing setup, not missing) or missing, with `folder` for
        // where an outside hit lives.
        let json = agent_list(false);
        let entries = json["agents"].as_array().unwrap();
        assert!(!entries.is_empty());
        let mut builtins = 0;
        for entry in entries {
            let state = entry["state"].as_str().unwrap();
            assert!(["found", "outside", "missing"].contains(&state), "{entry}");
            if entry["custom"] == false {
                builtins += 1;
                assert!(entry["installUrl"].is_string() || entry["installUrl"].is_null());
            }
            if state == "found" {
                assert_eq!(entry["installed"], true, "{entry}");
                assert!(entry["path"].is_string(), "{entry}");
            }
        }
        assert!(builtins >= 3, "claude, devin and codex are listed");
    }

    #[test]
    fn a_second_cleanup_waits_for_the_first_to_finish() {
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let order = Arc::new(Mutex::new(Vec::new()));
        let first = {
            let order = Arc::clone(&order);
            std::thread::spawn(move || {
                one_cleanup_at_a_time(|| {
                    started_tx.send(()).unwrap();
                    std::thread::sleep(std::time::Duration::from_millis(200));
                    order.lock().unwrap().push("first done");
                })
            })
        };
        started_rx.recv().unwrap();
        one_cleanup_at_a_time(|| order.lock().unwrap().push("second ran"));
        first.join().unwrap();
        assert_eq!(*order.lock().unwrap(), ["first done", "second ran"]);
    }

    #[test]
    fn the_availability_command_gives_the_agent_list() {
        // A refresh can spend seconds in the person's shell, so the command is a
        // future that hands the work to a blocking thread; awaited, it gives the same list.
        let json = tauri::async_runtime::block_on(agent_availability(None))
            .expect("the blocking task finished");
        assert_eq!(json, agent_list(false));
    }

    /// A real console, the same way `tests/console_supervisor.rs` sets one
    /// up (see `console_test_env`). Keep the guard until the test ends: the
    /// console's variables must not change while its session is in use.
    fn real_console() -> Option<(
        std::sync::MutexGuard<'static, ()>,
        plan2code_app_lib::console_supervisor::ConsoleSupervisor,
    )> {
        let guard = console_test_env()?;
        let pid = std::process::id();
        let project = std::env::temp_dir().join(format!("p2c-main-test-project-{pid}"));
        std::fs::create_dir_all(&project).unwrap();
        let sup = plan2code_app_lib::console_supervisor::ConsoleSupervisor::start(
            project,
            plan2code_app_lib::console_supervisor::app_origin().to_string(),
        )
        .expect("start a real console for the test");
        Some((guard, sup))
    }

    /// A throwaway repository with one commit, for a real loop mark.
    fn mark_repo(name: &str) -> Option<PathBuf> {
        let root =
            std::env::temp_dir().join(format!("plan2code-main-mark-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let repo = root.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        for args in [
            &["init", "-q"][..],
            &[
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "first",
            ][..],
        ] {
            let ok = std::process::Command::new("git")
                .args(args)
                .current_dir(&repo)
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|s| s.success());
            if !ok {
                assert!(
                    std::env::var_os("CI").is_none(),
                    "git could not make the fixture repository"
                );
                return None;
            }
        }
        Some(repo)
    }

    #[test]
    fn a_new_mark_is_kept_only_when_no_loop_ended_and_none_is_held() {
        assert!(keeps_new_mark(3, 3, false));
        assert!(
            !keeps_new_mark(3, 4, false),
            "the loop ended while it was made"
        );
        assert!(
            !keeps_new_mark(3, 3, true),
            "a Continue keeps the mark it holds"
        );
        assert!(!keeps_new_mark(3, 4, true));
    }

    #[test]
    fn the_mark_is_held_while_a_loop_runs_and_goes_when_it_ends_or_the_app_quits() {
        let Some(repo) = mark_repo("held") else {
            return;
        };
        let home = repo.parent().unwrap().join("console");
        let take = || LoopMark::take_in(&home, &repo, MarkKind::Implementation);
        let held = || plan2code_app_lib::loop_mark::held_marks(&home).len();

        // No loop running: nothing is taken.
        let idle = state_with_loop(false);
        let mut asked = false;
        settle_loop_mark(&idle, MarkKind::Implementation, || {
            asked = true;
            take()
        });
        assert!(!asked && idle.loop_mark.lock().unwrap().is_none());

        // A running loop keeps it, and a second take (a Continue) changes nothing.
        let state = state_with_loop(true);
        settle_loop_mark(&state, MarkKind::Implementation, take);
        assert!(state.loop_mark.lock().unwrap().is_some());
        settle_loop_mark(&state, MarkKind::Implementation, take);
        assert_eq!(held(), 1, "the extra mark went at once");

        // The loop's last event drops it, files and all.
        drop_loop_mark(&state);
        assert!(state.loop_mark.lock().unwrap().is_none());
        assert_eq!(held(), 0);
        assert_eq!(std::fs::read_dir(&home).unwrap().count(), 0);

        // A loop that ends while its mark is made keeps none.
        settle_loop_mark(&state, MarkKind::Implementation, || {
            let mark = take();
            drop_loop_mark(&state);
            mark
        });
        assert!(state.loop_mark.lock().unwrap().is_none());
        assert_eq!(held(), 0);

        // Quitting drops it too.
        settle_loop_mark(&state, MarkKind::Implementation, take);
        assert_eq!(held(), 1);
        shutdown_with(&state);
        assert!(state.loop_mark.lock().unwrap().is_none());
        assert_eq!(held(), 0);
        let _ = std::fs::remove_dir_all(repo.parent().unwrap());
    }

    fn state_with_loop(running: bool) -> AppState {
        let state = state_for("project-a");
        if running {
            *state.loop_run.lock().unwrap() = Some(loop_driver::RunningRecord::new(
                PathBuf::from("project-a"),
                "specs/x".into(),
                loop_driver::LoopSetup::default(),
                vec![],
            ));
        }
        state
    }

    #[test]
    fn the_window_refuses_to_change_project_or_agent_while_a_loop_runs() {
        let state = state_with_loop(true);
        let project = refuse_while_looping(&state, "project").expect_err("a loop is running");
        assert!(project.contains("A loop is running"), "{project:?}");
        assert!(project.contains("project"), "{project:?}");
        let agent = refuse_while_looping(&state, "agent").expect_err("a loop is running");
        assert!(agent.contains("change the agent."), "{agent:?}");
    }

    #[test]
    fn the_window_changes_project_and_agent_freely_with_no_loop() {
        let state = state_with_loop(false);
        assert!(refuse_while_looping(&state, "project").is_ok());
        assert!(refuse_while_looping(&state, "agent").is_ok());
    }

    #[test]
    fn loop_state_data_is_none_with_no_loop_and_the_strip_event_with_one() {
        let idle = state_with_loop(false);
        assert!(loop_driver::current_event(&idle.loop_run).is_none());
        let busy = state_with_loop(true);
        let event = loop_driver::current_event(&busy.loop_run).expect("a loop runs");
        assert!(event.running);
        assert_eq!(event.spec_name, "x");
    }

    #[test]
    fn a_start_after_a_stop_opens_the_same_session_again() {
        let Some((_env, sup)) = real_console() else {
            return;
        };
        let state = state_for("project-a");
        let sid = sup.session().sid.clone();
        *state.console.lock().unwrap() = Some(sup);
        assert_eq!(console_status_impl(&state)["state"], "running");

        console_stop_impl(&state).unwrap();
        assert_eq!(console_status_impl(&state)["state"], "none");
        assert!(
            state.console.lock().unwrap().is_some(),
            "the supervisor stays"
        );

        let session = console_start_impl(&state).expect("a start after a stop works");
        assert_eq!(
            session["sid"].as_str(),
            Some(sid.as_str()),
            "the same session"
        );
        assert_eq!(console_status_impl(&state)["state"], "running");
        let _ = state.console.lock().unwrap().take().unwrap().stop();
    }

    #[test]
    fn a_loops_end_moves_the_window_to_the_session_its_card_went_to() {
        // The phase's page (`phase`) went down with its agent when an extra
        // review round started; the window then followed the round's page.
        // The loop's end is written to the phase's page, so the window must
        // move there, not stay on the round's.
        let Some((_env, phase)) = real_console() else {
            return;
        };
        let console_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../src/web-console");
        let project =
            std::env::temp_dir().join(format!("p2c-main-test-project-{}", std::process::id()));
        let phase_sid = phase.session().sid.clone();
        let phase_probe = phase.probe();
        plan2code_app_lib::console_supervisor::stop_console_session(
            &console_dir,
            &project,
            &phase_sid,
        )
        .expect("stop the phase's console");
        drop(phase);
        let round = plan2code_app_lib::console_supervisor::ConsoleSupervisor::start(
            project.clone(),
            plan2code_app_lib::console_supervisor::app_origin().to_string(),
        )
        .expect("start the round's console");
        let round_sid = round.session().sid.clone();
        let round_url = round.session().url.clone();
        let state = state_for("project-a");
        *state.console.lock().unwrap() = Some(round);

        let refused = console_show_impl(&state, "no-such-session", |_| false);
        assert!(refused.is_err(), "a session not on disk is refused");
        assert_eq!(
            followed_sid(&state.console).as_deref(),
            Some(round_sid.as_str())
        );

        let session =
            console_show_impl(&state, &phase_sid, session_on_disk).expect("show the phase");
        assert_eq!(session["sid"].as_str(), Some(phase_sid.as_str()));
        assert_ne!(session["url"].as_str(), Some(round_url.as_str()));
        assert_eq!(
            followed_sid(&state.console).as_deref(),
            Some(phase_sid.as_str())
        );
        assert_eq!(console_status_impl(&state)["state"], "running");
        assert!(!phase_probe.alive(), "a new server, not the old address");

        // Shown again while it answers: nothing moves, the same address.
        let again = console_show_impl(&state, &phase_sid, session_on_disk).unwrap();
        assert_eq!(again["url"], session["url"]);
        let _ = state.console.lock().unwrap().take().unwrap().stop();
        let _ = plan2code_app_lib::console_supervisor::stop_console_session(
            &console_dir,
            &project,
            &round_sid,
        );
    }

    #[test]
    fn a_session_the_window_is_moved_to_is_what_the_next_agent_joins() {
        // The loop's end moves the window from the review round's page to the
        // phase's. Ask a question then starts an agent whose `open --web`
        // asks `GET /session` which session is on screen: naming the round's
        // still, it pulled the window back off the stop card.
        let Some((_env, phase)) = real_console() else {
            return;
        };
        let announce = AnnounceServer::start(Arc::new(|_| true)).unwrap();
        let round = serde_json::to_string(&notice("round")).unwrap();
        let address = announce.url();
        let address = address
            .trim_start_matches("http://")
            .trim_end_matches("/page");
        let mut stream = std::net::TcpStream::connect(address).unwrap();
        std::io::Write::write_all(
            &mut stream,
            format!(
                "POST /page HTTP/1.1\r\nHost: {address}\r\nx-plan2code-token: {}\r\n\
                 Content-Length: {}\r\nConnection: close\r\n\r\n{round}",
                announce.token(),
                round.len()
            )
            .as_bytes(),
        )
        .unwrap();
        let mut answer = String::new();
        std::io::Read::read_to_string(&mut stream, &mut answer).unwrap();
        assert!(answer.starts_with("HTTP/1.1 204"), "{answer}");

        let phase_sid = phase.session().sid.clone();
        let state = state_for("project-a");
        let console_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../src/web-console");
        let project =
            std::env::temp_dir().join(format!("p2c-main-test-project-{}", std::process::id()));
        // The phase's console went down with its agent; the window then
        // followed the round's page.
        plan2code_app_lib::console_supervisor::stop_console_session(
            &console_dir,
            &project,
            &phase_sid,
        )
        .expect("stop the phase's console");
        let mut shown = phase;
        shown.follow("http://127.0.0.1:5555/s/t/", "round");
        *state.console.lock().unwrap() = Some(shown);
        *state.announce.lock().unwrap() = Some(announce);

        let joined = |state: &AppState| {
            let page = state.announce.lock().unwrap().as_ref().unwrap().current();
            page.map(|page| page.sid)
        };
        console_show_impl(&state, &phase_sid, session_on_disk).expect("show the phase");
        let moved = joined(&state);
        // Shown again while the window already follows it: still the phase's.
        let round_page = notice("round");
        if let Some(server) = state.announce.lock().unwrap().as_ref() {
            server.set_current(round_page);
        }
        console_show_impl(&state, &phase_sid, session_on_disk).expect("show it again");
        let again = joined(&state);
        let _ = state.console.lock().unwrap().take().unwrap().stop();
        assert_eq!(moved.as_deref(), Some(phase_sid.as_str()));
        assert_eq!(again.as_deref(), Some(phase_sid.as_str()));
    }

    #[test]
    fn the_poll_tells_an_ended_session_from_a_crashed_one() {
        let Some((_env, sup)) = real_console() else {
            return;
        };
        let console_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../src/web-console");
        let project =
            std::env::temp_dir().join(format!("p2c-main-test-project-{}", std::process::id()));
        let state = state_for("project-a");
        let sid = sup.session().sid.clone();
        let probe = sup.probe();
        *state.console.lock().unwrap() = Some(sup);
        let until_down = || {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
            while probe.alive() && std::time::Instant::now() < deadline {
                std::thread::sleep(std::time::Duration::from_millis(200));
            }
            assert!(!probe.alive(), "the console still answered");
        };

        // Gone with no finish (a crash, or the app's own forced stop): dead.
        plan2code_app_lib::console_supervisor::stop_console_session(&console_dir, &project, &sid)
            .expect("stop with no finish");
        until_down();
        assert_eq!(console_status_impl(&state)["state"], "dead");

        // A real finish, then a stop: the session ended, and the window keeps it.
        let mut post = std::process::Command::new("node")
            .arg(console_dir.join("console.mjs"))
            .args(["post", "--session", &sid, "--file", "-"])
            .current_dir(&project)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .spawn()
            .expect("run console.mjs post");
        std::io::Write::write_all(
            post.stdin.as_mut().unwrap(),
            br#"{"finish":{"headline":"All done","body":"Done."}}"#,
        )
        .unwrap();
        drop(post.stdin.take());
        assert!(post.wait().unwrap().success(), "the finish was posted");
        plan2code_app_lib::console_supervisor::stop_console_session(&console_dir, &project, &sid)
            .expect("stop after the finish");
        let status = console_status_impl(&state);
        assert_eq!(status["state"], "ended");
        assert!(status["url"].is_string(), "the url still comes back");

        let session = console_start_impl(&state).expect("a start keeps the ended page");
        assert_eq!(session["sid"].as_str(), Some(sid.as_str()));
        assert_eq!(
            session["ended"], true,
            "the window is told to keep its page"
        );
        assert!(!probe.alive(), "an ended session is not started again");
        assert_eq!(console_status_impl(&state)["state"], "ended");

        // The bar's stop, or a restart's first half: still ended, never none.
        console_stop_impl(&state).unwrap();
        assert_eq!(console_status_impl(&state)["state"], "ended");
        let session = console_start_impl(&state).expect("a start after the stop");
        assert_eq!(session["ended"], true);
        assert!(!probe.alive(), "still not started again");
        let _ = state.console.lock().unwrap().take().unwrap().stop();
    }

    #[cfg(unix)]
    #[test]
    fn a_console_the_bar_stopped_and_started_again_still_stops_at_the_quit() {
        // The bar's Reconnect (or a skills update) stops the console its agent
        // announced and starts it again on the same session; once the window
        // follows the next agent's page, the quit must still stop that console.
        let Some((_env, sup)) = real_console() else {
            return;
        };
        let state = state_for("project-a");
        let sid = sup.session().sid.clone();
        *state.console.lock().unwrap() = Some(sup);
        state.announced.record(&sid);

        console_stop_impl(&state).unwrap();
        console_start_impl(&state).expect("a start after a stop works");
        assert!(take_announced(
            &state,
            &notice("next"),
            app_origin().to_string(),
            |_| true
        ));
        let stopped_at_quit = Mutex::new(Vec::new());
        stop_other_announced(&state, |sid| {
            stopped_at_quit.lock().unwrap().push(sid.to_string())
        });

        // Stop the real console before asserting, so a failure leaves nothing running.
        let console_dir = PathBuf::from(std::env::var("PLAN2CODE_CONSOLE_DIR").unwrap());
        let project =
            std::env::temp_dir().join(format!("p2c-main-test-project-{}", std::process::id()));
        let _ = plan2code_app_lib::console_supervisor::stop_console_session(
            &console_dir,
            &project,
            &sid,
        );
        assert!(
            stopped_at_quit.lock().unwrap().contains(&sid),
            "the quit stops the console the bar started again: {:?}",
            stopped_at_quit.lock().unwrap()
        );
    }

    #[test]
    fn a_slow_health_check_never_holds_the_console_lock() {
        // A server that takes the connection and never answers: the check
        // waits out its whole timeout.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::env::set_var(
            "PLAN2CODE_CONSOLE_DIR",
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../src/web-console"),
        );
        let sup = ConsoleSupervisor::adopt(
            PathBuf::from("."),
            app_origin().to_string(),
            &format!("http://127.0.0.1:{port}/s/slow/"),
            "slow",
        )
        .expect("adopt");
        let state = state_for("project-a");
        *state.console.lock().unwrap() = Some(sup);
        std::thread::scope(|scope| {
            let poll = scope.spawn(|| console_status_impl(&state));
            // The poll is in its health check by now; the announce thread's
            // lock must not wait for it.
            std::thread::sleep(Duration::from_millis(300));
            let asked = Instant::now();
            drop(state.console.lock().unwrap());
            assert!(
                asked.elapsed() < Duration::from_millis(500),
                "the lock waited {:?} on the health check",
                asked.elapsed()
            );
            assert_eq!(poll.join().unwrap()["state"], "dead");
        });
        drop(listener);
        // Leave nothing to stop: the adopted console was never started.
        std::mem::forget(state.console.lock().unwrap().take());
    }

    #[test]
    fn teardown_clears_the_console_so_console_start_refuses_not_reconnects() {
        let Some((_env, sup)) = real_console() else {
            return;
        };
        let state = state_for("project-a");
        *state.console.lock().unwrap() = Some(sup);
        assert!(
            console_start_impl(&state).is_ok(),
            "console_start should work before the project changes"
        );

        teardown_project(&state).unwrap();

        let err = console_start_impl(&state)
            .expect_err("console_start must refuse, not reconnect to the old session");
        assert!(
            err.contains("has not opened the dashboard"),
            "unexpected message: {err:?}"
        );
    }

    #[test]
    fn opening_a_recent_folder_tears_down_only_a_different_project() {
        let dir = Path::new("/work/b");
        // No project yet: nothing to tear down.
        assert!(!needs_teardown(None, dir, false));
        // The same folder, as written or with a trailing separator.
        assert!(!needs_teardown(Some(Path::new("/work/b")), dir, false));
        assert!(!needs_teardown(Some(Path::new("/work/b/")), dir, false));
        // A different folder.
        assert!(needs_teardown(Some(Path::new("/work/a")), dir, false));
        // Case counts outside Windows, not on it.
        assert!(needs_teardown(Some(Path::new("/work/B")), dir, false));
        let win = Path::new(r"C:\Work\B");
        assert!(!needs_teardown(Some(Path::new(r"c:\work\b\")), win, true));
        assert!(needs_teardown(Some(Path::new(r"C:\Work\A")), win, true));
    }
}
