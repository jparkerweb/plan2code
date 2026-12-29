//! How a run ends (Phase 9). There are seven endings, each named as the log
//! names it and each with what becomes of the idea, as in the table of
//! "Limits and failed runs". [`end`] is the only way a run ends: it takes
//! failed work off the branch (finished phases included) and keeps it under
//! `refs/xsi/`, saves the files and the answers, decides the idea, closes the
//! log entry, frees the run's place and tells the line.

use std::path::Path;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use super::idea::{
    load_leftovers, same_text, save_leftovers, use_up, EndedIdea, EndedWhy, Leftover,
};
use super::record::{Ending, RunRecord};
use super::steps::{last_commit_message, save_spec_copy};
use crate::git;
use crate::line::LineBook;
use crate::outside::{something_got_out, GotOut, GOT_OUT_FIRST};
use crate::project_check::BRANCH;
use crate::project_copy::{
    back_on_branch, cut_links_out, drop_stale_lock, make_copy, save_unfinished, CopyOf,
};
use crate::rebuild::{join_stack, keep_commits, load_runs, save_run, stack_lock, Place};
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
    /// Used up: it leaves the person's list. Approve or Reject decide the
    /// rest later.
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

/// Whether a later run of the project got as far as its first step. The
/// branch was made again for it, so what is on it is no longer this run's.
fn later_run_built(home: &Path, record: &RunRecord) -> Result<bool, String> {
    for number in load_runs(home, &record.project)?.into_keys() {
        if number > record.number
            && RunRecord::load(home, &record.project, number)?
                .is_some_and(|later| later.branch_at.is_some())
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The run's commits that end up kept under `refs/xsi/`, its unfinished
/// files among them, and the branch moved back to where the run began.
fn take_work_off(place: &EndPlace, record: &mut RunRecord, kind: EndKind) -> Result<(), String> {
    let Some(copy) = place.copy else {
        return Ok(());
    };
    let path = copy.path();
    let word = match kind {
        EndKind::StoppedByYou => "stopped",
        EndKind::CutOff => "cut-off",
        _ => "failed",
    };
    // The branch and the copy are a later run's by now: this one's commits are
    // kept by their ids, and neither is touched.
    if later_run_built(place.home, record)? {
        if let Some(last) = record.commits.last() {
            let kept = keep_commits(&copy.folder, &copy.name, record.number, word, last)?;
            if !record.kept.contains(&kept) {
                record.kept.push(kept);
            }
        }
        return mark_failed(place.home, copy, record);
    }
    // An agent may have removed the copy's `.git`: git can write it again.
    if path.is_dir() && !path.join(".git").exists() {
        let _ = make_copy(copy);
    }
    if !path.join(".git").exists() {
        // Its commits are still on the branch: a rebuild would leave them kept
        // nowhere, so they wait for the copy to be made again.
        return if record.build.base.is_some() || record.branch_at.is_some() {
            Err("The project's copy is gone.".into())
        } else {
            Ok(())
        };
    }
    drop_stale_lock(copy)?;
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
        cut_links_out(&path, &[&base])?;
        // Moved only from where it is, so a branch someone else moved meanwhile
        // is never thrown away.
        git::git(&path, &["update-ref", &branch, &base, &head]).map_err(|e| e.to_string())?;
        // On its own branch first: a reset moves whichever branch an agent left
        // the copy on. With the ordinary limit: this may run on the thread every
        // project's turns wait for, and changes only what the run changed.
        git::git(&path, &["checkout", "-f", "-q", BRANCH]).map_err(|e| e.to_string())?;
        git::git(&path, &["reset", "-q", "--hard", &branch]).map_err(|e| e.to_string())?;
        record.notes.push(format!(
            "The run's commits left the {BRANCH} branch; they are kept under {}.",
            record.kept.last().cloned().unwrap_or_default()
        ));
    }
    record.branch_at = Some(base);
    mark_failed(place.home, copy, record)
}

/// The branch builder's part of the run says it failed, with its kept refs.
fn mark_failed(home: &Path, copy: &CopyOf, record: &RunRecord) -> Result<(), String> {
    let _held = stack_lock();
    if let Ok(runs) = load_runs(home, &copy.name) {
        let mut file = runs.get(&record.number).cloned().unwrap_or_default();
        file.stack.place = Place::Failed;
        for kept in &record.kept {
            if !file.stack.kept.contains(kept) {
                file.stack.kept.push(kept.clone());
            }
        }
        save_run(home, &copy.name, record.number, &file)?;
    }
    Ok(())
}

/// End every run of the project whose end could not be written, and take off
/// the branch what [`end`] could not. Before each rebuild, which would move the
/// branch and leave those commits kept nowhere. `open` are the runs that are
/// not over: the one being set up, and any that waits to carry on.
pub fn take_left_work_off(home: &Path, copy: &CopyOf, open: &[u32]) -> Result<(), String> {
    for number in load_runs(home, &copy.name)?.into_keys() {
        let Some(mut record) = RunRecord::load(home, &copy.name, number)? else {
            continue;
        };
        if open.contains(&number) {
            continue;
        }
        let place = EndPlace {
            home,
            copy: Some(copy),
            line: None,
        };
        if record.ending.is_none() {
            // The reason may not have been written either, so the servers are
            // asked again. Not for a run on the person's list: it passed that,
            // and what they pushed since is theirs.
            let judged = load_runs(home, &copy.name)?
                .get(&number)
                .is_some_and(|run| !matches!(run.stack.place, Place::Building | Place::Failed));
            if record.got_out.is_none() && !judged && !record.commits.is_empty() {
                match something_got_out(&record.settings, &record.commits) {
                    GotOut::Out(lines) => {
                        record.got_out = Some(format!("{GOT_OUT_FIRST} {}", lines.join(" ")));
                    }
                    GotOut::Unknown(lines) => {
                        for line in lines {
                            if !record.notes.contains(&line) {
                                record.notes.push(line);
                            }
                        }
                    }
                    GotOut::Nothing => {}
                }
            }
            // `end` makes it Finished when its last commit is there.
            end(
                &place,
                &mut record,
                EndKind::BrokePartway,
                ENDED_LATE,
                None,
                Utc::now(),
            )
            .map_err(|why| format!("The end of run {number} could not be written: {why}"))?;
            continue;
        }
        let Some(kind) = record.work_left else {
            continue;
        };
        take_work_off(&place, &mut record, kind)
            .map_err(|why| format!("The work of run {number} could not be put aside: {why}"))?;
        record.work_left = None;
        record.save(home)?;
    }
    Ok(())
}

/// Take the run's idea off the person's list. The run's end matters more than
/// the list: one that cannot be written now is a note.
fn use_up_or_note(home: &Path, record: &mut RunRecord, idea: &str) {
    if let Err(why) = use_up(home, &record.project, idea) {
        record.notes.push(format!(
            "The idea could not be taken off your list, so take it off yourself: {why}"
        ));
    }
}

/// Write the idea's fate into `leftovers.json`, once per run.
fn decide_idea(
    home: &Path,
    record: &mut RunRecord,
    fate: IdeaFate,
    why: &str,
) -> Result<(), String> {
    let Some(idea) = record.idea.clone().filter(|i| !i.trim().is_empty()) else {
        return Ok(());
    };
    if fate == IdeaFate::Judged {
        use_up_or_note(home, record, &idea);
        return Ok(());
    }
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
        IdeaFate::NoneUsed | IdeaFate::Judged => return Ok(()),
        IdeaFate::DidNotPass if !already(&leftovers) => {
            leftovers.end_idea(ended(EndedWhy::DidNotPass));
            use_up_or_note(home, record, &idea);
        }
        IdeaFate::OneMoreTry if !already(&leftovers) => {
            leftovers.end_idea(ended(EndedWhy::Broke));
            // It had its one more try. Back on the list, the person put it there.
            if leftovers.times_broke(&idea) >= 2 {
                use_up_or_note(home, record, &idea);
            }
        }
        IdeaFate::NeverAgain if !already(&leftovers) => {
            use_up(home, &record.project, &idea)?;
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

/// Why a finished run ended whose end could not be written at once.
const FINISHED_LATE: &str = "Every step finished. Its end was written later.";

/// Why a run broke whose own reason was lost with its end.
const ENDED_LATE: &str = "It broke, and its end could not be saved then. XSI ended it later.";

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
    // A run with its last commit was built and passed: only its end could not
    // be written, so that is all that is missing. Not one that got out.
    if why.starts_with(GOT_OUT_FIRST) {
        record.got_out = Some(why.to_string());
    }
    let got_out = record.got_out.clone();
    let (kind, why) = match &got_out {
        // The person's answer decides the run and its idea; the warning is
        // kept beside it.
        Some(got_out) if kind == EndKind::StoppedByYou => {
            if !record.notes.contains(got_out) {
                record.notes.push(got_out.clone());
            }
            (kind, why)
        }
        Some(got_out) => (EndKind::BrokePartway, got_out.as_str()),
        None if kind == EndKind::BrokePartway && record.build.final_commit.is_some() => {
            (EndKind::Finished, FINISHED_LATE)
        }
        None => (kind, why),
    };
    // Judged by the person while its end was not written yet.
    let rejected = load_runs(place.home, &record.project).is_ok_and(|runs| {
        runs.get(&record.number)
            .is_some_and(|run| run.stack.place == Place::Rejected)
    });
    // Before its work leaves the branch, and the spec with it. Never from
    // another branch the copy was left on: that spec is not the run's.
    if let Some(copy) = place.copy {
        let path = copy.path();
        if path.join(".git").exists()
            && later_run_built(place.home, record) == Ok(false)
            && back_on_branch(&path).is_ok()
        {
            if let Err(e) =
                save_spec_copy(&record.dir(place.home), &path, record.feature.as_deref())
            {
                record.notes.push(format!(
                    "The run's files could not be saved at its end: {e}"
                ));
            }
        }
    }
    if kind.takes_work_off() {
        // A run ends whatever happens to its folder: one that held its place
        // because git could not run there would keep every other project out.
        if let Err(why) = take_work_off(place, record, kind) {
            record.notes.push(format!(
                "The run's work could not leave the {BRANCH} branch yet: {why} XSI does it before the next run."
            ));
            record.work_left = Some(kind);
        }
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
    if kind == EndKind::StoppedByYou {
        record.stop_answer = Some(answer.unwrap_or(StopAnswer::NotNow));
    }
    // A rejection said what becomes of the idea.
    if !rejected {
        decide_idea(place.home, record, idea_fate(kind, record.stop_answer), why)?;
    }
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
