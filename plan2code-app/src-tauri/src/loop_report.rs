//! The Implementation Loop's report: everything the loop did on the person's
//! behalf, across stops and resumes, until every phase is built.
//!
//! While a build is under way the report lives in `loop-reports.json` in the
//! console's folder, saved after every phase, retry and stop. It cannot live in
//! the project yet: a file there would dirty the tree, and Resume needs a clean
//! one to commit each phase. When the last phase is built it is written to
//! `specs/<feature>/LOOP-SUMMARY-<date>.md` and its entry here goes away.

use std::fs::{File, OpenOptions, TryLockError};
use std::path::Path;
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::loop_driver::{fold_key, write_atomic, Finding, Outcome};

pub const REPORTS_FILE: &str = "loop-reports.json";
/// The lock `save()` and `remove()` hold while they read, change and rename
/// `REPORTS_FILE`. A file of its own: the reports file is replaced by a
/// rename, which would leave a lock on the old one.
pub const LOCK_FILE: &str = "loop-reports.lock";
/// How long a save waits for the lock, and how often it tries.
const LOCK_WAIT: Duration = Duration::from_millis(500);
const LOCK_STEP: Duration = Duration::from_millis(10);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EntryResult {
    #[default]
    Passed,
    Stopped,
    Retried,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Assumption {
    pub task: String,
    pub note: String,
}

/// Which loop wrote an entry. Entries saved before the Review Loop existed
/// carry no kind and read as `Implementation`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EntryKind {
    #[default]
    Implementation,
    Review,
}

/// One round of a Review Loop, as its entry keeps it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RoundEntry {
    pub n: u32,
    pub critical: u32,
    pub warning: u32,
    pub suggestion: u32,
    pub fixed: Vec<String>,
    pub left_open: Vec<String>,
    pub commit: Option<String>,
    pub tests: String,
    pub started: String,
    pub ended: String,
    /// "Balanced" and so on, or empty for an agent run as launched.
    pub strength: String,
    pub retried: bool,
    /// An Implementation Loop phase's round 1 only: the titles of the phase
    /// agent's unfixed findings its fixer was also given. Listing them proves
    /// nothing about what the round itself found (`round_logic::rounds_left`).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub briefed: Vec<String>,
}

/// How the checks a phase waited on came out.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChecksResult {
    Green,
    Red,
    Canceled,
    #[default]
    Stopped,
}

impl ChecksResult {
    pub fn word(self) -> &'static str {
        match self {
            ChecksResult::Green => "green",
            ChecksResult::Red => "red",
            ChecksResult::Canceled => "canceled",
            ChecksResult::Stopped => "stopped",
        }
    }
}

/// A phase's push and wait for checks, as its entry keeps it. The wait itself
/// is never saved, so everything Continue building needs is here too.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ChecksPart {
    pub result: ChecksResult,
    pub waited_seconds: u64,
    pub branch: String,
    /// The commits the push sent.
    pub pushed: Vec<String>,
    /// "hand start <file>" or "pull request checks".
    pub source: String,
    pub run_url: String,
    pub task: String,
    pub failed_jobs: Vec<String>,
    /// A spec commit that stayed on this machine.
    pub local_commit: Option<String>,
    /// What Continue building needs to pick the wait up again.
    #[serde(flatten)]
    pub resume: ResumePart,
}

impl ChecksPart {
    /// Whether waiting on the same commit's checks leads nowhere, so commits
    /// made since are pushed instead.
    pub fn went_wrong(&self) -> bool {
        matches!(self.result, ChecksResult::Red | ChecksResult::Canceled) || self.resume.push_first
    }
}

/// Where a wait that did not end green can be picked up. Old entries have none
/// of it, and a phase whose entry has no `head` starts from its agent.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ResumePart {
    /// The commit the branch was pushed at, in full; empty when nothing was pushed.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub head: String,
    /// The workflow the task's line named.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workflow: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<u64>,
    /// When the workflow was started by hand (RFC 3339): it is not started again
    /// for the same commit.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dispatched_at: Option<String>,
    /// Nothing more is to come of the checks on `head` (they had failed, or
    /// never showed up), so commits made since go first.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub push_first: bool,
    /// They were red the last time they were read.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub red: bool,
    /// The page the stop was told on. A wait picked up again opens none of its own.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
}

/// One thing that happened to a phase, in the order it happened.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ReportEntry {
    pub kind: EntryKind,
    /// A Review Loop's rounds, in order; empty for an Implementation Loop phase.
    pub rounds: Vec<RoundEntry>,
    pub at: String,
    pub phase: u32,
    pub name: String,
    pub result: EntryResult,
    /// Why it stopped or was retried; empty for a phase that passed.
    pub line: String,
    pub commit: Option<String>,
    pub subject: String,
    pub summary: String,
    pub tests: String,
    /// Whether the phase got as far as reporting; false for a crash or a stop mid-build.
    pub reported: bool,
    pub review_ran: bool,
    pub fixed: Vec<Finding>,
    pub skipped: Vec<Finding>,
    pub left_open: Vec<Finding>,
    pub assumed: Vec<Assumption>,
    pub blocked: Vec<String>,
    pub conflicts: Vec<String>,
    pub decisions: Vec<String>,
    /// Things the app noticed that did not stop the phase (leftover Suggestions).
    pub warnings: Vec<String>,
    pub retries: u32,
    /// What the phase ran on, with Set strength per phase on: "Thrifty",
    /// "Balanced", "Best" or "Match my session" (the word a retry stepped up
    /// to, for a retry); empty with the toggle off.
    pub strength: String,
    /// The model it ran on, with the effort folded in ("sonnet, low").
    pub model: String,
    /// The push and wait, for a phase with a `Loop:` task.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checks: Option<ChecksPart>,
}

