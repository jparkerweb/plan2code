// Hide the extra console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::PathBuf;
use std::sync::Arc;

use plan2code_app_lib::log;
use plan2code_xsi_lib::agent_runner;
use plan2code_xsi_lib::door::{self, Door};
use plan2code_xsi_lib::guard::{self, CheckJobs};
use plan2code_xsi_lib::lifecycle::{self, Answer, Ask};
use plan2code_xsi_lib::run::answers::{self, Desk};
use plan2code_xsi_lib::scheduler::{self, RealAgents, RunTiming, Scheduler, Shared};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager};

const MAIN_WINDOW: &str = "main";
/// Start with the window hidden: the start-at-sign-in entry passes it.
const HIDDEN: &str = "--hidden";
/// Add a project from a `project.json` and end: `--add-project <file>`.
const ADD_PROJECT: &str = "--add-project";
/// Take one run of a project with no window and end: `--run <project>`.
const RUN_ONE: &str = "--run";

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

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open XSI", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;

    let mut tray = TrayIconBuilder::with_id("xsi")
        .tooltip("XSI")
        .menu(&menu)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show_window(app),
            "quit" if lifecycle::answer(Ask::Quit) == Answer::Exit => app.exit(0),
            _ => {}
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
    Ok(Scheduler::new(Shared {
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
    }))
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

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let hidden = args.iter().any(|arg| arg == HIDDEN);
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
        .setup(move |app| {
            if let Some(open) = open_door() {
                match scheduler_for(&open) {
                    Ok(scheduler) => {
                        std::thread::spawn(move || scheduler.run(|_| false));
                    }
                    Err(why) => log::line(&format!("XSI: the scheduler did not start: {why}")),
                }
                app.manage(open);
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
