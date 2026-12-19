//! How a run ends (Phase 9). There are seven endings, each named as the log
//! names it and each with what becomes of the idea, as in the table of
//! "Limits and failed runs". [`end`] is the only way a run ends: it takes
//! failed work off the branch (finished phases included) and keeps it under
//! `refs/xsi/`, saves the files and the answers, decides the idea, closes the
//! log entry, frees the run's place and tells the line.

use std::path::Path;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use super::idea::{load_leftovers, same_text, save_leftovers, EndedIdea, EndedWhy, Leftover};
use super::record::{Ending, RunRecord};
use super::steps::{last_commit_message, save_spec_copy};
use crate::git;
use crate::line::LineBook;
use crate::project_check::BRANCH;
use crate::project_copy::{save_unfinished, CopyOf};
use crate::rebuild::{join_stack, keep_commits, load_runs, save_run, Place};
use crate::repair::RunCommits;

/// The seven ways a run can end.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EndKind {
    /// On the branch, waiting to be judged.
    Finished,
    /// No idea passed the tests.
    NothingWorthDoing,
    /// Still too long after one cut, or no useful first piece.
    TooBig,
    /// Setup failed, or main does not build.
    CouldNotStart,
    /// A step failed for good, or the time limit ran out. Runs saved before
    /// Phase 9 named it `failed`.
    #[serde(alias = "failed")]
    BrokePartway,
    /// 24 hours of waiting ran out.
    CutOff,
    /// The person pressed Stop.
    StoppedByYou,
}

impl EndKind {
    /// The ending's name, as the log shows it.
    pub fn words(self) -> &'static str {
        match self {
            EndKind::Finished => "Finished",
            EndKind::NothingWorthDoing => "Nothing worth doing",
            EndKind::TooBig => "Too big",
            EndKind::CouldNotStart => "Could not start",
            EndKind::BrokePartway => "Broke partway",
            EndKind::CutOff => "Cut off",
            EndKind::StoppedByYou => "Stopped by you",
        }
    }

    /// Every ending, in the table's order.
    pub const ALL: [EndKind; 7] = [
        EndKind::Finished,
        EndKind::NothingWorthDoing,
        EndKind::TooBig,
        EndKind::CouldNotStart,
        EndKind::BrokePartway,
        EndKind::CutOff,
        EndKind::StoppedByYou,
    ];

    /// The work of a run that ends so leaves the branch. Only a finished run
    /// stays on it.
    pub fn takes_work_off(self) -> bool {
        self != EndKind::Finished
    }
}

/// The person's answer after pressing Stop.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StopAnswer {
    /// It carries on from the last finished step, when asked, for up to 24
    /// hours; then it ends as Not now.
    CarryOnLater,
    /// Never again.
    WrongIdea,
    /// A leftover. No answer, or a skipped one, means this.
    NotNow,
}

/// What becomes of the run's idea.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IdeaFate {
    /// Approve or Reject decide it later.
    Judged,
    /// No idea was used.
    NoneUsed,
    /// As one that did not pass the tests.
    DidNotPass,
    /// One more try, from the beginning, with a note on why it broke.
    OneMoreTry,
    /// It keeps its second try: it is weighed again like a leftover.
    KeepsItsTry,
    /// Never again.
    NeverAgain,
    /// A leftover.
    Leftover,
}

/// The idea's fate for an ending; Stopped by you goes by the answer.
pub fn idea_fate(kind: EndKind, answer: Option<StopAnswer>) -> IdeaFate {
    match kind {
        EndKind::Finished => IdeaFate::Judged,
        EndKind::NothingWorthDoing | EndKind::CouldNotStart => IdeaFate::NoneUsed,
        EndKind::TooBig => IdeaFate::DidNotPass,
        EndKind::BrokePartway => IdeaFate::OneMoreTry,
        EndKind::CutOff => IdeaFate::KeepsItsTry,
        EndKind::StoppedByYou => match answer {
            Some(StopAnswer::WrongIdea) => IdeaFate::NeverAgain,
            // Carry on later that ran out is Not now.
            _ => IdeaFate::Leftover,
        },
    }
}

