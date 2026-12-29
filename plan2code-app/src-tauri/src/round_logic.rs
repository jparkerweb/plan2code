//! The Review Loop's round rules, with no agent, git, file or clock in them:
//! judging a round, picking the next step, and the wording of a round's commit
//! subject and banner detail. The driver passes everything in.

use serde::Deserialize;

/// The most rounds a run may ever reach, Continue included.
pub const MAX_ROUNDS: u32 = 6;

/// The longest commit subject a round writes, in characters.
const SUBJECT_LIMIT: usize = 72;

/// Which part of a round a session plays.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Both,
    Reviewer,
    Fixer,
}

/// One finding in a round's report.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub struct Finding {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub file: String,
    #[serde(default)]
    pub line: Option<u32>,
}

/// The counts and lists a round reports.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub struct RoundReview {
    #[serde(default)]
    pub critical: u32,
    #[serde(default)]
    pub warning: u32,
    #[serde(default)]
    pub suggestion: u32,
    #[serde(default)]
    pub fixed: Vec<Finding>,
    #[serde(default)]
    pub unfixed: Vec<Finding>,
    #[serde(default)]
    pub suggestions: Vec<Finding>,
}

/// The tests a round ran.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub struct RoundTests {
    #[serde(default)]
    pub ran: bool,
    #[serde(default)]
    pub passed: bool,
    #[serde(default)]
    pub summary: String,
}

/// A round session's `roundOutcome`, as the console validated it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct RoundOutcome {
    pub round: u32,
    pub role: Role,
    /// `passed` or `failed`.
    pub result: String,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub summary: String,
    /// Id of the report doc in the session.
    #[serde(default)]
    pub report: Option<String>,
    #[serde(default)]
    pub review: RoundReview,
    #[serde(default)]
    pub tests: Option<RoundTests>,
    #[serde(default)]
    pub subject: Option<String>,
}

/// What the app checked for itself, so a report cannot vouch for its own work.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RoundProofs {
    pub report_doc_present: bool,
    pub tests_ran: bool,
    pub tests_passed: bool,
}

/// How a round came out.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    Clean,
    Findings { critical: u32, warning: u32 },
    Failed(String),
}

/// Judge a round from its report and the app's own proofs. Suggestions never
/// change the verdict.
pub fn judge_round(outcome: &RoundOutcome, proofs: &RoundProofs) -> Verdict {
    if outcome.result == "failed" {
        let reason = outcome
            .reason
            .as_deref()
            .filter(|reason| !reason.is_empty())
            .unwrap_or("other");
        return Verdict::Failed(reason.to_string());
    }
    if !proofs.report_doc_present {
        return Verdict::Failed("no reviewer report in the session".to_string());
    }
    if !proofs.tests_ran {
        return Verdict::Failed("targeted tests did not run".to_string());
    }
    if !proofs.tests_passed {
        return Verdict::Failed("targeted tests failed".to_string());
    }
    let (critical, warning) = (outcome.review.critical, outcome.review.warning);
    if critical == 0 && warning == 0 {
        Verdict::Clean
    } else {
        Verdict::Findings { critical, warning }
    }
}

/// A fixer's counts never vouch for its own fix: in the two-session shape the
/// round is judged on what the separate reviewer found, so a fixer that sends
/// lower counts than its reviewer cannot end the run as clean.
pub fn hold_reviewer_counts(review: &mut RoundReview, critical: u32, warning: u32) {
    review.critical = review.critical.max(critical);
    review.warning = review.warning.max(warning);
}

/// What a round left open, as (Critical, Warning). Its counts are what it found
/// before fixing, so when its own listed findings (`listed`: fixed and unfixed,
/// none from a brief) account for all of them only the `unfixed` are left
/// (Critical first, as the lists carry no level). A round that lists fewer
/// than it found keeps its counts.
pub fn left_after(critical: u32, warning: u32, listed: usize, unfixed: usize) -> (u32, u32) {
    let listed = u32::try_from(listed).unwrap_or(u32::MAX);
    let unfixed = u32::try_from(unfixed).unwrap_or(u32::MAX);
    if listed < critical.saturating_add(warning) {
        return (critical, warning);
    }
    let critical = critical.min(unfixed);
    (critical, unfixed - critical)
}

