//! The log (Phase 8): one `log.json` per project among XSI's own files, never
//! in the project. One entry per run, opened when the run starts so a run that
//! was killed has one too, then filled in from the run's record: the idea, the
//! goal, how it ended and why, the agent's two or three sentences, the "Check
//! this" marks and Warnings, when it ran and how long, main's note, the time
//! and the agent's own figure per step, and the later changes with their dates.
//! A run that ended at the idea step is one line. Skipped turns are never
//! entries. The person can delete an entry (warned that its idea may be tried
//! again) and save the whole log as `XSI-LOG-<project>.md`.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::run::idea::{load_leftovers, same_text, save_leftovers};
use crate::run::record::{EndKind, RunRecord, UsageRecord};
use crate::run::Step;
use crate::store::{read_json, write_json, Stored};

/// The log's file name in a project's folder.
pub const LOG_FILE: &str = "log.json";
/// The file the log is saved as.
pub const SAVED_NAME: &str = "XSI-LOG";
/// Finished runs with one agent before a usual time is shown.
pub const USUAL_AFTER: usize = 3;
/// What deleting an entry warns.
pub const DELETE_WARNING: &str = "Deleting this entry lets XSI try its idea again in a later run.";

/// `projects/<project>/log.json`.
pub fn log_file(home: &Path, project: &str) -> PathBuf {
    home.join("projects").join(project).join(LOG_FILE)
}

/// What happened to a run after it ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ChangeKind {
    Approved,
    Rejected,
    SetAside,
    PutBack,
    ReachedMain,
}

impl ChangeKind {
    pub fn words(self) -> &'static str {
        match self {
            ChangeKind::Approved => "Approved",
            ChangeKind::Rejected => "Rejected",
            ChangeKind::SetAside => "Set aside",
            ChangeKind::PutBack => "Put back",
            ChangeKind::ReachedMain => "Reached main",
        }
    }
}

/// One later change, with its date and, for a rejection or a setting aside,
/// why.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub at: DateTime<Utc>,
    pub kind: ChangeKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
}

/// The agent's own figure, in its own unit.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Figure {
    pub amount: f64,
    pub unit: String,
    /// A list price, which a subscription does not pay.
    pub is_list_price: bool,
}

/// One step's time, the agent's apart from XSI's checks and the waiting, and
/// the agent's figure when every try of the step gave one.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct StepTime {
    pub step: String,
    pub agent_secs: f64,
    pub check_secs: f64,
    pub waiting_secs: f64,
    pub figure: Option<Figure>,
    /// No agent ran in it (the checks after the build found nothing new):
    /// it costs nothing, and the run's total leaves it out.
    pub no_agent: bool,
}

/// One run's entry.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Entry {
    pub run: u32,
    /// The agent the run used, for comparing runs only within one agent.
    pub agent: String,
    pub idea: Option<String>,
    pub goal: Option<String>,
    /// How it ended (`None` while it is going or when it was cut off without
    /// a word), and why.
    pub ending: Option<EndKind>,
    pub why: Option<String>,
    /// The step it was on when it ended or was last seen.
    pub step: Option<Step>,
    /// It ended at the idea step: one line in the log.
    pub one_line: bool,
    /// The agent's two or three sentences.
    pub summary: Option<String>,
    pub check_this: u32,
    pub warnings: u32,
    pub started: Option<DateTime<Utc>>,
    pub ended: Option<DateTime<Utc>>,
    /// From start to end, in seconds, once it ended.
    pub length_secs: Option<f64>,
    /// Why this computer's main was used, when it was.
    pub main_note: Option<String>,
    pub steps: Vec<StepTime>,
    pub changes: Vec<Change>,
}

impl Entry {
    /// The agent's and the checks' time over every step, without waiting.
    pub fn work_secs(&self) -> f64 {
        self.steps.iter().map(|s| s.agent_secs + s.check_secs).sum()
    }

