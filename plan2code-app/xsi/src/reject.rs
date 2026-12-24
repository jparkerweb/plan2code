//! Reject a run, and put a rejected one back. A rejected run is left out at
//! the next rebuild of `XSI`; its commits are kept under `refs/xsi/`, its idea
//! is closed or kept as the person's reason says, and a branch Approve already
//! made is never touched.

use std::collections::BTreeSet;
use std::path::Path;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::git;
use crate::project_copy::CopyOf;
use crate::rebuild::{
    commits_gone, keep_commits, load_runs, order_of, save_run, stack_lock, top_order, Place,
    RunFile,
};
use crate::run::idea::{
    load_leftovers, same_text, save_leftovers, use_up, EndedIdea, EndedWhy, Leftover,
    PersonIdeaNote,
};
use crate::run::record::RunRecord;
use crate::run_log::{self, ChangeKind};
use crate::settings::{project_file, saving, ProjectSettings};
use crate::store::{read_json, write_json};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RejectReason {
    /// Never again.
    WrongIdea,
    /// Onto the person's own list, with the reason.
    BadlyBuilt,
    /// A leftover.
    NotNow,
    /// The question was skipped: as a wrong idea.
    Skipped,
}

impl RejectReason {
    pub fn words(self) -> &'static str {
        match self {
            RejectReason::WrongIdea => "Wrong idea",
            RejectReason::BadlyBuilt => "Good idea, badly built",
            RejectReason::NotNow => "Not now",
            RejectReason::Skipped => "No reason given",
        }
    }
}

/// What a rejection did, kept in `run.json` so Put back can undo it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rejection {
    pub reason: RejectReason,
    /// The idea was added to the person's list by this rejection.
    #[serde(default)]
    pub added_to_list: bool,
}

fn run_of(home: &Path, name: &str, number: u32) -> Result<RunFile, String> {
    load_runs(home, name)?
        .remove(&number)
        .ok_or_else(|| format!("There is no run {number}."))
}

