//! `runs/<number>/run.json`: the settings a run started with (a copy, so a
//! later change to the project does not count), the step it reached, the tries
//! per step, its times, usage, marks and notes, the places that need the
//! version, its commits and how it ended. It is saved before and after every
//! step. The branch builder keeps its own part of the same file (`stack`),
//! which is carried over untouched at every save.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::answers::AnswerRow;
use super::{run_dir, Step};
use crate::rebuild::{run_file, runs_folder};
use crate::settings::ProjectSettings;
use crate::store::{read_json, write_json, Stored};
use crate::usage::{self, Usage};

pub use super::ending::EndKind;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ending {
    pub kind: EndKind,
    pub reason: String,
    /// The step it ended at.
    pub step: Option<Step>,
}

/// One step's times and how it went, one entry per try.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct StepTry {
    pub step: Option<Step>,
    pub started: Option<DateTime<Utc>>,
    pub ended: Option<DateTime<Utc>>,
    /// In words: "done", or why not.
    pub outcome: String,
    /// Seconds of the try spent on XSI's own checks of its files, apart from
    /// the agent's time.
    pub check_secs: f64,
    /// Seconds of the try spent waiting (in line, at a usage limit), apart
    /// from the agent's time.
    pub waiting_secs: f64,
}

/// One phase the loop built and committed.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct BuiltPhase {
    pub phase: u32,
    pub commit: Option<String>,
}

/// A leftover Warning a phase went on with: a "Check this" row.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct WarningRow {
    pub phase: u32,
    pub text: String,
}

/// What the build left on the run (Phase 8).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct BuildRecord {
    /// The copy's commit when the build began: what the changelog and the
    /// version lines go back to.
    pub base: Option<String>,
    /// The plan's phases when the build began. Any other was added by an
    /// agent while building.
    pub planned: Vec<u32>,
    pub phases: Vec<BuiltPhase>,
    pub first_commit: Option<String>,
    pub last_commit: Option<String>,
    pub warnings: Vec<WarningRow>,
    /// Failing checks carried to the next phase, as last written.
    pub open_failures: Vec<String>,
    /// New failures after the last phase that the fix left.
    pub failures_left: Vec<String>,
    /// Failures that failed once, then passed: for the log.
    pub flaky: Vec<String>,
    /// The spec folder as Finalize archived it (`specs--completed/<feature>`).
    pub archived: Option<String>,
    /// XSI's last commit, once made.
    pub final_commit: Option<String>,
}

/// The agent's own words on the run, from `specs/_xsi/summary.json`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RunSummary {
    /// Two or three sentences on what changed, that make sense by themselves.
    pub summary: String,
    /// Up to three changelog bullets for the people who use the project.
    pub changelog: Vec<String>,
    /// Whether something breaks for existing users, and how.
    pub breaks: bool,
    pub breaks_how: String,
}

/// A usage window as it was read after a step.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct WindowRecord {
    pub name: String,
    pub used_percent: Option<f64>,
    pub resets_at: Option<DateTime<Utc>>,
}

/// What one step used, as the agent told it.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct UsageRecord {
    pub windows: Vec<WindowRecord>,
    pub amount: Option<f64>,
    pub unit: Option<String>,
    pub is_list_price: bool,
    pub not_known: Option<String>,
}

impl From<&Usage> for UsageRecord {
    fn from(usage: &Usage) -> UsageRecord {
        UsageRecord {
            windows: usage
                .windows
                .iter()
                .map(|w| WindowRecord {
                    name: w.name.clone(),
                    used_percent: w.used_percent,
                    resets_at: w.resets_at,
                })
                .collect(),
            amount: usage.figure.as_ref().map(|f| f.amount),
            unit: usage.figure.as_ref().map(|f| f.unit.clone()),
            is_list_price: usage.figure.as_ref().is_some_and(|f| f.is_list_price),
            not_known: usage.not_known.clone(),
        }
    }
}

/// A marked row of the answers, as the judging page lists it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct MarkRecord {
    pub step: String,
    pub question: String,
    pub answer: String,
    pub mark: String,
    pub challenge: Option<u32>,
    pub not_challenged: bool,
}

/// The next try of a step: what went wrong last time, and its strength.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryNote {
    pub step: Step,
    pub reason: String,
    pub strength: plan2code_app_lib::loop_driver::Strength,
}

