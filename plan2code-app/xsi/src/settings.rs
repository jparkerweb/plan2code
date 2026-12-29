//! `app.json` and each project's `project.json`, with a default for every
//! field so an older file still reads.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use plan2code_app_lib::loop_driver::Strength;
use serde::{Deserialize, Serialize};

use crate::schedule::Schedule;
use crate::store::{check_not_lost, read_json, write_json, StoreError, Stored};

pub const DEFAULT_RUNS_AT_ONCE: u8 = 1;
pub const MOST_RUNS_AT_ONCE: u8 = 3;
/// No new run starts once this much of a usage window is used.
pub const DEFAULT_USAGE_PERCENT: u8 = 80;
pub const DEFAULT_RUN_HOURS: u32 = 6;
pub const DEFAULT_PHASES: u32 = 10;
/// Scheduled turns are held once this many runs wait for approval.
pub const DEFAULT_WAITING_RUNS: u32 = 3;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AppSettings {
    /// Read it through [`AppSettings::places`].
    pub runs_at_once: u8,
    pub usage_rule: bool,
    pub usage_percent: u8,
    /// `None` is `copies/` in XSI's folder.
    pub copies_folder: Option<PathBuf>,
    pub start_at_sign_in: bool,
    pub asked_about_sign_in: bool,
    /// The version of XSI that last started: when it changes, XSI was
    /// updated and renews its start-at-sign-in entry. An optional field, so
    /// files of either form read in both versions.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_started_version: Option<String>,
}

impl Default for AppSettings {
    fn default() -> Self {
        AppSettings {
            runs_at_once: DEFAULT_RUNS_AT_ONCE,
            usage_rule: true,
            usage_percent: DEFAULT_USAGE_PERCENT,
            copies_folder: None,
            start_at_sign_in: false,
            asked_about_sign_in: false,
            last_started_version: None,
        }
    }
}

impl Stored for AppSettings {
    const SCHEMA: u32 = 1;
}

impl AppSettings {
    /// How many runs may go at once: 1 to 3, whatever the file says.
    pub fn places(&self) -> usize {
        self.runs_at_once.clamp(1, MOST_RUNS_AT_ONCE).into()
    }

    pub fn copies_folder(&self, home: &Path) -> PathBuf {
        self.copies_folder
            .clone()
            .unwrap_or_else(|| home.join("copies"))
    }
}

/// How strong a model each step starts on.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Strengths {
    pub idea: Strength,
    pub pathfinder: Strength,
    pub plan: Strength,
    pub document: Strength,
    pub build: Strength,
    pub review: Strength,
    pub finalize: Strength,
    pub challenger: Strength,
    pub repair: Strength,
}

impl Default for Strengths {
    fn default() -> Self {
        Strengths {
            idea: Strength::Best,
            pathfinder: Strength::Best,
            plan: Strength::Best,
            document: Strength::Balanced,
            build: Strength::Balanced,
            review: Strength::Best,
            finalize: Strength::Balanced,
            challenger: Strength::Best,
            repair: Strength::Best,
        }
    }
}

/// What to do in a project that has no changelog.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ChangelogChoice {
    #[default]
    NotAsked,
    Start,
    LeaveAlone,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Limits {
    pub hours: u32,
    pub phases: u32,
    pub waiting_runs: u32,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            hours: DEFAULT_RUN_HOURS,
            phases: DEFAULT_PHASES,
            waiting_runs: DEFAULT_WAITING_RUNS,
        }
    }
}

/// The boxes the person ticked at setup.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Ticked {
    /// "I understand", under the unattended-run warning.
    pub warning: bool,
    /// The agent the extra box for connected services was ticked for, so a
    /// switch to another agent asks again.
    pub services_agent: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ProjectSettings {
    pub folder: PathBuf,
    pub main_branch: String,
    /// The agent's id in the agent list.
    pub agent: String,
    pub strengths: Strengths,
    pub goals: Vec<String>,
    pub ideas: Vec<String>,
    pub off_limits_files: Vec<String>,
    pub off_limits_sentences: Vec<String>,
    pub note: String,
    pub setup_command: String,
    /// The person tried and confirmed `setup_command`.
    pub setup_confirmed: bool,
    /// The person confirmed that no setup command is needed.
    pub setup_none_needed: bool,
    pub check_command: String,
    pub single_check_command: String,
    pub private_files: Vec<String>,
    pub version_files: Vec<String>,
    pub changelog: ChangelogChoice,
    pub limits: Limits,
    pub schedule: Option<Schedule>,
    pub catch_up: bool,
    pub on: bool,
    pub notifications: bool,
    pub commit_line: bool,
    pub ticked: Ticked,
}