/// The files a run changes; none when its commits are gone.
fn files_of(folder: &Path, run: &RunFile) -> Result<BTreeSet<String>, String> {
    if commits_gone(folder, &run.stack)? {
        return Ok(BTreeSet::new());
    }
    let out = git::git(
        folder,
        &[
            "diff",
            "--name-only",
            "--no-renames",
            "-z",
            &run.stack.base,
            &run.stack.head,
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(git::split_z(&out.stdout).into_iter().collect())
}

/// The newer runs on the stack that change the same files as `number`: named
/// to the person before they confirm a rejection.
pub fn newer_runs_touching(home: &Path, copy: &CopyOf, number: u32) -> Result<Vec<u32>, String> {
    let runs = load_runs(home, &copy.name)?;
    let run = runs
        .get(&number)
        .ok_or_else(|| format!("There is no run {number}."))?;
    let files = files_of(&copy.folder, run)?;
    let mut newer = Vec::new();
    for (other, theirs) in &runs {
        if theirs.stack.place == Place::OnStack
            && (order_of(*other, theirs), *other) > (order_of(number, run), number)
            && !files.is_disjoint(&files_of(&copy.folder, theirs)?)
        {
            newer.push(*other);
        }
    }
    newer.sort_by_key(|n| (order_of(*n, &runs[n]), *n));
    Ok(newer)
}

/// Reject run `number` for `reason`. It counts from the next rebuild.
pub fn reject(
    home: &Path,
    copy: &CopyOf,
    number: u32,
    reason: RejectReason,
    now: DateTime<Utc>,
) -> Result<(), String> {
    let _held = stack_lock();
    let mut run = run_of(home, &copy.name, number)?;
    if !matches!(run.stack.place, Place::OnStack | Place::Aside) {
        return Err(format!(
            "Run {number} cannot be rejected: it is not waiting on the XSI branch."
        ));
    }
    // Gone with a repository cloned again: there is nothing left to keep, and
    // rejecting is the way out of it.
    let gone = commits_gone(&copy.folder, &run.stack)?;
    if gone {
        run.stack
            .notes
            .push("Its commits were no longer in the repository, so none were kept.".into());
    }
    if !gone && !run.stack.head.is_empty() {
        let kept = keep_commits(
            &copy.folder,
            &copy.name,
            number,
            "rejected",
            &run.stack.head,
        )?;
        if !run.stack.kept.contains(&kept) {
            run.stack.kept.push(kept);
        }
    }
    let added_to_list = close_idea(home, &copy.name, number, reason)?;
    run.stack.place = Place::Rejected;
    run.stack.rejected = Some(Rejection {
        reason,
        added_to_list,
    });
    run.stack.aside_reason = None;
    run.stack.in_main_question = None;
    run.stack
        .notes
        .push(format!("Rejected: {}.", reason.words()));
    save_run(home, &copy.name, number, &run)?;
    // A run from before the log has no entry: the rejection still counts.
    let _ = run_log::add_change(
        home,
        &copy.name,
        number,
        ChangeKind::Rejected,
        Some(reason.words()),
        now,
    );
    Ok(())
}

/// Do to the run's idea what `reason` says. Whether it went onto the person's
/// list.
fn close_idea(home: &Path, name: &str, number: u32, reason: RejectReason) -> Result<bool, String> {
    let Some(record) = RunRecord::load(home, name, number)? else {
        return Ok(false);
    };
    let Some(idea) = record.idea.clone().filter(|i| !i.trim().is_empty()) else {
        return Ok(false);
    };
    let why = format!("Rejected in run {number}: {}.", reason.words());
    let mut leftovers = load_leftovers(home, name)?;
    let mut added = false;
    match reason {
        RejectReason::WrongIdea | RejectReason::Skipped => {
            use_up(home, name, &idea)?;
            leftovers.end_idea(EndedIdea {
                idea,
                why: if reason == RejectReason::WrongIdea {
                    EndedWhy::RejectedWrongIdea
                } else {
                    EndedWhy::RejectedNoReason
                },
                reason: why,
                run: number,
                goals: record.settings.goals.clone(),
                project_commit: record.main_commit.clone().unwrap_or_default(),
            })
        }
        RejectReason::BadlyBuilt => {
            let file = project_file(home, name);
            let _held = saving();
            let settings: Option<ProjectSettings> = read_json(&file).map_err(|e| e.to_string())?;
            if let Some(mut settings) = settings {
                if !settings.ideas.iter().any(|i| same_text(i, &idea)) {
                    settings.ideas.push(idea.clone());
                    write_json(&file, &settings).map_err(|e| e.to_string())?;
                    added = true;
                }
            }
            leftovers.person.retain(|p| !same_text(&p.idea, &idea));
            leftovers.person.push(PersonIdeaNote {
                idea,
                reason: why,
                run: number,
            });
        }
        RejectReason::NotNow => leftovers.weigh_again(Leftover {
            idea,
            goal: record.goal.clone().unwrap_or_default(),
            reason: why,
            run: number,
            cut_from: None,
        }),
    }
    save_leftovers(home, name, &leftovers)?;
    Ok(added)
}

/// Take back what the rejection did to the idea.
fn reopen_idea(home: &Path, name: &str, number: u32, done: &Rejection) -> Result<(), String> {
    let Some(idea) = RunRecord::load(home, name, number)?.and_then(|r| r.idea) else {
        return Ok(());
    };
    let mut leftovers = load_leftovers(home, name)?;
    leftovers.ended.retain(|e| {
        !(e.run == number
            && same_text(&e.idea, &idea)
            && matches!(
                e.why,
                EndedWhy::RejectedWrongIdea | EndedWhy::RejectedNoReason
            ))
    });
    match done.reason {
        RejectReason::NotNow => leftovers
            .leftovers
            .retain(|l| !(l.run == number && same_text(&l.idea, &idea))),
        RejectReason::BadlyBuilt => {
            leftovers
                .person
                .retain(|p| !(p.run == number && same_text(&p.idea, &idea)));
            let file = project_file(home, name);
            let _held = saving();
            let settings: Option<ProjectSettings> = read_json(&file).map_err(|e| e.to_string())?;
            if let Some(mut settings) = settings.filter(|_| done.added_to_list) {
                settings.ideas.retain(|i| !same_text(i, &idea));
                write_json(&file, &settings).map_err(|e| e.to_string())?;
            }
        }
        RejectReason::WrongIdea | RejectReason::Skipped => {}
    }
    save_leftovers(home, name, &leftovers)
}

/// Put a rejected run back: it waits like a set-aside run, joins the top of
/// the stack at the next rebuild when it fits and there is room, and its
/// idea's closed mark goes.
pub fn put_back(home: &Path, copy: &CopyOf, number: u32, now: DateTime<Utc>) -> Result<(), String> {
    let _held = stack_lock();
    let runs = load_runs(home, &copy.name)?;
    let mut run = runs
        .get(&number)
        .cloned()
        .ok_or_else(|| format!("There is no run {number}."))?;
    if run.stack.place != Place::Rejected {
        return Err(format!("Run {number} is not rejected."));
    }
    if commits_gone(&copy.folder, &run.stack)? {
        return Err(format!(
            "The commits of run {number} are no longer in this repository (was it cloned again?), so it cannot be put back."
        ));
    }
    if let Some(done) = run.stack.rejected.take() {
        reopen_idea(home, &copy.name, number, &done)?;
    }
    run.stack.place = Place::Aside;
    // Rejecting took back an approval: it waits to be judged again.
    run.stack.approved = false;
    run.stack.order = top_order(&runs) + 1;
    run.stack.aside_little_left = false;
    run.stack.aside_reason = Some(
        "Put back: it joins the XSI branch at the next rebuild, when it fits and there is room."
            .into(),
    );
    run.stack.notes.push("Put back.".into());
    save_run(home, &copy.name, number, &run)?;
    let _ = run_log::add_change(home, &copy.name, number, ChangeKind::PutBack, None, now);
    Ok(())
}