/// Where a run ends: XSI's folder, the project's copy, and the line.
pub struct EndPlace<'a> {
    pub home: &'a Path,
    /// The copy, when it was made. `None` for a run that never got one.
    pub copy: Option<&'a CopyOf>,
    pub line: Option<&'a LineBook>,
}

/// The run's commits that end up kept under `refs/xsi/`, its unfinished
/// files among them, and the branch moved back to where the run began.
fn take_work_off(place: &EndPlace, record: &mut RunRecord, kind: EndKind) -> Result<(), String> {
    let Some(copy) = place.copy else {
        return Ok(());
    };
    let path = copy.path();
    if !path.join(".git").exists() {
        return Ok(());
    }
    let word = match kind {
        EndKind::StoppedByYou => "stopped",
        EndKind::CutOff => "cut-off",
        _ => "failed",
    };
    let run = record.number.to_string();
    // The files no step finished: kept, never lost.
    if let Some(saved) = save_unfinished(copy, &run)? {
        if !record.kept.contains(&saved) {
            record.kept.push(saved);
        }
    }
    let Some(base) = record
        .build
        .base
        .clone()
        .or_else(|| record.branch_at.clone())
    else {
        return Ok(());
    };
    let branch = format!("refs/heads/{BRANCH}");
    let head =
        git::text(&path, &["rev-parse", "--verify", "-q", &branch]).map_err(|e| e.to_string())?;
    if head != base {
        let kept = keep_commits(&copy.folder, &copy.name, record.number, word, &head)?;
        if !record.kept.contains(&kept) {
            record.kept.push(kept);
        }
        // Moved only from where it is, so a branch someone else moved meanwhile
        // is never thrown away.
        git::git(&path, &["update-ref", &branch, &base, &head]).map_err(|e| e.to_string())?;
        git::git(&path, &["reset", "-q", "--hard", &base]).map_err(|e| e.to_string())?;
        record.notes.push(format!(
            "The run's commits left the {BRANCH} branch; they are kept under {}.",
            record.kept.last().cloned().unwrap_or_default()
        ));
    }
    record.branch_at = Some(base);
    // The branch builder's part of the run says it failed, with its kept refs.
    if let Ok(runs) = load_runs(place.home, &copy.name) {
        let mut file = runs.get(&record.number).cloned().unwrap_or_default();
        file.stack.place = Place::Failed;
        for kept in &record.kept {
            if !file.stack.kept.contains(kept) {
                file.stack.kept.push(kept.clone());
            }
        }
        save_run(place.home, &copy.name, record.number, &file)?;
    }
    Ok(())
}

/// Write the idea's fate into `leftovers.json`, once per run.
fn decide_idea(home: &Path, record: &RunRecord, fate: IdeaFate, why: &str) -> Result<(), String> {
    let Some(idea) = record.idea.clone().filter(|i| !i.trim().is_empty()) else {
        return Ok(());
    };
    let mut leftovers = load_leftovers(home, &record.project)?;
    let ended = |why_kind: EndedWhy| EndedIdea {
        idea: idea.clone(),
        why: why_kind,
        reason: why.to_string(),
        run: record.number,
        goals: record.settings.goals.clone(),
        project_commit: record.main_commit.clone().unwrap_or_default(),
    };
    let already = |leftovers: &super::idea::Leftovers| {
        leftovers
            .ended
            .iter()
            .any(|e| e.run == record.number && same_text(&e.idea, &idea))
    };
    match fate {
        IdeaFate::Judged | IdeaFate::NoneUsed => return Ok(()),
        IdeaFate::DidNotPass if !already(&leftovers) => {
            leftovers.end_idea(ended(EndedWhy::DidNotPass))
        }
        IdeaFate::OneMoreTry if !already(&leftovers) => leftovers.end_idea(ended(EndedWhy::Broke)),
        IdeaFate::NeverAgain if !already(&leftovers) => {
            leftovers.end_idea(ended(EndedWhy::RejectedWrongIdea))
        }
        IdeaFate::KeepsItsTry | IdeaFate::Leftover => leftovers.keep_leftover(Leftover {
            idea: idea.clone(),
            goal: record.goal.clone().unwrap_or_default(),
            reason: why.to_string(),
            run: record.number,
            cut_from: None,
        }),
        _ => return Ok(()),
    }
    save_leftovers(home, &record.project, &leftovers)
}

