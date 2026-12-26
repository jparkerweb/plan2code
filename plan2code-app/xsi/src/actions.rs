//! What the person presses outside setup: Run now and pause, Stop, Approve and
//! Reject, the kept runs, the log and the settings, and removing a project.
//! Each is a thin wrapper over the library that answers with data or one plain
//! sentence.

use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use chrono::{Local, Utc};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::approve::{self, Approver, Release};
use crate::checks::checks_on_main;
use crate::commands::{Entry, Window};
use crate::line::{PauseLength, Pressed};
use crate::main_branch::newest_main;
use crate::project_copy::{self, CopyOf};
use crate::rebuild::{self, Builder};
use crate::reject::{self, RejectReason};
use crate::repair::{RunnerAgent, StopsAtLimit, REPAIR_LIMIT};
use crate::run::ending::{self, StopAnswer};
use crate::run::idea;
use crate::run::steps::copy_to_my_project;
use crate::scheduler::{Scheduler, Working};
use crate::settings::{self, load_app, AppSettings, ProjectSettings};
use crate::views::{project_of, record_of, sending};
use crate::{agent_entry, git, run_log, send, try_copy};

fn scheduler(window: &Window) -> Result<&Arc<Scheduler>, String> {
    window
        .scheduler
        .as_ref()
        .ok_or_else(|| "XSI's run part did not start. Quit XSI and open it again.".to_string())
}

/// Keeps Quit and an update waiting while the window works on a project.
fn working(window: &Window, name: &str) -> Option<Working> {
    window.scheduler.as_ref().map(|s| s.working(name))
}

fn copy_of(window: &Window, name: &str, project: &ProjectSettings) -> Result<CopyOf, String> {
    let app = load_app(&window.home).map_err(|e| e.to_string())?;
    Ok(CopyOf::new(&window.home, &app, name, project))
}

fn project_copy_of(window: &Window, name: &str) -> Result<(ProjectSettings, CopyOf), String> {
    let project = project_of(&window.home, name)?;
    let copy = copy_of(window, name, &project)?;
    Ok((project, copy))
}

/* --------------------------------------------------------------- line */

pub fn run_now(window: &Window, name: &str, yes: bool) -> Result<Value, String> {
    Ok(match scheduler(window)?.run_now(name, yes)? {
        Pressed::InLine => json!({ "result": "inLine", "words": "In line." }),
        Pressed::Ask(words) => json!({ "result": "ask", "words": words }),
        Pressed::Refused(words) => json!({ "result": "refused", "words": words }),
    })
}

pub fn take_back(window: &Window, name: &str) -> Result<bool, String> {
    scheduler(window)?
        .shared
        .line
        .take_back(name)
        .map_err(|e| e.to_string())
}

/// The pause lengths as the window and the icon's menu name them.
pub fn pause_length(word: &str, hours: Option<u32>) -> Result<PauseLength, String> {
    Ok(match word {
        "hours" => PauseLength::Hours(hours.unwrap_or(3).max(1)),
        "day" => PauseLength::Day,
        "week" => PauseLength::Week,
        "untilResumed" => PauseLength::UntilResumed,
        _ => return Err("There is no such pause.".into()),
    })
}

pub fn pause(window: &Window, length: PauseLength) -> Result<(), String> {
    let scheduler = scheduler(window)?;
    scheduler
        .shared
        .line
        .pause(length)
        .map_err(|e| e.to_string())?;
    scheduler.poke();
    Ok(())
}

pub fn resume(window: &Window) -> Result<(), String> {
    let scheduler = scheduler(window)?;
    scheduler.shared.line.resume().map_err(|e| e.to_string())?;
    scheduler.poke();
    Ok(())
}

/* --------------------------------------------------------------- stop */

pub fn stop(window: &Window, name: &str) -> Result<bool, String> {
    scheduler(window)?.stop(name)
}

pub fn answer_stop(window: &Window, name: &str, answer: &str) -> Result<(), String> {
    let answer = match answer {
        "carry-on-later" => StopAnswer::CarryOnLater,
        "wrong-idea" => StopAnswer::WrongIdea,
        "not-now" => StopAnswer::NotNow,
        _ => return Err("There is no such answer.".into()),
    };
    scheduler(window)?.answer_stop(name, Some(answer))
}

pub fn carry_on(window: &Window, name: &str) -> Result<(), String> {
    scheduler(window)?.carry_on_now(name)
}

