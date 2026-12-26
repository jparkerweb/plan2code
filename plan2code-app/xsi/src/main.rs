// Hide the extra console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use plan2code_app_lib::log;
use plan2code_xsi_lib::agent_runner;
use plan2code_xsi_lib::commands;
use plan2code_xsi_lib::door::{self, Door};
use plan2code_xsi_lib::guard::{self, CheckJobs};
use plan2code_xsi_lib::lifecycle::{self, Answer, Ask};
use plan2code_xsi_lib::line::PauseLength;
use plan2code_xsi_lib::notify::{self, Watcher};
use plan2code_xsi_lib::run::answers::{self, Desk};
use plan2code_xsi_lib::scheduler::{self, RealAgents, RunTiming, Scheduler, Shared};
use plan2code_xsi_lib::update::{self, XSI_VERSION};
use plan2code_xsi_lib::{actions, quitting, remove, settings, views};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_notification::NotificationExt;

const MAIN_WINDOW: &str = "main";
const TRAY: &str = "xsi";
/// Start with the window hidden: the start-at-sign-in entry passes it.
const HIDDEN: &str = "--hidden";
/// Add a project from a `project.json` and end: `--add-project <file>`.
const ADD_PROJECT: &str = "--add-project";
/// Take one run of a project with no window and end: `--run <project>`.
const RUN_ONE: &str = "--run";
/// Remove every project's copy and the sign-in entry, for the uninstaller.
const REMOVE_COPIES: &str = "--remove-copies";
/// How often the release check looks whether a day has gone by.
const RELEASE_LOOK: std::time::Duration = std::time::Duration::from_secs(60 * 60);

/// Brings the window up. A missing window is not an error: this also runs when
/// a second copy starts, at any moment of this one's life.
fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// The tray library loads the indicator library at run time and panics when it
/// is missing, and a release build aborts on a panic. So look for it first.
#[cfg(target_os = "linux")]
fn tray_library_present() -> bool {
    use std::ffi::{c_char, c_int, c_void};

    extern "C" {
        fn dlopen(filename: *const c_char, flag: c_int) -> *mut c_void;
    }
    const RTLD_LAZY: c_int = 1;

    [
        c"libayatana-appindicator3.so.1",
        c"libappindicator3.so.1",
        c"libayatana-appindicator3.so",
        c"libappindicator3.so",
    ]
    .iter()
    // SAFETY: a NUL-terminated name and a valid flag; the handle stays open,
    // since the tray library loads the same file right after.
    .any(|name| !unsafe { dlopen(name.as_ptr(), RTLD_LAZY) }.is_null())
}

fn add_tray(app: &tauri::App) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    if !tray_library_present() {
        return Err("no appindicator library is installed".into());
    }
    build_tray(app).map_err(|error| error.to_string())
}

/// The icon's menu: Open XSI, the state in one line, an update's line when
/// there is one, Pause or Resume, Quit.
fn tray_menu(
    app: &AppHandle,
    state: &str,
    paused: bool,
    update: Option<&str>,
) -> tauri::Result<Menu<tauri::Wry>> {
    let item = |id: &str, text: &str, enabled: bool| {
        MenuItem::with_id(app, id, text, enabled, None::<&str>)
    };
    let open = item("open", "Open XSI", true)?;
    let line = item("state", state, false)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = item("quit", "Quit", true)?;
    let update = update
        .map(|words| item("update", words, true))
        .transpose()?;
    let top: Vec<&dyn tauri::menu::IsMenuItem<tauri::Wry>> = match &update {
        Some(update) => vec![&open, &line, update, &separator],
        None => vec![&open, &line, &separator],
    };
    if paused {
        let resume = item("resume", "Resume", true)?;
        return Menu::with_items(app, &[&top[..], &[&resume, &quit]].concat());
    }
    let pause = Submenu::with_items(
        app,
        "Pause",
        true,
        &[
            &item("pause-hours", "For a few hours", true)?,
            &item("pause-day", "For a day", true)?,
            &item("pause-week", "For a week", true)?,
            &item("pause-untilResumed", "Until I turn it back on", true)?,
        ],
    )?;
    Menu::with_items(app, &[&top[..], &[&pause, &quit]].concat())
}