impl ReportEntry {
    /// An entry's review, tasks and decisions, from the phase's report.
    pub fn with_outcome(mut self, outcome: &Outcome) -> ReportEntry {
        self.reported = true;
        self.subject.clone_from(&outcome.subject);
        self.summary.clone_from(&outcome.summary);
        self.tests = match &outcome.tests {
            Some(t) if !t.summary.is_empty() => t.summary.clone(),
            Some(t) if t.passed => "passed".to_string(),
            Some(t) if t.ran => "failed".to_string(),
            _ => "not reported".to_string(),
        };
        if let Some(review) = &outcome.review {
            self.review_ran = review.ran;
            self.fixed.clone_from(&review.fixed);
            self.left_open.clone_from(&review.unfixed);
            if let Some(triage) = &review.triage {
                self.skipped.clone_from(&triage.skipped);
            }
        }
        self.blocked.clone_from(&outcome.tasks.blocked);
        self.conflicts.clone_from(&outcome.conflicts);
        self.decisions.clone_from(&outcome.decisions);
        for task in &outcome.tasks.assumed {
            if !self.assumed.iter().any(|a| &a.task == task) {
                self.assumed.push(Assumption {
                    task: task.clone(),
                    note: String::new(),
                });
            }
        }
        self
    }
}

/// A phase the loop marked done whose commit failed and whose mark could not be
/// taken back: it survives an app restart, so Resume can rebuild the phase.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct MarkedNotCommitted {
    pub phase: u32,
    pub file: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LoopReport {
    pub spec: String,
    pub started: String,
    pub entries: Vec<ReportEntry>,
    pub marked_not_committed: Option<MarkedNotCommitted>,
}

impl LoopReport {
    pub fn new(spec: &str, started: &str) -> LoopReport {
        LoopReport {
            spec: spec.to_string(),
            started: started.to_string(),
            entries: Vec::new(),
            marked_not_committed: None,
        }
    }

    pub fn set_marked(&mut self, phase: u32, file: &str) {
        self.marked_not_committed = Some(MarkedNotCommitted {
            phase,
            file: file.to_string(),
        });
    }

    pub fn clear_marked(&mut self) {
        self.marked_not_committed = None;
    }

    /// Keep how `phase`'s wait came out on the entry of its latest pass: the
    /// phase was committed, and recorded, before the wait began.
    pub fn note_checks(&mut self, phase: u32, part: &ChecksPart) {
        let passed = |e: &&mut ReportEntry| e.phase == phase && e.result == EntryResult::Passed;
        if let Some(entry) = self.entries.iter_mut().rev().find(passed) {
            entry.checks = Some(part.clone());
        }
    }

    /// Each phase's latest pass, by phase number.
    pub fn passed(&self) -> Vec<&ReportEntry> {
        let mut seen: Vec<&ReportEntry> = Vec::new();
        for entry in self
            .entries
            .iter()
            .filter(|e| e.result == EntryResult::Passed)
        {
            seen.retain(|e| e.phase != entry.phase);
            seen.push(entry);
        }
        seen.sort_by_key(|e| e.phase);
        seen
    }
}

// ------------------------------------------------------------- the store

fn key(project: &Path, spec: &str) -> String {
    format!("{}|{spec}", fold_key(project))
}

fn read_store(home: &Path) -> Value {
    std::fs::read_to_string(home.join(REPORTS_FILE))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .filter(|store| store["schema"].as_u64() == Some(1) && store["reports"].is_object())
        .unwrap_or_else(|| json!({ "schema": 1, "reports": {} }))
}

/// The report under way for this spec, if a build of it has not finished.
pub fn load(home: &Path, project: &Path, spec: &str) -> Option<LoopReport> {
    let store = read_store(home);
    serde_json::from_value(store["reports"].get(key(project, spec))?.clone()).ok()
}

/// The exclusive lock on `LOCK_FILE`, tried for up to `LOCK_WAIT` in small
/// steps; `None` when it cannot be had or the lock file cannot be made, and the
/// caller then writes as it would with no lock at all. Freed when dropped.
fn take_lock(home: &Path) -> Option<File> {
    let file = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(home.join(LOCK_FILE))
        .ok()?;
    let deadline = Instant::now() + LOCK_WAIT;
    loop {
        match file.try_lock() {
            Ok(()) => return Some(file),
            Err(TryLockError::WouldBlock) if Instant::now() < deadline => thread::sleep(LOCK_STEP),
            Err(_) => return None,
        }
    }
}

/// `change` run under the lock, when it can be had.
fn locked<T>(home: &Path, change: impl FnOnce() -> T) -> T {
    let held = take_lock(home);
    let out = change();
    if let Some(file) = held {
        let _ = file.unlock();
    }
    out
}