    /// The figure for the whole run: only when every step gave one, in one
    /// unit, since a total of some steps would look too low.
    pub fn total_figure(&self) -> Option<Figure> {
        total_figure(&self.steps)
    }
}

/// A project's whole log.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Log {
    pub entries: Vec<Entry>,
}

impl Stored for Log {
    const SCHEMA: u32 = 1;
}

/// One change to a log at a time in this process.
fn log_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(|p| p.into_inner())
}

pub fn load(home: &Path, project: &str) -> Result<Log, String> {
    read_json(&log_file(home, project))
        .map(Option::unwrap_or_default)
        .map_err(|e| e.to_string())
}

fn save(home: &Path, project: &str, log: &Log) -> Result<(), String> {
    write_json(&log_file(home, project), log).map_err(|e| e.to_string())
}

fn change(home: &Path, project: &str, edit: impl FnOnce(&mut Log)) -> Result<(), String> {
    let _held = log_lock();
    let mut log = load(home, project)?;
    edit(&mut log);
    log.entries.sort_by_key(|e| e.run);
    save(home, project, &log)
}

/* ----------------------------------------------------------- the times */

fn figure_of(usage: &UsageRecord) -> Option<Figure> {
    Some(Figure {
        amount: usage.amount?,
        unit: usage.unit.clone()?,
        is_list_price: usage.is_list_price,
    })
}

/// The sum of `figures`, only when every one is there and in one unit.
fn sum_figures<'a>(figures: impl Iterator<Item = Option<&'a Figure>>) -> Option<Figure> {
    let mut total: Option<Figure> = None;
    let mut any = false;
    for figure in figures {
        let figure = figure?;
        any = true;
        match total.as_mut() {
            None => total = Some(figure.clone()),
            Some(sum) if sum.unit == figure.unit => {
                sum.amount += figure.amount;
                sum.is_list_price |= figure.is_list_price;
            }
            Some(_) => return None,
        }
    }
    any.then_some(total).flatten()
}

fn total_figure(steps: &[StepTime]) -> Option<Figure> {
    sum_figures(
        steps
            .iter()
            .filter(|s| !s.no_agent)
            .map(|s| s.figure.as_ref()),
    )
}

/// Which step a `usage` key of the record belongs to: `plan`, `plan-2`,
/// `build-phase-3`.
fn step_of_key(key: &str) -> &str {
    // Drawn at the end of Finalize, and counted with it.
    if key.starts_with("infographic") {
        return "finalize";
    }
    if let Some(rest) = key.strip_prefix("build-phase-") {
        if rest.chars().all(|c| c.is_ascii_digit()) {
            return "build";
        }
    }
    match key.rsplit_once('-') {
        Some((word, n)) if !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()) => word,
        _ => key,
    }
}

/// Time per step from the record: every try's span, with XSI's checks and
/// the waiting apart, and the agent's figure per step in its own unit.
pub fn step_times(record: &RunRecord) -> Vec<StepTime> {
    let mut order: Vec<String> = Vec::new();
    let mut times: BTreeMap<String, StepTime> = BTreeMap::new();
    for t in &record.steps {
        let Some(step) = t.step else { continue };
        let word = step.word().to_string();
        let span = match (t.started, t.ended) {
            (Some(start), Some(end)) => ((end - start).num_milliseconds() as f64 / 1000.0).max(0.0),
            _ => 0.0,
        };
        if !times.contains_key(&word) {
            order.push(word.clone());
        }
        let entry = times.entry(word.clone()).or_insert_with(|| StepTime {
            step: word,
            ..StepTime::default()
        });
        let apart = (t.check_secs + t.waiting_secs).min(span);
        entry.agent_secs += span - apart;
        entry.check_secs += t.check_secs.min(span);
        entry.waiting_secs += t.waiting_secs.min((span - t.check_secs).max(0.0));
    }
    let mut figures: BTreeMap<&str, Vec<Option<Figure>>> = BTreeMap::new();
    for (key, usage) in &record.usage {
        figures
            .entry(step_of_key(key))
            .or_default()
            .push(figure_of(usage));
    }
    order
        .into_iter()
        .filter_map(|word| {
            let mut time = times.remove(&word)?;
            // Every agent start records its usage, a figure or not; a step
            // with none recorded started no agent.
            match figures.get(word.as_str()) {
                Some(all) => time.figure = sum_figures(all.iter().map(Option::as_ref)),
                None => time.no_agent = true,
            }
            Some(time)
        })
        .collect()
}