/// One round's counts and the titles it listed as fixed and unfixed.
pub struct RoundLists<'a> {
    pub critical: u32,
    pub warning: u32,
    pub fixed: Vec<&'a str>,
    pub unfixed: Vec<&'a str>,
    /// Titles the round was also briefed to fix (round 1 of a phase: what the
    /// phase agent left). They are not in its counts, so they never count
    /// toward accounting for what it found.
    pub briefed: Vec<&'a str>,
}

/// What a phase's rounds leave open: the judge and the report both read it.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct RoundsLeft {
    /// The last round's Criticals left (`left_after`).
    pub critical: u32,
    /// The last round's Warnings left, plus every carried finding.
    pub warning: u32,
    /// Each carried finding as (round index, index in that round's unfixed).
    pub carried: Vec<(usize, usize)>,
}

fn same_title(a: &str, b: &str) -> bool {
    a.trim().eq_ignore_ascii_case(b.trim())
}

/// What `rounds` (in run order) leave open. A finding an earlier round left
/// unfixed is carried to the end unless a later round lists it by title, as
/// fixed or as unfixed again (then counted there): a later round reviews only
/// the previous round's diff, so it never looks at the others again. Carried
/// findings count as Warnings, as the lists carry no level.
pub fn rounds_left(rounds: &[RoundLists]) -> RoundsLeft {
    let Some(last) = rounds.last() else {
        return RoundsLeft::default();
    };
    let mut carried: Vec<(usize, usize)> = Vec::new();
    for (i, round) in rounds.iter().enumerate() {
        carried.retain(|&(r, e)| {
            !round
                .fixed
                .iter()
                .chain(&round.unfixed)
                .any(|t| same_title(t, rounds[r].unfixed[e]))
        });
        if i + 1 < rounds.len() {
            carried.extend((0..round.unfixed.len()).map(|e| (i, e)));
        }
    }
    let own = last
        .fixed
        .iter()
        .chain(&last.unfixed)
        .filter(|t| !last.briefed.iter().any(|b| same_title(b, t)))
        .count();
    let (critical, warning) = left_after(last.critical, last.warning, own, last.unfixed.len());
    let more = u32::try_from(carried.len()).unwrap_or(u32::MAX);
    RoundsLeft {
        critical,
        warning: warning.saturating_add(more),
        carried,
    }
}

/// Why a run stopped.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StopReason {
    Clean,
    Cap,
    Person,
    Failed(String),
}

/// What the run looks like when a round has just been judged.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RunView {
    /// The round just judged.
    pub round: u32,
    pub cap: u32,
    pub rounds_run: u32,
    pub suggestions_on: bool,
    pub suggestions_pending: bool,
    /// The Suggestions batch round has run.
    pub batch_done: bool,
    pub retried_this_round: bool,
    pub stop_after_round: bool,
    pub stop_now: bool,
}

/// What the driver does next.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Next {
    StartRound(u32),
    Retry,
    SuggestionsBatch,
    FinalCheck,
    Stop(StopReason),
}

/// Pick the next step after a round with `verdict`.
///
/// Once the batch has run, its verdict leads to one `FinalCheck` (outside the
/// cap); the driver then ends the run with `after_final_check`, carrying the
/// reason the run was going to stop for.
pub fn next_step(run: &RunView, verdict: &Verdict) -> Next {
    if run.stop_now {
        return Next::Stop(StopReason::Person);
    }
    let batch_due = run.suggestions_on && run.suggestions_pending && !run.batch_done;
    match verdict {
        Verdict::Failed(reason) => {
            if run.retried_this_round {
                Next::Stop(StopReason::Failed(reason.clone()))
            } else {
                Next::Retry
            }
        }
        _ if run.batch_done => Next::FinalCheck,
        Verdict::Clean => {
            // A stop after this round means no more work, the batch included.
            if batch_due && !run.stop_after_round {
                Next::SuggestionsBatch
            } else {
                Next::Stop(StopReason::Clean)
            }
        }
        Verdict::Findings { .. } => {
            if run.stop_after_round {
                Next::Stop(StopReason::Person)
            } else if run.round >= run.cap.min(MAX_ROUNDS) {
                if batch_due {
                    Next::SuggestionsBatch
                } else {
                    Next::Stop(StopReason::Cap)
                }
            } else {
                Next::StartRound(run.round + 1)
            }
        }
    }
}

