//! Taking XSI off a computer (Phase 14): every project's copy goes, together
//! with git's record of it, its unfinished work saved first under
//! `refs/xsi/`. Branches always stay. The installer runs this through
//! `plan2code-xsi --remove-copies`, so git work stays in one place.

use std::path::Path;

use crate::project_copy::{remove_copy_saving_as, CopyOf};
use crate::settings::{load_app, load_projects};

/// Remove every project's copy, one line per project and action through
/// `say`. True when every copy went; a project folder that is gone is
/// skipped with a line, and counts as nothing left undone.
pub fn remove_copies(home: &Path, mut say: impl FnMut(&str)) -> bool {
    let app = match load_app(home) {
        Ok(app) => app,
        Err(why) => {
            say(&format!("XSI's settings could not be read: {why}"));
            return false;
        }
    };
    let (projects, broken) = load_projects(home);
    let mut all_went = true;
    for problem in broken {
        say(&format!(
            "A project's settings could not be read: {problem}"
        ));
        all_went = false;
    }
    if projects.is_empty() {
        say("XSI has no projects, so there is no copy to remove.");
    }
    let label = format!("remove-{}", chrono::Local::now().format("%Y%m%d-%H%M%S"));
    for (name, project) in &projects {
        let copy = CopyOf::new(home, &app, name, project);
        if !project.folder.is_dir() {
            say(&format!(
                "{name}: skipped, its folder {} is gone.",
                project.folder.display()
            ));
            continue;
        }
        let had_copy = copy.path().exists();
        match remove_copy_saving_as(&copy, &label) {
            Ok(removed) => {
                if let Some(saved) = removed.saved {
                    say(&format!("{name}: unfinished work saved under {saved}."));
                }
                if had_copy {
                    say(&format!(
                        "{name}: removed the copy at {} and git's record of it.",
                        copy.path().display()
                    ));
                } else {
                    say(&format!("{name}: no copy to remove."));
                }
            }
            Err(why) => {
                say(&format!("{name}: the copy was not removed: {why}"));
                all_went = false;
            }
        }
    }
    all_went
}

/// Note in XSI's settings that it no longer starts at sign-in, once the
/// entry is gone. Nothing is written when there are no settings.
pub fn note_sign_in_off(home: &Path) -> Result<(), String> {
    if !crate::settings::app_file(home).exists() {
        return Ok(());
    }
    let mut app = load_app(home).map_err(|e| e.to_string())?;
    if !app.start_at_sign_in {
        return Ok(());
    }
    app.start_at_sign_in = false;
    crate::settings::save_app(home, &app).map_err(|e| e.to_string())
}

/// The name the start-at-sign-in entry goes by: the autostart plugin names
/// it after the app's product name in `tauri.conf.json`.
pub const SIGN_IN_NAME: &str = "XSI";
/// The arguments the entry passes, as `main.rs` gives the plugin.
pub const SIGN_IN_ARGS: &[&str] = &["--hidden"];

/// Remove XSI's start-at-sign-in entry with no window running, the way the
/// autostart plugin does it: the same name, program and arguments. An entry
/// that is not there is no error. Whether there was one.
pub fn remove_sign_in() -> Result<bool, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut builder = auto_launch::AutoLaunchBuilder::new();
    builder.set_app_name(SIGN_IN_NAME);
    builder.set_args(SIGN_IN_ARGS);
    #[cfg(target_os = "macos")]
    {
        builder.set_macos_launch_mode(auto_launch::MacOSLaunchMode::LaunchAgent);
        let exe = exe.canonicalize().unwrap_or(exe);
        builder.set_app_path(&exe.display().to_string());
    }
    #[cfg(not(target_os = "macos"))]
    builder.set_app_path(&exe.display().to_string());
    let entry = builder.build().map_err(|e| e.to_string())?;
    let was_on = entry.is_enabled().unwrap_or(true);
    match entry.disable() {
        Err(auto_launch::Error::Io(e)) if e.kind() == std::io::ErrorKind::NotFound => Ok(was_on),
        done => done.map(|()| was_on).map_err(|e| e.to_string()),
    }
}
