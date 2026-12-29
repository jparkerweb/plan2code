//! Trying a step again (Phase 9). [`next_try`] is a pure rule: what a failed
//! try leads to. A crash, 20 silent minutes, files that fail the checks, a
//! build phase that stopped and a broken rule are tried again, up to twice,
//! each time with a fresh agent one strength up (Best stays Best) that is
//! told what went wrong. The third failure is Broke partway. A usage limit is
//! waited out and never counts as a failure; something that left the
//! computer stops the run at once.
//!
//! Before each new try the step's half-done files are put aside and the spec
//! folder is put back whole from the last saved copy ([`put_aside`]). The
//! run's time limit is counted by [`WorkClock`], against saved times, so a
//! computer that sleeps does not use it up.

use std::path::{Path, PathBuf};

use chrono::{DateTime, Duration, Utc};
use plan2code_app_lib::loop_driver::Strength;
use serde::{Deserialize, Serialize};

use super::ending::EndKind;
use super::record::RunRecord;
use super::steps::{copy_tree, saved_specs, ARCHIVE_DIR};
use super::{Step, XSI_SPEC_DIR};
use crate::project_copy::{clean, CopyOf};
use crate::store::{read_json, write_json, Stored};

/// A step is tried at most this many times; the last failure ends the run.
pub const MOST_TRIES: u32 = 3;
/// An exit sooner than this after the start, with no work, is a quick exit.
pub const QUICK_EXIT_SECS: i64 = 60;
/// Two quick exits in a row, from an agent that names no limit messages,
/// are a usage limit: it is tried again this often.
pub const QUICK_EXIT_WAIT_MINUTES: i64 = 30;
/// A run waiting on a limit comes back this long after the limit's end.
pub const AFTER_LIMIT_MINUTES: i64 = 2;
/// With no known end, an agent at its limit is checked this often.
pub const LIMIT_CHECK_HOURS: i64 = 3;
/// A gap longer than this between two looks of the work clock is sleep, or
/// XSI not running: it is not counted.
pub const CLOCK_GAP_MINUTES: i64 = 3;
/// A run that waited this long in all ends.
pub const MOST_WAITING_HOURS: i64 = 24;

/// How a try ended, as the retry rule sees it.
#[derive(Clone, Debug, PartialEq)]
pub enum Tried {
    /// The agent ended without a signal, or said it could not finish.
    Crashed(String),
    /// 20 minutes with nothing on screen and no signal.
    Silent,
    /// It said done, but its files did not pass Plan2Code's checks.
    Checks(String),
    /// The loop stopped in a build phase.
    PhaseStopped(String),
    /// XSI's guard found a broken rule.
    RuleBroken(String),
    /// The agent showed its usage limit.
    AtLimit {
        agent: String,
        said: String,
        until: Option<DateTime<Utc>>,
    },
    /// An exit within a minute with no work, from an agent whose entry names
    /// no messages it shows at its limit; `in_a_row` counts this one.
    QuickExit {
        agent: String,
        said: String,
        in_a_row: u32,
        now: DateTime<Utc>,
    },
    /// Something of the run is already on a server.
    LeftComputer(String),
}

impl Tried {
    /// The try in words, for the next agent and the record.
    pub fn words(&self) -> String {
        match self {
            Tried::Crashed(why) => why.clone(),
            Tried::Silent => "the agent showed nothing for 20 minutes and gave no signal".into(),
            Tried::Checks(why) => format!("its files did not pass the check: {why}"),
            Tried::PhaseStopped(why) => format!("the phase stopped: {why}"),
            Tried::RuleBroken(rule) => format!("it broke a rule: {rule}"),
            Tried::AtLimit { said, .. } => format!("the agent reached its usage limit: {said}"),
            Tried::QuickExit { said, .. } if said.trim().is_empty() => {
                "the agent ended within a minute without doing anything".into()
            }
            Tried::QuickExit { said, .. } => format!(
                "the agent ended within a minute without doing anything; it last said: {}",
                said.trim()
            ),
            Tried::LeftComputer(what) => what.clone(),
        }
    }
}