/// End the run: the only way a run ends. Failed work leaves the branch and
/// is kept, the files and the answers are saved, the idea is decided, the
/// log entry is closed with the ending and its reason, and the place is
/// freed. Ending a run that already ended changes nothing.
pub fn end(
    place: &EndPlace,
    record: &mut RunRecord,
    kind: EndKind,
    why: &str,
    answer: Option<StopAnswer>,
    now: DateTime<Utc>,
) -> Result<Ending, String> {
    if let Some(ending) = record.ending.clone() {
        if let Some(line) = place.line {
            line.run_ended(&record.project).map_err(|e| e.to_string())?;
        }
        return Ok(ending);
    }
    if kind.takes_work_off() {
        take_work_off(place, record, kind)?;
    } else if let (Some(copy), Some(base), Some(head)) = (
        place.copy,
        record.build.base.clone(),
        record.build.final_commit.clone(),
    ) {
        join_stack(
            place.home,
            &copy.name,
            record.number,
            &RunCommits {
                base,
                head,
                message: last_commit_message(record),
            },
        )?;
    }
    if let Some(copy) = place.copy {
        let path = copy.path();
        if path.is_dir() {
            if let Err(e) =
                save_spec_copy(&record.dir(place.home), &path, record.feature.as_deref())
            {
                record.notes.push(format!(
                    "The run's files could not be saved at its end: {e}"
                ));
            }
        }
    }
    if kind == EndKind::StoppedByYou {
        record.stop_answer = Some(answer.unwrap_or(StopAnswer::NotNow));
    }
    decide_idea(place.home, record, idea_fate(kind, record.stop_answer), why)?;
    // The commit point: from here the run has ended, its log entry with it.
    record.end(place.home, kind, why, now)?;
    if let Some(line) = place.line {
        line.run_ended(&record.project).map_err(|e| e.to_string())?;
    }
    Ok(record.ending.clone().unwrap_or(Ending {
        kind,
        reason: why.to_string(),
        step: record.step,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_ending_has_a_name_and_a_fate() {
        let names: Vec<&str> = EndKind::ALL.iter().map(|k| k.words()).collect();
        assert_eq!(
            names,
            [
                "Finished",
                "Nothing worth doing",
                "Too big",
                "Could not start",
                "Broke partway",
                "Cut off",
                "Stopped by you"
            ]
        );
        assert_eq!(idea_fate(EndKind::Finished, None), IdeaFate::Judged);
        assert_eq!(
            idea_fate(EndKind::NothingWorthDoing, None),
            IdeaFate::NoneUsed
        );
        assert_eq!(idea_fate(EndKind::CouldNotStart, None), IdeaFate::NoneUsed);
        assert_eq!(idea_fate(EndKind::TooBig, None), IdeaFate::DidNotPass);
        assert_eq!(idea_fate(EndKind::BrokePartway, None), IdeaFate::OneMoreTry);
        assert_eq!(idea_fate(EndKind::CutOff, None), IdeaFate::KeepsItsTry);
        assert_eq!(
            idea_fate(EndKind::StoppedByYou, Some(StopAnswer::WrongIdea)),
            IdeaFate::NeverAgain
        );
        assert_eq!(
            idea_fate(EndKind::StoppedByYou, Some(StopAnswer::NotNow)),
            IdeaFate::Leftover
        );
        // Skipped, and Carry on later that ran out: Not now.
        assert_eq!(idea_fate(EndKind::StoppedByYou, None), IdeaFate::Leftover);
        assert_eq!(
            idea_fate(EndKind::StoppedByYou, Some(StopAnswer::CarryOnLater)),
            IdeaFate::Leftover
        );
        assert!(!EndKind::Finished.takes_work_off());
        assert!(EndKind::ALL[1..].iter().all(|k| k.takes_work_off()));
    }

    #[test]
    fn a_run_saved_as_failed_reads_as_broke_partway() {
        let kind: EndKind = serde_json::from_str("\"failed\"").unwrap();
        assert_eq!(kind, EndKind::BrokePartway);
        assert_eq!(
            serde_json::to_string(&EndKind::BrokePartway).unwrap(),
            "\"broke-partway\""
        );
    }
}
