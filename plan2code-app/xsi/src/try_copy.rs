//! The throwaway copy of a waiting run that the person tries before judging
//! it: a detached git worktree at the run's `stack.head` under
//! `<copies>/.try/<project>-run-<n>`, with the private files copied in and the
//! project's setup command run. Its record is the run's `try.json`. It is
//! made on Try it, removed when the run is judged or on Remove copy, and
//! leftovers are cleared on start. Never a branch, never XSI's lasting copy,
//! and nothing done in it is read back.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::checks::{copy_private_files, remove_worktree};
use crate::git;
use crate::rebuild::{commits_gone, load_runs, run_file, runs_folder, Place, RunFile};
use crate::run::run_dir;
use crate::settings::{load_app, load_projects, ProjectSettings};
use crate::store::{read_json, write_json, Stored};

/// Where a try copy stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TryState {
    SettingUp,
    Ready,
    SetupFailed,
    /// Its folder could not be removed (a file is held open): try again.
    CannotRemove,
}

/// `runs/<n>/try.json`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TryRecord {
    pub path: PathBuf,
    pub head: String,
    pub state: TryState,
    pub setup_command: String,
    /// The waiting runs below this one that the copy holds too.
    pub includes: Vec<u32>,
    pub started: DateTime<Utc>,
}

impl Stored for TryRecord {
    const SCHEMA: u32 = 1;
}

/// `<copies>/.try/<project>-run-<n>`: a dot folder, so it never counts as a
/// working copy.
pub fn try_folder(copies: &Path, project: &str, run: u32) -> PathBuf {
    copies.join(".try").join(format!("{project}-run-{run}"))
}

pub fn try_file(home: &Path, project: &str, run: u32) -> PathBuf {
    run_dir(home, project, run).join("try.json")
}

pub fn load(home: &Path, project: &str, run: u32) -> Result<Option<TryRecord>, String> {
    read_json(&try_file(home, project, run)).map_err(|e| e.to_string())
}

pub fn save(home: &Path, project: &str, run: u32, record: &TryRecord) -> Result<(), String> {
    write_json(&try_file(home, project, run), record).map_err(|e| e.to_string())
}

pub fn forget(home: &Path, project: &str, run: u32) -> Result<(), String> {
    match std::fs::remove_file(try_file(home, project, run)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(format!(
            "The record of run {run}'s copy could not be deleted: {e}"
        )),
        _ => Ok(()),
    }
}

/// On the stack and not approved: waiting to be judged.
pub fn waits(run: &RunFile) -> bool {
    run.stack.place == Place::OnStack && !run.stack.approved
}

/// The waiting runs below `number` on the stack, lowest first: what a copy of
/// it holds too.
pub fn waiting_below(runs: &BTreeMap<u32, RunFile>, number: u32) -> Vec<u32> {
    let Some(run) = runs.get(&number).filter(|r| waits(r)) else {
        return Vec::new();
    };
    let mut below: Vec<(u64, u32)> = runs
        .iter()
        .filter(|(n, r)| **n != number && waits(r) && r.stack.order < run.stack.order)
        .map(|(n, r)| (r.stack.order, *n))
        .collect();
    below.sort_unstable();
    below.into_iter().map(|(_, n)| n).collect()
}

/// What the person is told of a run that does not wait.
pub fn not_waiting_words(run: u32) -> String {
    format!("Run {run} is not waiting to be judged, so there is nothing to try.")
}

/// The run, when it waits to be judged; else the plain words why not.
pub fn waiting_run(home: &Path, project: &str, run: u32) -> Result<RunFile, String> {
    load_runs(home, project)?
        .remove(&run)
        .filter(waits)
        .ok_or_else(|| not_waiting_words(run))
}

/// Make the copy of `run` at its head, with the private files in, and record
/// it as setting up. The setup command is the caller's.
pub fn make(
    home: &Path,
    project_name: &str,
    project: &ProjectSettings,
    run: u32,
) -> Result<TryRecord, String> {
    let runs = load_runs(home, project_name)?;
    let file = runs
        .get(&run)
        .filter(|r| waits(r))
        .ok_or_else(|| not_waiting_words(run))?;
    if file.stack.head.is_empty() || commits_gone(&project.folder, &file.stack)? {
        return Err(crate::views::commits_gone_words(true));
    }
    let copies = load_app(home)
        .map_err(|e| e.to_string())?
        .copies_folder(home);
    let path = try_folder(&copies, project_name, run);
    remove_worktree(&project.folder, &path);
    if path.exists() {
        return Err(format!(
            "{} is still there and could not be removed. Close what uses it, then try again.",
            path.display()
        ));
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("{} could not be made: {e}", parent.display()))?;
    }
    git::fill(
        &project.folder,
        &[
            "worktree".as_ref(),
            "add".as_ref(),
            "--detach".as_ref(),
            "--force".as_ref(),
            path.as_os_str(),
            file.stack.head.as_ref(),
        ],
    )
    .map_err(|e| format!("The copy of run {run} could not be made: {e}"))?;
    copy_private_files(&project.folder, &path, &project.private_files);
    let record = TryRecord {
        path,
        head: file.stack.head.clone(),
        state: TryState::SettingUp,
        setup_command: project.setup_command.trim().to_string(),
        includes: waiting_below(&runs, run),
        started: Utc::now(),
    };
    save(home, project_name, run, &record)?;
    Ok(record)
}