/// The step after the final check, whatever its verdict: the run ends for the
/// reason it was already ending for (FR-19).
pub fn after_final_check(original: StopReason) -> Next {
    Next::Stop(original)
}

/// The cap Continue may use after a run stopped at its cap: one more round,
/// and never above `MAX_ROUNDS`.
pub fn continue_cap(cap: u32, rounds_run: u32) -> Option<u32> {
    if rounds_run < cap {
        return None;
    }
    let next = rounds_run + 1;
    (next <= MAX_ROUNDS).then_some(next)
}

/// The subject of a round's commit: the fix titles after the round number,
/// trailing titles dropped for "and N more" to stay within 72 characters.
pub fn round_commit_message(round: u32, titles: &[String]) -> String {
    let prefix = format!("Review Loop round {round}");
    let titles: Vec<&str> = titles
        .iter()
        .map(|title| title.trim())
        .filter(|title| !title.is_empty())
        .collect();
    if titles.is_empty() {
        return prefix;
    }
    let total = titles.len();
    for kept in (1..=total).rev() {
        let mut body = titles[..kept].join(", ");
        if kept < total {
            body.push_str(&format!(" and {} more", total - kept));
        }
        let subject = format!("{prefix}: {body}");
        if subject.chars().count() <= SUBJECT_LIMIT {
            return subject;
        }
    }
    // Even one title is too long: cut it.
    let subject = format!("{prefix}: {}", titles[0]);
    let mut cut: String = subject.chars().take(SUBJECT_LIMIT - 3).collect();
    cut = cut.trim_end().to_string();
    cut.push_str("...");
    cut
}