fn pause_from_menu(app: &AppHandle, word: &str) {
    let Some(window) = app.try_state::<commands::Window>() else {
        return;
    };
    let done = match word {
        "resume" => actions::resume(&window),
        word => {
            actions::pause_length(word, None).and_then(|l: PauseLength| actions::pause(&window, l))
        }
    };
    if let Err(why) = done {
        log::line(&format!("XSI: {why}"));
    }
    let _ = app.emit(commands::CHANGED, ());
}

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let menu = tray_menu(app.handle(), "Nothing is running", false, None)?;
    let mut tray = TrayIconBuilder::with_id(TRAY)
        .tooltip("XSI")
        .menu(&menu)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" | "update" => show_window(app),
            "quit" => quitting::asked(app, show_window),
            "resume" => pause_from_menu(app, "resume"),
            id => {
                if let Some(word) = id.strip_prefix("pause-") {
                    pause_from_menu(app, word);
                }
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    // On Linux the system sends no click events, so the menu is the only way.
    #[cfg(not(target_os = "linux"))]
    let tray = tray
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_window(tray.app_handle());
            }
        });
    tray.build(app)?;
    Ok(())
}

/// The local door while XSI runs, and the `door.json` that names it.
struct OpenDoor {
    door: Arc<Door>,
    file: Option<PathBuf>,
    /// The runs whose quick checks the guard answers.
    checks: Arc<CheckJobs>,
    /// The runs whose questions and challenges the door answers.
    desk: Arc<Desk>,
}

/// Start the local door, write `door.json` and put `xsi.mjs` in place. A
/// failure is logged and XSI starts anyway: no run can start without the door,
/// and the window says so.
fn open_door() -> Option<OpenDoor> {
    let home = door::xsi_home();
    if let Some(home) = &home {
        if let Err(error) = door::install_tool(home) {
            log::line(&format!("XSI: xsi.mjs could not be written: {error}"));
        }
    }
    let door = match Door::start() {
        Ok(door) => door,
        Err(error) => {
            log::line(&format!("XSI: the local door did not open: {error}"));
            return None;
        }
    };
    let file = home.map(|home| door::door_file(&home));
    if let Some(file) = &file {
        if let Err(error) = door.write_file(file) {
            log::line(&format!("XSI: door.json could not be written: {error}"));
        }
    }
    let checks = Arc::new(CheckJobs::default());
    guard::connect(&door, Arc::clone(&checks));
    let desk = Arc::new(Desk::default());
    answers::connect(&door, Arc::clone(&desk));
    Some(OpenDoor {
        door,
        file,
        checks,
        desk,
    })
}

/// The scheduler on the open door: the line read from `line.json`, so runs
/// that were going wait to carry on.
fn scheduler_for(open: &OpenDoor) -> Result<Arc<Scheduler>, String> {
    let home = door::xsi_home().ok_or("XSI's folder is not known.")?;
    let clock: Arc<dyn plan2code_xsi_lib::clock::Clock> =
        Arc::new(plan2code_xsi_lib::clock::SystemClock);
    let line = plan2code_xsi_lib::line::LineBook::open(&home, Arc::clone(&clock))
        .map_err(|e| e.to_string())?;
    let scheduler = Scheduler::new(Shared {
        home: home.clone(),
        clock,
        line: Arc::new(line),
        door: Arc::clone(&open.door),
        jobs: Arc::clone(&open.checks),
        desk: Arc::clone(&open.desk),
        agents: Arc::new(RealAgents {
            home,
            door: Arc::clone(&open.door),
        }),
        skills: Default::default(),
        timing: RunTiming::default(),
        build: Default::default(),
    });
    // A project's turn waits while a Plan2Code loop's mark names it.
    if let Some(console) = plan2code_app_lib::session_reader::console_home() {
        scheduler.watch_loop_marks(console);
    }
    // The app asks before a loop starts whether a run is going on its project.
    scheduler::answer_busy(&scheduler);
    // No run starts while XSI and the skills are on different versions.
    scheduler.compare_versions(Arc::new(
        plan2code_app_lib::versions::installed_skills_version,
    ));
    Ok(scheduler)
}