pub fn save(home: &Path, project: &Path, report: &LoopReport) -> Result<(), String> {
    locked(home, || {
        let mut store = read_store(home);
        store["reports"][key(project, &report.spec)] = json!(report);
        write_atomic(&home.join(REPORTS_FILE), &store.to_string())
    })
}

pub fn remove(home: &Path, project: &Path, spec: &str) -> Result<(), String> {
    locked(home, || {
        let mut store = read_store(home);
        let gone = store["reports"]
            .as_object_mut()
            .and_then(|all| all.remove(&key(project, spec)));
        if gone.is_none() {
            return Ok(());
        }
        write_atomic(&home.join(REPORTS_FILE), &store.to_string())
    })
}

// ------------------------------------------------------ the phase file

/// The `[?]` tasks in a phase file and their `Assumed:` notes: on the task's own
/// line or on an indented line under it.
pub fn assumptions_in(phase_text: &str) -> Vec<Assumption> {
    let mut found: Vec<Assumption> = Vec::new();
    let mut open = false;
    for line in phase_text.lines() {
        let trimmed = line.trim_start();
        let indented = trimmed.len() < line.len();
        if let Some(rest) = trimmed.strip_prefix("- [?]") {
            found.push(Assumption {
                task: task_id(rest),
                note: note_in(rest).unwrap_or_default(),
            });
            open = true;
        } else if !indented {
            open = false;
        } else if open {
            if let (Some(last), Some(note)) = (found.last_mut(), note_in(trimmed)) {
                if last.note.is_empty() {
                    last.note = note;
                }
            }
        }
    }
    found
}

fn note_in(text: &str) -> Option<String> {
    let (_, note) = text.split_once("Assumed:")?;
    let note = note.trim().trim_end_matches("**").trim();
    (!note.is_empty()).then(|| note.to_string())
}

/// `2.4` from ` **Task 2.4:** Do it`; the line itself when it names no task.
fn task_id(rest: &str) -> String {
    let id = rest.split_once("Task ").and_then(|(_, after)| {
        let id: String = after
            .chars()
            .take_while(|c| c.is_ascii_digit() || *c == '.')
            .collect();
        (!id.is_empty()).then(|| id.trim_end_matches('.').to_string())
    });
    id.unwrap_or_else(|| rest.trim().to_string())
}

// ----------------------------------------------------------- the markdown

fn cell(text: &str) -> String {
    text.replace('|', "\\|").replace(['\r', '\n'], " ")
}

fn finding_line(f: &Finding) -> String {
    let file = if f.file.is_empty() {
        String::new()
    } else {
        format!(" (`{}`)", cell(&f.file))
    };
    format!("- {}: {}{file}", f.level.word(), cell(&f.title))
}

fn section(md: &mut String, title: &str, lines: &[String], none: &str) {
    md.push_str(&format!("\n**{title}**\n\n"));
    if lines.is_empty() {
        md.push_str(none);
        md.push('\n');
    } else {
        md.push_str(&lines.join("\n"));
        md.push('\n');
    }
}

/// "14 minutes", for how long a wait took.
fn waited(seconds: u64) -> String {
    match seconds / 60 {
        0 => "less than a minute".to_string(),
        1 => "1 minute".to_string(),
        n => format!("{n} minutes"),
    }
}

/// A phase's push and wait: what was sent, what ran, and how it came out.
fn checks_markdown(md: &mut String, c: &ChecksPart) {
    let commits: Vec<String> = c.pushed.iter().map(|sha| format!("`{sha}`")).collect();
    let pushed = if commits.is_empty() {
        "nothing".to_string()
    } else {
        commits.join(", ")
    };
    let mut lines = vec![
        format!("- Branch: `{}`, pushed: {pushed}", cell(&c.branch)),
        format!("- Source: {}", cell(&c.source)),
    ];
    if !c.run_url.is_empty() {
        lines.push(format!("- Run: {}", cell(&c.run_url)));
    }
    let ticked = if c.result == ChecksResult::Green {
        "ticked"
    } else {
        "left open"
    };
    lines.push(format!("- Task {}: {ticked}", cell(&c.task)));
    if !c.failed_jobs.is_empty() {
        lines.push(format!(
            "- Failed jobs: {}",
            cell(&c.failed_jobs.join(", "))
        ));
    }
    if let Some(sha) = &c.local_commit {
        lines.push(format!(
            "- The spec commit {sha} is on this computer only; it goes up with your next push."
        ));
    }
    md.push_str(&format!(
        "\n**Checks:** {} after {}\n\n{}\n",
        c.result.word(),
        waited(c.waited_seconds),
        lines.join("\n")
    ));
}

/// The Checks column's cell: the result, linked to its run; blank for a phase
/// that waited on none.
fn checks_cell(checks: Option<&ChecksPart>) -> String {
    match checks {
        None => String::new(),
        Some(c) if c.run_url.is_empty() => c.result.word().to_string(),
        Some(c) => format!("[{}]({})", c.result.word(), cell(&c.run_url)),
    }
}

