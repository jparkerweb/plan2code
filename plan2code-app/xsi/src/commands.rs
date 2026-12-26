//! What the window asks for. Each command is a thin wrapper over the library
//! that returns data or one plain error sentence. The pages keep no state of
//! their own besides what is being typed: every change is saved at once.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::{DateTime, Local, Utc};
use plan2code_app_lib::agents::{self, Agent};
use serde::Serialize;
use serde_json::{json, Map, Value};
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use crate::agent_entry::{can_use, unattended_for};
use crate::agent_runner::RunContext;
use crate::agent_test::{self, TestRecord};
use crate::checks::Scratch;
use crate::door::{self, Door};
use crate::project_copy::{self, CopyOf};
use crate::run::idea::{self, Suggest, Suggestion};
use crate::run::steps::RunnerSteps;
use crate::schedule::{due_turns, Schedule};
use crate::scheduler::{Hold, Scheduler};
use crate::settings::{
    self, can_turn_on, AgentFacts, AppSettings, Missing, ProjectSettings, Ticked,
};
use crate::{approve, git, project_check, run_log, update};

/// The event that tells the window something it shows has changed.
pub const CHANGED: &str = "xsi-changed";
/// The script that reads the picked theme through the installed console.
pub const THEME_SCRIPT: &str = include_str!("../scripts/theme.mjs");
const THEME_LIMIT: Duration = Duration::from_secs(15);