/* ------------------------------------------------------------ approve */

/// The agent XSI asks, for one approval or repair of `project`, with its
/// entry at the door, closed when dropped.
fn helper(window: &Window, project: &ProjectSettings) -> Result<(Entry, RunnerAgent), String> {
    let agent =
        plan2code_app_lib::agents::find_agent(&project.agent).ok_or("Pick an agent first.")?;
    agent_entry::can_use(&agent)?;
    let entry = Entry::open(window, "approve")?;
    let runner = RunnerAgent {
        agent,
        strength: project.strengths.repair.word().to_string(),
        ctx: entry.ctx.clone(),
        run_dir: entry.dir.clone(),
        halt: Default::default(),
    };
    Ok((entry, runner))
}

pub fn approval_plan(window: &Window, name: &str, runs: &[u32]) -> Result<Value, String> {
    let (project, copy) = project_copy_of(window, name)?;
    let plan = approve::plan_approval(&window.home, &copy, &project, runs)?;
    serde_json::to_value(plan).map_err(|e| e.to_string())
}

pub fn suggest_release(window: &Window, name: &str, runs: &[u32]) -> Result<Value, String> {
    let _working = working(window, name);
    let (project, copy) = project_copy_of(window, name)?;
    let plan = approve::plan_approval(&window.home, &copy, &project, runs)?;
    let (_entry, agent) = helper(window, &project)?;
    let found = approve::suggest_version(
        &window.home,
        &copy,
        &project,
        &plan,
        &agent,
        Local::now().date_naive(),
    )?;
    Ok(json!({
        "plan": plan,
        "version": found.release.version,
        "change": found.change,
        "breaks": found.breaks,
        "why": found.why,
        "release": found.release,
    }))
}