/// A place that needs the coming version: an agent's entry in
/// `specs/_xsi/needs-version.json`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct NeedsVersion {
    pub file: String,
    pub place: String,
    pub what: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RunRecord {
    pub number: u32,
    pub project: String,
    /// The project's settings when the run started.
    pub settings: ProjectSettings,
    /// The step reached: the one going, or the last one when the run ended.
    pub step: Option<Step>,
    /// The steps that finished, in order.
    pub done: Vec<Step>,
    /// Tries per step, by its word.
    pub tries: BTreeMap<String, u32>,
    pub started: Option<DateTime<Utc>>,
    pub ended: Option<DateTime<Utc>>,
    pub steps: Vec<StepTry>,
    /// Usage per step try, by `<step>` or `<step>-<try>`.
    pub usage: BTreeMap<String, UsageRecord>,
    /// The idea the run builds.
    pub idea: Option<String>,
    /// The goal it serves.
    pub goal: Option<String>,
    /// The spec folder's name under `specs/`, once Pathfinder made it.
    pub feature: Option<String>,
    pub marks: Vec<MarkRecord>,
    /// Marks the check for missed marks added, by the row's question.
    pub added_marks: BTreeMap<String, String>,
    /// The check for missed marks ran (it runs once per run).
    pub marks_checked: bool,
    /// The rows that check found, until every one is challenged.
    pub marks_found: Option<Vec<(AnswerRow, String)>>,
    /// That check gave no answer, so nobody looked for missed marks.
    pub marks_check_failed: bool,
    /// The task of the short step the check for missed marks led to, so a
    /// new try of it asks no challenge again.
    pub marks_task: Option<String>,
    /// The plan was cut once to fit the phase limit.
    pub cut: bool,
    pub notes: Vec<String>,
    /// Changes seen in the person's own folder, with the question whether
    /// that was the person.
    pub outside: Vec<String>,
    pub needs_version: Vec<NeedsVersion>,
    pub commits: Vec<String>,
    /// The build of Phase 8: its phases, commits and leftovers.
    pub build: BuildRecord,
    /// The agent's own summary of the run, from Finalize (Task 8.8).
    pub summary: Option<RunSummary>,
    /// Why this computer's main was used, when it was: the run's note.
    pub main_note: Option<String>,
    /// The commit of main the run started from.
    pub main_commit: Option<String>,
    /// How the checks went on that commit when the run was set up. A run that
    /// carries on uses this: looking again could end it for a passing reason.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub on_main: Option<crate::checks::CheckResult>,
    /// Where the `XSI` branch stood when the last finished step or phase
    /// left it: a run that carries on checks it is still there.
    pub branch_at: Option<String>,
    /// The refs under `refs/xsi/` the run's unfinished files and failed
    /// commits are kept under.
    pub kept: Vec<String>,
    /// The next try of a step that failed: what went wrong, and how strong a
    /// model the fresh agent gets.
    pub retry: Option<RetryNote>,
    /// Failed tries per step that count toward its retries (a usage limit is
    /// not one), by its word; the build's by phase (`build-phase-2`).
    pub failures: BTreeMap<String, u32>,
    /// Quick exits in a row per step, by its word (Task 9.3).
    pub quick_exits: BTreeMap<String, u32>,
    /// Seconds counted toward the run's time limit.
    pub worked_secs: f64,
    /// Why the run was stopped at once: something of it is on a server. Saved
    /// before the run is ended, so no later end can call it Finished.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub got_out: Option<String>,
    /// What the person answered after pressing Stop.
    pub stop_answer: Option<super::ending::StopAnswer>,
    /// The run ended this way while its work could not leave the branch (its
    /// project's folder or its copy was away): done before the next rebuild.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub work_left: Option<EndKind>,
    pub ending: Option<Ending>,
    /// The rest of the file, the branch builder's `stack` among it.
    #[serde(flatten)]
    pub rest: Map<String, Value>,
}

impl Stored for RunRecord {
    const SCHEMA: u32 = 1;
}

/// `runs/numbers.json`: the highest number ever given, so a number is never
/// used twice, even after a run's folder was deleted.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Numbers {
    last: u32,
}

impl Stored for Numbers {
    const SCHEMA: u32 = 1;
}

fn numbers_file(home: &Path, project: &str) -> PathBuf {
    runs_folder(home, project).join("numbers.json")
}

/// The next run number of the project, its folder made. Numbers count up and
/// are never used twice.
pub fn next_number(home: &Path, project: &str) -> Result<u32, String> {
    let file = numbers_file(home, project);
    let mut numbers: Numbers = read_json(&file)
        .map_err(|e| e.to_string())?
        .unwrap_or_default();
    let highest_folder = std::fs::read_dir(runs_folder(home, project))
        .map(|entries| {
            entries
                .flatten()
                .filter_map(|e| e.file_name().to_string_lossy().parse::<u32>().ok())
                .max()
                .unwrap_or(0)
        })
        .unwrap_or(0);
    let mut number = numbers.last.max(highest_folder) + 1;
    std::fs::create_dir_all(runs_folder(home, project)).map_err(|e| e.to_string())?;
    loop {
        match std::fs::create_dir(run_dir(home, project, number)) {
            Ok(()) => break,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => number += 1,
            Err(e) => return Err(e.to_string()),
        }
    }
    numbers.last = number;
    write_json(&file, &numbers).map_err(|e| e.to_string())?;
    Ok(number)
}