/// What the commands work with. The door and the scheduler are missing when
/// XSI could not open them: settings still save, and nothing starts an agent.
pub struct Window {
    pub home: PathBuf,
    pub door: Option<Arc<Door>>,
    pub scheduler: Option<Arc<Scheduler>>,
    /// The suggestion requests going, by project: set to cancel one.
    pub suggesting: Mutex<BTreeMap<String, Arc<AtomicBool>>>,
    /// The try copies setting up, by project and run: set to cancel one.
    pub trying: Mutex<BTreeMap<(String, u32), Arc<AtomicBool>>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MissingView {
    pub key: &'static str,
    /// The step where it is put right.
    pub step: u8,
    pub words: &'static str,
}

fn missing_view(missing: Missing) -> MissingView {
    let (key, step) = match missing {
        Missing::Goal => ("goal", 2),
        Missing::Warning => ("warning", 4),
        Missing::ServicesBox => ("services", 1),
        Missing::AgentTest => ("agentTest", 1),
        Missing::SetupCommand => ("setup", 1),
        Missing::Schedule => ("schedule", 4),
    };
    MissingView {
        key,
        step,
        words: missing.words(),
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectView {
    pub name: String,
    pub settings: ProjectSettings,
    pub missing: Vec<MissingView>,
    /// The picked agent's last short test.
    pub test: Option<TestRecord>,
    pub keeps_services: bool,
    pub running: bool,
    /// "Wednesday, December 16 at 2:00 AM".
    pub first_run: Option<String>,
    pub goals_hint: Option<&'static str>,
    /// The person's ideas the last run found to serve no goal.
    pub passed_over: Vec<String>,
    /// The runs that wait to be judged, named before the project is removed.
    pub waiting: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StateView {
    pub projects: Vec<ProjectView>,
    /// Files that did not read, and a door or scheduler that did not start.
    pub problems: Vec<String>,
    pub start_at_sign_in: bool,
    pub asked_about_sign_in: bool,
    /// The line on top of the window about versions: `kind` is `mismatch`
    /// (no run starts), `release` (a newer one is out) or null.
    pub update: Value,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentView {
    pub id: String,
    pub label: String,
    /// Why it cannot be picked.
    pub why_not: Option<String>,
    pub keeps_services: bool,
    pub tried: &'static str,
}

#[derive(Debug, Default, Serialize)]
pub struct Added {
    pub name: Option<String>,
    pub problems: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct Tried {
    pub ok: bool,
    pub words: String,
}

fn load_project(home: &Path, name: &str) -> Result<ProjectSettings, String> {
    settings::load_projects(home)
        .0
        .remove(name)
        .ok_or_else(|| "That project is not in XSI any more.".to_string())
}

fn save_project(home: &Path, name: &str, project: &ProjectSettings) -> Result<(), String> {
    settings::save_project(home, name, project).map_err(|e| e.to_string())
}

fn load_app(home: &Path) -> Result<AppSettings, String> {
    settings::load_app(home).map_err(|e| e.to_string())
}

/// The agent's facts for `can_turn_on`, from its kept test and its entry.
fn facts(home: &Path, project: &ProjectSettings) -> (AgentFacts, Option<TestRecord>) {
    let Some(agent) = agents::find_agent(&project.agent) else {
        return (AgentFacts::default(), None);
    };
    let test = agent_test::load_record(&agent_test::tests_file(home), agent.id());
    let facts = AgentFacts {
        test_passed: test.as_ref().is_some_and(|t| t.passed),
        keeps_services: unattended_for(&agent).no_services_args.is_none(),
    };
    (facts, test)
}

/// The first turn a schedule set now would take, in words.
pub fn first_run(schedule: &Schedule, now: DateTime<Local>) -> Option<String> {
    schedule.check().ok()?;
    let until = now + chrono::Duration::days(370);
    let first = due_turns(schedule, &now, &until).into_iter().next()?;
    Some(first.format("%A, %B %-d at %-I:%M %p").to_string())
}

fn view(window: &Window, name: &str, project: ProjectSettings) -> ProjectView {
    let (agent, test) = facts(&window.home, &project);
    let missing = can_turn_on(&project, agent)
        .err()
        .unwrap_or_default()
        .into_iter()
        .map(missing_view)
        .collect();
    let running = window.scheduler.as_ref().is_some_and(|s| {
        let line = s.shared.line.state();
        s.is_going(name)
            || line.running.iter().any(|r| r.project == name)
            || line.carrying.iter().any(|c| c.project == name)
    });
    let endings: Vec<_> = run_log::load(&window.home, name)
        .map(|log| log.entries.iter().map(|e| e.ending).collect())
        .unwrap_or_default();
    ProjectView {
        name: name.to_string(),
        missing,
        test,
        keeps_services: agent.keeps_services,
        running,
        first_run: project
            .schedule
            .as_ref()
            .and_then(|s| first_run(s, Local::now())),
        goals_hint: idea::refresh_goals_hint(&endings),
        passed_over: passed_over(&window.home, name, &project),
        waiting: crate::views::waiting_names(&window.home, name),
        settings: project,
    }
}

/// The listed ideas that serve no goal: all of them when there is no goal,
/// else those the last run that looked at them said so about.
fn passed_over(home: &Path, name: &str, project: &ProjectSettings) -> Vec<String> {
    if project.goals.is_empty() {
        return project.ideas.clone();
    }
    let notes = idea::load_leftovers(home, name)
        .map(|l| l.person)
        .unwrap_or_default();
    project
        .ideas
        .iter()
        .filter(|text| {
            notes.iter().any(|note| {
                idea::same_text(&note.idea, text) && note.reason.starts_with("serves no goal")
            })
        })
        .cloned()
        .collect()
}

pub fn project_view(window: &Window, name: &str) -> Result<ProjectView, String> {
    let project = load_project(&window.home, name)?;
    Ok(view(window, name, project))
}

pub fn state_view(window: &Window) -> StateView {
    let (projects, broken) = settings::load_projects(&window.home);
    let mut problems: Vec<String> = broken.iter().map(ToString::to_string).collect();
    if window.scheduler.is_none() {
        problems.push(
            "XSI could not start its run part, so no run or test can start. Quit XSI and open it again."
                .into(),
        );
    }
    // A run's file that does not read holds back everything on its project.
    for name in projects.keys() {
        problems.extend(crate::rebuild::load_runs(&window.home, name).err());
    }
    let app = load_app(&window.home).unwrap_or_else(|why| {
        problems.push(why);
        AppSettings::default()
    });
    StateView {
        projects: projects
            .into_iter()
            .map(|(name, project)| view(window, &name, project))
            .collect(),
        problems,
        start_at_sign_in: app.start_at_sign_in,
        asked_about_sign_in: app.asked_about_sign_in,
        update: update_view(window),
    }
}

/// What the window says on top about versions.
pub fn update_view(window: &Window) -> Value {
    let mismatch = window.scheduler.as_ref().and_then(|s| s.versions_differ());
    let latest = update::seen_release(&window.home, update::XSI_VERSION);
    update::view(
        mismatch.as_ref(),
        latest.as_deref(),
        update::problem().as_deref(),
    )
}

/// Update was pressed. With a run (or an approval or repair) going and no answer yet, `{"ask": true}`:
/// the window asks after the run or now. Else the helper starts, and
/// `ended` is told if it ends while XSI still runs.
pub fn start_update(
    window: &Window,
    how: Option<&str>,
    ended: impl FnOnce() + Send + 'static,
) -> Result<Value, String> {
    let answer = match how {
        Some(word) => Some(update::When::of(word).ok_or("There is no such answer.")?),
        None => None,
    };
    let going = window
        .scheduler
        .as_ref()
        .is_some_and(|s| s.any_work() || !s.shared.line.state().running.is_empty());
    match update::when_for(answer, going) {
        None => {
            let run = window.scheduler.as_ref().is_some_and(|s| s.any_going());
            Ok(json!({ "ask": true, "run": run }))
        }
        Some(when) => {
            update::start_updater(&window.home, when, ended)?;
            Ok(json!({ "started": true, "when": when.word() }))
        }
    }
}

/// The local branches a run can start from.
pub fn branches(folder: &Path) -> Vec<String> {
    git::text(
        folder,
        &["for-each-ref", "--format=%(refname:strip=2)", "refs/heads/"],
    )
    .unwrap_or_default()
    .lines()
    .map(str::trim)
    .filter(|b| !b.is_empty() && !b.eq_ignore_ascii_case(project_check::BRANCH))
    .map(str::to_string)
    .collect()
}

/// `main`, else `master`, else the branch checked out now.
fn default_branch(folder: &Path) -> String {
    let all = branches(folder);
    ["main", "master"]
        .into_iter()
        .map(str::to_string)
        .find(|b| all.contains(b))
        .or_else(|| {
            git::text(folder, &["symbolic-ref", "--short", "-q", "HEAD"])
                .ok()
                .filter(|b| all.contains(b))
        })
        .unwrap_or_else(|| "main".to_string())
}

/// The folder git keeps the repository of `folder` in, one for all its
/// worktrees; `None` when git cannot say, as for a folder that is gone.
fn repository_of(folder: &Path) -> Option<PathBuf> {
    git::text(
        folder,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )
    .ok()
    .map(PathBuf::from)
}

/// Check the folder and, when nothing is wrong, add it as a project that is
/// off, with the suggested commands filled in and not yet confirmed.
pub fn add(home: &Path, folder: &Path) -> Result<Added, String> {
    if !folder.is_absolute() {
        return Ok(Added {
            name: None,
            problems: vec!["Type the folder's full path, or pick the folder.".into()],
        });
    }
    let _held = settings::saving();
    let (projects, _) = settings::load_projects(home);
    if let Some((name, _)) = projects
        .iter()
        .find(|(_, p)| project_check::same_folder(&p.folder, folder))
    {
        return Ok(Added {
            name: Some(name.clone()),
            problems: Vec::new(),
        });
    }
    let copies = load_app(home)?.copies_folder(home);
    let main_branch = default_branch(folder);
    let mut problems = project_check::check_project(folder, &main_branch, &copies);
    // One repository has one XSI branch, so only one of its folders fits.
    if let Some(repository) = repository_of(folder) {
        for (name, other) in &projects {
            if repository_of(&other.folder)
                .is_some_and(|theirs| project_check::same_folder(&theirs, &repository))
            {
                problems.push(format!(
                    "This folder belongs to the same repository as {name} ({}), which XSI has already. XSI works with one folder of a repository.",
                    other.folder.display()
                ));
            }
        }
    }
    if !problems.is_empty() {
        return Ok(Added {
            name: None,
            problems,
        });
    }
    let checks = project_copy::suggest_checks(folder);
    let project = ProjectSettings {
        folder: folder.to_path_buf(),
        main_branch,
        setup_command: project_copy::suggest_setup(folder).command,
        check_command: checks.check,
        single_check_command: checks.single,
        ..ProjectSettings::default()
    };
    let name = settings::project_name(home, folder);
    save_project(home, &name, &project)?;
    Ok(Added {
        name: Some(name),
        problems: Vec::new(),
    })
}

/// The fields a page may change. Whether the project is on, its folder and its
/// private files go through their own commands.
const CHANGEABLE: [&str; 19] = [
    "mainBranch",
    "agent",
    "strengths",
    "goals",
    "ideas",
    "offLimitsFiles",
    "offLimitsSentences",
    "note",
    "setupCommand",
    "setupConfirmed",
    "setupNoneNeeded",
    "checkCommand",
    "singleCheckCommand",
    "versionFiles",
    "changelog",
    "limits",
    "schedule",
    "catchUp",
    "ticked",
];
const SWITCHES: [&str; 2] = ["notifications", "commitLine"];

fn tidy(list: &mut Vec<String>) {
    for item in list.iter_mut() {
        *item = item.trim().to_string();
    }
    list.retain(|item| !item.is_empty());
}

/// The project with `patch` (some of its fields, as `project.json` spells
/// them) applied and kept in shape.
pub fn changed(
    before: &ProjectSettings,
    patch: &Map<String, Value>,
) -> Result<ProjectSettings, String> {
    let mut data = serde_json::to_value(before).map_err(|e| e.to_string())?;
    for (key, value) in patch {
        if !CHANGEABLE.contains(&key.as_str()) && !SWITCHES.contains(&key.as_str()) {
            return Err(format!("\"{key}\" cannot be changed this way."));
        }
        let mut value = value.clone();
        // A repeat counts from when it was set.
        if key == "schedule" && value["kind"] == "repeat" && value["from"].is_null() {
            value["from"] = json!(Utc::now());
        }
        data[key.as_str()] = value;
    }
    let mut project: ProjectSettings =
        serde_json::from_value(data).map_err(|_| "That value cannot be saved.".to_string())?;
    tidy(&mut project.goals);
    tidy(&mut project.ideas);
    tidy(&mut project.off_limits_files);
    tidy(&mut project.off_limits_sentences);
    project.limits.hours = project.limits.hours.max(1);
    project.limits.phases = project.limits.phases.max(1);
    project.limits.waiting_runs = project.limits.waiting_runs.max(1);
    if project.setup_command != before.setup_command && !patch.contains_key("setupConfirmed") {
        project.setup_confirmed = false;
    }
    // Another agent asks for its own tick again, even one picked before.
    if project.agent != before.agent {
        project.ticked = Ticked {
            services_agent: None,
            ..project.ticked
        };
    }
    Ok(project)
}

/// Save a change. A project that is on and no longer has all it needs is
/// turned off.
pub fn update(
    window: &Window,
    name: &str,
    patch: &Map<String, Value>,
) -> Result<ProjectView, String> {
    let _held = settings::saving();
    let mut project = changed(&load_project(&window.home, name)?, patch)?;
    if project.on && can_turn_on(&project, facts(&window.home, &project).0).is_err() {
        project.on = false;
    }
    save_project(&window.home, name, &project)?;
    Ok(view(window, name, project))
}

pub fn switch(window: &Window, name: &str, on: bool) -> Result<ProjectView, String> {
    let _held = settings::saving();
    let mut project = load_project(&window.home, name)?;
    if on {
        if let Err(missing) = can_turn_on(&project, facts(&window.home, &project).0) {
            return Err(missing
                .iter()
                .map(|m| m.words())
                .collect::<Vec<_>>()
                .join(" "));
        }
    }
    project.on = on;
    save_project(&window.home, name, &project)?;
    Ok(view(window, name, project))
}

/// Every agent in the list, the ones XSI cannot use with the reason.
pub fn agent_views() -> Vec<AgentView> {
    let ids = agents::builtin_entries()
        .into_iter()
        .map(|a| a.id)
        .chain(agents::custom_agents().0.into_iter().map(|a| a.id));
    ids.filter_map(|id| agents::find_agent(&id))
        .map(|agent| {
            let part = unattended_for(&agent);
            let why_not = if agent.installed_at().is_none() {
                Some("Not found on this computer.".to_string())
            } else {
                can_use(&agent).err()
            };
            AgentView {
                id: agent.id().to_string(),
                label: agent.label().to_string(),
                why_not,
                keeps_services: part.no_services_args.is_none(),
                tried: agent_test::whole_runs_label(&part),
            }
        })
        .collect()
}

/// The project's copy, kept to this command and cleaned as for a run.
struct Ready {
    project: ProjectSettings,
    path: PathBuf,
    _hold: Hold,
}

fn ready(window: &Window, name: &str) -> Result<Ready, String> {
    let scheduler = window
        .scheduler
        .as_ref()
        .ok_or("XSI's run part did not start. Quit XSI and open it again.")?;
    let project = load_project(&window.home, name)?;
    let hold = scheduler.hold(name)?;
    let app = load_app(&window.home)?;
    let copy = CopyOf::new(&window.home, &app, name, &project);
    project_copy::clean(&copy, "setup", &project.private_files)?;
    Ok(Ready {
        path: copy.path(),
        project,
        _hold: hold,
    })
}

/// An entry at the door for one test, list of suggestions or approval.
pub(crate) struct Entry {
    pub(crate) ctx: RunContext,
    pub(crate) dir: PathBuf,
}

impl Entry {
    pub(crate) fn open(window: &Window, kind: &str) -> Result<Entry, String> {
        let door = window
            .door
            .as_ref()
            .ok_or("XSI's local door is not open.")?;
        let tool = door::install_tool(&window.home)
            .map_err(|e| format!("xsi.mjs could not be written: {e}"))?;
        let id = format!("{kind}-{}", door::random_key());
        let dir = window.home.join("probes").join(&id);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        Ok(Entry {
            ctx: RunContext {
                door: Arc::clone(door),
                keys: door.open_run(&id),
                run: id,
                tool,
            },
            dir,
        })
    }
}

impl Drop for Entry {
    fn drop(&mut self) {
        self.ctx.door.close_run(&self.ctx.run);
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn picked(project: &ProjectSettings) -> Result<Agent, String> {
    let agent = agents::find_agent(&project.agent).ok_or("Pick an agent first.")?;
    can_use(&agent)?;
    Ok(agent)
}

/// The short test in the copy. A kept result for this version of the agent is
/// enough unless the person asked for another.
pub fn test(window: &Window, name: &str, again: bool) -> Result<ProjectView, String> {
    let agent = picked(&load_project(&window.home, name)?)?;
    let file = agent_test::tests_file(&window.home);
    let version = agent_test::agent_version(&agent);
    let kept = agent_test::load_record(&file, agent.id());
    if agent_test::needs_test(kept.as_ref(), version.as_deref(), again) {
        let ready = ready(window, name)?;
        let entry = Entry::open(window, "test")?;
        agent_test::ensure_tested(&agent, &file, version, again, || {
            agent_test::short_test(&agent, &ready.path, &entry.dir, &entry.ctx)
        })?;
    }
    project_view(window, name)
}

/// Where the short-lived checkout for suggestions goes: under a folder with a
/// dot, so one left by a crash never counts as a copy with work in it.
pub fn suggest_folder(copies: &Path, name: &str, key: &str) -> PathBuf {
    copies.join(".suggest").join(format!("{name}-{key}"))
}

/// A going suggestion request in the window's map, taken out again when it
/// ends, whichever way it ends.
struct Suggesting<'a> {
    window: &'a Window,
    name: String,
    flag: Arc<AtomicBool>,
}

impl<'a> Suggesting<'a> {
    fn start(window: &'a Window, name: &str) -> Suggesting<'a> {
        let flag = Arc::new(AtomicBool::new(false));
        lock_map(window).insert(name.to_string(), Arc::clone(&flag));
        Suggesting {
            window,
            name: name.to_string(),
            flag,
        }
    }
}

impl Drop for Suggesting<'_> {
    fn drop(&mut self) {
        let mut going = lock_map(self.window);
        if going
            .get(&self.name)
            .is_some_and(|f| Arc::ptr_eq(f, &self.flag))
        {
            going.remove(&self.name);
        }
    }
}

fn lock_map(window: &Window) -> std::sync::MutexGuard<'_, BTreeMap<String, Arc<AtomicBool>>> {
    window.suggesting.lock().unwrap_or_else(|p| p.into_inner())
}

/* -------------------------------------------------------- the try copy */

/// Opens a folder for the person: the opener plugin in the program, a stand-in
/// in tests.
pub type OpenFolder<'a> = &'a dyn Fn(&Path) -> Result<(), String>;

fn lock_trying(
    window: &Window,
) -> std::sync::MutexGuard<'_, BTreeMap<(String, u32), Arc<AtomicBool>>> {
    window.trying.lock().unwrap_or_else(|p| p.into_inner())
}

/// A setup going for one run, taken out of the map when it ends.
struct Trying<'a> {
    window: &'a Window,
    key: (String, u32),
    flag: Arc<AtomicBool>,
}

impl Drop for Trying<'_> {
    fn drop(&mut self) {
        let mut going = lock_trying(self.window);
        if going
            .get(&self.key)
            .is_some_and(|f| Arc::ptr_eq(f, &self.flag))
        {
            going.remove(&self.key);
        }
    }
}

/// Make the throwaway copy of a waiting run, set it up and open it; a copy
/// already made is only opened. `changed` tells the window to read again.
/// `null` when the setup was canceled.
pub fn try_run(
    window: &Window,
    name: &str,
    run: u32,
    open: OpenFolder,
    changed: &dyn Fn(),
) -> Result<Value, String> {
    let project = crate::views::project_of(&window.home, name)?;
    crate::try_copy::waiting_run(&window.home, name, run)?;
    let _working = window.scheduler.as_ref().map(|s| s.working(name));
    let key = (name.to_string(), run);
    let trying = {
        let mut going = lock_trying(window);
        if going.contains_key(&key) {
            return Ok(crate::views::try_copy_view(&window.home, name, run));
        }
        let flag = Arc::new(AtomicBool::new(false));
        going.insert(key.clone(), Arc::clone(&flag));
        Trying { window, key, flag }
    };
    if let Some(record) = crate::try_copy::load(&window.home, name, run)? {
        let made = matches!(
            record.state,
            crate::try_copy::TryState::Ready | crate::try_copy::TryState::SetupFailed
        );
        if made && record.path.is_dir() {
            open_try(window, name, run, open)?;
            return Ok(crate::views::try_copy_view(&window.home, name, run));
        }
    }
    let mut record = crate::try_copy::make(&window.home, name, &project, run)?;
    changed();
    let command = project.setup_command.trim();
    record.state = if project.setup_none_needed || command.is_empty() {
        crate::try_copy::TryState::Ready
    } else {
        match project_copy::try_setup_stoppable(&record.path, command, &trying.flag) {
            Ok(_) => crate::try_copy::TryState::Ready,
            Err(project_copy::SetupStopped::Failed(_)) => crate::try_copy::TryState::SetupFailed,
            Err(project_copy::SetupStopped::Stopped) => {
                if let Some(left) = crate::try_copy::remove(&window.home, name, &project, run)? {
                    return Err(crate::try_copy::cannot_remove_words(run, &left));
                }
                return Ok(Value::Null);
            }
        }
    };
    crate::try_copy::save(&window.home, name, run, &record)?;
    drop(trying);
    let opened = open_try(window, name, run, open);
    changed();
    opened?;
    Ok(crate::views::try_copy_view(&window.home, name, run))
}

/// Cancel the setup going for a run; a copy left setting up with none going
/// is removed. The judge view's `tryCopy` after it.
pub fn cancel_try(window: &Window, name: &str, run: u32) -> Result<Value, String> {
    let project = crate::views::project_of(&window.home, name)?;
    crate::try_copy::waiting_run(&window.home, name, run)?;
    let going = lock_trying(window).get(&(name.to_string(), run)).cloned();
    if let Some(flag) = going {
        flag.store(true, Ordering::SeqCst);
    } else if crate::try_copy::load(&window.home, name, run)?
        .is_some_and(|r| r.state == crate::try_copy::TryState::SettingUp)
    {
        crate::try_copy::remove(&window.home, name, &project, run)?;
    }
    Ok(crate::views::try_copy_view(&window.home, name, run))
}

/// Open the copy of a run, only at the folder XSI names for it.
pub fn open_try(window: &Window, name: &str, run: u32, open: OpenFolder) -> Result<(), String> {
    crate::views::project_of(&window.home, name)?;
    let record = crate::try_copy::load(&window.home, name, run)?
        .ok_or_else(|| format!("There is no copy of run {run} to open."))?;
    let copies = load_app(&window.home)?.copies_folder(&window.home);
    let path = crate::try_copy::try_folder(&copies, name, run);
    if record.path != path || !path.is_dir() {
        return Err(format!("There is no copy of run {run} to open."));
    }
    open(&path)
}

/// Remove the copy of a waiting run. The judge view's `tryCopy` after it.
pub fn remove_try(window: &Window, name: &str, run: u32) -> Result<Value, String> {
    let project = crate::views::project_of(&window.home, name)?;
    crate::try_copy::waiting_run(&window.home, name, run)?;
    if lock_trying(window).contains_key(&(name.to_string(), run)) {
        return Err(format!(
            "The copy of run {run} is still setting up. Cancel it first."
        ));
    }
    crate::try_copy::remove(&window.home, name, &project, run)?;
    Ok(crate::views::try_copy_view(&window.home, name, run))
}

/// Ask a read-only agent for goals or ideas, never repeating what was
/// `shown` and steered by the person's `hint` when there is one. Nothing is
/// saved here. It reads a short-lived checkout of the branch of its own, so it
/// can be asked at any time, a run going or not.
pub fn suggestions(
    window: &Window,
    name: &str,
    what: Suggest,
    shown: &[Suggestion],
    hint: &str,
) -> Result<Vec<Suggestion>, String> {
    let project = load_project(&window.home, name)?;
    let agent = picked(&project)?;
    let _working = window.scheduler.as_ref().map(|s| s.working(name));
    let entry = Entry::open(window, "suggest")?;
    let going = Suggesting::start(window, name);
    let copies = load_app(&window.home)?.copies_folder(&window.home);
    let path = suggest_folder(&copies, name, &entry.ctx.run);
    let commit = format!("refs/heads/{}", project.main_branch);
    let scratch = Scratch::new(&project.folder, &path, &commit)?;
    let mut steps = RunnerSteps::new(agent, entry.ctx.clone(), entry.dir.clone());
    steps.halt = Arc::clone(&going.flag);
    idea::suggest(what, &project, shown, hint, &steps, &scratch.path)
}

/// Stop the suggestion request going for a project, when there is one.
pub fn cancel_suggestions(window: &Window, name: &str) {
    if let Some(flag) = lock_map(window).get(name) {
        flag.store(true, Ordering::SeqCst);
    }
}

/// Try one of the project's commands in the copy. The check commands run after
/// the setup command, as in a run.
pub fn try_command(
    window: &Window,
    name: &str,
    which: &str,
    check_name: &str,
) -> Result<Tried, String> {
    let ready = ready(window, name)?;
    let project = &ready.project;
    let command = match which {
        "setup" => project.setup_command.trim().to_string(),
        "check" => project.check_command.trim().to_string(),
        "single" => {
            let single = project.single_check_command.trim();
            if single.contains(project_copy::TEST_PLACEHOLDER) && check_name.trim().is_empty() {
                return Err("Type the name of one test to try this command with.".into());
            }
            single.replace(project_copy::TEST_PLACEHOLDER, check_name.trim())
        }
        _ => return Err("There is no such command.".into()),
    };
    if command.is_empty() {
        return Err("Type the command first.".into());
    }
    if which != "setup" {
        if let Err(words) = project_copy::run_setup(&ready.path, project) {
            return Ok(Tried { ok: false, words });
        }
    }
    Ok(match project_copy::try_setup(&ready.path, &command) {
        Ok(took) => Tried {
            ok: true,
            words: match took.as_secs() {
                0 | 1 => "Worked in 1 second.".into(),
                seconds => format!("Worked in {seconds} seconds."),
            },
        },
        Err(tail) => Tried {
            ok: false,
            words: format!("{command} failed:\n{tail}"),
        },
    })
}

/// `picked` paths as the project spells them; one outside its folder is
/// refused.
pub fn inside_project(folder: &Path, picked: &[PathBuf]) -> Result<Vec<String>, String> {
    let root = std::fs::canonicalize(folder).map_err(|e| e.to_string())?;
    picked
        .iter()
        .map(|path| {
            let full = std::fs::canonicalize(path).map_err(|e| e.to_string())?;
            let rest = full.strip_prefix(&root).ok();
            let mut text = rest
                .and_then(|r| project_copy::safe_relative(&r.to_string_lossy()))
                .ok_or_else(|| format!("{} is not inside the project's folder.", path.display()))?;
            if full.is_dir() {
                text.push('/');
            }
            Ok(text)
        })
        .collect()
}

/// Set the private files, keeping those git ignores; the others come back
/// with the reason.
pub fn set_private(
    window: &Window,
    name: &str,
    files: &[String],
) -> Result<(ProjectView, Vec<String>), String> {
    let _held = settings::saving();
    let mut project = load_project(&window.home, name)?;
    let refused = project_copy::pick_private_files(&mut project, files)
        .into_iter()
        .map(|r| format!("{}: {}", r.file, r.why))
        .collect();
    save_project(&window.home, name, &project)?;
    Ok((view(window, name, project), refused))
}

/// The theme picked in Plan2Code, read by XSI's script through the installed
/// console's own theme files: `{ mode, accent, values }`.
pub fn read_theme(home: &Path, console_home: &Path) -> Result<Value, String> {
    let console = std::fs::read_to_string(console_home.join("console-dir"))
        .map_err(|_| "Plan2Code's console is not installed.".to_string())?;
    let script = home.join("tools").join("theme.mjs");
    std::fs::create_dir_all(home.join("tools")).map_err(|e| e.to_string())?;
    std::fs::write(&script, THEME_SCRIPT).map_err(|e| e.to_string())?;
    let mut node = Command::new("node");
    node.arg(&script)
        .arg(console.trim())
        .arg(console_home.join("looks.json"))
        .env("PATH", plan2code_app_lib::node_check::resolved_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut node, 0x0800_0000);
    let mut child = node.spawn().map_err(|e| e.to_string())?;
    // Read as it writes: a theme with art can fill the pipe.
    let mut out = child.stdout.take().ok_or("The theme could not be read.")?;
    let reader = std::thread::spawn(move || {
        let mut text = String::new();
        let _ = std::io::Read::read_to_string(&mut out, &mut text);
        text
    });
    let started = Instant::now();
    while child.try_wait().map_err(|e| e.to_string())?.is_none() {
        if started.elapsed() > THEME_LIMIT {
            let _ = child.kill();
            let _ = child.wait();
            return Err("The theme took too long to read.".into());
        }
        std::thread::sleep(Duration::from_millis(30));
    }
    let text = reader.join().unwrap_or_default();
    serde_json::from_str(&text).map_err(|_| "The theme could not be read.".to_string())
}

/* ------------------------------------------------------------ the commands */

fn told<T>(app: &AppHandle, result: Result<T, String>) -> Result<T, String> {
    if result.is_ok() {
        let _ = app.emit(CHANGED, ());
    }
    result
}

mod invoked {
    use super::*;
    use crate::actions::{self, AppPatch, ApproveAsk};
    use crate::{lifecycle, views};

    /// Run `work` on the program's state, telling the window when it changed
    /// something.
    fn done<T>(app: &AppHandle, work: Result<T, String>) -> Result<T, String> {
        told(app, work)
    }

    #[tauri::command(async)]
    pub fn overview(window: State<Window>) -> Result<Value, String> {
        views::overview(&window)
    }

    #[tauri::command(async)]
    pub fn run_now(
        app: AppHandle,
        window: State<Window>,
        name: String,
        yes: bool,
    ) -> Result<Value, String> {
        done(&app, actions::run_now(&window, &name, yes))
    }

    #[tauri::command(async)]
    pub fn take_back(app: AppHandle, window: State<Window>, name: String) -> Result<bool, String> {
        done(&app, actions::take_back(&window, &name))
    }

    #[tauri::command(async)]
    pub fn pause(
        app: AppHandle,
        window: State<Window>,
        length: String,
        hours: Option<u32>,
    ) -> Result<(), String> {
        let length = actions::pause_length(&length, hours)?;
        done(&app, actions::pause(&window, length))
    }

    #[tauri::command(async)]
    pub fn resume(app: AppHandle, window: State<Window>) -> Result<(), String> {
        done(&app, actions::resume(&window))
    }

    #[tauri::command(async)]
    pub fn run_view(window: State<Window>, name: String) -> Result<Value, String> {
        views::run_view(&window, &name)
    }

    #[tauri::command(async)]
    pub fn stop_run(app: AppHandle, window: State<Window>, name: String) -> Result<bool, String> {
        done(&app, actions::stop(&window, &name))
    }

    #[tauri::command(async)]
    pub fn answer_stop(
        app: AppHandle,
        window: State<Window>,
        name: String,
        answer: String,
    ) -> Result<(), String> {
        done(&app, actions::answer_stop(&window, &name, &answer))
    }

    #[tauri::command(async)]
    pub fn carry_on(app: AppHandle, window: State<Window>, name: String) -> Result<(), String> {
        done(&app, actions::carry_on(&window, &name))
    }

    #[tauri::command(async)]
    pub fn screen(
        window: State<Window>,
        name: String,
        run: u32,
        step: String,
        from: u64,
    ) -> Result<Value, String> {
        views::screen(&window, &name, run, &step, from)
    }

    #[tauri::command(async)]
    pub fn judge(window: State<Window>, name: String, run: u32) -> Result<Value, String> {
        views::judge(&window, &name, run)
    }

    #[tauri::command(async)]
    pub fn infographic(window: State<Window>, name: String, run: u32) -> Result<String, String> {
        views::infographic(&window, &name, run)
    }

    /// Opens a folder from Rust with the opener plugin: the page has no
    /// opener permission.
    fn opener(app: &AppHandle) -> impl Fn(&Path) -> Result<(), String> + '_ {
        move |path: &Path| {
            app.opener()
                .open_path(path.display().to_string(), None::<&str>)
                .map_err(|e| format!("The folder could not be opened: {e}"))
        }
    }

    #[tauri::command(async)]
    pub fn try_run(
        app: AppHandle,
        window: State<Window>,
        name: String,
        run: u32,
    ) -> Result<Value, String> {
        let changed = || {
            let _ = app.emit(CHANGED, ());
        };
        super::try_run(&window, &name, run, &opener(&app), &changed)
    }

    #[tauri::command(async)]
    pub fn cancel_try(
        app: AppHandle,
        window: State<Window>,
        name: String,
        run: u32,
    ) -> Result<Value, String> {
        done(&app, super::cancel_try(&window, &name, run))
    }

    #[tauri::command(async)]
    pub fn open_try(
        app: AppHandle,
        window: State<Window>,
        name: String,
        run: u32,
    ) -> Result<(), String> {
        super::open_try(&window, &name, run, &opener(&app))
    }

    #[tauri::command(async)]
    pub fn remove_try(
        app: AppHandle,
        window: State<Window>,
        name: String,
        run: u32,
    ) -> Result<Value, String> {
        done(&app, super::remove_try(&window, &name, run))
    }

    #[tauri::command(async)]
    pub fn changes(window: State<Window>, name: String, run: u32) -> Result<Value, String> {
        views::changes(&window, &name, run)
    }

    #[tauri::command(async)]
    pub fn file_diff(
        window: State<Window>,
        name: String,
        run: u32,
        path: String,
    ) -> Result<String, String> {
        views::file_diff(&window, &name, run, &path)
    }

    #[tauri::command(async)]
    pub fn approval_plan(
        window: State<Window>,
        name: String,
        runs: Vec<u32>,
    ) -> Result<Value, String> {
        actions::approval_plan(&window, &name, &runs)
    }

    #[tauri::command(async)]
    pub fn suggest_release(
        window: State<Window>,
        name: String,
        runs: Vec<u32>,
    ) -> Result<Value, String> {
        actions::suggest_release(&window, &name, &runs)
    }

    #[tauri::command(async)]
    pub fn approve_runs(
        app: AppHandle,
        window: State<Window>,
        name: String,
        runs: Vec<u32>,
        branch: String,
        version: Option<String>,
        release: Option<approve::Release>,
    ) -> Result<Value, String> {
        let ask = ApproveAsk {
            runs,
            branch,
            version,
            release,
        };
        done(&app, actions::approve_runs(&window, &name, ask))
    }

    #[tauri::command(async)]
    pub fn push_branch(
        window: State<Window>,
        name: String,
        branch: String,
    ) -> Result<String, String> {
        actions::push_branch(&window, &name, &branch)
    }

    #[tauri::command(async)]
    pub fn open_pull_request(
        window: State<Window>,
        name: String,
        branch: String,
    ) -> Result<String, String> {
        actions::open_pull_request(&window, &name, &branch)
    }

    #[tauri::command(async)]
    pub fn newer_runs(window: State<Window>, name: String, run: u32) -> Result<Vec<u32>, String> {
        actions::newer_runs(&window, &name, run)
    }

    #[tauri::command(async)]
    pub fn reject_run(
        app: AppHandle,
        window: State<Window>,
        name: String,
        run: u32,
        reason: String,
    ) -> Result<(), String> {
        done(&app, actions::reject_run(&window, &name, run, &reason))
    }

    #[tauri::command(async)]
    pub fn answer_in_main(
        app: AppHandle,
        window: State<Window>,
        name: String,
        run: u32,
        in_main: bool,
    ) -> Result<(), String> {
        done(&app, actions::answer_in_main(&window, &name, run, in_main))
    }

    #[tauri::command(async)]
    pub fn kept(window: State<Window>, name: String) -> Result<Vec<Value>, String> {
        views::kept(&window, &name)
    }

    #[tauri::command(async)]
    pub fn try_again(
        app: AppHandle,
        window: State<Window>,
        name: String,
        run: u32,
    ) -> Result<(), String> {
        done(&app, actions::try_again(&window, &name, run))
    }

    #[tauri::command(async)]
    pub fn put_back(
        app: AppHandle,
        window: State<Window>,
        name: String,
        run: u32,
    ) -> Result<(), String> {
        done(&app, actions::put_back(&window, &name, run))
    }

    #[tauri::command(async)]
    pub fn delete_kept(
        app: AppHandle,
        window: State<Window>,
        name: String,
        runs: Vec<u32>,
    ) -> Result<(), String> {
        done(&app, actions::delete_kept(&window, &name, &runs))
    }

    #[tauri::command(async)]
    pub fn copy_spec(window: State<Window>, name: String, run: u32) -> Result<String, String> {
        actions::copy_spec(&window, &name, run)
    }

    #[tauri::command(async)]
    pub fn log_view(window: State<Window>, name: String) -> Result<Value, String> {
        views::log_view(&window, &name)
    }

    #[tauri::command(async)]
    pub fn delete_entry(
        app: AppHandle,
        window: State<Window>,
        name: String,
        run: u32,
    ) -> Result<(), String> {
        done(&app, actions::delete_entry(&window, &name, run))
    }

    #[tauri::command(async)]
    pub fn save_log(
        app: AppHandle,
        window: State<Window>,
        name: String,
    ) -> Result<Option<String>, String> {
        let Some(folder) = app
            .dialog()
            .file()
            .blocking_pick_folder()
            .and_then(|f| f.into_path().ok())
        else {
            return Ok(None);
        };
        actions::save_log(&window, &name, &folder).map(Some)
    }

    #[tauri::command(async)]
    pub fn delete_leftover(
        app: AppHandle,
        window: State<Window>,
        name: String,
        idea: String,
    ) -> Result<(), String> {
        done(&app, actions::delete_leftover(&window, &name, &idea))
    }

    #[tauri::command(async)]
    pub fn move_leftover(
        app: AppHandle,
        window: State<Window>,
        name: String,
        idea: String,
    ) -> Result<(), String> {
        done(&app, actions::move_leftover(&window, &name, &idea))
    }

    #[tauri::command(async)]
    pub fn app_settings(window: State<Window>) -> Result<Value, String> {
        views::app_settings(&window)
    }

    #[tauri::command(async)]
    pub fn save_app_settings(
        app: AppHandle,
        window: State<Window>,
        patch: AppPatch,
    ) -> Result<(), String> {
        done(&app, actions::save_app_settings(&window, &patch))
    }

    #[tauri::command(async)]
    pub fn move_copies(
        app: AppHandle,
        window: State<Window>,
        folder: String,
    ) -> Result<Vec<String>, String> {
        done(
            &app,
            actions::move_copies(&window, Path::new(folder.trim())),
        )
    }

    #[tauri::command(async)]
    pub fn rebuild_copy(window: State<Window>, name: String) -> Result<String, String> {
        actions::rebuild_copy(&window, &name)
    }

    #[tauri::command(async)]
    pub fn remove_project(
        app: AppHandle,
        window: State<Window>,
        name: String,
    ) -> Result<Value, String> {
        done(&app, actions::remove_project(&window, &name))
    }

    #[tauri::command(async)]
    pub fn delete_project_data(
        app: AppHandle,
        window: State<Window>,
        name: String,
    ) -> Result<(), String> {
        done(&app, actions::delete_project_data(&window, &name))
    }

    #[tauri::command(async)]
    pub fn quit(app: AppHandle, window: State<Window>, how: String) -> Result<(), String> {
        let how = lifecycle::How::of(&how).ok_or("There is no such answer.")?;
        crate::quitting::answered(&app, &window, how);
        Ok(())
    }

    #[tauri::command(async)]
    pub fn start_update(
        app: AppHandle,
        window: State<Window>,
        how: Option<String>,
    ) -> Result<Value, String> {
        let ended = {
            let app = app.clone();
            move || {
                let _ = app.emit(CHANGED, ());
            }
        };
        told(&app, super::start_update(&window, how.as_deref(), ended))
    }

    #[tauri::command(async)]
    pub fn state(window: State<Window>) -> StateView {
        state_view(&window)
    }

    #[tauri::command(async)]
    pub fn add_project(
        app: AppHandle,
        window: State<Window>,
        folder: String,
    ) -> Result<Added, String> {
        told(&app, add(&window.home, Path::new(folder.trim())))
    }

    #[tauri::command(async)]
    pub fn check_project(window: State<Window>, name: String) -> Result<Vec<String>, String> {
        let project = load_project(&window.home, &name)?;
        let copies = load_app(&window.home)?.copies_folder(&window.home);
        Ok(project_check::check_project(
            &project.folder,
            &project.main_branch,
            &copies,
        ))
    }

    #[tauri::command(async)]
    pub fn project_branches(window: State<Window>, name: String) -> Result<Vec<String>, String> {
        Ok(branches(&load_project(&window.home, &name)?.folder))
    }

    #[tauri::command(async)]
    pub fn agent_list() -> Vec<AgentView> {
        agents::refresh_agent_list();
        agent_views()
    }

    #[tauri::command(async)]
    pub fn update_project(
        app: AppHandle,
        window: State<Window>,
        name: String,
        patch: Map<String, Value>,
    ) -> Result<ProjectView, String> {
        told(&app, update(&window, &name, &patch))
    }

    #[tauri::command(async)]
    pub fn set_on(
        app: AppHandle,
        window: State<Window>,
        name: String,
        on: bool,
    ) -> Result<ProjectView, String> {
        told(&app, switch(&window, &name, on))
    }

    #[tauri::command(async)]
    pub fn test_agent(
        app: AppHandle,
        window: State<Window>,
        name: String,
        again: bool,
    ) -> Result<ProjectView, String> {
        told(&app, test(&window, &name, again))
    }

    #[tauri::command(async)]
    pub fn suggest(
        window: State<Window>,
        name: String,
        what: String,
        shown: Vec<Suggestion>,
        hint: Option<String>,
    ) -> Result<Value, String> {
        let what = match what.as_str() {
            "goals" => Suggest::Goals,
            _ => Suggest::Ideas,
        };
        let found = suggestions(&window, &name, what, &shown, hint.as_deref().unwrap_or(""))?;
        Ok(json!({ "suggestions": found, "asked": idea::SUGGEST_COUNT }))
    }

    #[tauri::command(async)]
    pub fn cancel_suggest(window: State<Window>, name: String) -> Result<(), String> {
        cancel_suggestions(&window, &name);
        Ok(())
    }

    #[tauri::command(async)]
    pub fn try_project_command(
        window: State<Window>,
        name: String,
        which: String,
        check_name: String,
    ) -> Result<Tried, String> {
        try_command(&window, &name, &which, &check_name)
    }

    #[tauri::command(async)]
    pub fn version_suggestions(window: State<Window>, name: String) -> Result<Value, String> {
        let project = load_project(&window.home, &name)?;
        let (files, changelog) = approve::suggest_version_files(
            &project.folder,
            &format!("refs/heads/{}", project.main_branch),
        );
        Ok(json!({ "files": files, "changelog": changelog }))
    }

    #[tauri::command(async)]
    pub fn pick_folder(app: AppHandle) -> Option<String> {
        let picked = app.dialog().file().blocking_pick_folder()?;
        picked.into_path().ok().map(|p| p.display().to_string())
    }

    /// Pick files (or one folder) inside the project, as the project spells
    /// them.
    #[tauri::command(async)]
    pub fn pick_in_project(
        app: AppHandle,
        window: State<Window>,
        name: String,
        folders: bool,
    ) -> Result<Vec<String>, String> {
        let folder = load_project(&window.home, &name)?.folder;
        let dialog = app.dialog().file().set_directory(&folder);
        let picked = if folders {
            dialog.blocking_pick_folders()
        } else {
            dialog.blocking_pick_files()
        };
        let paths: Vec<PathBuf> = picked
            .unwrap_or_default()
            .into_iter()
            .filter_map(|p| p.into_path().ok())
            .collect();
        inside_project(&folder, &paths)
    }

    #[tauri::command(async)]
    pub fn private_files(
        app: AppHandle,
        window: State<Window>,
        name: String,
        files: Vec<String>,
    ) -> Result<Value, String> {
        let saved = set_private(&window, &name, &files)
            .map(|(project, refused)| json!({ "project": project, "refused": refused }));
        told(&app, saved)
    }

    /// Start XSI when the person signs in, or not. Either way they have been
    /// asked.
    #[tauri::command(async)]
    pub fn sign_in(app: AppHandle, window: State<Window>, on: bool) -> Result<(), String> {
        let mut saved = load_app(&window.home)?;
        let auto = app.autolaunch();
        let was = auto.is_enabled().unwrap_or(false);
        let done = match (on, was) {
            (true, _) => auto.enable(),
            (false, true) => auto.disable(),
            (false, false) => Ok(()),
        };
        done.map_err(|e| format!("Starting at sign-in could not be changed: {e}"))?;
        saved.start_at_sign_in = on;
        saved.asked_about_sign_in = true;
        told(
            &app,
            settings::save_app(&window.home, &saved).map_err(|e| e.to_string()),
        )
    }

    #[tauri::command(async)]
    pub fn theme(window: State<Window>) -> Result<Value, String> {
        let console = std::env::home_dir()
            .ok_or("Your home folder is not known.")?
            .join(".plan2code")
            .join("console");
        read_theme(&window.home, &console)
    }
}

/// Every command, for the builder.
pub fn handler() -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        invoked::state,
        invoked::add_project,
        invoked::check_project,
        invoked::project_branches,
        invoked::agent_list,
        invoked::update_project,
        invoked::set_on,
        invoked::test_agent,
        invoked::suggest,
        invoked::cancel_suggest,
        invoked::try_project_command,
        invoked::version_suggestions,
        invoked::pick_folder,
        invoked::pick_in_project,
        invoked::private_files,
        invoked::sign_in,
        invoked::theme,
        invoked::overview,
        invoked::run_now,
        invoked::take_back,
        invoked::pause,
        invoked::resume,
        invoked::run_view,
        invoked::stop_run,
        invoked::answer_stop,
        invoked::carry_on,
        invoked::screen,
        invoked::judge,
        invoked::infographic,
        invoked::try_run,
        invoked::cancel_try,
        invoked::open_try,
        invoked::remove_try,
        invoked::changes,
        invoked::file_diff,
        invoked::approval_plan,
        invoked::suggest_release,
        invoked::approve_runs,
        invoked::push_branch,
        invoked::open_pull_request,
        invoked::newer_runs,
        invoked::reject_run,
        invoked::answer_in_main,
        invoked::kept,
        invoked::try_again,
        invoked::put_back,
        invoked::delete_kept,
        invoked::copy_spec,
        invoked::log_view,
        invoked::delete_entry,
        invoked::save_log,
        invoked::delete_leftover,
        invoked::move_leftover,
        invoked::app_settings,
        invoked::save_app_settings,
        invoked::move_copies,
        invoked::rebuild_copy,
        invoked::remove_project,
        invoked::delete_project_data,
        invoked::quit,
        invoked::start_update,
    ]
}