/// What a failed try leads to.
#[derive(Clone, Debug, PartialEq)]
pub enum Next {
    /// Try again with a fresh agent at `strength`, told `reason`.
    Again { strength: Strength, reason: String },
    /// The agent is at its limit: give up the place and come back.
    Wait {
        agent: String,
        until: Option<DateTime<Utc>>,
        said: String,
    },
    /// The run ends.
    Fail { ending: EndKind, why: String },
    /// Stop at once and tell the person first.
    StopNow { why: String },
}

/// One strength up; Best stays Best.
pub fn one_up(strength: Strength) -> Strength {
    match strength {
        Strength::Thrifty => Strength::Balanced,
        Strength::Balanced | Strength::Best => Strength::Best,
    }
}

/// What a failed try of `step` leads to. `tries` counts the failed tries of
/// the step so far, this one included (a usage limit is never one); `used`
/// is the strength the failed try ran at.
pub fn next_try(step: Step, outcome: &Tried, tries: u32, used: Strength) -> Next {
    match outcome {
        Tried::LeftComputer(what) => return Next::StopNow { why: what.clone() },
        Tried::AtLimit { agent, said, until } => {
            return Next::Wait {
                agent: agent.clone(),
                until: *until,
                said: said.clone(),
            }
        }
        Tried::QuickExit {
            agent,
            said,
            in_a_row,
            now,
        } if *in_a_row >= 2 => {
            return Next::Wait {
                agent: agent.clone(),
                until: Some(*now + Duration::minutes(QUICK_EXIT_WAIT_MINUTES)),
                said: said.clone(),
            }
        }
        _ => {}
    }
    let words = outcome.words();
    if tries >= MOST_TRIES {
        return Next::Fail {
            ending: EndKind::BrokePartway,
            why: format!(
                "The {} step failed {tries} times; the last time {words}",
                step.word()
            ),
        };
    }
    let reason = match outcome {
        Tried::RuleBroken(rule) => format!(
            "{words}. Keep the rule this time: {}",
            rule.trim().trim_end_matches('.')
        ),
        _ => words,
    };
    Next::Again {
        strength: one_up(used),
        reason,
    }
}

/* ----------------------------------------------------- putting files aside */