/// The banner's detail line for a round, such as
/// "Round 2 of 3: Fixing 3 findings (1 Critical, 2 Warning)".
pub fn round_detail(round: u32, cap: u32, step: &str, critical: u32, warning: u32) -> String {
    let head = format!("Round {round} of {cap}: {step}");
    let total = critical + warning;
    if total == 0 {
        return head;
    }
    let mut parts = Vec::new();
    if critical > 0 {
        parts.push(format!("{critical} Critical"));
    }
    if warning > 0 {
        parts.push(format!("{warning} Warning"));
    }
    let noun = if total == 1 { "finding" } else { "findings" };
    format!("{head} {total} {noun} ({})", parts.join(", "))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_unfixed_are_left_once_a_round_accounts_for_all_it_found() {
        // (critical, warning, listed, unfixed): what it found, then listed.
        assert_eq!(left_after(1, 2, 3, 1), (1, 0));
        assert_eq!(left_after(0, 3, 3, 1), (0, 1));
        assert_eq!(left_after(0, 3, 3, 0), (0, 0));
        assert_eq!(left_after(0, 0, 1, 1), (0, 1));
        // Fewer listed than found: the counts stand.
        assert_eq!(left_after(0, 3, 1, 0), (0, 3));
        assert_eq!(left_after(1, 1, 1, 0), (1, 1));
    }

    #[test]
    fn a_carried_finding_goes_only_when_a_later_round_names_it() {
        let round = |warning, fixed: Vec<&'static str>, unfixed: Vec<&'static str>| RoundLists {
            critical: 0,
            warning,
            fixed,
            unfixed,
            briefed: vec![],
        };
        let rounds = [
            round(2, vec![], vec!["Close the handle", "Name the timer"]),
            round(2, vec![" close the handle"], vec!["Other"]),
            round(1, vec!["Third"], vec![]),
        ];
        assert_eq!(
            rounds_left(&rounds),
            RoundsLeft {
                critical: 0,
                warning: 2,
                carried: vec![(0, 1), (1, 0)],
            }
        );
        assert_eq!(rounds_left(&[]), RoundsLeft::default());
    }

    #[test]
    fn findings_from_the_brief_never_account_for_what_the_round_found() {
        // The reviewer found A and B; the fixer fixed A and the briefed C and
        // forgot B. Counting C would read as "all accounted for" and pass.
        let round = |fixed: Vec<&'static str>| RoundLists {
            critical: 0,
            warning: 2,
            fixed,
            unfixed: vec![],
            briefed: vec!["C"],
        };
        assert_eq!(rounds_left(&[round(vec!["A", "c "])]).warning, 2);
        assert_eq!(rounds_left(&[round(vec!["A", "B", "C"])]).warning, 0);
    }

    #[test]
    fn a_fixer_reporting_zero_is_judged_on_its_reviewers_counts() {
        let mut fixer = outcome(0, 0, 0);
        fixer.role = Role::Fixer;
        hold_reviewer_counts(&mut fixer.review, 1, 2);
        let proofs = RoundProofs {
            report_doc_present: true,
            tests_ran: true,
            tests_passed: true,
        };
        assert_eq!(
            judge_round(&fixer, &proofs),
            Verdict::Findings {
                critical: 1,
                warning: 2
            }
        );
        let mut honest = outcome(0, 3, 0);
        hold_reviewer_counts(&mut honest.review, 0, 1);
        assert_eq!(honest.review.warning, 3, "a higher own count stands");
    }

    fn outcome(critical: u32, warning: u32, suggestion: u32) -> RoundOutcome {
        RoundOutcome {
            round: 1,
            role: Role::Both,
            result: "passed".into(),
            reason: None,
            summary: "done".into(),
            report: Some("report".into()),
            review: RoundReview {
                critical,
                warning,
                suggestion,
                ..RoundReview::default()
            },
            tests: Some(RoundTests {
                ran: true,
                passed: true,
                summary: "ok".into(),
            }),
            subject: None,
        }
    }

    const ALL: RoundProofs = RoundProofs {
        report_doc_present: true,
        tests_ran: true,
        tests_passed: true,
    };

    #[test]
    fn a_round_with_every_proof_and_no_findings_is_clean() {
        assert_eq!(judge_round(&outcome(0, 0, 0), &ALL), Verdict::Clean);
    }

    #[test]
    fn each_missing_proof_fails_with_its_own_message_even_at_zero_counts() {
        let no_doc = RoundProofs {
            report_doc_present: false,
            ..ALL
        };
        let no_run = RoundProofs {
            tests_ran: false,
            tests_passed: false,
            ..ALL
        };
        let failed = RoundProofs {
            tests_passed: false,
            ..ALL
        };
        let round = outcome(0, 0, 0);
        assert_eq!(
            judge_round(&round, &no_doc),
            Verdict::Failed("no reviewer report in the session".into())
        );
        assert_eq!(
            judge_round(&round, &no_run),
            Verdict::Failed("targeted tests did not run".into())
        );
        assert_eq!(
            judge_round(&round, &failed),
            Verdict::Failed("targeted tests failed".into())
        );
    }

    #[test]
    fn critical_or_warning_left_is_findings() {
        assert_eq!(
            judge_round(&outcome(1, 0, 0), &ALL),
            Verdict::Findings {
                critical: 1,
                warning: 0
            }
        );
        assert_eq!(
            judge_round(&outcome(0, 2, 0), &ALL),
            Verdict::Findings {
                critical: 0,
                warning: 2
            }
        );
    }

    #[test]
    fn suggestions_alone_are_still_clean() {
        assert_eq!(judge_round(&outcome(0, 0, 9), &ALL), Verdict::Clean);
    }

    #[test]
    fn a_failed_result_passes_its_reason_through() {
        let mut round = outcome(0, 0, 0);
        round.result = "failed".into();
        round.reason = Some("blocked".into());
        assert_eq!(judge_round(&round, &ALL), Verdict::Failed("blocked".into()));
    }

    #[test]
    fn an_outcome_reads_from_the_console_json() {
        let json = r#"{"round":2,"role":"fixer","result":"passed","reason":null,
            "summary":"s","tests":{"ran":true,"passed":true,"summary":"3 pass"},
            "review":{"critical":0,"warning":1,"suggestion":0,
              "fixed":[{"title":"t","file":"a.rs","line":4}]}}"#;
        let parsed: RoundOutcome = serde_json::from_str(json).unwrap();
        assert_eq!(parsed.role, Role::Fixer);
        assert_eq!(parsed.review.fixed[0].line, Some(4));
        assert_eq!(parsed.report, None);
        let reviewer: RoundOutcome =
            serde_json::from_str(r#"{"round":1,"role":"reviewer","result":"passed"}"#).unwrap();
        assert_eq!(reviewer.role, Role::Reviewer);
    }

    fn view() -> RunView {
        RunView {
            round: 1,
            cap: 3,
            rounds_run: 1,
            suggestions_on: false,
            suggestions_pending: false,
            batch_done: false,
            retried_this_round: false,
            stop_after_round: false,
            stop_now: false,
        }
    }

    const FINDINGS: Verdict = Verdict::Findings {
        critical: 1,
        warning: 0,
    };

    #[test]
    fn stop_now_always_stops_for_the_person() {
        let run = RunView {
            stop_now: true,
            suggestions_on: true,
            suggestions_pending: true,
            ..view()
        };
        let done = RunView {
            batch_done: true,
            ..run
        };
        assert_eq!(
            next_step(&done, &Verdict::Clean),
            Next::Stop(StopReason::Person)
        );
        for verdict in [Verdict::Clean, FINDINGS, Verdict::Failed("tests".into())] {
            assert_eq!(next_step(&run, &verdict), Next::Stop(StopReason::Person));
        }
    }

    #[test]
    fn a_failure_retries_once_then_stops_failed() {
        let failed = Verdict::Failed("tests".into());
        assert_eq!(next_step(&view(), &failed), Next::Retry);
        let retried = RunView {
            retried_this_round: true,
            ..view()
        };
        assert_eq!(
            next_step(&retried, &failed),
            Next::Stop(StopReason::Failed("tests".into()))
        );
    }

    #[test]
    fn clean_stops_unless_a_suggestions_batch_is_due() {
        assert_eq!(
            next_step(&view(), &Verdict::Clean),
            Next::Stop(StopReason::Clean)
        );
        let on_none_pending = RunView {
            suggestions_on: true,
            ..view()
        };
        assert_eq!(
            next_step(&on_none_pending, &Verdict::Clean),
            Next::Stop(StopReason::Clean)
        );
        let due = RunView {
            suggestions_on: true,
            suggestions_pending: true,
            ..view()
        };
        assert_eq!(next_step(&due, &Verdict::Clean), Next::SuggestionsBatch);
        let off = RunView {
            suggestions_pending: true,
            ..view()
        };
        assert_eq!(
            next_step(&off, &Verdict::Clean),
            Next::Stop(StopReason::Clean)
        );
    }

    #[test]
    fn findings_start_the_next_round_below_the_cap() {
        assert_eq!(next_step(&view(), &FINDINGS), Next::StartRound(2));
        let second = RunView {
            round: 2,
            rounds_run: 2,
            ..view()
        };
        assert_eq!(next_step(&second, &FINDINGS), Next::StartRound(3));
    }

    #[test]
    fn findings_at_the_cap_stop_or_run_the_batch() {
        let at_cap = RunView {
            round: 3,
            rounds_run: 3,
            ..view()
        };
        assert_eq!(next_step(&at_cap, &FINDINGS), Next::Stop(StopReason::Cap));
        let due = RunView {
            suggestions_on: true,
            suggestions_pending: true,
            ..at_cap
        };
        assert_eq!(next_step(&due, &FINDINGS), Next::SuggestionsBatch);
    }

    #[test]
    fn a_cap_above_the_most_rounds_is_held_to_the_most() {
        let run = RunView {
            round: MAX_ROUNDS,
            rounds_run: MAX_ROUNDS,
            cap: 9,
            ..view()
        };
        assert_eq!(next_step(&run, &FINDINGS), Next::Stop(StopReason::Cap));
    }

    #[test]
    fn a_run_with_cap_one_stops_after_round_one() {
        let run = RunView { cap: 1, ..view() };
        assert_eq!(next_step(&run, &FINDINGS), Next::Stop(StopReason::Cap));
        assert_eq!(
            next_step(&run, &Verdict::Clean),
            Next::Stop(StopReason::Clean)
        );
    }

    #[test]
    fn stop_after_this_round_stops_for_the_person_and_skips_the_batch() {
        let run = RunView {
            stop_after_round: true,
            suggestions_on: true,
            suggestions_pending: true,
            ..view()
        };
        assert_eq!(next_step(&run, &FINDINGS), Next::Stop(StopReason::Person));
        // Clean is clean, but nothing more is started, the batch included.
        assert_eq!(
            next_step(&run, &Verdict::Clean),
            Next::Stop(StopReason::Clean)
        );
    }

    #[test]
    fn the_batch_never_runs_after_a_failure() {
        let run = RunView {
            suggestions_on: true,
            suggestions_pending: true,
            round: 3,
            rounds_run: 3,
            retried_this_round: true,
            ..view()
        };
        assert_eq!(
            next_step(&run, &Verdict::Failed("tests".into())),
            Next::Stop(StopReason::Failed("tests".into()))
        );
    }

    #[test]
    fn after_the_batch_one_final_check_runs_and_the_original_reason_stands() {
        let run = RunView {
            suggestions_on: true,
            suggestions_pending: true,
            batch_done: true,
            round: 3,
            rounds_run: 4,
            ..view()
        };
        assert_eq!(next_step(&run, &Verdict::Clean), Next::FinalCheck);
        assert_eq!(next_step(&run, &FINDINGS), Next::FinalCheck);
        // A batch that fails is retried or stops failed like any round.
        assert_eq!(
            next_step(&run, &Verdict::Failed("tests".into())),
            Next::Retry
        );
        // Whatever the final check finds, the run ends as it was ending.
        assert_eq!(
            after_final_check(StopReason::Cap),
            Next::Stop(StopReason::Cap)
        );
        assert_eq!(
            after_final_check(StopReason::Clean),
            Next::Stop(StopReason::Clean)
        );
    }

    #[test]
    fn continue_adds_one_round_and_never_a_seventh() {
        assert_eq!(continue_cap(3, 3), Some(4));
        assert_eq!(continue_cap(1, 1), Some(2));
        assert_eq!(continue_cap(5, 5), Some(6));
        assert_eq!(continue_cap(6, 6), None);
        assert_eq!(continue_cap(3, 2), None, "did not stop at the cap");
    }

    fn titles(list: &[&str]) -> Vec<String> {
        list.iter().map(|title| title.to_string()).collect()
    }

    #[test]
    fn the_commit_subject_joins_the_titles() {
        assert_eq!(
            round_commit_message(
                2,
                &titles(&["fix null check in loop_tools", "restore test map row"])
            ),
            "Review Loop round 2: fix null check in loop_tools, restore test map row"
        );
        assert_eq!(
            round_commit_message(1, &titles(&["one fix"])),
            "Review Loop round 1: one fix"
        );
        assert_eq!(round_commit_message(3, &[]), "Review Loop round 3");
    }

    #[test]
    fn a_long_commit_subject_drops_trailing_titles() {
        let subject = round_commit_message(
            2,
            &titles(&[
                "close the file handle before renaming",
                "name the timer",
                "restore the test map row",
                "tidy the report",
            ]),
        );
        assert!(subject.chars().count() <= 72, "{subject}");
        assert!(subject.starts_with("Review Loop round 2: close the file handle"));
        assert!(subject.contains(" more"), "{subject}");
        // One title that is too long on its own is cut.
        let one = round_commit_message(1, &titles(&[&"x".repeat(200)]));
        assert_eq!(one.chars().count(), 72);
        assert!(one.ends_with("..."));
    }

    #[test]
    fn the_detail_line_counts_findings() {
        assert_eq!(
            round_detail(2, 3, "Fixing", 1, 2),
            "Round 2 of 3: Fixing 3 findings (1 Critical, 2 Warning)"
        );
        assert_eq!(
            round_detail(1, 3, "Fixing", 0, 1),
            "Round 1 of 3: Fixing 1 finding (1 Warning)"
        );
        assert_eq!(
            round_detail(1, 3, "Fixing", 1, 0),
            "Round 1 of 3: Fixing 1 finding (1 Critical)"
        );
        assert_eq!(
            round_detail(1, 3, "Reviewing", 0, 0),
            "Round 1 of 3: Reviewing"
        );
    }
}