/// Remove the copy of `run` and its record. `Ok(None)` when it is gone; the
/// record, now `cannotRemove`, when its folder is still there.
pub fn remove(
    home: &Path,
    project_name: &str,
    project: &ProjectSettings,
    run: u32,
) -> Result<Option<TryRecord>, String> {
    let Some(mut record) = load(home, project_name, run)? else {
        return Ok(None);
    };
    // Only the folder XSI names for this run, whatever the record says.
    let copies = load_app(home)
        .map_err(|e| e.to_string())?
        .copies_folder(home);
    let path = try_folder(&copies, project_name, run);
    remove_worktree(&project.folder, &path);
    if path.exists() {
        record.state = TryState::CannotRemove;
        save(home, project_name, run, &record)?;
        return Ok(Some(record));
    }
    forget(home, project_name, run)?;
    Ok(None)
}

/// Words for a copy that could not be removed.
pub fn cannot_remove_words(run: u32, record: &TryRecord) -> String {
    format!(
        "The copy of run {run} at {} could not be removed: something still uses a file in it. Close it, then press Remove copy.",
        record.path.display()
    )
}

/// On start: clear copies whose run no longer waits, mark one caught mid-setup
/// as failed, and remove folders under `.try/` that a known project's copy
/// left without a record. One line per thing done.
pub fn sweep(home: &Path) -> Vec<String> {
    let mut lines = Vec::new();
    let Ok(app) = load_app(home) else {
        return lines;
    };
    let copies = app.copies_folder(home);
    let projects = load_projects(home).0;
    for (name, project) in &projects {
        if !project.folder.is_dir() {
            continue;
        }
        // Run folder by run folder: one damaged run.json must not hide the rest.
        let folders = std::fs::read_dir(runs_folder(home, name));
        for entry in folders.into_iter().flatten().flatten() {
            let Ok(number) = entry.file_name().to_string_lossy().parse::<u32>() else {
                continue;
            };
            if !try_file(home, name, number).exists() {
                continue;
            }
            let run = read_json::<RunFile>(&run_file(home, name, number))
                .ok()
                .flatten();
            if !run.as_ref().is_some_and(waits) {
                match remove(home, name, project, number) {
                    Ok(None) => lines.push(format!(
                        "Removed the copy of {name}'s run {number}: it no longer waits."
                    )),
                    Ok(Some(left)) => lines.push(cannot_remove_words(number, &left)),
                    Err(why) => lines.push(why),
                }
                continue;
            }
            let Ok(Some(mut record)) = load(home, name, number) else {
                continue;
            };
            if record.state == TryState::SettingUp {
                record.state = TryState::SetupFailed;
                if let Err(why) = save(home, name, number, &record) {
                    lines.push(why);
                } else {
                    lines.push(format!(
                        "The copy of {name}'s run {number} was setting up when XSI ended: marked as a failed setup."
                    ));
                }
            }
        }
    }
    for entry in std::fs::read_dir(copies.join(".try"))
        .into_iter()
        .flatten()
        .flatten()
    {
        let folder = entry.file_name().to_string_lossy().into_owned();
        let Some((name, number)) = folder
            .rsplit_once("-run-")
            .and_then(|(name, n)| Some((name, n.parse::<u32>().ok()?)))
        else {
            continue;
        };
        let Some(project) = projects.get(name).filter(|p| p.folder.is_dir()) else {
            continue;
        };
        if entry.path() != try_folder(&copies, name, number)
            || try_file(home, name, number).exists()
        {
            continue;
        }
        remove_worktree(&project.folder, &entry.path());
        lines.push(if entry.path().exists() {
            format!(
                "{} has no record and could not be removed.",
                entry.path().display()
            )
        } else {
            format!("Removed {}: it had no record.", entry.path().display())
        });
    }
    lines
}