impl RunRecord {
    /// A new run of `project`, numbered and saved.
    pub fn start(
        home: &Path,
        project: &str,
        settings: &ProjectSettings,
        now: DateTime<Utc>,
    ) -> Result<RunRecord, String> {
        let number = next_number(home, project)?;
        let record = RunRecord {
            number,
            project: project.to_string(),
            settings: settings.clone(),
            started: Some(now),
            ..RunRecord::default()
        };
        record.save(home)?;
        Ok(record)
    }

    pub fn load(home: &Path, project: &str, number: u32) -> Result<Option<RunRecord>, String> {
        read_json(&run_file(home, project, number)).map_err(|e| e.to_string())
    }

    pub fn file(&self, home: &Path) -> PathBuf {
        run_file(home, &self.project, self.number)
    }

    pub fn dir(&self, home: &Path) -> PathBuf {
        run_dir(home, &self.project, self.number)
    }

    /// Save, keeping the branch builder's part of the file as it is on disk.
    pub fn save(&self, home: &Path) -> Result<(), String> {
        let file = self.file(home);
        let mut record = self.clone();
        if let Ok(text) = std::fs::read_to_string(&file) {
            if let Ok(Value::Object(on_disk)) = serde_json::from_str::<Value>(&text) {
                if let Some(stack) = on_disk.get("stack") {
                    record.rest.insert("stack".to_string(), stack.clone());
                }
            }
        }
        write_json(&file, &record).map_err(|e| e.to_string())?;
        // The log follows the record, so every run that started has an entry,
        // also one that was killed. A log that cannot be written never stops
        // the run.
        let _ = crate::run_log::note_run(home, self);
        Ok(())
    }

    /// The tries `step` has had so far.
    pub fn tries_of(&self, step: Step) -> u32 {
        self.tries.get(step.word()).copied().unwrap_or(0)
    }

    /// Mark `step` as going: one more try, its start time. Saved.
    pub fn begin(&mut self, home: &Path, step: Step, now: DateTime<Utc>) -> Result<u32, String> {
        let tries = self.tries.entry(step.word().to_string()).or_insert(0);
        *tries += 1;
        let tries = *tries;
        self.step = Some(step);
        self.steps.push(StepTry {
            step: Some(step),
            started: Some(now),
            ended: None,
            outcome: String::new(),
            ..StepTry::default()
        });
        self.save(home)?;
        Ok(tries)
    }

    /// Count `secs` of XSI's own checks against the latest try of `step`, so
    /// the log can tell them from the agent's time. Not saved.
    pub fn add_check_time(&mut self, step: Step, secs: f64) {
        if let Some(last) = self.steps.iter_mut().rev().find(|t| t.step == Some(step)) {
            last.check_secs += secs.max(0.0);
        }
    }

    /// Close the latest try of `step` with `outcome` and what it used. Saved.
    pub fn finish(
        &mut self,
        home: &Path,
        step: Step,
        outcome: &str,
        done: bool,
        usage: Option<&Usage>,
        now: DateTime<Utc>,
    ) -> Result<(), String> {
        let tries = self.tries_of(step);
        if let Some(last) = self
            .steps
            .iter_mut()
            .rev()
            .find(|t| t.step == Some(step) && t.ended.is_none())
        {
            last.ended = Some(now);
            last.outcome = outcome.to_string();
        }
        if let Some(usage) = usage {
            let key = if tries > 1 {
                format!("{}-{tries}", step.word())
            } else {
                step.word().to_string()
            };
            self.usage.insert(key, UsageRecord::from(usage));
            usage::remember(home, &self.settings.agent, usage, now);
        }
        if done && !self.done.contains(&step) {
            self.done.push(step);
        }
        self.save(home)
    }

    /// End the run. Saved.
    pub fn end(
        &mut self,
        home: &Path,
        kind: EndKind,
        reason: &str,
        now: DateTime<Utc>,
    ) -> Result<(), String> {
        self.ending = Some(Ending {
            kind,
            reason: reason.to_string(),
            step: self.step,
        });
        self.ended = Some(now);
        self.save(home)
    }