/// Put back the run's saved spec copy into the copy, whole: XSI's own folder
/// and the run's spec folder are replaced, never laid over, so no file of
/// the cut-off try stays behind. A spec that Finalize archived goes back to
/// `specs--completed/`.
pub fn restore_spec_copy(
    run_dir: &Path,
    copy: &Path,
    feature: Option<&str>,
    archived: bool,
) -> Result<(), String> {
    let saved = saved_specs(run_dir)?;
    let own = XSI_SPEC_DIR.trim_start_matches("specs/");
    let mut folders: Vec<(String, PathBuf)> = vec![(own.to_string(), copy.join(XSI_SPEC_DIR))];
    if let Some(feature) = feature {
        let home = if archived {
            copy.join(ARCHIVE_DIR).join(feature)
        } else {
            copy.join("specs").join(feature)
        };
        // Whichever place the cut-off try left it in goes.
        for place in [
            copy.join("specs").join(feature),
            copy.join(ARCHIVE_DIR).join(feature),
        ] {
            if place != home && place.exists() {
                std::fs::remove_dir_all(&place).map_err(|e| e.to_string())?;
            }
        }
        folders.push((feature.to_string(), home));
    }
    for (name, place) in folders {
        if place.exists() {
            std::fs::remove_dir_all(&place).map_err(|e| e.to_string())?;
        }
        let from = saved.join(&name);
        if from.is_dir() {
            copy_tree(&from, &place).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Before a new try, or when a run carries on: the half-done files go aside
/// under `refs/xsi/<project>/unfinished/` (the way a run's copy is cleaned),
/// the copy is put back on the branch as the last finished step left it, and
/// the spec folder comes back whole from the last saved copy. The recorded
/// challenges live in the run's folder and are kept. Returns the ref the
/// files went under, when there were any.
pub fn put_aside(
    copy: &CopyOf,
    record: &mut RunRecord,
    run_dir: &Path,
) -> Result<Option<String>, String> {
    let cleaned = clean(
        copy,
        &record.number.to_string(),
        &record.settings.private_files,
    )?;
    if let Some(saved) = &cleaned.saved {
        if !record.kept.contains(saved) {
            record.kept.push(saved.clone());
        }
    }
    let archived = record.done.contains(&Step::Finalize) && record.build.archived.is_some();
    restore_spec_copy(run_dir, &copy.path(), record.feature.as_deref(), archived)?;
    Ok(cleaned.saved)
}

/* ------------------------------------------------------------ the clock */

/// `runs/<number>/clock.json`: the time counted toward the run's limit, and
/// when it was last looked at.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct WorkClock {
    pub counted_secs: f64,
    /// The last look, while the run's own steps were going.
    pub last: Option<DateTime<Utc>>,
}

impl Stored for WorkClock {
    const SCHEMA: u32 = 1;
}

pub fn clock_file(run_dir: &Path) -> PathBuf {
    run_dir.join("clock.json")
}

impl WorkClock {
    pub fn load(run_dir: &Path) -> WorkClock {
        read_json(&clock_file(run_dir))
            .ok()
            .flatten()
            .unwrap_or_default()
    }

    pub fn save(&self, run_dir: &Path) -> Result<(), String> {
        write_json(&clock_file(run_dir), self).map_err(|e| e.to_string())
    }

    /// The run's own steps start going again: time from the last look is not
    /// counted, since the run waited or XSI was not running.
    pub fn resume(&mut self, now: DateTime<Utc>) {
        self.last = Some(now);
    }

    /// One look while the run's steps are going: the time since the last look
    /// counts, unless it is longer than a sleep's gap.
    pub fn look(&mut self, now: DateTime<Utc>) {
        if let Some(last) = self.last {
            let gap = now - last;
            if gap > Duration::zero() && gap <= Duration::minutes(CLOCK_GAP_MINUTES) {
                self.counted_secs += gap.num_milliseconds() as f64 / 1000.0;
            }
        }
        self.last = Some(now);
    }

    /// The run has used up `hours`.
    pub fn over(&self, hours: u32) -> bool {
        self.counted_secs >= f64::from(hours) * 3600.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn now() -> DateTime<Utc> {
        "2026-12-18T22:00:00Z".parse().unwrap()
    }

    #[test]
    fn a_failure_is_tried_twice_more_one_strength_up_then_breaks_the_run() {
        let crash = Tried::Crashed("The agent exited without saying it was done.".into());
        let first = next_try(Step::Plan, &crash, 1, Strength::Balanced);
        assert_eq!(
            first,
            Next::Again {
                strength: Strength::Best,
                reason: "The agent exited without saying it was done.".into()
            }
        );
        // Best stays Best.
        let Next::Again { strength, .. } = next_try(Step::Plan, &crash, 2, Strength::Best) else {
            panic!()
        };
        assert_eq!(strength, Strength::Best);
        assert_eq!(one_up(Strength::Thrifty), Strength::Balanced);
        let Next::Fail { ending, why } = next_try(Step::Plan, &crash, 3, Strength::Best) else {
            panic!()
        };
        assert_eq!(ending, EndKind::BrokePartway);
        assert!(why.contains("plan step failed 3 times"), "{why}");
        // Every kind of failure is tried again.
        for outcome in [
            Tried::Silent,
            Tried::Checks("specs.mjs check did not pass".into()),
            Tried::PhaseStopped("the quick check failed".into()),
        ] {
            assert!(
                matches!(
                    next_try(Step::Build, &outcome, 1, Strength::Balanced),
                    Next::Again { .. }
                ),
                "{outcome:?}"
            );
        }
    }

    #[test]
    fn a_broken_rule_is_named_for_the_next_agent() {
        let Next::Again { reason, .. } = next_try(
            Step::Build,
            &Tried::RuleBroken("README.md is off-limits.".into()),
            1,
            Strength::Balanced,
        ) else {
            panic!()
        };
        assert!(
            reason.contains("it broke a rule: README.md is off-limits."),
            "{reason}"
        );
        assert!(
            reason.contains("Keep the rule this time: README.md is off-limits"),
            "{reason}"
        );
    }

    #[test]
    fn a_limit_waits_and_something_that_got_out_stops_at_once() {
        let until = Some(now() + Duration::hours(2));
        let limit = Tried::AtLimit {
            agent: "claude".into(),
            said: "You've hit your limit".into(),
            until,
        };
        // Whatever the tries: a limit is never a failure.
        assert_eq!(
            next_try(Step::Build, &limit, 3, Strength::Best),
            Next::Wait {
                agent: "claude".into(),
                until,
                said: "You've hit your limit".into()
            }
        );
        assert_eq!(
            next_try(
                Step::Build,
                &Tried::LeftComputer("XSI is on origin".into()),
                0,
                Strength::Best
            ),
            Next::StopNow {
                why: "XSI is on origin".into()
            }
        );
    }

    #[test]
    fn two_quick_exits_in_a_row_are_a_usage_limit() {
        let quick = |in_a_row| Tried::QuickExit {
            agent: "devin".into(),
            said: "Credits exhausted".into(),
            in_a_row,
            now: now(),
        };
        let Next::Again { reason, .. } = next_try(Step::Idea, &quick(1), 1, Strength::Best) else {
            panic!()
        };
        assert!(
            reason.contains("it last said: Credits exhausted"),
            "{reason}"
        );
        assert_eq!(
            next_try(Step::Idea, &quick(2), 2, Strength::Best),
            Next::Wait {
                agent: "devin".into(),
                until: Some(now() + Duration::minutes(30)),
                said: "Credits exhausted".into()
            }
        );
    }

    #[test]
    fn the_clock_counts_work_and_leaves_out_sleep_and_waiting() {
        let mut clock = WorkClock::default();
        clock.resume(now());
        clock.look(now() + Duration::minutes(1));
        clock.look(now() + Duration::minutes(2));
        assert_eq!(clock.counted_secs, 120.0);
        // The computer slept for an hour: not counted.
        clock.look(now() + Duration::minutes(62));
        assert_eq!(clock.counted_secs, 120.0);
        clock.look(now() + Duration::minutes(63));
        assert_eq!(clock.counted_secs, 180.0);
        // Waiting at a limit, then going again: the wait is not counted.
        clock.resume(now() + Duration::hours(5));
        clock.look(now() + Duration::hours(5) + Duration::minutes(1));
        assert_eq!(clock.counted_secs, 240.0);
        assert!(!clock.over(6));
        clock.counted_secs = 6.0 * 3600.0;
        assert!(clock.over(6));
    }

    #[test]
    fn the_spec_copy_goes_back_whole_to_where_it_belongs() {
        let base = std::env::temp_dir().join(format!("xsi restore {}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let run_dir = base.join("run");
        let copy = base.join("copy");
        let write = |dir: &Path, file: &str, text: &str| {
            let path = dir.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        write(&run_dir, "specs/share/phase-1.md", "- [x] saved\n");
        write(&run_dir, "specs/_xsi/idea.md", "the idea\n");
        write(&copy, "specs/share/phase-1.md", "- [x] cut off\n");
        write(&copy, "specs/share/phase-2.md", "from the cut-off try\n");
        write(&copy, "specs/_xsi/choice.json", "{}");
        restore_spec_copy(&run_dir, &copy, Some("share"), false).unwrap();
        assert_eq!(
            std::fs::read_to_string(copy.join("specs/share/phase-1.md")).unwrap(),
            "- [x] saved\n"
        );
        assert!(!copy.join("specs/share/phase-2.md").exists());
        assert!(!copy.join("specs/_xsi/choice.json").exists());
        assert!(copy.join("specs/_xsi/idea.md").is_file());
        // After Finalize it goes back to the archive.
        restore_spec_copy(&run_dir, &copy, Some("share"), true).unwrap();
        assert!(!copy.join("specs/share").exists());
        assert!(copy.join("specs--completed/share/phase-1.md").is_file());
        // A save cut off between its two renames left only the old copy.
        std::fs::rename(run_dir.join("specs"), run_dir.join("specs.old")).unwrap();
        restore_spec_copy(&run_dir, &copy, Some("share"), false).unwrap();
        assert!(copy.join("specs/share/phase-1.md").is_file());
        assert!(copy.join("specs/_xsi/idea.md").is_file());
        let _ = std::fs::remove_dir_all(&base);
    }
}