fn entry_markdown(md: &mut String, e: &ReportEntry) {
    let word = match e.result {
        EntryResult::Passed => "built",
        EntryResult::Stopped => "stopped",
        EntryResult::Retried => "retried",
    };
    md.push_str(&format!(
        "\n### Phase {}: {} ({word}, {})\n\n",
        e.phase,
        cell(&e.name),
        e.at
    ));
    if !e.line.is_empty() {
        md.push_str(&format!("{}\n\n", cell(&e.line)));
    }
    if let Some(commit) = &e.commit {
        md.push_str(&format!("- Commit: `{commit}` {}\n", cell(&e.subject)));
    } else if e.result == EntryResult::Passed {
        md.push_str("- Commit: not committed\n");
    }
    if !e.strength.is_empty() {
        let on = if e.model.is_empty() {
            e.strength.clone()
        } else {
            format!("{} ({})", e.strength, e.model)
        };
        md.push_str(&format!("- Ran on: {}\n", cell(&on)));
    }
    if e.retries > 0 {
        md.push_str(&format!("- Retries: {}\n", e.retries));
    }
    if let Some(last) = e.rounds.last() {
        // The same rule the judge reads, so this line agrees with the stop line.
        let lists: Vec<crate::round_logic::RoundLists> = e
            .rounds
            .iter()
            .map(|r| crate::round_logic::RoundLists {
                critical: r.critical,
                warning: r.warning,
                fixed: r.fixed.iter().map(String::as_str).collect(),
                unfixed: r.left_open.iter().map(String::as_str).collect(),
                briefed: r.briefed.iter().map(String::as_str).collect(),
            })
            .collect();
        let left = crate::round_logic::rounds_left(&lists);
        let (critical, warning) = (left.critical, left.warning);
        let unchecked = match last.fixed.len() {
            0 => String::new(),
            1 => "; the last round's 1 fix was not re-checked".to_string(),
            n => format!("; the last round's {n} fixes were not re-checked"),
        };
        md.push_str(&format!(
            "- Extra review rounds: {} (left after: {critical} Critical, {warning} Warning{unchecked})\n",
            e.rounds.len(),
        ));
        for round in &e.rounds {
            md.push_str(&format!(
                "  - Round {}: {} Critical, {} Warning found, {} fixed\n",
                round.n,
                round.critical,
                round.warning,
                round.fixed.len()
            ));
        }
    }
    if !e.warnings.is_empty() {
        let notes: Vec<String> = e.warnings.iter().map(|w| cell(w)).collect();
        md.push_str(&format!("- Warnings: {}\n", notes.join("; ")));
    }
    if !e.reported {
        // A wait picked up again runs no agent, so there is no report to miss.
        if e.checks.is_none() {
            md.push_str(
                "- The agent ended before reporting, so its review and decisions are unknown.\n",
            );
        }
    } else {
        md.push_str(&format!("- Summary: {}\n", cell(&e.summary)));
        md.push_str(&format!("- Tests: {}\n", cell(&e.tests)));
    }
    if !e.blocked.is_empty() {
        md.push_str(&format!("- Blocked tasks: {}\n", e.blocked.join(", ")));
    }
    for conflict in &e.conflicts {
        md.push_str(&format!("- Spec conflict: {}\n", cell(conflict)));
    }
    if let Some(checks) = &e.checks {
        checks_markdown(md, checks);
    }
    let assumed: Vec<String> = e
        .assumed
        .iter()
        .map(|a| {
            let note = if a.note.is_empty() {
                "(no note in the phase file)"
            } else {
                &a.note
            };
            format!("- Task {}: {}", cell(&a.task), cell(note))
        })
        .collect();
    if e.reported || !assumed.is_empty() {
        section(md, "Assumptions it made", &assumed, "None.");
    }
    if !e.reported {
        return;
    }
    let decisions: Vec<String> = e
        .decisions
        .iter()
        .map(|d| format!("- {}", cell(d)))
        .collect();
    section(
        md,
        "Other decisions it reported",
        &decisions,
        "None reported.",
    );
    if !e.review_ran {
        md.push_str("\n**Review:** did not run.\n");
        return;
    }
    let fixed: Vec<String> = e.fixed.iter().map(finding_line).collect();
    section(md, "Findings it fixed", &fixed, "None.");
    let skipped: Vec<String> = e
        .skipped
        .iter()
        .map(|f| {
            format!(
                "{}: {}",
                finding_line(f),
                cell(f.reason.as_deref().unwrap_or("(no reason given)"))
            )
        })
        .collect();
    section(md, "Findings it chose not to fix", &skipped, "None.");
    let left: Vec<String> = e.left_open.iter().map(finding_line).collect();
    section(md, "Findings left open", &left, "None.");
}