/// The release of an approval with no suggestion: the runs' own drafted
/// bullets under a plain heading.
fn drafted_release(window: &Window, name: &str, runs: &[u32]) -> Result<Release, String> {
    let mut release = Release {
        heading: "## [{version}]".into(),
        ..Release::default()
    };
    for &run in runs {
        let summary = record_of(&window.home, name, run)?
            .summary
            .unwrap_or_default();
        for text in summary.changelog.iter().take(approve::BULLETS_PER_RUN) {
            let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
            if !text.is_empty() {
                release.bullets.push(approve::Bullet {
                    run,
                    section: String::new(),
                    text,
                });
            }
        }
    }
    Ok(release)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApproveAsk {
    pub runs: Vec<u32>,
    pub branch: String,
    pub version: Option<String>,
    pub release: Option<Release>,
}

/// The branch the person typed, or the suggested one. It must start like every
/// branch of Approve, or Push would refuse it later.
fn branch_wanted(folder: &Path, typed: &str, suggested: &str) -> Result<String, String> {
    let typed = typed.trim();
    if typed.is_empty() || typed == suggested {
        return Ok(suggested.to_string());
    }
    if !typed.starts_with(approve::BRANCH_PREFIX) {
        return Err(format!(
            "The branch name starts with \"{}\".",
            approve::BRANCH_PREFIX
        ));
    }
    if !git::yes(folder, &["check-ref-format", "--branch", typed]).unwrap_or(false) {
        return Err(format!("\"{typed}\" cannot be a branch name."));
    }
    Ok(typed.to_string())
}

pub fn approve_runs(window: &Window, name: &str, ask: ApproveAsk) -> Result<Value, String> {
    let _working = working(window, name);
    let (project, copy) = project_copy_of(window, name)?;
    let mut plan = approve::plan_approval(&window.home, &copy, &project, &ask.runs)?;
    plan.branch = branch_wanted(&project.folder, &ask.branch, &plan.branch)?;
    let mut release = match ask.release {
        Some(release) => release,
        None => drafted_release(window, name, &plan.runs)?,
    };
    release.version = ask.version.filter(|v| !v.trim().is_empty());
    let (_entry, agent) = helper(window, &project)?;
    let run_going = window
        .scheduler
        .as_ref()
        .is_some_and(|s| !s.shared.line.state().running.is_empty());
    let approver = Approver {
        home: &window.home,
        copy: &copy,
        project: &project,
        agent: Some(&agent),
        repair_limit: REPAIR_LIMIT,
        run_going,
        today: Local::now().date_naive(),
    };
    Ok(match approve::approve(&approver, &plan, &release) {
        Ok(done) => {
            let (can_push, can_pull_request) = sending(&project);
            let left = remove_tries(window, name, &project, &plan.runs);
            json!({
                "ok": true,
                "branch": done.branch,
                "version": done.version,
                "places": done.places,
                "unfilled": done.unfilled,
                "canPush": can_push,
                "canPullRequest": can_pull_request,
                "tryCopiesLeft": left,
            })
        }
        Err(not) => json!({ "ok": false, "why": not.why, "offerAfterRun": not.offer_after_run }),
    })
}

pub fn push_branch(window: &Window, name: &str, branch: &str) -> Result<String, String> {
    let _working = working(window, name);
    let project = project_of(&window.home, name)?;
    send::push(&project.folder, &project.main_branch, branch)
}

pub fn open_pull_request(window: &Window, name: &str, branch: &str) -> Result<String, String> {
    let _working = working(window, name);
    let (_, copy) = project_copy_of(window, name)?;
    send::open_pull_request(&window.home, &copy, branch, &send::Tools::default())
}

/* ------------------------------------------------------------- reject */

pub fn newer_runs(window: &Window, name: &str, run: u32) -> Result<Vec<u32>, String> {
    let (_, copy) = project_copy_of(window, name)?;
    reject::newer_runs_touching(&window.home, &copy, run)
}

pub fn reject_run(window: &Window, name: &str, run: u32, reason: &str) -> Result<(), String> {
    let reason = match reason {
        "wrong-idea" => RejectReason::WrongIdea,
        "badly-built" => RejectReason::BadlyBuilt,
        "not-now" => RejectReason::NotNow,
        "skipped" => RejectReason::Skipped,
        _ => return Err("There is no such reason.".into()),
    };
    let _working = working(window, name);
    let (project, copy) = project_copy_of(window, name)?;
    reject::reject(&window.home, &copy, run, reason, Utc::now())?;
    remove_tries(window, name, &project, &[run]);
    Ok(())
}

/// Remove the try copies of judged runs. Never fatal: the judgment stands, a
/// copy that cannot go keeps its record as `cannotRemove`, and the words for
/// it are logged and handed back.
fn remove_tries(
    window: &Window,
    name: &str,
    project: &ProjectSettings,
    runs: &[u32],
) -> Vec<String> {
    let mut left = Vec::new();
    for &run in runs {
        let words = match try_copy::remove(&window.home, name, project, run) {
            Ok(None) => continue,
            Ok(Some(record)) => try_copy::cannot_remove_words(run, &record),
            Err(why) => why,
        };
        plan2code_app_lib::log::line(&format!("XSI: {words}"));
        left.push(words);
    }
    left
}

pub fn answer_in_main(window: &Window, name: &str, run: u32, in_main: bool) -> Result<(), String> {
    let (_, copy) = project_copy_of(window, name)?;
    rebuild::answer_in_main(&window.home, &copy, run, in_main)
}

/* --------------------------------------------------------------- kept */

/// Put a set-aside run back on top of the branch now, repaired where it
/// clashes. Refused while a run of the project is not over.
pub fn try_again(window: &Window, name: &str, run: u32) -> Result<(), String> {
    let _hold = scheduler(window)?.hold(name)?;
    let (project, copy) = project_copy_of(window, name)?;
    let main = newest_main(&project, name)?;
    project_copy::make_copy(&copy)?;
    ending::take_left_work_off(&window.home, &copy, &[])?;
    let on_main = checks_on_main(&window.home, &copy, &project, &main.commit)?;
    let (_entry, agent) = helper(window, &project)?;
    let agent = StopsAtLimit::new(&agent);
    let builder = Builder {
        home: &window.home,
        copy: &copy,
        project: &project,
        main: main.commit,
        on_main: Some(on_main),
        agent: Some(&agent),
        repair_limit: REPAIR_LIMIT,
    };
    match (rebuild::try_again(&builder, run), agent.limit()) {
        (Ok(_), _) => Ok(()),
        (Err(_), Some((said, _))) => Err(format!(
            "The agent is at its usage limit, so nothing was changed. Try again when it is back: {said}"
        )),
        (Err(why), None) => Err(why),
    }
}

pub fn put_back(window: &Window, name: &str, run: u32) -> Result<(), String> {
    let (project, copy) = project_copy_of(window, name)?;
    reject::put_back(&window.home, &copy, run, Utc::now())?;
    // The next Try it makes a fresh copy at the run's new head.
    if !remove_tries(window, name, &project, &[run]).is_empty() {
        if let Err(why) = try_copy::forget(&window.home, name, run) {
            plan2code_app_lib::log::line(&format!("XSI: {why}"));
        }
    }
    Ok(())
}

/// Delete the files of kept runs. Their log entries stay. A run that waits for
/// the person, or is not over, is never deleted.
pub fn delete_kept(window: &Window, name: &str, runs: &[u32]) -> Result<(), String> {
    let allowed: Vec<u64> = crate::views::kept(window, name)?
        .iter()
        .filter_map(|r| r["run"].as_u64())
        .collect();
    if let Some(run) = runs.iter().find(|n| !allowed.contains(&u64::from(**n))) {
        return Err(format!("Run {run} is not one of the kept runs."));
    }
    // Its folder holds the only note that its commits must still be put aside.
    for &run in runs {
        if record_of(&window.home, name, run)?.work_left.is_some() {
            return Err(format!(
                "Run {run}'s commits are not put aside yet. XSI does that before the next run; delete it after that."
            ));
        }
    }
    for &run in runs {
        let folder = crate::run::run_dir(&window.home, name, run);
        std::fs::remove_dir_all(&folder)
            .map_err(|e| format!("{} could not be deleted: {e}", folder.display()))?;
    }
    Ok(())
}

pub fn copy_spec(window: &Window, name: &str, run: u32) -> Result<String, String> {
    let project = project_of(&window.home, name)?;
    let record = record_of(&window.home, name, run)?;
    copy_to_my_project(&record.dir(&window.home), &record, &project.folder)
        .map(|to| to.display().to_string())
}

/* ---------------------------------------------------------------- log */

pub fn delete_entry(window: &Window, name: &str, run: u32) -> Result<(), String> {
    run_log::delete_entry(&window.home, name, run, true).map(|_| ())
}

pub fn save_log(window: &Window, name: &str, folder: &Path) -> Result<String, String> {
    run_log::save_as_file(&window.home, name, folder).map(|file| file.display().to_string())
}

pub fn delete_leftover(window: &Window, name: &str, text: &str) -> Result<(), String> {
    idea::delete(&window.home, name, text).map(|_| ())
}

pub fn move_leftover(window: &Window, name: &str, text: &str) -> Result<(), String> {
    idea::move_to_my_ideas(&window.home, name, text).map(|_| ())
}

/* ----------------------------------------------------------- settings */

/// The fields of `app.json` the settings page changes.
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AppPatch {
    pub runs_at_once: Option<u8>,
    pub usage_rule: Option<bool>,
    pub usage_percent: Option<u8>,
}

pub fn patched(mut app: AppSettings, patch: &AppPatch) -> AppSettings {
    if let Some(n) = patch.runs_at_once {
        app.runs_at_once = n.clamp(1, settings::MOST_RUNS_AT_ONCE);
    }
    if let Some(on) = patch.usage_rule {
        app.usage_rule = on;
    }
    if let Some(percent) = patch.usage_percent {
        app.usage_percent = percent.clamp(1, 100);
    }
    app
}

pub fn save_app_settings(window: &Window, patch: &AppPatch) -> Result<(), String> {
    let app = load_app(&window.home).map_err(|e| e.to_string())?;
    settings::save_app(&window.home, &patched(app, patch)).map_err(|e| e.to_string())?;
    if let Some(s) = window.scheduler.as_ref() {
        s.poke();
    }
    Ok(())
}

/// Move every project's copy to `folder`, only while no run is going.
pub fn move_copies(window: &Window, folder: &Path) -> Result<Vec<String>, String> {
    if !folder.is_absolute() {
        return Err("Pick a folder by its full path.".into());
    }
    let scheduler = scheduler(window)?;
    let mut app = load_app(&window.home).map_err(|e| e.to_string())?;
    let (projects, _) = settings::load_projects(&window.home);
    // Held until the move is over, so no run starts in a copy on its way.
    let mut holds = Vec::new();
    for name in projects.keys() {
        holds.push(scheduler.hold(name)?);
    }
    let copies: Vec<CopyOf> = projects
        .iter()
        .map(|(name, project)| CopyOf::new(&window.home, &app, name, project))
        .collect();
    let run_going = !scheduler.shared.line.state().running.is_empty();
    project_copy::move_copies(&window.home, &mut app, &copies, folder, run_going)
}

pub fn rebuild_copy(window: &Window, name: &str) -> Result<String, String> {
    let _hold = scheduler(window)?.hold(name)?;
    let (_, copy) = project_copy_of(window, name)?;
    let rebuilt = project_copy::rebuild_copy(&copy)?;
    Ok(match rebuilt.saved {
        Some(saved) => {
            format!("The copy was made again. Its unfinished work is kept under {saved}.")
        }
        None => "The copy was made again.".into(),
    })
}

/* ------------------------------------------------------------- remove */

/// Forget a project: its unfinished work saved, its worktree and git's record
/// of it gone, never a branch. The saved specs and log stay until asked for.
pub fn remove_project(window: &Window, name: &str) -> Result<Value, String> {
    let scheduler = scheduler(window)?;
    let _hold = scheduler.hold(name)?;
    let (_, copy) = project_copy_of(window, name)?;
    // Added again, the project knows none of its runs: without a ref of their
    // own, the next rebuild would leave their commits to git's cleaning.
    let mut kept_runs = Vec::new();
    let mut lost_runs = Vec::new();
    if copy.folder.is_dir() {
        for (number, run) in rebuild::load_runs(&window.home, name)? {
            if run.stack.place != rebuild::Place::OnStack || run.stack.head.is_empty() {
                continue;
            }
            // Gone with a repository deleted and cloned again: there is nothing
            // left to keep, and the project must still be removable.
            if !rebuild::has_commit(&copy.folder, &run.stack.head) {
                lost_runs.push(number);
            } else {
                kept_runs.push(rebuild::keep_commits(
                    &copy.folder,
                    name,
                    number,
                    "removed",
                    &run.stack.head,
                )?);
            }
        }
    }
    let removed = project_copy::remove_copy(&copy)?;
    scheduler
        .shared
        .line
        .forget(name)
        .map_err(|e| e.to_string())?;
    let file = settings::project_file(&window.home, name);
    // A setting read just before and saved just after would bring it back.
    let _held = settings::saving();
    std::fs::remove_file(&file)
        .map_err(|e| format!("{} could not be deleted: {e}", file.display()))?;
    // An older damaged settings file would count as this project still lost.
    let folder = file.parent().unwrap_or(&window.home);
    for entry in std::fs::read_dir(folder).into_iter().flatten().flatten() {
        let old = entry.file_name().to_string_lossy().into_owned();
        if old.starts_with("project.json.broken-") {
            let _ = std::fs::rename(entry.path(), folder.join(format!("removed-{old}")));
        }
    }
    let data: PathBuf = window.home.join("projects").join(name);
    Ok(json!({
        "keptBytes": crate::views::folder_size(&data),
        "saved": removed.saved,
        "keptRuns": kept_runs,
        "lostRuns": lost_runs,
    }))
}

/// Delete what a removed project left: its log, leftovers and run files.
pub fn delete_project_data(window: &Window, name: &str) -> Result<(), String> {
    let projects = window.home.join("projects");
    let folder = projects.join(name);
    // One plain folder name and nothing else: `join` swaps the whole path for
    // a drive such as `C:`, and `..` climbs out. Windows drops trailing dots
    // and spaces, so `...` or `kiln ` would name another folder. What counts
    // as one plain name differs by system (`C:` is a drive only on Windows),
    // so the name must also hold only what `settings::project_name` writes.
    let plain = matches!(
        Path::new(name).components().collect::<Vec<_>>()[..],
        [Component::Normal(_)]
    ) && folder.parent() == Some(projects.as_path())
        && !name.ends_with(['.', ' '])
        && name
            .chars()
            .all(|c| matches!(c, 'a'..='z' | '0'..='9' | '-' | '_' | '.'));
    if !plain || settings::project_file(&window.home, name).exists() {
        return Err("Only a removed project's data can be deleted.".into());
    }
    // Only a folder listed under exactly this name goes: a listing never
    // yields another spelling of one, such as a stream name.
    let unread = |e: std::io::Error| format!("{} could not be read: {e}", projects.display());
    let mut listed = false;
    match std::fs::read_dir(&projects) {
        Ok(entries) => {
            for entry in entries {
                listed |= entry.map_err(unread)?.file_name().to_str() == Some(name);
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(unread(e)),
    }
    if !listed {
        return Ok(());
    }
    match std::fs::remove_dir_all(&folder) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("{} could not be deleted: {e}", folder.display())),
    }
}