/* ------------------------------------------------------------ the entry */

/// The entry the record stands for now; later changes are kept by
/// [`note_run`].
pub fn entry_of(record: &RunRecord) -> Entry {
    let ending = record.ending.as_ref();
    let length_secs = match (record.started, record.ended) {
        (Some(start), Some(end)) => {
            Some(((end - start).num_milliseconds() as f64 / 1000.0).max(0.0))
        }
        _ => None,
    };
    let check_this = record
        .marks
        .iter()
        .filter(|m| !m.mark.trim().is_empty())
        .count()
        + record.build.warnings.len();
    Entry {
        run: record.number,
        agent: record.settings.agent.clone(),
        idea: record.idea.clone(),
        goal: record.goal.clone(),
        ending: ending.map(|e| e.kind),
        why: ending.map(|e| e.reason.clone()),
        step: ending.and_then(|e| e.step).or(record.step),
        one_line: ending.is_some_and(|e| e.step == Some(Step::Idea)),
        summary: record
            .summary
            .as_ref()
            .map(|s| s.summary.clone())
            .filter(|s| !s.trim().is_empty()),
        check_this: u32::try_from(check_this).unwrap_or(u32::MAX),
        warnings: u32::try_from(record.build.warnings.len()).unwrap_or(u32::MAX),
        started: record.started,
        ended: record.ended,
        length_secs,
        main_note: record.main_note.clone(),
        steps: step_times(record),
        changes: Vec::new(),
    }
}

/// Open or fill in the run's entry from its record, keeping its later
/// changes. Called when the run starts and whenever its record is saved.
pub fn note_run(home: &Path, record: &RunRecord) -> Result<(), String> {
    let mut entry = entry_of(record);
    change(home, &record.project, |log| {
        match log.entries.iter_mut().find(|e| e.run == record.number) {
            Some(known) => {
                entry.changes = std::mem::take(&mut known.changes);
                *known = entry;
            }
            None => log.entries.push(entry),
        }
    })
}

/// Add a later change to run `run`'s entry.
pub fn add_change(
    home: &Path,
    project: &str,
    run: u32,
    kind: ChangeKind,
    why: Option<&str>,
    at: DateTime<Utc>,
) -> Result<(), String> {
    let mut found = false;
    change(home, project, |log| {
        if let Some(entry) = log.entries.iter_mut().find(|e| e.run == run) {
            found = true;
            entry.changes.push(Change {
                at,
                kind,
                why: why
                    .map(str::trim)
                    .filter(|w| !w.is_empty())
                    .map(str::to_string),
            });
        }
    })?;
    if found {
        Ok(())
    } else {
        Err(format!("The log has no entry for run {run}."))
    }
}

/// What [`delete_entry`] did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Deleted {
    /// Not confirmed yet: nothing was deleted; show this warning first.
    Warn(String),
    Deleted,
    /// No such entry.
    NotFound,
}

/// Delete run `run`'s entry, and with it the mark that its idea ended there.
/// Without `confirmed`, nothing is deleted and the warning is returned: the
/// idea may be tried again. The run's saved files are separate and stay.
pub fn delete_entry(
    home: &Path,
    project: &str,
    run: u32,
    confirmed: bool,
) -> Result<Deleted, String> {
    let log = load(home, project)?;
    let Some(entry) = log.entries.iter().find(|e| e.run == run) else {
        return Ok(Deleted::NotFound);
    };
    if !confirmed {
        return Ok(Deleted::Warn(DELETE_WARNING.to_string()));
    }
    if let Some(idea) = &entry.idea {
        let mut leftovers = load_leftovers(home, project)?;
        let before = leftovers.ended.len();
        leftovers
            .ended
            .retain(|e| !(e.run == run && same_text(&e.idea, idea)));
        if leftovers.ended.len() != before {
            save_leftovers(home, project, &leftovers)?;
        }
    }
    change(home, project, |log| log.entries.retain(|e| e.run != run))?;
    Ok(Deleted::Deleted)
}