/// When the window was last looked at.
#[derive(Default)]
struct Presence(Mutex<Option<chrono::DateTime<chrono::Utc>>>);

impl Presence {
    fn seen(&self) {
        *self.0.lock().unwrap_or_else(|p| p.into_inner()) = Some(chrono::Utc::now());
    }

    fn away(&self, focused: bool) -> bool {
        let last = *self.0.lock().unwrap_or_else(|p| p.into_inner());
        notify::away(focused, last, chrono::Utc::now())
    }
}

/// What the icon shows: the state line, Pause or Resume, and the update's
/// mark (its tooltip and menu line).
type TrayShown = (String, bool, Option<(String, String)>);

/// Keep the icon's state line, Pause and the update's mark up to date.
fn keep_tray(app: &AppHandle, scheduler: &Scheduler, shown: &Mutex<TrayShown>) {
    let state = scheduler.shared.line.state();
    let now = chrono::Local::now();
    let words = views::state_line(&state, now);
    let paused = views::pause_words(&state, now).is_some();
    let mark = update::tray_mark(
        scheduler.versions_differ().is_some(),
        update::seen_release(&scheduler.shared.home, XSI_VERSION).as_deref(),
    );
    let mut shown = shown.lock().unwrap_or_else(|p| p.into_inner());
    let now_shown = (words, paused, mark);
    if *shown == now_shown {
        return;
    }
    let Some(tray) = app.tray_by_id(TRAY) else {
        return;
    };
    let (words, paused, mark) = &now_shown;
    let menu = tray_menu(app, words, *paused, mark.as_ref().map(|m| m.1.as_str()));
    let tip = mark.as_ref().map_or("XSI", |m| m.0.as_str());
    match menu
        .and_then(|menu| tray.set_menu(Some(menu)))
        .and_then(|()| tray.set_tooltip(Some(tip)))
    {
        Ok(()) => *shown = now_shown,
        Err(error) => log::line(&format!("XSI: the icon's menu: {error}")),
    }
}

fn notify_person(app: &AppHandle, scheduler: &Scheduler, watcher: &Mutex<Watcher>) {
    let focused = app
        .get_webview_window(MAIN_WINDOW)
        .is_some_and(|w| w.is_focused().unwrap_or(false));
    let away = app.try_state::<Presence>().is_some_and(|p| p.away(focused));
    let told = watcher.lock().unwrap_or_else(|p| p.into_inner()).look(
        &scheduler.shared.home,
        away,
        chrono::Utc::now(),
    );
    if let Some((title, body)) = told {
        if let Err(error) = app.notification().builder().title(title).body(body).show() {
            log::line(&format!("XSI: the notification was not shown: {error}"));
        }
    }
}

/// Tell the window when a run starts, moves on or ends, keep the icon's menu
/// and notify when something needs the person.
fn watch_runs(app: AppHandle, home: PathBuf) -> impl Fn(&Scheduler) -> bool {
    let last = Mutex::new(String::new());
    let shown = Mutex::new((String::new(), false, None));
    let watcher = Mutex::new(Watcher::new(&home));
    move |scheduler| {
        let line = scheduler.shared.line.state();
        let now = format!(
            "{:?}{:?}{:?}{}",
            line.running,
            line.carrying,
            line.presses,
            scheduler.moved()
        );
        let mut last = last.lock().unwrap_or_else(|p| p.into_inner());
        if *last != now {
            *last = now;
            let _ = app.emit(commands::CHANGED, ());
        }
        keep_tray(&app, scheduler, &shown);
        notify_person(&app, scheduler, &watcher);
        false
    }
}