impl Default for ProjectSettings {
    fn default() -> Self {
        ProjectSettings {
            folder: PathBuf::new(),
            main_branch: "main".to_string(),
            agent: String::new(),
            strengths: Strengths::default(),
            goals: Vec::new(),
            ideas: Vec::new(),
            off_limits_files: Vec::new(),
            off_limits_sentences: Vec::new(),
            note: String::new(),
            setup_command: String::new(),
            setup_confirmed: false,
            setup_none_needed: false,
            check_command: String::new(),
            single_check_command: String::new(),
            private_files: Vec::new(),
            version_files: Vec::new(),
            changelog: ChangelogChoice::default(),
            limits: Limits::default(),
            schedule: None,
            catch_up: true,
            on: false,
            notifications: true,
            commit_line: true,
            ticked: Ticked::default(),
        }
    }
}

impl Stored for ProjectSettings {
    const SCHEMA: u32 = 1;
}

/// What `can_turn_on` must know about the picked agent.
#[derive(Clone, Copy, Debug, Default)]
pub struct AgentFacts {
    /// It passed the short test.
    pub test_passed: bool,
    /// It cannot be started without the person's connected services.
    pub keeps_services: bool,
}

/// One thing still missing before a project can be turned on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Missing {
    Goal,
    Warning,
    ServicesBox,
    AgentTest,
    SetupCommand,
    Schedule,
}

impl Missing {
    pub fn words(self) -> &'static str {
        match self {
            Missing::Goal => "Add at least one goal.",
            Missing::Warning => "Read the warning and tick \"I understand\".",
            Missing::ServicesBox => "This agent keeps your connected services: tick the extra box.",
            Missing::AgentTest => "The agent has not passed its short test.",
            Missing::SetupCommand => "Confirm the setup command, or confirm that none is needed.",
            Missing::Schedule => "Set a schedule.",
        }
    }
}

/// Whether the project may be turned on; if not, everything still missing.
pub fn can_turn_on(project: &ProjectSettings, agent: AgentFacts) -> Result<(), Vec<Missing>> {
    let setup = project.setup_none_needed
        || (project.setup_confirmed && !project.setup_command.trim().is_empty());
    let services = !agent.keeps_services
        || project.ticked.services_agent.as_deref() == Some(project.agent.as_str());
    let schedule = project
        .schedule
        .as_ref()
        .is_some_and(|schedule| schedule.check().is_ok());
    let missing: Vec<Missing> = [
        (
            project.goals.iter().any(|goal| !goal.trim().is_empty()),
            Missing::Goal,
        ),
        (project.ticked.warning, Missing::Warning),
        (services, Missing::ServicesBox),
        (agent.test_passed, Missing::AgentTest),
        (setup, Missing::SetupCommand),
        (schedule, Missing::Schedule),
    ]
    .into_iter()
    .filter_map(|(met, missing)| (!met).then_some(missing))
    .collect();
    if missing.is_empty() {
        Ok(())
    } else {
        Err(missing)
    }
}

pub fn app_file(home: &Path) -> PathBuf {
    home.join("app.json")
}

pub fn project_file(home: &Path, name: &str) -> PathBuf {
    home.join("projects").join(name).join("project.json")
}

/// A new project's folder name under `projects/`: its folder's name in
/// lowercase with odd characters replaced, plus a number when taken.
pub fn project_name(home: &Path, folder: &Path) -> String {
    let mut base: String = folder
        .file_name()
        .map(|name| name.to_string_lossy().to_lowercase())
        .unwrap_or_default()
        .chars()
        .map(|c| match c {
            'a'..='z' | '0'..='9' | '-' | '_' | '.' => c,
            _ => '-',
        })
        .take(60)
        .collect();
    // Windows drops a trailing dot, and `.` and `..` are no names at all.
    base = base.trim_matches('.').to_string();
    let stem = base.split('.').next().unwrap_or_default();
    let device = matches!(stem, "con" | "prn" | "aux" | "nul")
        || (stem.len() == 4
            && (stem.starts_with("com") || stem.starts_with("lpt"))
            && stem.ends_with(|c: char| c.is_ascii_digit()));
    if base.is_empty() || device {
        base = format!("project-{base}").trim_end_matches('-').to_string();
    }
    let projects = home.join("projects");
    let mut name = base.clone();
    let mut n = 1;
    while projects.join(&name).exists() {
        n += 1;
        name = format!("{base}-{n}");
    }
    name
}

/// `app.json`, or the defaults when there is none yet.
pub fn load_app(home: &Path) -> Result<AppSettings, StoreError> {
    Ok(read_json(&app_file(home))?.unwrap_or_default())
}

pub fn save_app(home: &Path, app: &AppSettings) -> Result<(), StoreError> {
    write_json(&app_file(home), app)
}

/// One change to a `project.json` at a time: held from the read to the write,
/// so two of them never lose a field.
pub fn saving() -> MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(|p| p.into_inner())
}

