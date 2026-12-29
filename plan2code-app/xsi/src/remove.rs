//! Taking XSI off a computer (Phase 14): every project's copy goes, together
//! with git's record of it, its unfinished work saved first under
//! `refs/xsi/`. Branches always stay. The installer runs this through
//! `plan2code-xsi --remove-copies`, so git work stays in one place.

use std::path::Path;

use crate::project_copy::{holds_files, remove_copy_saving_as, CopyOf};
use crate::rebuild::runs_folder;
use crate::settings::{app_file, load_app, load_projects, ProjectSettings};
use crate::store::check_not_lost;
use crate::try_copy;

/// Remove every project's copy, one line per project and action through
/// `say`. True when every copy went; a project folder that is gone is
/// skipped with a line, and counts as nothing left undone unless its copy
/// still holds files.
pub fn remove_copies(home: &Path, mut say: impl FnMut(&str)) -> bool {
    let app = match load_app(home) {
        Ok(app) => app,
        Err(why) => {
            say(&format!("XSI's settings could not be read: {why}"));
            return false;
        }
    };
    if let Err(lost) = check_not_lost(&app_file(home)) {
        say(&format!("XSI's settings could not be read: {lost}"));
        return false;
    }
    let (projects, broken) = load_projects(home);
    let mut all_went = true;
    for problem in broken {
        say(&format!(
            "A project's settings could not be read: {problem}"
        ));
        all_went = false;
    }
    // A copy no project owns (its settings were deleted by hand) would go
    // unsaved with XSI's data. Folders with a dot are XSI's own passing ones.
    if all_went {
        for entry in std::fs::read_dir(home.join("copies"))
            .into_iter()
            .flatten()
            .flatten()
        {
            let name = entry.file_name().to_string_lossy().into_owned();
            let owned = projects
                .iter()
                .any(|(n, p)| CopyOf::new(home, &app, n, p).path() == entry.path());
            if owned
                || name.starts_with('.')
                || !entry.path().is_dir()
                || !holds_files(&entry.path())
            {
                continue;
            }
            say(&format!(
                "{} belongs to no project XSI knows and still holds files. Move out what you want to keep, delete that folder, then try again.",
                entry.path().display()
            ));
            all_went = false;
        }
    }
    if projects.is_empty() {
        say("XSI has no projects, so there is no copy to remove.");
    }
    let label = format!("remove-{}", chrono::Local::now().format("%Y%m%d-%H%M%S"));
    for (name, project) in &projects {
        let copy = CopyOf::new(home, &app, name, project);
        if !project.folder.is_dir() && holds_files(&copy.path()) {
            say(&format!(
                "{name}: its folder {} is gone, so the unfinished work in its copy cannot be saved. Bring the folder back (is its drive plugged in?) and try again, or delete {} yourself.",
                project.folder.display(),
                copy.path().display()
            ));
            all_went = false;
            continue;
        }
        if !project.folder.is_dir() {
            say(&format!(
                "{name}: skipped, its folder {} is gone.",
                project.folder.display()
            ));
            continue;
        }
        // Its try copies first: worktrees of the same repository.
        if !remove_try_copies(home, name, project, &mut say) {
            all_went = false;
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

/// Remove every try copy of the project, a line each. True when all went.
fn remove_try_copies(
    home: &Path,
    name: &str,
    project: &ProjectSettings,
    say: &mut impl FnMut(&str),
) -> bool {
    let mut all_went = true;
    let runs = std::fs::read_dir(runs_folder(home, name));
    for entry in runs.into_iter().flatten().flatten() {
        let Ok(run) = entry.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        if !try_copy::try_file(home, name, run).exists() {
            continue;
        }
        match try_copy::remove(home, name, project, run) {
            Ok(None) => say(&format!("{name}: removed the try copy of run {run}.")),
            Ok(Some(record)) => {
                say(&format!(
                    "{name}: {}",
                    try_copy::cannot_remove_words(run, &record)
                ));
                all_went = false;
            }
            Err(why) => {
                say(&format!("{name}: {why}"));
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