/* ------------------------------------------------------------ the usual */

/// What runs here usually take.
#[derive(Clone, Debug, PartialEq)]
pub struct Usual {
    pub agent: String,
    /// The finished runs it is taken from.
    pub runs: usize,
    pub work_secs: f64,
    pub figure: Option<Figure>,
}

fn middle(mut values: Vec<f64>) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    values.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let n = values.len();
    Some(if n % 2 == 1 {
        values[n / 2]
    } else {
        (values[n / 2 - 1] + values[n / 2]) / 2.0
    })
}

/// After three finished runs with the same agent, the middle time and the
/// middle figure. It starts over when the agent changes: only the runs since
/// the last one with another agent count.
pub fn usual(home: &Path, project: &str) -> Result<Option<Usual>, String> {
    Ok(usual_of(&load(home, project)?))
}

pub fn usual_of(log: &Log) -> Option<Usual> {
    let mut entries: Vec<&Entry> = log.entries.iter().collect();
    entries.sort_by_key(|e| e.run);
    let agent = entries.last()?.agent.clone();
    let since: Vec<&Entry> = entries
        .iter()
        .rev()
        .take_while(|e| e.agent == agent)
        .copied()
        .collect();
    let finished: Vec<&Entry> = since
        .into_iter()
        .filter(|e| e.ending == Some(EndKind::Finished))
        .collect();
    if finished.len() < USUAL_AFTER {
        return None;
    }
    let work_secs = middle(finished.iter().map(|e| e.work_secs()).collect())?;
    let figures: Option<Vec<Figure>> = finished.iter().map(|e| e.total_figure()).collect();
    let figure = figures.and_then(|all| {
        let unit = all.first()?.unit.clone();
        if all.iter().any(|f| f.unit != unit) {
            return None;
        }
        Some(Figure {
            amount: middle(all.iter().map(|f| f.amount).collect())?,
            is_list_price: all.iter().any(|f| f.is_list_price),
            unit,
        })
    });
    Some(Usual {
        agent,
        runs: finished.len(),
        work_secs,
        figure,
    })
}

/* ------------------------------------------------------- the saved file */

fn duration_words(secs: f64) -> String {
    let secs = secs.round() as u64;
    let (h, m, s) = (secs / 3600, (secs % 3600) / 60, secs % 60);
    if h > 0 {
        format!("{h} h {m} min")
    } else if m > 0 {
        format!("{m} min")
    } else {
        format!("{s} s")
    }
}

fn figure_words(figure: &Figure) -> String {
    let amount = format!("{:.2}", figure.amount);
    if figure.is_list_price {
        format!(
            "{amount} {} (list price; a subscription does not pay it)",
            figure.unit
        )
    } else {
        format!("{amount} {}", figure.unit)
    }
}

fn ending_words(entry: &Entry) -> String {
    match entry.ending {
        Some(kind) => kind.words().to_string(),
        None if entry.ended.is_none() => "Going, or cut off before it ended".to_string(),
        None => "Ended".to_string(),
    }
}