pub fn save_project(home: &Path, name: &str, project: &ProjectSettings) -> Result<(), StoreError> {
    write_json(&project_file(home, name), project)
}

/// Every project that reads, by its folder name, and why each other one does
/// not.
pub fn load_projects(home: &Path) -> (BTreeMap<String, ProjectSettings>, Vec<StoreError>) {
    let mut projects = BTreeMap::new();
    let mut problems = Vec::new();
    let folder = home.join("projects");
    let entries = match std::fs::read_dir(&folder) {
        Ok(entries) => entries,
        Err(error) => {
            if error.kind() != std::io::ErrorKind::NotFound {
                problems.push(StoreError::Io {
                    file: folder,
                    error,
                });
            }
            return (projects, problems);
        }
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        match read_json::<ProjectSettings>(&project_file(home, &name)) {
            Ok(Some(project)) => {
                projects.insert(name, project);
            }
            Ok(None) => problems.extend(check_not_lost(&project_file(home, &name)).err()),
            Err(problem) => problems.push(problem),
        }
    }
    (projects, problems)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::tests::temp_dir;
    use chrono::Utc;

    fn ready() -> ProjectSettings {
        ProjectSettings {
            agent: "claude".into(),
            goals: vec!["Faster start".into()],
            setup_none_needed: true,
            schedule: Some(Schedule::Repeat {
                minutes: 60,
                from: Utc::now(),
            }),
            ticked: Ticked {
                warning: true,
                services_agent: None,
            },
            ..ProjectSettings::default()
        }
    }

    const PASSED: AgentFacts = AgentFacts {
        test_passed: true,
        keeps_services: false,
    };

    #[test]
    fn a_project_is_turned_on_only_when_nothing_is_missing() {
        assert_eq!(can_turn_on(&ready(), PASSED), Ok(()));
        let empty = ProjectSettings::default();
        assert_eq!(
            can_turn_on(&empty, AgentFacts::default()),
            Err(vec![
                Missing::Goal,
                Missing::Warning,
                Missing::AgentTest,
                Missing::SetupCommand,
                Missing::Schedule,
            ])
        );
        let mut command = ready();
        command.setup_none_needed = false;
        command.setup_command = "npm ci".into();
        assert_eq!(
            can_turn_on(&command, PASSED),
            Err(vec![Missing::SetupCommand])
        );
        command.setup_confirmed = true;
        assert_eq!(can_turn_on(&command, PASSED), Ok(()));
    }

    #[test]
    fn the_services_box_is_ticked_again_for_another_agent() {
        let keeps = AgentFacts {
            test_passed: true,
            keeps_services: true,
        };
        let mut project = ready();
        project.ticked.services_agent = Some("devin".into());
        assert_eq!(
            can_turn_on(&project, keeps),
            Err(vec![Missing::ServicesBox])
        );
        project.ticked.services_agent = Some("claude".into());
        assert_eq!(can_turn_on(&project, keeps), Ok(()));
    }

    #[test]
    fn goals_and_ideas_have_no_upper_limit_and_old_files_still_read() {
        let home = temp_dir("settings");
        assert_eq!(load_app(&home).unwrap(), AppSettings::default());
        let mut project = ready();
        project.goals = vec!["g".into(); 500];
        project.ideas = vec!["i".into(); 500];
        save_project(&home, "one", &project).unwrap();
        std::fs::create_dir_all(home.join("projects").join("old")).unwrap();
        std::fs::write(project_file(&home, "old"), "{\"schema\":1,\"on\":true}").unwrap();
        std::fs::create_dir_all(home.join("projects").join("bad")).unwrap();
        std::fs::write(project_file(&home, "bad"), "nope").unwrap();

        let (projects, problems) = load_projects(&home);
        assert_eq!(projects["one"], project);
        let old = &projects["old"];
        assert!(old.on && old.catch_up && old.commit_line && old.notifications);
        assert_eq!(old.limits, Limits::default());
        assert_eq!(old.strengths.build, Strength::Balanced);
        assert_eq!(problems.len(), 1);
        assert!(!projects.contains_key("bad"));
    }

    #[test]
    fn runs_at_once_stays_between_one_and_three() {
        for (written, places) in [(0, 1), (1, 1), (3, 3), (9, 3)] {
            let app = AppSettings {
                runs_at_once: written,
                ..AppSettings::default()
            };
            assert_eq!(app.places(), places);
        }
    }

    #[test]
    fn project_names_are_safe_folder_names() {
        let home = temp_dir("names");
        assert_eq!(project_name(&home, Path::new("/x/My App!")), "my-app-");
        assert_eq!(project_name(&home, Path::new("/x/..")), "project");
        assert_eq!(project_name(&home, Path::new("/x/CON")), "project-con");
        std::fs::create_dir_all(home.join("projects").join("api")).unwrap();
        assert_eq!(project_name(&home, Path::new("/x/Api")), "api-2");
    }
}