/// The report's body: the table of phases and every entry, oldest first.
pub fn body_markdown(report: &LoopReport) -> String {
    let mut md = String::from(
        "Everything below comes from each phase's report, as its agent wrote it, except the \
         task marks, the quick check and the commits, which the app checked or made itself. \
         An agent can only report the decisions it noticed making.\n",
    );
    let passed = report.passed();
    if !passed.is_empty() {
        let any_checks = passed.iter().any(|e| e.checks.is_some());
        let (heading, rule) = if any_checks {
            (" Checks |", " --- |")
        } else {
            ("", "")
        };
        md.push_str(&format!(
            "\n## Phases\n\n| Phase | Commit | Subject | Fixed | Not fixed | Left open | Assumed | Other decisions | Retries |{heading}\n| --- | --- | --- | --- | --- | --- | --- | --- | --- |{rule}\n",
        ));
        for e in &passed {
            let checks = if any_checks {
                format!(" {} |", checks_cell(e.checks.as_ref()))
            } else {
                String::new()
            };
            md.push_str(&format!(
                "| Phase {}: {} | {} | {} | {} | {} | {} | {} | {} | {} |{checks}\n",
                e.phase,
                cell(&e.name),
                e.commit.as_deref().unwrap_or("not committed"),
                cell(&e.subject),
                e.fixed.len(),
                e.skipped.len(),
                e.left_open.len(),
                e.assumed.len(),
                e.decisions.len(),
                e.retries,
            ));
        }
    }
    md.push_str("\n## What happened, in order\n");
    if report.entries.is_empty() {
        md.push_str("\nNo phase has finished or stopped yet.\n");
    }
    for entry in &report.entries {
        entry_markdown(&mut md, entry);
    }
    md
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::loop_driver::FixLevel;

    fn finding(title: &str, reason: Option<&str>) -> Finding {
        Finding {
            level: FixLevel::Warning,
            title: title.into(),
            file: "src/y.js".into(),
            reason: reason.map(str::to_string),
        }
    }

    fn entry(phase: u32, result: EntryResult) -> ReportEntry {
        ReportEntry {
            at: "2026-11-01 10:00".into(),
            phase,
            name: format!("P{phase}"),
            result,
            ..ReportEntry::default()
        }
    }

    #[test]
    fn the_store_keeps_a_report_per_project_and_spec_until_it_is_removed() {
        let home = std::env::temp_dir().join(format!("plan2code-report-{}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        let (a, b) = (Path::new("C:/one"), Path::new("C:/two"));
        assert_eq!(load(&home, a, "specs/x"), None);
        let mut report = LoopReport::new("specs/x", "2026-11-01 10:00");
        report.entries.push(entry(1, EntryResult::Passed));
        save(&home, a, &report).unwrap();
        save(&home, b, &LoopReport::new("specs/x", "later")).unwrap();
        assert_eq!(load(&home, a, "specs/x").unwrap(), report);
        assert_eq!(load(&home, a, "specs/other"), None);
        remove(&home, a, "specs/x").unwrap();
        assert_eq!(load(&home, a, "specs/x"), None);
        assert_eq!(load(&home, b, "specs/x").unwrap().started, "later");
        remove(&home, a, "specs/x").unwrap();
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn a_broken_store_reads_as_empty_and_is_replaced() {
        let home =
            std::env::temp_dir().join(format!("plan2code-report-bad-{}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join(REPORTS_FILE), "not json").unwrap();
        assert_eq!(load(&home, Path::new("C:/one"), "specs/x"), None);
        let report = LoopReport::new("specs/x", "now");
        save(&home, Path::new("C:/one"), &report).unwrap();
        assert_eq!(load(&home, Path::new("C:/one"), "specs/x").unwrap(), report);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn assumptions_come_from_the_task_line_or_the_line_under_it() {
        let text = "# Phase 2\n\n- [x] **Task 2.1:** Done\n  - Assumed: not this one\n- [?] **Task 2.2:** Pick a store\n  - Test: through the route\n  - Assumed: SQLite, since the spec names no store\n- [?] **Task 2.3:** Pick a port. Assumed: 8080\n- [?] **Task 2.4:** No note\n\n## Notes\n\nAssumed: not under a task\n";
        assert_eq!(
            assumptions_in(text),
            vec![
                Assumption {
                    task: "2.2".into(),
                    note: "SQLite, since the spec names no store".into()
                },
                Assumption {
                    task: "2.3".into(),
                    note: "8080".into()
                },
                Assumption {
                    task: "2.4".into(),
                    note: String::new()
                },
            ]
        );
    }

    #[test]
    fn the_report_lists_every_kind_of_decision_with_its_reason() {
        let mut report = LoopReport::new("specs/x", "2026-11-01 10:00");
        let mut built = entry(2, EntryResult::Passed);
        built.reported = true;
        built.review_ran = true;
        built.commit = Some("a1b2c3d".into());
        built.subject = "Add | the driver".into();
        built.summary = "Built it".into();
        built.tests = "14 pass".into();
        built.fixed.push(finding("Null check", None));
        built
            .skipped
            .push(finding("Rename", Some("Outside this phase")));
        built.left_open.push(finding("Name the timer", None));
        built.assumed.push(Assumption {
            task: "2.2".into(),
            note: "SQLite".into(),
        });
        built.assumed.push(Assumption {
            task: "2.3".into(),
            note: String::new(),
        });
        built
            .decisions
            .push("Kept the old route for callers".into());
        built.retries = 1;
        report.entries.push(built);
        let md = body_markdown(&report);
        assert!(
            md.contains("| Phase 2: P2 | a1b2c3d | Add \\| the driver | 1 | 1 | 1 | 2 | 1 | 1 |")
        );
        assert!(md.contains("- warning: Null check (`src/y.js`)"));
        assert!(md.contains("- warning: Rename (`src/y.js`): Outside this phase"));
        assert!(md.contains("- warning: Name the timer (`src/y.js`)"));
        assert!(md.contains("- Task 2.2: SQLite"));
        assert!(md.contains("- Task 2.3: (no note in the phase file)"));
        assert!(md.contains("- Kept the old route for callers"));
        assert!(md.contains("- Tests: 14 pass"));
        assert!(md.contains("- Retries: 1"));
        assert!(!md.contains('\u{2014}'));
    }

    #[test]
    fn a_phase_that_never_reported_says_so_and_keeps_what_the_file_shows() {
        let mut report = LoopReport::new("specs/x", "2026-11-01 10:00");
        let mut stopped = entry(3, EntryResult::Stopped);
        stopped.line = "Phase 3 stopped: the agent crashed".into();
        stopped.assumed.push(Assumption {
            task: "3.1".into(),
            note: "Port 8080".into(),
        });
        report.entries.push(stopped);
        let md = body_markdown(&report);
        assert!(md.contains("Phase 3 stopped: the agent crashed"));
        assert!(md.contains("its review and decisions are unknown"));
        assert!(md.contains("- Task 3.1: Port 8080"));
        assert!(!md.contains("Findings it fixed"));
    }

    #[test]
    fn a_later_pass_is_the_phases_row_and_earlier_attempts_stay_in_the_story() {
        let mut report = LoopReport::new("specs/x", "2026-11-01 10:00");
        report.entries.push(entry(1, EntryResult::Stopped));
        let mut first = entry(1, EntryResult::Passed);
        first.subject = "first".into();
        report.entries.push(first);
        report.entries.push(entry(2, EntryResult::Passed));
        let mut again = entry(1, EntryResult::Passed);
        again.subject = "again".into();
        report.entries.push(again);
        let passed = report.passed();
        assert_eq!(passed.len(), 2);
        assert_eq!(passed[0].phase, 1);
        assert_eq!(passed[0].subject, "again");
        assert_eq!(passed[1].phase, 2);
        assert_eq!(body_markdown(&report).matches("### Phase 1").count(), 3);
    }

    #[test]
    fn warnings_show_under_the_phase_and_an_old_store_loads_without_them() {
        let mut e = entry(2, EntryResult::Passed);
        e.warnings = vec!["2 Suggestions left unfixed".into(), "a | b".into()];
        let mut report = LoopReport::new("specs/x", "2026-11-01 10:00");
        report.entries.push(e);
        let md = body_markdown(&report);
        assert!(
            md.contains("- Warnings: 2 Suggestions left unfixed; a \\| b"),
            "{md}"
        );
        let mut report = LoopReport::new("specs/x", "2026-11-01 10:00");
        report.entries.push(entry(3, EntryResult::Passed));
        assert!(!body_markdown(&report).contains("Warnings"));
        let old: ReportEntry = serde_json::from_str(r#"{"phase":4,"name":"P4"}"#).unwrap();
        assert!(old.warnings.is_empty());
    }

    #[test]
    fn a_phase_line_says_what_it_ran_on_and_an_old_store_says_nothing() {
        let mut thrifty = entry(2, EntryResult::Passed);
        thrifty.strength = "Thrifty".into();
        thrifty.model = "sonnet, low".into();
        let mut matched = entry(3, EntryResult::Passed);
        matched.strength = "Match my session".into();
        matched.model = "opus".into();
        let mut bare = entry(4, EntryResult::Passed);
        bare.strength = "Best".into();
        let mut report = LoopReport::new("specs/x", "2026-11-01 10:00");
        report.entries = vec![thrifty, matched, bare, entry(5, EntryResult::Passed)];
        let md = body_markdown(&report);
        assert!(md.contains("- Ran on: Thrifty (sonnet, low)"), "{md}");
        assert!(md.contains("- Ran on: Match my session (opus)"), "{md}");
        assert!(
            md.contains(
                "- Ran on: Best
"
            ),
            "{md}"
        );
        assert_eq!(md.matches("Ran on").count(), 3, "toggle off adds nothing");
        let old: ReportEntry = serde_json::from_str(r#"{"phase":4,"name":"P4"}"#).unwrap();
        assert!(old.strength.is_empty() && old.model.is_empty());
    }

    // ------------------------------------------------ pins, box off

    #[test]
    fn the_body_of_a_passed_and_a_stopped_phase_reads_as_before() {
        let mut report = LoopReport::new("specs/x", "2026-11-01 10:00");
        let mut built = entry(1, EntryResult::Passed);
        built.reported = true;
        built.review_ran = true;
        built.commit = Some("abc1234".into());
        built.subject = "Add votes".into();
        built.summary = "Built it".into();
        built.tests = "14 pass".into();
        let mut stopped = entry(2, EntryResult::Stopped);
        stopped.line = "Phase 2 stopped: the agent crashed".into();
        report.entries = vec![built, stopped];
        assert_eq!(
            body_markdown(&report),
            concat!(
                "Everything below comes from each phase's report, as its agent wrote it, except the ",
                "task marks, the quick check and the commits, which the app checked or made itself. ",
                "An agent can only report the decisions it noticed making.\n",
                "\n## Phases\n\n",
                "| Phase | Commit | Subject | Fixed | Not fixed | Left open | Assumed | Other decisions | Retries |\n",
                "| --- | --- | --- | --- | --- | --- | --- | --- | --- |\n",
                "| Phase 1: P1 | abc1234 | Add votes | 0 | 0 | 0 | 0 | 0 | 0 |\n",
                "\n## What happened, in order\n",
                "\n### Phase 1: P1 (built, 2026-11-01 10:00)\n\n",
                "- Commit: `abc1234` Add votes\n",
                "- Summary: Built it\n",
                "- Tests: 14 pass\n",
                "\n**Assumptions it made**\n\nNone.\n",
                "\n**Other decisions it reported**\n\nNone reported.\n",
                "\n**Findings it fixed**\n\nNone.\n",
                "\n**Findings it chose not to fix**\n\nNone.\n",
                "\n**Findings left open**\n\nNone.\n",
                "\n### Phase 2: P2 (stopped, 2026-11-01 10:00)\n\n",
                "Phase 2 stopped: the agent crashed\n\n",
                "- The agent ended before reporting, so its review and decisions are unknown.\n",
            )
        );
    }

    #[test]
    fn an_entry_written_without_checks_reads_and_writes_back_without_them() {
        let text = r#"{"kind":"implementation","rounds":[],"at":"2026-11-01 10:00","phase":1,"name":"P1","result":"passed","line":"","commit":"abc1234","subject":"Add votes","summary":"Built it","tests":"14 pass","reported":true,"reviewRan":true,"fixed":[],"skipped":[],"leftOpen":[],"assumed":[],"blocked":[],"conflicts":[],"decisions":[],"warnings":[],"retries":0,"strength":"","model":""}"#;
        let entry: ReportEntry = serde_json::from_str(text).unwrap();
        let back = serde_json::to_value(&entry).unwrap();
        assert!(back.get("checks").is_none(), "{back}");
        assert_eq!(back, serde_json::from_str::<Value>(text).unwrap());
    }

    #[test]
    fn a_checks_part_goes_round_through_the_store_shape() {
        let mut built = entry(7, EntryResult::Stopped);
        built.checks = Some(ChecksPart {
            result: ChecksResult::Red,
            waited_seconds: 840,
            branch: "feature/x".into(),
            pushed: vec!["abc1234".into()],
            source: "hand start app.yml".into(),
            run_url: "https://github.com/o/r/actions/runs/1".into(),
            task: "7.3".into(),
            failed_jobs: vec!["windows".into()],
            local_commit: Some("def5678".into()),
            ..ChecksPart::default()
        });
        let value = serde_json::to_value(&built).unwrap();
        assert_eq!(value["checks"]["result"], "red");
        assert_eq!(value["checks"]["waitedSeconds"], 840);
        assert_eq!(value["checks"]["failedJobs"], json!(["windows"]));
        assert_eq!(value["checks"]["localCommit"], "def5678");
        assert_eq!(serde_json::from_value::<ReportEntry>(value).unwrap(), built);
        let bare: ChecksPart = serde_json::from_str("{}").unwrap();
        assert_eq!(bare.result, ChecksResult::Stopped);
    }

    #[test]
    fn a_green_and_a_red_wait_read_as_a_checks_block_and_a_linked_column() {
        let url = "https://github.com/o/r/actions/runs/1";
        let passed = |phase: u32, checks: Option<ChecksPart>| ReportEntry {
            reported: true,
            checks,
            ..entry(phase, EntryResult::Passed)
        };
        let green = ChecksPart {
            result: ChecksResult::Green,
            waited_seconds: 14 * 60 + 20,
            branch: "feature/x".into(),
            pushed: vec!["abc1234".into(), "bcd2345".into()],
            source: "hand start app.yml".into(),
            run_url: url.into(),
            task: "1.3".into(),
            local_commit: Some("def5678".into()),
            ..ChecksPart::default()
        };
        let red = ChecksPart {
            result: ChecksResult::Red,
            waited_seconds: 60,
            source: "pull request checks".into(),
            task: "3.2".into(),
            failed_jobs: vec!["app (windows-latest)".into(), "lint".into()],
            local_commit: None,
            ..green.clone()
        };
        let mut report = LoopReport::new("specs/x", "2026-11-01 10:00");
        report.entries = vec![
            passed(1, Some(green)),
            passed(2, None),
            passed(3, None),
            // Stopped in a wait picked up again: no agent ran.
            ReportEntry {
                checks: Some(red.clone()),
                ..entry(3, EntryResult::Stopped)
            },
        ];
        report.note_checks(3, &red);
        let md = body_markdown(&report);
        assert!(
            md.contains(&format!(
                "\n**Checks:** green after 14 minutes\n\n\
                 - Branch: `feature/x`, pushed: `abc1234`, `bcd2345`\n\
                 - Source: hand start app.yml\n\
                 - Run: {url}\n\
                 - Task 1.3: ticked\n\
                 - The spec commit def5678 is on this computer only; it goes up with your next push.\n"
            )),
            "{md}"
        );
        let block = format!(
            "\n**Checks:** red after 1 minute\n\n\
             - Branch: `feature/x`, pushed: `abc1234`, `bcd2345`\n\
             - Source: pull request checks\n\
             - Run: {url}\n\
             - Task 3.2: left open\n\
             - Failed jobs: app (windows-latest), lint\n"
        );
        assert_eq!(md.matches(&block).count(), 2, "{md}");
        assert!(!md.contains("ended before reporting"), "{md}");
        let rows: Vec<&str> = md.lines().filter(|l| l.starts_with("| ")).collect();
        assert!(rows[0].ends_with("| Retries | Checks |"), "{md}");
        assert_eq!(rows[1].matches("---").count(), 10);
        assert!(
            rows[2].ends_with(&format!("| 0 | [green]({url}) |")),
            "{md}"
        );
        assert!(rows[3].ends_with("| 0 |  |"), "{md}");
        assert!(rows[4].ends_with(&format!("| 0 | [red]({url}) |")), "{md}");
    }

    #[test]
    fn what_continue_needs_is_saved_beside_the_checks_and_an_old_part_has_none() {
        let part = ChecksPart {
            task: "7.3".into(),
            resume: ResumePart {
                head: "a".repeat(40),
                workflow: Some("app.yml".into()),
                run_id: Some(7),
                dispatched_at: Some("2026-12-18T10:00:00+00:00".into()),
                push_first: true,
                red: true,
                session: Some("s1".into()),
            },
            ..ChecksPart::default()
        };
        let value = serde_json::to_value(&part).unwrap();
        assert_eq!(value["dispatchedAt"], "2026-12-18T10:00:00+00:00");
        assert_eq!(value["runId"], 7);
        assert_eq!(serde_json::from_value::<ChecksPart>(value).unwrap(), part);
        let old: ChecksPart = serde_json::from_str(r#"{"result":"red","task":"7.3"}"#).unwrap();
        assert_eq!(old.resume, ResumePart::default());
    }

    // ------------------------------------------------ the lock

    /// A fresh console home for one lock test.
    fn lock_home(name: &str) -> std::path::PathBuf {
        let home = std::env::temp_dir().join(format!(
            "plan2code-report-lock-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        home
    }

    #[test]
    fn two_loops_saving_at_once_lose_no_entry() {
        let home = lock_home("two");
        let project = Path::new("C:/one");
        let writers: Vec<_> = ["specs/a", "specs/b"]
            .into_iter()
            .map(|spec| {
                let home = home.clone();
                std::thread::spawn(move || {
                    let mut report = LoopReport::new(spec, "2026-12-17 10:00");
                    for n in 0..50 {
                        report.entries.push(entry(n, EntryResult::Passed));
                        save(&home, project, &report).unwrap();
                        // Its turn for the other: no loop saves without a pause.
                        thread::sleep(LOCK_STEP * 2);
                    }
                })
            })
            .collect();
        for writer in writers {
            writer.join().unwrap();
        }
        for spec in ["specs/a", "specs/b"] {
            let saved = load(&home, project, spec).expect("its report");
            assert_eq!(saved.entries.len(), 50, "{spec}");
            let phases: Vec<u32> = saved.entries.iter().map(|e| e.phase).collect();
            assert_eq!(phases, (0..50).collect::<Vec<_>>(), "{spec}");
        }
        assert!(home.join(LOCK_FILE).is_file());
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn a_held_lock_delays_a_save_by_at_most_half_a_second_and_the_entry_is_still_written() {
        let home = lock_home("held");
        let project = Path::new("C:/one");
        let held = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(false)
            .open(home.join(LOCK_FILE))
            .unwrap();
        held.try_lock().expect("the test holds the lock");
        let mut report = LoopReport::new("specs/x", "2026-12-17 10:00");
        report.entries.push(entry(3, EntryResult::Passed));
        let began = Instant::now();
        save(&home, project, &report).unwrap();
        let waited = began.elapsed();
        assert!(
            waited >= Duration::from_millis(400),
            "the save waited for the lock first: {waited:?}"
        );
        assert!(
            waited < Duration::from_millis(1500),
            "the save gave up waiting after half a second: {waited:?}"
        );
        assert_eq!(load(&home, project, "specs/x").unwrap(), report);
        // remove() waits the same way, then writes.
        let began = Instant::now();
        remove(&home, project, "specs/x").unwrap();
        assert!(began.elapsed() < Duration::from_millis(1500));
        assert_eq!(load(&home, project, "specs/x"), None);
        held.unlock().unwrap();
        // Free again: no wait.
        let began = Instant::now();
        save(&home, project, &report).unwrap();
        assert!(began.elapsed() < Duration::from_millis(400));
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn a_lock_file_that_cannot_be_made_still_saves_as_before() {
        let home = lock_home("unmade");
        let project = Path::new("C:/one");
        // A folder where the lock file goes: it can never be opened as a file.
        std::fs::create_dir_all(home.join(LOCK_FILE)).unwrap();
        let mut report = LoopReport::new("specs/x", "2026-12-17 10:00");
        report.entries.push(entry(1, EntryResult::Passed));
        save(&home, project, &report).unwrap();
        assert_eq!(load(&home, project, "specs/x").unwrap(), report);
        remove(&home, project, "specs/x").unwrap();
        assert_eq!(load(&home, project, "specs/x"), None);
        let _ = std::fs::remove_dir_all(&home);
    }
}