/// Whether another copy of XSI answers at the door `door.json` names.
fn xsi_is_running() -> bool {
    let Some(home) = door::xsi_home() else {
        return false;
    };
    let port = std::fs::read_to_string(door::door_file(&home))
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|value| value.get("port").and_then(serde_json::Value::as_u64))
        .and_then(|port| u16::try_from(port).ok());
    port.is_some_and(|port| {
        std::net::TcpStream::connect_timeout(
            &std::net::SocketAddr::from(([127, 0, 0, 1], port)),
            std::time::Duration::from_millis(500),
        )
        .is_ok()
    })
}

/// The value after `flag` on the command line.
fn flag_value(args: &[String], flag: &str) -> Option<String> {
    args.iter()
        .position(|arg| arg == flag)
        .and_then(|at| args.get(at + 1).cloned())
}

/// The command line way in, for trials and tests; the window never uses it.
/// `None` when the command line asks for neither.
fn command_line(args: &[String]) -> Option<i32> {
    if let Some(file) = flag_value(args, ADD_PROJECT) {
        let Some(home) = door::xsi_home() else {
            eprintln!("XSI's folder is not known.");
            return Some(1);
        };
        return Some(
            match scheduler::add_project_file(&home, std::path::Path::new(&file)) {
                Ok(name) => {
                    println!("Added the project as {name}.");
                    0
                }
                Err(why) => {
                    eprintln!("{why}");
                    1
                }
            },
        );
    }
    let project = flag_value(args, RUN_ONE)?;
    if xsi_is_running() {
        eprintln!(
            "XSI is running already: quit it first, so two copies never take runs from one line."
        );
        return Some(1);
    }
    let Some(open) = open_door() else {
        eprintln!("The local door did not open, so no run can start.");
        return Some(1);
    };
    let code = match scheduler_for(&open).and_then(|s| scheduler::run_one(&s, &project)) {
        Ok(outcome) => {
            println!("{outcome:?}");
            0
        }
        Err(why) => {
            eprintln!("{why}");
            1
        }
    };
    if let Some(file) = &open.file {
        door::remove_door_file(file);
    }
    Some(code)
}

/// `--remove-copies`, for the uninstaller: every project's copy and git's
/// record of it, unfinished work saved first, then the sign-in entry. One
/// plain line per project and action on stdout; 0 when everything went.
fn remove_copies() -> i32 {
    if xsi_is_running() {
        println!("XSI is running: quit it first, then remove its copies.");
        return 1;
    }
    let Some(home) = door::xsi_home() else {
        println!("XSI's folder is not known.");
        return 1;
    };
    let mut all_went = remove::remove_copies(&home, |line| println!("{line}"));
    match remove::remove_sign_in() {
        Ok(true) => println!("Removed XSI's start at sign-in."),
        Ok(false) => println!("XSI did not start at sign-in, so there was nothing to remove."),
        Err(why) => {
            println!("XSI's start at sign-in was not removed: {why}");
            all_went = false;
        }
    }
    if let Err(why) = remove::note_sign_in_off(&home) {
        println!("XSI's settings could not note that it no longer starts at sign-in: {why}");
        all_went = false;
    }
    i32::from(!all_went)
}

/// At the first start of a new version: make the sign-in entry again when it
/// was on (it names the program the update replaced), then keep the version.
fn after_update(app: &tauri::App, home: &std::path::Path) {
    let Ok(mut saved) = settings::load_app(home) else {
        return;
    };
    if saved.last_started_version.as_deref() == Some(XSI_VERSION) {
        return;
    }
    if update::renew_sign_in(&saved, XSI_VERSION) {
        if let Err(error) = app.autolaunch().enable() {
            log::line(&format!(
                "XSI: the start at sign-in was not renewed: {error}"
            ));
            return;
        }
    }
    saved.last_started_version = Some(XSI_VERSION.to_string());
    if let Err(error) = settings::save_app(home, &saved) {
        log::line(&format!("XSI: {error}"));
    }
}