    /// Add places that need the version, leaving out ones already noted.
    pub fn add_needs_version(&mut self, found: Vec<NeedsVersion>) {
        for entry in found {
            if !self.needs_version.contains(&entry) {
                self.needs_version.push(entry);
            }
        }
    }
}

/// The places an agent listed in `specs/_xsi/needs-version.json` of `copy`.
/// A missing or unreadable file lists none.
pub fn read_needs_version(copy: &Path) -> Vec<NeedsVersion> {
    let file = copy.join(super::XSI_SPEC_DIR).join("needs-version.json");
    std::fs::read_to_string(file)
        .ok()
        .and_then(|text| serde_json::from_str::<Vec<NeedsVersion>>(&text).ok())
        .unwrap_or_default()
        .into_iter()
        .filter(|entry| !entry.file.trim().is_empty())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rebuild::{load_runs, save_run};

    fn home(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("xsi record {tag} {}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn numbers_count_up_and_are_never_used_twice() {
        let home = home("numbers");
        assert_eq!(next_number(&home, "p").unwrap(), 1);
        assert_eq!(next_number(&home, "p").unwrap(), 2);
        // A deleted run's number is not given again.
        std::fs::remove_dir_all(run_dir(&home, "p", 2)).unwrap();
        assert_eq!(next_number(&home, "p").unwrap(), 3);
        // A folder made by hand above the count is stepped over.
        std::fs::create_dir_all(run_dir(&home, "p", 7)).unwrap();
        assert_eq!(next_number(&home, "p").unwrap(), 8);
        // Each project counts on its own.
        assert_eq!(next_number(&home, "q").unwrap(), 1);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn the_record_keeps_its_settings_copy_and_the_branch_builders_part() {
        let home = home("record");
        let mut settings = ProjectSettings {
            goals: vec!["Faster pages".into()],
            ..ProjectSettings::default()
        };
        let now = Utc::now();
        let mut record = RunRecord::start(&home, "p", &settings, now).unwrap();
        assert_eq!(record.number, 1);
        // A later change to the project does not reach the run.
        settings.goals.push("Another".into());
        assert_eq!(record.settings.goals, vec!["Faster pages".to_string()]);

        assert_eq!(record.begin(&home, Step::Idea, now).unwrap(), 1);
        // The branch builder writes its part in between.
        let mut runs = load_runs(&home, "p").unwrap();
        let mut file = runs.remove(&1).unwrap();
        file.stack.head = "abc".into();
        save_run(&home, "p", 1, &file).unwrap();

        record
            .finish(
                &home,
                Step::Idea,
                "done",
                true,
                Some(&Usage::default()),
                now,
            )
            .unwrap();
        assert_eq!(record.begin(&home, Step::Pathfinder, now).unwrap(), 1);
        record
            .finish(&home, Step::Pathfinder, "silent", false, None, now)
            .unwrap();
        assert_eq!(record.begin(&home, Step::Pathfinder, now).unwrap(), 2);
        record
            .end(&home, EndKind::BrokePartway, "it broke", now)
            .unwrap();

        let back = RunRecord::load(&home, "p", 1).unwrap().unwrap();
        assert_eq!(back.done, vec![Step::Idea]);
        assert_eq!(back.tries_of(Step::Pathfinder), 2);
        assert_eq!(back.steps.len(), 3);
        assert_eq!(back.steps[1].outcome, "silent");
        assert!(back.usage.contains_key("idea"));
        assert_eq!(back.ending.as_ref().unwrap().kind, EndKind::BrokePartway);
        assert_eq!(back.ending.as_ref().unwrap().step, Some(Step::Pathfinder));
        assert_eq!(back.settings.goals, vec!["Faster pages".to_string()]);
        // The branch builder's part was kept through every save.
        assert_eq!(load_runs(&home, "p").unwrap()[&1].stack.head, "abc");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn needs_version_entries_are_read_and_kept_once() {
        let copy = home("needs");
        std::fs::create_dir_all(copy.join("specs/_xsi")).unwrap();
        std::fs::write(
            copy.join("specs/_xsi/needs-version.json"),
            r#"[{"file":"README.md","place":"the install line","what":"the version"},{"file":"","place":"x","what":"y"}]"#,
        )
        .unwrap();
        let found = read_needs_version(&copy);
        assert_eq!(found.len(), 1);
        let mut record = RunRecord::default();
        record.add_needs_version(found.clone());
        record.add_needs_version(found);
        assert_eq!(record.needs_version.len(), 1);
        std::fs::write(copy.join("specs/_xsi/needs-version.json"), "not json").unwrap();
        assert!(read_needs_version(&copy).is_empty());
        let _ = std::fs::remove_dir_all(&copy);
    }
}