/// The log as Markdown, newest run first.
pub fn markdown(project: &str, log: &Log) -> String {
    let mut out = format!("# XSI log: {project}\n");
    let mut entries: Vec<&Entry> = log.entries.iter().collect();
    entries.sort_by_key(|e| std::cmp::Reverse(e.run));
    if entries.is_empty() {
        out.push_str("\nNo runs yet.\n");
    }
    for e in entries {
        let started = e
            .started
            .map(|t| t.format("%Y-%m-%d %H:%M UTC").to_string())
            .unwrap_or_default();
        if e.one_line {
            out.push_str(&format!(
                "\n- Run {}, {started}: {}. {}: {}\n",
                e.run,
                e.idea.as_deref().unwrap_or("No idea picked"),
                ending_words(e),
                e.why.as_deref().unwrap_or("no reason given")
            ));
            continue;
        }
        out.push_str(&format!(
            "\n## Run {}: {}\n\n",
            e.run,
            e.idea.as_deref().unwrap_or("No idea yet")
        ));
        if let Some(goal) = &e.goal {
            out.push_str(&format!("- Goal: {goal}\n"));
        }
        out.push_str(&format!("- Ending: {}", ending_words(e)));
        if let Some(why) = &e.why {
            out.push_str(&format!(". {why}"));
        }
        out.push('\n');
        if let Some(summary) = &e.summary {
            out.push_str(&format!("- What changed: {summary}\n"));
        }
        out.push_str(&format!(
            "- Check this: {} (Warnings left: {})\n",
            e.check_this, e.warnings
        ));
        out.push_str(&format!("- Started: {started}"));
        if let Some(length) = e.length_secs {
            out.push_str(&format!(", took {}", duration_words(length)));
        }
        out.push('\n');
        if let Some(note) = &e.main_note {
            out.push_str(&format!("- Main: {note}\n"));
        }
        if !e.steps.is_empty() {
            out.push_str("- Steps:\n");
            for s in &e.steps {
                let mut line = format!(
                    "  - {}: agent {}, checks {}",
                    s.step,
                    duration_words(s.agent_secs),
                    duration_words(s.check_secs)
                );
                if s.waiting_secs > 0.0 {
                    line.push_str(&format!(", waiting {}", duration_words(s.waiting_secs)));
                }
                if let Some(f) = &s.figure {
                    line.push_str(&format!(", {}", figure_words(f)));
                }
                out.push_str(&line);
                out.push('\n');
            }
            if let Some(total) = e.total_figure() {
                out.push_str(&format!("- In all: {}\n", figure_words(&total)));
            }
        }
        for c in &e.changes {
            let mut line = format!("- {} on {}", c.kind.words(), c.at.format("%Y-%m-%d"));
            if let Some(why) = &c.why {
                line.push_str(&format!(": {why}"));
            }
            out.push_str(&line);
            out.push('\n');
        }
    }
    out
}