/// Look for a newer release once a day, on a thread of its own; the window
/// and the icon are told when what was found changes.
fn watch_releases(app: AppHandle, home: PathBuf, scheduler: Option<Arc<Scheduler>>) {
    std::thread::spawn(move || {
        let mut last = update::seen_release(&home, XSI_VERSION);
        let mut said = None;
        loop {
            match update::look_for_release(
                &home,
                XSI_VERSION,
                chrono::Utc::now(),
                plan2code_app_lib::versions::check_new_release,
            ) {
                Ok(found) => {
                    said = None;
                    if found != last {
                        last = found;
                        let _ = app.emit(commands::CHANGED, ());
                        if let Some(scheduler) = &scheduler {
                            scheduler.poke();
                        }
                    }
                }
                // Said once, not every hour while the network is away.
                Err(why) if said.as_ref() != Some(&why) => {
                    log::line(&format!("XSI: {why}"));
                    said = Some(why);
                }
                Err(_) => {}
            }
            std::thread::sleep(RELEASE_LOOK);
        }
    });
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let hidden = args.iter().any(|arg| arg == HIDDEN);
    // Before the scrub below, which takes PLAN2CODE_XSI_HOME away too: the
    // installer's tests name a throwaway home with it. This starts no agent.
    if args.iter().any(|arg| arg == REMOVE_COPIES) {
        std::process::exit(remove_copies());
    }
    // Nothing of the session XSI was started from reaches the agents it starts.
    agent_runner::scrub_inherited_env();
    if let Some(code) = command_line(&args) {
        std::process::exit(code);
    }

    tauri::Builder::default()
        // First, so a second copy ends before anything else starts in it.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_window(app);
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![HIDDEN]),
        ))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(commands::handler())
        .setup(move |app| {
            app.manage(Presence::default());
            let mut scheduler = None;
            let mut door = None;
            if let Some(open) = open_door() {
                match scheduler_for(&open) {
                    Ok(started) => {
                        // The installer asks what is going and quits XSI.
                        quitting::answer_door(app.handle(), &started);
                        if let Some(differ) = started.versions_differ() {
                            log::line(&format!("XSI: {}", differ.line()));
                        }
                        scheduler = Some(Arc::clone(&started));
                        let watch = watch_runs(app.handle().clone(), started.shared.home.clone());
                        std::thread::spawn(move || started.run(watch));
                    }
                    Err(why) => log::line(&format!("XSI: the scheduler did not start: {why}")),
                }
                door = Some(Arc::clone(&open.door));
                app.manage(open);
            }
            match door::xsi_home() {
                Some(home) => {
                    after_update(app, &home);
                    watch_releases(app.handle().clone(), home.clone(), scheduler.clone());
                    let swept = home.clone();
                    std::thread::spawn(move || {
                        for line in plan2code_xsi_lib::try_copy::sweep(&swept) {
                            log::line(&format!("XSI: {line}"));
                        }
                    });
                    app.manage(commands::Window {
                        home,
                        door,
                        scheduler,
                        suggesting: Default::default(),
                        trying: Default::default(),
                    });
                }
                None => log::line("XSI: its folder is not known, so the window can do nothing."),
            }
            let tray = add_tray(app);
            if let Err(error) = &tray {
                log::line(&format!("XSI: no tray icon: {error}"));
            }
            // With no icon there is no other way to reach a hidden window.
            if !hidden || tray.is_err() {
                show_window(app.handle());
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // Looking at the window, or leaving it, counts as being there.
            if let tauri::WindowEvent::Focused(_) = event {
                if let Some(presence) = window.app_handle().try_state::<Presence>() {
                    presence.seen();
                }
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if lifecycle::answer(Ask::CloseWindow) == Answer::HideWindow {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("XSI could not start")
        .run(|app, event| match event {
            tauri::RunEvent::ExitRequested { code, api, .. } => {
                if lifecycle::answer(Ask::Exit { code }) == Answer::StayRunning {
                    api.prevent_exit();
                }
            }
            tauri::RunEvent::Exit => {
                if let Some(file) = app
                    .try_state::<OpenDoor>()
                    .and_then(|open| open.file.clone())
                {
                    door::remove_door_file(&file);
                }
            }
            // macOS starts no second copy of a running app: it asks this one.
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => show_window(app),
            _ => {
                let _ = app;
            }
        });
}
