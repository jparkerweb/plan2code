// Hide the extra console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::PathBuf;
use std::sync::Arc;

use plan2code_app_lib::log;
use plan2code_xsi_lib::agent_runner;
use plan2code_xsi_lib::door::{self, Door};
use plan2code_xsi_lib::lifecycle::{self, Answer, Ask};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager};

const MAIN_WINDOW: &str = "main";
/// Start with the window hidden: the start-at-sign-in entry passes it.
const HIDDEN: &str = "--hidden";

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
    _door: Arc<Door>,
    file: Option<PathBuf>,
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
    Some(OpenDoor { _door: door, file })
}

fn main() {
    let hidden = std::env::args().any(|arg| arg == HIDDEN);
    // Nothing of the session XSI was started from reaches the agents it starts.
    agent_runner::scrub_inherited_env();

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