/// Save the log as `XSI-LOG-<project>.md` in `folder`, the place the person
/// picked. A file already there is never replaced: the name gets a number.
pub fn save_as_file(home: &Path, project: &str, folder: &Path) -> Result<PathBuf, String> {
    let log = load(home, project)?;
    let text = markdown(project, &log);
    for n in 1.. {
        let number = if n == 1 {
            String::new()
        } else {
            format!("-{n}")
        };
        let file = folder.join(format!("{SAVED_NAME}-{project}{number}.md"));
        let mut made = match std::fs::File::create_new(&file) {
            Ok(made) => made,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && n < 1000 => continue,
            Err(e) => return Err(format!("{}: {e}", file.display())),
        };
        if let Err(e) = std::io::Write::write_all(&mut made, text.as_bytes()) {
            drop(made);
            let _ = std::fs::remove_file(&file);
            return Err(format!("{}: {e}", file.display()));
        }
        return Ok(file);
    }
    unreachable!()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::run::record::{Ending, StepTry};
    use chrono::TimeZone;

    fn home(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("xsi log {tag} {}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn at(minute: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 18, 10, minute, 0).unwrap()
    }

    fn usage(amount: Option<f64>, unit: &str) -> UsageRecord {
        UsageRecord {
            amount,
            unit: amount.map(|_| unit.to_string()),
            ..UsageRecord::default()
        }
    }

    fn try_of(step: Step, from: u32, to: u32, checks: f64) -> StepTry {
        StepTry {
            step: Some(step),
            started: Some(at(from)),
            ended: Some(at(to)),
            outcome: "done".into(),
            check_secs: checks,
            waiting_secs: 0.0,
        }
    }

    fn finished(number: u32, agent: &str, minutes: u32, cost: Option<f64>) -> RunRecord {
        let mut record = RunRecord {
            number,
            project: "p".into(),
            started: Some(at(0)),
            ended: Some(at(minutes)),
            steps: vec![try_of(Step::Idea, 0, minutes, 0.0)],
            ending: Some(Ending {
                kind: EndKind::Finished,
                reason: "Every step finished".into(),
                step: Some(Step::Finalize),
            }),
            ..RunRecord::default()
        };
        record.settings.agent = agent.into();
        record.usage.insert("idea".into(), usage(cost, "USD"));
        record
    }

    #[test]
    fn times_keep_the_checks_apart_and_figures_by_step() {
        let mut record = RunRecord {
            steps: vec![
                try_of(Step::Plan, 0, 10, 60.0),
                try_of(Step::Plan, 10, 12, 0.0),
                try_of(Step::Build, 12, 30, 120.0),
            ],
            ..RunRecord::default()
        };
        record.usage.insert("plan".into(), usage(Some(1.0), "USD"));
        record
            .usage
            .insert("plan-2".into(), usage(Some(0.5), "USD"));
        record
            .usage
            .insert("build-phase-1".into(), usage(Some(2.0), "USD"));
        record.usage.insert("build-phase-2".into(), usage(None, ""));
        let times = step_times(&record);
        assert_eq!(times.len(), 2);
        assert_eq!(times[0].step, "plan");
        assert_eq!(times[0].agent_secs, 12.0 * 60.0 - 60.0);
        assert_eq!(times[0].check_secs, 60.0);
        assert_eq!(times[0].figure.as_ref().map(|f| f.amount), Some(1.5));
        // One phase gave no figure: the step shows none, and so does the run.
        assert_eq!(times[1].step, "build");
        assert_eq!(times[1].check_secs, 120.0);
        assert!(times[1].figure.is_none());
        let entry = Entry {
            steps: times.clone(),
            ..Entry::default()
        };
        assert!(entry.total_figure().is_none());
        // A step where no agent ran leaves the total as it is.
        let mut with_figures = times;
        with_figures[1].figure = Some(Figure {
            amount: 2.0,
            unit: "USD".into(),
            is_list_price: false,
        });
        with_figures.push(StepTime {
            step: "checks".into(),
            no_agent: true,
            ..StepTime::default()
        });
        let entry = Entry {
            steps: with_figures,
            ..Entry::default()
        };
        assert_eq!(entry.total_figure().map(|f| f.amount), Some(3.5));
    }

    #[test]
    fn an_entry_is_opened_at_the_start_and_keeps_its_later_changes() {
        let home = home("entry");
        let mut record = RunRecord {
            number: 12,
            project: "p".into(),
            started: Some(at(0)),
            ..RunRecord::default()
        };
        note_run(&home, &record).unwrap();
        let log = load(&home, "p").unwrap();
        assert_eq!(log.entries.len(), 1);
        assert!(log.entries[0].ending.is_none());
        assert!(markdown("p", &log).contains("Going, or cut off"));

        record.idea = Some("Share a note by link".into());
        record.ended = Some(at(30));
        record.ending = Some(Ending {
            kind: EndKind::BrokePartway,
            reason: "The plan step did not finish".into(),
            step: Some(Step::Plan),
        });
        note_run(&home, &record).unwrap();
        add_change(
            &home,
            "p",
            12,
            ChangeKind::Rejected,
            Some("Wrong idea"),
            at(40),
        )
        .unwrap();
        // The record saved again: the change stays.
        note_run(&home, &record).unwrap();
        let log = load(&home, "p").unwrap();
        assert_eq!(log.entries[0].changes.len(), 1);
        assert_eq!(log.entries[0].length_secs, Some(1800.0));
        let text = markdown("p", &log);
        assert!(text.contains("## Run 12: Share a note by link"), "{text}");
        assert!(
            text.contains("Rejected on 2026-12-18: Wrong idea"),
            "{text}"
        );
        assert!(!text.contains('\u{2014}'));

        assert!(add_change(&home, "p", 99, ChangeKind::Approved, None, at(1)).is_err());
    }

    #[test]
    fn a_run_that_ended_at_the_idea_is_one_line() {
        let home = home("one line");
        let record = RunRecord {
            number: 3,
            project: "p".into(),
            started: Some(at(0)),
            ended: Some(at(2)),
            ending: Some(Ending {
                kind: EndKind::NothingWorthDoing,
                reason: "No idea serves a goal".into(),
                step: Some(Step::Idea),
            }),
            ..RunRecord::default()
        };
        note_run(&home, &record).unwrap();
        let text = markdown("p", &load(&home, "p").unwrap());
        assert!(text.contains("- Run 3, 2026-12-18 10:00 UTC: No idea picked. Nothing worth doing: No idea serves a goal"), "{text}");
        assert!(!text.contains("## Run 3"));
    }

    #[test]
    fn deleting_warns_first_and_saving_writes_the_file() {
        let home = home("delete");
        note_run(&home, &finished(1, "claude", 10, Some(1.0))).unwrap();
        note_run(&home, &finished(2, "claude", 10, Some(1.0))).unwrap();
        assert_eq!(
            delete_entry(&home, "p", 1, false).unwrap(),
            Deleted::Warn(DELETE_WARNING.into())
        );
        assert_eq!(load(&home, "p").unwrap().entries.len(), 2);
        assert_eq!(delete_entry(&home, "p", 1, true).unwrap(), Deleted::Deleted);
        assert_eq!(
            delete_entry(&home, "p", 1, true).unwrap(),
            Deleted::NotFound
        );
        let folder = home.join("picked");
        std::fs::create_dir_all(&folder).unwrap();
        let file = save_as_file(&home, "p", &folder).unwrap();
        assert_eq!(file, folder.join("XSI-LOG-p.md"));
        // One already there is never replaced.
        std::fs::write(&file, "mine").unwrap();
        let next = save_as_file(&home, "p", &folder).unwrap();
        assert_eq!(next, folder.join("XSI-LOG-p-2.md"));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "mine");
        let text = std::fs::read_to_string(next).unwrap();
        assert!(text.contains("## Run 2"));
        assert!(!text.contains("## Run 1"));
    }

    #[test]
    fn the_usual_needs_three_finished_runs_with_one_agent() {
        let mut log = Log::default();
        let entry = |r: &RunRecord| entry_of(r);
        log.entries
            .push(entry(&finished(1, "claude", 10, Some(1.0))));
        log.entries
            .push(entry(&finished(2, "claude", 30, Some(3.0))));
        assert!(usual_of(&log).is_none());
        log.entries
            .push(entry(&finished(3, "claude", 20, Some(2.0))));
        let usual = usual_of(&log).unwrap();
        assert_eq!(usual.runs, 3);
        assert_eq!(usual.work_secs, 1200.0);
        assert_eq!(usual.figure.map(|f| f.amount), Some(2.0));
        // A failed run does not count; a new agent starts over.
        let mut failed = finished(4, "claude", 50, Some(9.0));
        failed.ending.as_mut().unwrap().kind = EndKind::BrokePartway;
        log.entries.push(entry(&failed));
        assert_eq!(usual_of(&log).unwrap().work_secs, 1200.0);
        log.entries.push(entry(&finished(5, "codex", 5, None)));
        assert!(usual_of(&log).is_none());
        // A run without a figure: a time, but no figure.
        let mut log = Log::default();
        for n in 1..=3 {
            log.entries
                .push(entry(&finished(n, "codex", 10, (n != 2).then_some(1.0))));
        }
        let usual = usual_of(&log).unwrap();
        assert!(usual.figure.is_none());
    }
}
